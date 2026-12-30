import type { AppConfig } from '../config.js';
import { getFileContent, type BotIdentity, type GitHubApp, type InstallationOctokit, type RepoTarget } from '../github/app.js';
import { IgnoreMatcher } from '../indexer/ignoreRules.js';
import type { Indexer } from '../indexer/indexer.js';
import type { VectorStore } from '../indexer/vectorStore.js';
import { LlmResponseError, QuotaExhaustedError, type GeminiClient } from '../llm/gemini.js';
import type { Logger } from '../logger.js';
import { REVIEW_SYSTEM_PROMPT } from '../prompts/reviewPrompt.js';
import { errorMessage, errorStatus, waitAtMost } from '../utils/async.js';
import { isCodePath } from '../utils/languages.js';
import type { ContextAssembler } from './contextAssembler.js';
import { buildCommentIndex, toFileDiff, type FileDiff } from './diffParser.js';
import { buildReviewPrompt, parseReviewResult, REVIEW_RESPONSE_SCHEMA, type ReviewResult } from './promptBuilder.js';
import { fingerprintFromBody, publishReview, renderReviewBody, REVIEW_MARKER_RE, selectComments } from './publisher.js';
import type { ReviewStateStore } from './reviewState.js';

export interface ReviewRequest {
  target: RepoTarget;
  prNumber: number;
  /** Full review regardless of draft/label/previously-reviewed state (used by `@bot review`). */
  force?: boolean;
  trigger: string;
}

export type ReviewOutcome =
  | { status: 'skipped'; reason: string }
  | { status: 'reviewed'; reviewId: number; mode: 'full' | 'incremental'; inline: number; outOfDiff: number; llmCalls: number };

export interface ReviewerDeps {
  config: AppConfig;
  app: GitHubApp;
  store: VectorStore;
  reviewState: ReviewStateStore;
  gemini: GeminiClient;
  indexer: Indexer;
  assembler: ContextAssembler;
  identity: BotIdentity;
  logger: Logger;
}

const RETRY_SUFFIX =
  '\n\nIMPORTANT: your previous answer was truncated or not valid JSON. Return compact, valid JSON matching the schema: keep "summary" under 200 words and return at most 10 inline comments.';

export class PullRequestReviewer {
  constructor(private readonly deps: ReviewerDeps) {}

