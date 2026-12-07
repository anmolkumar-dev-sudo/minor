import express, { type NextFunction, type Request, type Response } from 'express';
import { createHash, timingSafeEqual } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { reviewExportRouter } from './admin/reviewExport.js';
import { loadConfig, type AppConfig } from './config.js';
import {
  createGitHubApp,
  resolveBotIdentity,
  targetFromRepository,
  type BotIdentity,
  type GitHubApp,
  type RepoTarget,
} from './github/app.js';
import { Indexer, type IndexOptions } from './indexer/indexer.js';
import { VectorStore } from './indexer/vectorStore.js';
import { JobQueue } from './jobs/jobQueue.js';
import { GeminiClient } from './llm/gemini.js';
import { createLogger, type Logger } from './logger.js';
import { ContextAssembler } from './reviewer/contextAssembler.js';
import { ReplyHandler } from './reviewer/replyHandler.js';
import { PullRequestReviewer, type ReviewRequest } from './reviewer/reviewer.js';
import { ReviewStateStore } from './reviewer/reviewState.js';
import { openDatabase, SqliteUsageStore } from './storage/database.js';
import { errorStatus } from './utils/async.js';

export interface Services {
  config: AppConfig;
  logger: Logger;
  app: GitHubApp;
  identity: BotIdentity;
  store: VectorStore;
  reviewState: ReviewStateStore;
  gemini: GeminiClient;
  indexer: Indexer;
  reviewer: PullRequestReviewer;
  replies: ReplyHandler;
  queue: JobQueue;
  vecEnabled: boolean;
}

/** Comment authors allowed to trigger LLM work (prevents drive-by quota burning on public repos). */
const TRUSTED_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR', 'CONTRIBUTOR']);

// ----------------------------------------------------------------------------------------------
// Event router
// ----------------------------------------------------------------------------------------------

