import { createHmac, generateKeyPairSync } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createGitHubApp, type BotIdentity } from '../src/github/app.js';
import { createServer, registerWebhookHandlers, type Services } from '../src/index.js';
import { VectorStore } from '../src/indexer/vectorStore.js';
import type { JobQueue } from '../src/jobs/jobQueue.js';
import { ReplyHandler } from '../src/reviewer/replyHandler.js';
import { ReviewStateStore } from '../src/reviewer/reviewState.js';
import { openDatabase } from '../src/storage/database.js';
import { sleep } from '../src/utils/async.js';
import { makeConfig, makeFakeAi, makeGemini, silentLogger, TEST_DIM } from './helpers.js';

const SECRET = 'whsec-test';
const ADMIN = 'admin-token-0123456789';

describe('webhook server + event router', () => {
  const enqueued: string[] = [];
  let server: Server;
  let base: string;

  beforeAll(async () => {
    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    const app = createGitHubApp({ appId: '1', privateKey, webhookSecret: SECRET, logger: silentLogger });
    const config = makeConfig({ ADMIN_API_TOKEN: ADMIN });
    const { db, vecEnabled } = openDatabase({ path: ':memory:', embeddingModel: 'm', embeddingDim: TEST_DIM, logger: silentLogger });
    const store = new VectorStore(db, vecEnabled);
    const gemini = makeGemini(makeFakeAi({ respond: () => ({}) }).ai);
    const identity: BotIdentity = { slug: 'ai-reviewer', login: 'ai-reviewer[bot]', handle: 'ai-reviewer' };
    const queue = {
      enqueue: (key: string, name: string) => {
        enqueued.push(`${key}|${name}`);
        return { id: name, coalesced: false };
      },
      stats: () => ({ running: 0, pending: 0, keys: [] }),
    } as unknown as JobQueue;
    const replies = new ReplyHandler({ memory: new ReviewStateStore(db).memory, config, app, store, gemini, assembler: {} as never, identity, logger: silentLogger });
    const services: Services = {
      config,
      logger: silentLogger,
      app,
      identity,
      store,
      reviewState: new ReviewStateStore(db),
      gemini,
      indexer: { isIndexing: () => false } as never,
      reviewer: {} as never,
      replies,
      queue,
      vecEnabled,
    };
    registerWebhookHandlers(services);
    server = createServer(services).listen(0);
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => server?.close());

  const send = async (event: string, payload: object, secret = SECRET) => {
    const body = JSON.stringify(payload);
    const signature = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
    const res = await fetch(`${base}/api/github/webhooks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-github-event': event, 'x-github-delivery': crypto.randomUUID(), 'x-hub-signature-256': signature },
      body,
    });
    await sleep(30); // handlers run after the 202 is sent
    return res.status;
  };

  const repository = { id: 42, name: 'api', full_name: 'acme/api', owner: { login: 'acme' }, default_branch: 'main' };
  const installation = { id: 9 };

  it('rejects bad signatures and accepts valid deliveries with 202', async () => {
    enqueued.length = 0;
    expect(await send('pull_request', { action: 'opened' }, 'wrong-secret')).toBe(401);
    expect(
      await send('pull_request', { action: 'opened', installation, repository, pull_request: { number: 7, user: { login: 'dev' } } }),
    ).toBe(202);
    expect(enqueued).toEqual(['pr:42#7|review']);
  });

  it('routes default-branch pushes to incremental indexing and ignores other branches', async () => {
    enqueued.length = 0;
    await send('push', { ref: 'refs/heads/main', after: 'abc', deleted: false, installation, repository });
    await send('push', { ref: 'refs/heads/feature', after: 'def', deleted: false, installation, repository });
    expect(enqueued).toEqual(['index:42|index']);
  });

  it('handles @mention commands only from trusted authors and ignores bots', async () => {
    enqueued.length = 0;
    const issue = { number: 7, pull_request: {}, user: { login: 'dev' } };
    await send('issue_comment', { action: 'created', installation, repository, issue, comment: { id: 1, body: '@ai-reviewer review', user: { login: 'maintainer' }, author_association: 'MEMBER' } });
    await send('issue_comment', { action: 'created', installation, repository, issue, comment: { id: 2, body: '@ai-reviewer why is this risky?', user: { login: 'dev' }, author_association: 'NONE' } });
    await send('issue_comment', { action: 'created', installation, repository, issue, comment: { id: 3, body: '@ai-reviewer review', user: { login: 'drive-by' }, author_association: 'NONE' } });
    await send('issue_comment', { action: 'created', installation, repository, issue, comment: { id: 4, body: '@ai-reviewer review', user: { login: 'ai-reviewer[bot]' }, author_association: 'NONE' } });
    await send('issue_comment', { action: 'created', installation, repository, issue, comment: { id: 5, body: 'email me at x@ai-reviewer.com', user: { login: 'maintainer' }, author_association: 'MEMBER' } });
    // Trusted untagged comments are checked against GitHub history inside the job.
    expect(enqueued).toEqual(['pr:42#7|review', 'reply:42#7|conversation-reply', 'reply:42#7|conversation-reply']);
  });

  it('protects the admin API with a bearer token', async () => {
    const unauth = await fetch(`${base}/index`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(unauth.status).toBe(401);
    const bad = await fetch(`${base}/index`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${ADMIN}` }, body: '{}' });
    expect(bad.status).toBe(400);
    const health = await fetch(`${base}/healthz`);
    expect(await health.json()).toMatchObject({ status: 'ok', app: 'ai-reviewer' });
  });
});