  async review(req: ReviewRequest): Promise<ReviewOutcome> {
    const { config, app, reviewState, gemini, assembler, identity } = this.deps;
    const { target, prNumber } = req;
    const { owner, repo } = target;
    const logger = this.deps.logger.child({ repo: target.fullName, pr: prNumber, trigger: req.trigger });
    const octokit = await app.getInstallationOctokit(target.installationId);
    const { data: pr } = await octokit.rest.pulls.get({ owner, repo, pull_number: prNumber });

    const skip = (reason: string): ReviewOutcome => {
      logger.info({ reason }, 'Skipping review');
      return { status: 'skipped', reason };
    };
    if (pr.state !== 'open') return skip('PR is not open');
    if (!req.force && pr.draft && !config.REVIEW_DRAFTS) return skip('draft PR');
    if (!req.force && pr.labels.some((l) => l.name === config.SKIP_LABEL)) return skip(`labelled "${config.SKIP_LABEL}"`);

    const headSha = pr.head.sha;
    const lastReviewed = await this.lastReviewedSha(octokit, target, prNumber);
    if (!req.force && lastReviewed === headSha) return skip('head commit already reviewed');

    const indexReady = await this.ensureIndex(target, logger);

    // ---- Diff scope: full PR, or only commits since the last reviewed SHA.
    const prFiles = await octokit.paginate(octokit.rest.pulls.listFiles, { owner, repo, pull_number: prNumber, per_page: 100 });
    const fullDiffs = prFiles.map(toFileDiff);
    let scope: { mode: 'full' | 'incremental'; fromSha: string; toSha: string } = { mode: 'full', fromSha: pr.base.sha, toSha: headSha };
    let diffs = fullDiffs;
    if (!req.force && lastReviewed && lastReviewed !== headSha) {
      const incremental = await this.incrementalDiffs(octokit, target, lastReviewed, headSha, fullDiffs, logger);
      if (incremental) {
        scope = { mode: 'incremental', fromSha: lastReviewed, toSha: headSha };
        diffs = incremental;
      }
    }

    const matcher = await this.reviewIgnoreMatcher(octokit, target, pr.base.sha);
    const skipped: string[] = [];
    let reviewable: FileDiff[] = [];
    for (const d of diffs) (matcher.shouldSkip(d.path) ? skipped.push(d.path) : reviewable.push(d));
    if (reviewable.length === 0) {
      reviewState.set(target.repoId, prNumber, headSha, null);
      return skip('no reviewable changes in scope');
    }
    if (reviewable.length > config.MAX_REVIEW_FILES) {
      reviewable.sort((a, b) => Number(isCodePath(b.path)) - Number(isCodePath(a.path)) || b.additions + b.deletions - (a.additions + a.deletions));
      skipped.push(...reviewable.slice(config.MAX_REVIEW_FILES).map((d) => d.path));
      reviewable = reviewable.slice(0, config.MAX_REVIEW_FILES);
    }

    // ---- Context + single-pass review.
    const callsBefore = gemini.callCount;
    const context = await assembler.assemble({
      octokit,
      target,
      baseSha: pr.base.sha,
      headSha,
      prTitle: pr.title,
      prBody: pr.body ?? '',
      files: reviewable,
      indexReady,
    });
    const { prompt, stats: promptStats } = buildReviewPrompt(
      {
        pr: { number: prNumber, title: pr.title, body: pr.body ?? '', author: pr.user?.login ?? 'unknown', baseRef: pr.base.ref, headRef: pr.head.ref },
        scope,
        rulebook: context.rulebook,
        files: reviewable,
        fileSummaries: context.fileSummaries,
        skippedFiles: skipped,
        blocks: [...reviewState.memory.context(target.repoId, reviewable.map(f => f.path)), ...context.blocks],
      },
      config.MAX_PROMPT_TOKENS,
    );
    logger.info(
      { mode: scope.mode, files: reviewable.length, estTokens: promptStats.estimatedTokens, contextBlocks: promptStats.contextBlocksIncluded, ...context.stats },
      'Calling review model',
    );

    let result: ReviewResult;
    try {
      result = await this.generate(prompt);
    } catch (err) {
      if (err instanceof LlmResponseError) {
        logger.warn({ err: err.message }, 'Review response unusable; retrying once with a compact-output instruction');
        result = await this.generate(prompt + RETRY_SUFFIX);
      } else if (err instanceof QuotaExhaustedError) {
        await this.notifyQuotaExhausted(octokit, target, prNumber, req, logger);
        throw err;
      } else {
        throw err;
      }
    }

    // ---- Filter, anchor-validate and publish.
    const existing = lastReviewed || req.force ? await this.existingFingerprints(octokit, target, prNumber) : new Set<string>();
    const selected = selectComments(result.inline_comments, buildCommentIndex(fullDiffs), {
      minConfidence: config.MIN_CONFIDENCE,
      maxInline: config.MAX_INLINE_COMMENTS,
      existingFingerprints: existing,
    });
    const llmCalls = gemini.callCount - callsBefore;
    const body = renderReviewBody({
      result,
      selected,
      headSha,
      scope,
      stats: {
        filesReviewed: promptStats.diffFiles,
        filesSkipped: skipped.length,
        truncatedFiles: promptStats.truncatedFiles,
        omittedFiles: promptStats.omittedFiles,
        callers: context.stats.callers,
        callees: context.stats.callees,
        brokenReferences: context.stats.brokenReferences,
        related: context.stats.related,
        rulebook: context.rulebook?.path ?? null,
        notes: [...context.stats.notes, ...(result.malformed ? [`${result.malformed} malformed comment(s) discarded`] : [])],
      },
      model: gemini.modelFor('review'),
      llmCalls,
      botHandle: identity.handle,
    });

    const published = await publishReview(
      octokit,
      { owner, repo, pullNumber: prNumber, commitId: headSha, body, comments: selected.inline.map((i) => i.comment) },
      logger,
    );
    reviewState.set(target.repoId, prNumber, headSha, published.reviewId);
    logger.info(
      { reviewId: published.reviewId, inline: published.inlinePosted, outOfDiff: selected.outOfDiff.length, filtered: selected.filtered, llmCalls, risk: result.risk_score },
      'Review published',
    );
    return { status: 'reviewed', reviewId: published.reviewId, mode: scope.mode, inline: published.inlinePosted, outOfDiff: selected.outOfDiff.length, llmCalls };
  }

  private async generate(prompt: string): Promise<ReviewResult> {
    const { config, gemini } = this.deps;
    const { data } = await gemini.generateJson({
      role: 'review',
      systemInstruction: REVIEW_SYSTEM_PROMPT,
      prompt,
      responseSchema: REVIEW_RESPONSE_SCHEMA,
      parse: parseReviewResult,
      maxOutputTokens: config.REVIEW_MAX_OUTPUT_TOKENS,
      temperature: config.REVIEW_TEMPERATURE,
      thinkingLevel: config.REVIEW_THINKING_LEVEL,
    });
    return data;
  }