export function registerWebhookHandlers(s: Services): void {
  const { app, queue, indexer, reviewer, replies, store, reviewState, config, logger } = s;

  const enqueueIndex = (target: RepoTarget, opts: IndexOptions) =>
    queue.enqueue(`index:${target.repoId}`, 'index', () => indexer.indexRepository(target, opts), { coalesce: true });

  const enqueueReview = (req: ReviewRequest) =>
    queue.enqueue(`pr:${req.target.repoId}#${req.prNumber}`, 'review', () => reviewer.review(req), { coalesce: true });

  const canTrigger = (association: string | undefined, login: string | undefined, prAuthor: string | undefined) =>
    TRUSTED_ASSOCIATIONS.has(association ?? '') || (!!login && login === prAuthor);

  // ---- Installation lifecycle → initial indexing / cleanup
  app.webhooks.on('installation.created', async ({ payload }) => {
    if (!config.INDEX_ON_INSTALL) return;
    for (const r of payload.repositories ?? []) {
      enqueueIndex(targetFromRepository(payload.installation.id, r), { reason: 'installation.created' });
    }
  });

  app.webhooks.on('installation_repositories.added', async ({ payload }) => {
    if (!config.INDEX_ON_INSTALL) return;
    for (const r of payload.repositories_added) {
      enqueueIndex(targetFromRepository(payload.installation.id, r), { reason: 'installation_repositories.added' });
    }
  });

  app.webhooks.on('installation_repositories.removed', async ({ payload }) => {
    for (const r of payload.repositories_removed) store.purgeRepo(r.id);
  });

  app.webhooks.on('installation.deleted', async ({ payload }) => {
    for (const r of payload.repositories ?? []) store.purgeRepo(r.id);
  });

  // ---- Push to default branch → incremental re-index (only changed blobs are re-embedded)
  app.webhooks.on('push', async ({ payload }) => {
    if (!payload.installation || payload.deleted || !payload.ref.startsWith('refs/heads/')) return;
    const branch = payload.ref.slice('refs/heads/'.length);
    if (branch !== payload.repository.default_branch) return;
    const target = targetFromRepository(payload.installation.id, payload.repository);
    if (!config.INDEX_ON_INSTALL && !store.getRepo(target.repoId)?.indexed_sha) return; // lazy mode: index on first PR
    enqueueIndex(target, { commitSha: payload.after, reason: 'push' });
  });

  // ---- PR opened / updated → single-pass review (incremental on synchronize)
  app.webhooks.on(
    ['pull_request.opened', 'pull_request.reopened', 'pull_request.ready_for_review', 'pull_request.synchronize'],
    async ({ payload }) => {
      if (!payload.installation) return;
      const target = targetFromRepository(payload.installation.id, payload.repository);
      enqueueReview({ target, prNumber: payload.pull_request.number, trigger: payload.action });
    },
  );

  app.webhooks.on('pull_request.closed', async ({ payload }) => {
    reviewState.delete(payload.repository.id, payload.pull_request.number);
  });

  // ---- @mention in an inline review thread → threaded reply
  app.webhooks.on('pull_request_review_comment.created', async ({ payload }) => {
    const { comment, pull_request: pr } = payload;
    if (!payload.installation || replies.isOwnComment(comment.user) || !replies.mentionsBot(comment.body)) return;
    if (!canTrigger(comment.author_association, comment.user?.login, pr.user?.login)) {
      logger.info({ user: comment.user?.login, association: comment.author_association }, 'Ignoring mention from untrusted author');
      return;
    }
    const target = targetFromRepository(payload.installation.id, payload.repository);
    queue.enqueue(`reply:${target.repoId}#${pr.number}`, `thread-reply`, () => replies.replyInReviewThread(target, pr, comment));
  });

  // ---- @mention in the PR conversation → command or answer
  app.webhooks.on('issue_comment.created', async ({ payload }) => {
    const { issue, comment } = payload;
    if (!payload.installation || !issue.pull_request || replies.isOwnComment(comment.user) || !replies.mentionsBot(comment.body)) return;
    if (!canTrigger(comment.author_association, comment.user?.login, issue.user?.login)) {
      logger.info({ user: comment.user?.login, association: comment.author_association }, 'Ignoring mention from untrusted author');
      return;
    }
    const target = targetFromRepository(payload.installation.id, payload.repository);
    const command = replies.parseCommand(comment.body);
    if (command === 'review') {
      void replies.react(target, comment.id, 'rocket');
      enqueueReview({ target, prNumber: issue.number, force: true, trigger: 'command' });
    } else if (command === 'index') {
      void replies.react(target, comment.id, 'rocket');
      enqueueIndex(target, { reason: 'command' });
    } else if (command === 'help') {
      queue.enqueue(`reply:${target.repoId}#${issue.number}`, 'help', () => replies.postHelp(target, issue.number));
    } else {
      queue.enqueue(`reply:${target.repoId}#${issue.number}`, 'conversation-reply', () =>
        replies.replyInConversation(target, issue.number, comment),
      );
    }
  });

  app.webhooks.onError((error) => {
    logger.error({ err: error }, 'Webhook handler threw');
  });
}

// ----------------------------------------------------------------------------------------------
// HTTP server
// ----------------------------------------------------------------------------------------------

function requireAdmin(config: AppConfig) {
  const expected = config.ADMIN_API_TOKEN ? createHash('sha256').update(config.ADMIN_API_TOKEN).digest() : null;
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!expected) {
      res.status(404).json({ error: 'Admin API disabled. Set ADMIN_API_TOKEN to enable it.' });
      return;
    }
    const provided = (req.header('authorization') ?? '').replace(/^Bearer\s+/i, '');
    if (!timingSafeEqual(createHash('sha256').update(provided).digest(), expected)) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    next();
  };
}