  /** Uses local state, falling back to the hidden SHA marker in the bot's previous review bodies. */
  private async lastReviewedSha(octokit: InstallationOctokit, target: RepoTarget, prNumber: number): Promise<string | null> {
    const row = this.deps.reviewState.get(target.repoId, prNumber);
    if (row) return row.lastReviewedSha;
    const reviews = await octokit.paginate(octokit.rest.pulls.listReviews, { owner: target.owner, repo: target.repo, pull_number: prNumber, per_page: 100 });
    for (const r of [...reviews].reverse()) {
      if (r.user?.login !== this.deps.identity.login) continue;
      const sha = REVIEW_MARKER_RE.exec(r.body ?? '')?.[1];
      if (sha) {
        this.deps.reviewState.set(target.repoId, prNumber, sha, Number(r.id));
        return sha;
      }
    }
    return null;
  }

  /** Makes sure a first index exists (waiting up to INDEX_WAIT_TIMEOUT_MS); returns whether it's usable. */
  private async ensureIndex(target: RepoTarget, logger: Logger): Promise<boolean> {
    const { store, indexer, config } = this.deps;
    if (store.getRepo(target.repoId)?.indexed_sha) return true;
    logger.info('Repository has no index yet; indexing before review');
    const run = indexer.indexRepository(target, { reason: 'first PR review' }).then(
      () => true,
      (err) => {
        logger.warn({ err: errorMessage(err) }, 'Indexing failed; reviewing without repository context');
        return false;
      },
    );
    const outcome = await waitAtMost(run, config.INDEX_WAIT_TIMEOUT_MS);
    if (!outcome.done) {
      logger.warn({ waitedMs: config.INDEX_WAIT_TIMEOUT_MS }, 'Index still building; reviewing with diff-only context');
      return false;
    }
    return outcome.value && !!store.getRepo(target.repoId)?.indexed_sha;
  }

  private async incrementalDiffs(
    octokit: InstallationOctokit,
    target: RepoTarget,
    from: string,
    to: string,
    fullDiffs: FileDiff[],
    logger: Logger,
  ): Promise<FileDiff[] | null> {
    try {
      const { data } = await octokit.rest.repos.compareCommitsWithBasehead({ owner: target.owner, repo: target.repo, basehead: `${from}...${to}` });
      if (data.status === 'identical') return [];
      if (data.status !== 'ahead') {
        logger.info({ status: data.status }, 'Branch history rewritten since last review (force-push/rebase); running a full review');
        return null;
      }
      const files = data.files ?? [];
      if (files.length >= 300) return null; // compare API caps file lists at 300
      // Ignore files only touched by merging the base branch in: keep files that are part of the PR.
      const prPaths = new Set(fullDiffs.map((d) => d.path));
      return files.filter((f) => prPaths.has(f.filename)).map(toFileDiff);
    } catch (err) {
      if (errorStatus(err) === 404 || errorStatus(err) === 422) return null;
      throw err;
    }
  }

  private async reviewIgnoreMatcher(octokit: InstallationOctokit, target: RepoTarget, baseSha: string): Promise<IgnoreMatcher> {
    const matcher = new IgnoreMatcher();
    const custom = await getFileContent(octokit, target.owner, target.repo, '.codereviewignore', baseSha).catch(() => null);
    if (custom) matcher.addPatterns(custom);
    return matcher;
  }

  private async existingFingerprints(octokit: InstallationOctokit, target: RepoTarget, prNumber: number): Promise<Set<string>> {
    const comments = await octokit.paginate(octokit.rest.pulls.listReviewComments, {
      owner: target.owner,
      repo: target.repo,
      pull_number: prNumber,
      per_page: 100,
    });
    const out = new Set<string>();
    for (const c of comments) {
      const line = c.line ?? c.original_line;
      if (c.user?.login === this.deps.identity.login && line) out.add(fingerprintFromBody(c.path, line, c.body));
    }
    return out;
  }

  /** Tells the author once (on open/command, not every push) that the review is deferred by quota. */
  private async notifyQuotaExhausted(octokit: InstallationOctokit, target: RepoTarget, prNumber: number, req: ReviewRequest, logger: Logger): Promise<void> {
    if (req.trigger === 'synchronize') return;
    const body = `⏳ The AI review was skipped because today's Gemini free-tier quota for \`${this.deps.gemini.modelFor('review')}\` is exhausted. Quotas reset at midnight Pacific time. Comment \`@${this.deps.identity.handle} review\` afterwards to run it.`;
    await octokit.rest.issues
      .createComment({ owner: target.owner, repo: target.repo, issue_number: prNumber, body })
      .catch((err) => logger.warn({ err: errorMessage(err) }, 'Could not post quota notice'));
  }
}