async function handleWebhook(s: Services, req: Request, res: Response): Promise<void> {
  const id = req.header('x-github-delivery');
  const name = req.header('x-github-event');
  const signature = req.header('x-hub-signature-256');
  if (!id || !name || !signature) {
    res.status(400).json({ error: 'missing X-GitHub-Delivery / X-GitHub-Event / X-Hub-Signature-256 headers' });
    return;
  }
  const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
  const valid = await s.app.webhooks.verify(raw, signature).catch(() => false);
  if (!valid) {
    s.logger.warn({ id, name }, 'Webhook signature verification failed');
    res.status(401).json({ error: 'invalid signature' });
    return;
  }
  let payload: { action?: string };
  try {
    const isForm = (req.header('content-type') ?? '').includes('application/x-www-form-urlencoded');
    payload = JSON.parse(isForm ? (new URLSearchParams(raw).get('payload') ?? '') : raw) as { action?: string };
  } catch {
    res.status(400).json({ error: 'payload is not valid JSON' });
    return;
  }
  // Acknowledge immediately; handlers only enqueue jobs.
  res.status(202).json({ accepted: true });
  s.logger.debug({ id, name, action: payload.action }, 'Webhook received');
  s.app.webhooks
    .receive({ id, name, payload } as Parameters<GitHubApp['webhooks']['receive']>[0])
    .catch((err: unknown) => s.logger.error({ err, id, name }, 'Webhook dispatch failed'));
}

export function createServer(s: Services): express.Express {
  const server = express();
  server.disable('x-powered-by');

  server.get('/healthz', (_req, res) => {
    res.json({
      status: 'ok',
      app: s.identity.slug,
      queue: s.queue.stats(),
      vectorSearch: s.vecEnabled ? 'sqlite-vec' : 'brute-force',
      models: { review: s.gemini.modelFor('review'), index: s.gemini.modelFor('index'), embedding: s.gemini.modelFor('embedding') },
      localQuotaRemainingToday: {
        review: s.gemini.remainingToday('review'),
        index: s.gemini.remainingToday('index'),
        embedding: s.gemini.remainingToday('embedding'),
      },
    });
  });

  server.use(reviewExportRouter(s.config));

  server.post(s.config.WEBHOOK_PATH, express.raw({ type: () => true, limit: '25mb' }), (req, res, next) => {
    handleWebhook(s, req, res).catch(next);
  });

  // POST /index {"owner":"acme","repo":"api","force":false} — (re)index a repository on demand.
  server.post('/index', requireAdmin(s.config), express.json(), (req, res, next) => {
    (async () => {
      const body = (req.body ?? {}) as { owner?: string; repo?: string; repository?: string; force?: boolean };
      const [owner, repo] = body.repository ? body.repository.split('/') : [body.owner, body.repo];
      if (!owner || !repo) {
        res.status(400).json({ error: 'Provide {"owner","repo"} or {"repository":"owner/repo"}' });
        return;
      }
      let installationId: number;
      try {
        installationId = (await s.app.octokit.rest.apps.getRepoInstallation({ owner, repo })).data.id;
      } catch (err) {
        if (errorStatus(err) === 404) {
          res.status(404).json({ error: `The GitHub App is not installed on ${owner}/${repo}` });
          return;
        }
        throw err;
      }
      const octokit = await s.app.getInstallationOctokit(installationId);
      const { data: info } = await octokit.rest.repos.get({ owner, repo });
      const target = targetFromRepository(installationId, info);
      const job = s.queue.enqueue(
        `index:${target.repoId}`,
        'index',
        () => s.indexer.indexRepository(target, { reason: 'POST /index', force: body.force === true }),
        { coalesce: true },
      );
      res.status(202).json({ queued: true, repository: target.fullName, jobId: job.id, coalesced: job.coalesced });
    })().catch(next);
  });

  server.get('/index/:owner/:repo', requireAdmin(s.config), (req, res) => {
    const row = s.store.getRepoByName(`${req.params.owner}/${req.params.repo}`);
    if (!row) {
      res.status(404).json({ error: 'repository not indexed' });
      return;
    }
    res.json({
      repository: row.full_name,
      status: s.indexer.isIndexing(row.id) ? 'indexing' : row.index_status,
      indexedSha: row.indexed_sha,
      indexedAt: row.indexed_at,
      error: row.index_error,
      chunks: s.store.countChunks(row.id),
      pendingEmbeddings: s.store.countPendingChunks(row.id),
      lastRun: row.stats ? (JSON.parse(row.stats) as unknown) : null,
    });
  });

  server.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    s.logger.error({ err }, 'Unhandled HTTP error');
    if (!res.headersSent) res.status(500).json({ error: 'internal error' });
  });

  return server;
}

// ----------------------------------------------------------------------------------------------
// Bootstrap
// ----------------------------------------------------------------------------------------------

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.LOG_LEVEL);
  process.on('unhandledRejection', (reason) => logger.error({ err: reason }, 'Unhandled promise rejection'));

  rmSync(config.tmpDir, { recursive: true, force: true }); // stale tarball extractions from a previous crash
  mkdirSync(config.tmpDir, { recursive: true });

  const { db, vecEnabled } = openDatabase({
    path: config.dbPath,
    embeddingModel: config.EMBEDDING_MODEL,
    embeddingDim: config.EMBEDDING_DIM,
    logger,
  });
  const store = new VectorStore(db, vecEnabled);
  const reset = store.resetStaleIndexing();
  if (reset) logger.warn({ repos: reset }, 'Reset repositories left mid-index by a previous run');

  const reviewState = new ReviewStateStore(db);
  const gemini = GeminiClient.fromConfig(config, new SqliteUsageStore(db), logger.child({ mod: 'gemini' }));
  const app = createGitHubApp({
    appId: config.GITHUB_APP_ID,
    privateKey: config.privateKey,
    webhookSecret: config.GITHUB_WEBHOOK_SECRET,
    logger,
  });
  const identity = await resolveBotIdentity(app, config.BOT_HANDLE);
  logger.info({ app: identity.slug, login: identity.login, mention: `@${identity.handle}` }, 'GitHub App authenticated');

  const indexer = new Indexer({ config, app, store, gemini, logger: logger.child({ mod: 'indexer' }) });
  const assembler = new ContextAssembler(store, gemini, logger.child({ mod: 'context' }));
  const reviewer = new PullRequestReviewer({
    config,
    app,
    store,
    reviewState,
    gemini,
    indexer,
    assembler,
    identity,
    logger: logger.child({ mod: 'reviewer' }),
  });
  const replies = new ReplyHandler({ config, app, store, gemini, assembler, identity, logger: logger.child({ mod: 'replies' }) });
  const queue = new JobQueue(config.JOB_CONCURRENCY, logger.child({ mod: 'queue' }));

  const services: Services = { config, logger, app, identity, store, reviewState, gemini, indexer, reviewer, replies, queue, vecEnabled };
  registerWebhookHandlers(services);
  if (config.VERIFY_MODELS_ON_START) void gemini.verifyModels();

  const httpServer = createServer(services).listen(config.PORT, config.HOST, () => {
    logger.info(
      { port: config.PORT, webhookPath: config.WEBHOOK_PATH, vectorSearch: vecEnabled ? 'sqlite-vec' : 'brute-force' },
      'AI PR reviewer listening',
    );
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down: no new webhooks, finishing in-flight jobs (max 30s)');
    httpServer.close();
    const drained = await queue.drain(30_000);
    if (!drained) logger.warn({ ...queue.stats() }, 'Timed out waiting for jobs; exiting anyway');
    db.close();
    process.exit(0);
  };
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));
}

// Tests import the router/server factories without booting the process.
if (!process.env.VITEST) {
  main().catch((err: unknown) => {
    console.error('Fatal startup error:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
