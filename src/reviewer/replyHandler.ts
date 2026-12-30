import type { DismissalMemory } from './dismissalMemory.js';
import type { AppConfig } from '../config.js';
import { getFileContent, type BotIdentity, type GitHubApp, type InstallationOctokit, type RepoTarget } from '../github/app.js';
import { enclosingSymbol, extractSymbols } from '../indexer/symbolExtractor.js';
import type { SearchHit, VectorStore } from '../indexer/vectorStore.js';
import { QuotaExhaustedError, type GeminiClient } from '../llm/gemini.js';
import type { Logger } from '../logger.js';
import { buildReplyPrompt, REPLY_SYSTEM_PROMPT } from '../prompts/replyPrompt.js';
import { errorMessage } from '../utils/async.js';
import { fenceLanguage } from '../utils/languages.js';
import { codeBlock, escapeRegExp, estimateTokens, numberedLines, truncate } from '../utils/text.js';
import type { ContextAssembler } from './contextAssembler.js';
import { renderFileDiff, toFileDiff } from './diffParser.js';

export type BotCommand = 'review' | 'index' | 'help';

export interface ReviewThreadComment {
  id: number;
  body: string;
  path: string;
  line?: number | null;
  original_line?: number | null;
  commit_id: string;
  diff_hunk: string;
  in_reply_to_id?: number;
  user: { login: string; type?: string } | null;
}

export interface PullRequestInfo {
  number: number;
  title: string;
  body: string | null;
  user: { login: string } | null;
  base: { sha: string };
}

const QUOTA_REPLY =
  "⏳ I can't answer right now: today's Gemini free-tier quota is exhausted. Quotas reset at midnight Pacific time — please mention me again after that.";

export interface ReplyDeps {
  memory: DismissalMemory;
  config: AppConfig;
  app: GitHubApp;
  store: VectorStore;
  gemini: GeminiClient;
  assembler: ContextAssembler;
  identity: BotIdentity;
  logger: Logger;
}

/** Answers @mentions in review threads (inline) and in the PR conversation. */
export class ReplyHandler {
  private readonly mentionRe: RegExp;
  private readonly chatRe: RegExp;
  private readonly commandRe: RegExp;

  constructor(private readonly deps: ReplyDeps) {
    const handle = escapeRegExp(deps.identity.handle);
    this.mentionRe = new RegExp(`(^|[^\\w@/-])@${handle}(?![\\w-])`, 'i');
    this.chatRe = new RegExp(`^@${handle}\\s+chat\\b`, 'i');
    this.commandRe = new RegExp(`@${handle}\\s+(full[- ]review|re-?review|review|re-?index|index|help)\\b[\\s.!]*$`, 'i');
  }

  mentionsBot(body: string | null | undefined): boolean {
    return !!body && this.mentionRe.test(body);
  }

  /** Only continue a direct exchange, never jump into a human conversation. */
  shouldContinue(body: string, login: string, previous?: { user?: { login: string } | null; body?: string }, inline = false): boolean {
    if (this.mentionsBot(body)) return true;
    if (previous?.user?.login !== this.deps.identity.login || /(^|\s)@[\w-]+|^\s*\/?stop[.!]?\s*$/i.test(body)) return false;
    return inline || !!previous.body?.endsWith(this.chatMarker(login));
  }

  private chatMarker(login: string): string {
    return '<!-- reviewer-chat:' + login + ' -->';
  }

  /** Recognises `@bot review`, `@bot index`, `@bot help` (the command must end the comment). */
  parseCommand(body: string): BotCommand | null {
    const m = this.commandRe.exec(body.trim());
    if (!m || !this.mentionsBot(body)) return null;
    const word = m[1]!.toLowerCase();
    if (word.includes('index')) return 'index';
    if (word === 'help') return 'help';
    return 'review';
  }

  isOwnComment(user: { login: string; type?: string } | null | undefined): boolean {
    return !user || user.type === 'Bot' || user.login === this.deps.identity.login || user.login.toLowerCase().endsWith('[bot]');
  }

  private feedback(body: string) {
    const text = body.trim().replace(this.mentionRe, ' ').trim();
    if (/^\/?(?:undo dismissal|undismiss|forget dismissal)[.!]?$/i.test(text)) return { undo: true, reason: '' };
    const match = /^(?:\/?dismiss|(?:(?:this|that|it) is )?(?:a )?(?:false|flase)[ -]positive)(?:[.!]?|(?:[,:.-]\s+|\s+because\s+)([\s\S]+))$/i.exec(text);
    return match ? { undo: false, reason: truncate(match[1] ?? '', 500) } : null;
  }

  /** Reply inside an inline review thread (pull_request_review_comment.created). */
  async replyInReviewThread(target: RepoTarget, pr: PullRequestInfo, comment: ReviewThreadComment): Promise<void> {
    const { app, assembler, store, identity } = this.deps;
    const logger = this.deps.logger.child({ repo: target.fullName, pr: pr.number, comment: comment.id });
    const octokit = await app.getInstallationOctokit(target.installationId);
    const { owner, repo } = target;
    const rootId = comment.in_reply_to_id ?? comment.id;
    const all = await octokit.paginate(octokit.rest.pulls.listReviewComments, { owner, repo, pull_number: pr.number, per_page: 100 });
    const history = all
      .filter((c) => c.id < comment.id && (c.id === rootId || c.in_reply_to_id === rootId))
      .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const feedback = this.feedback(comment.body);
    const root = history.find(c => c.id === rootId);
    if (feedback && comment.user && root?.user?.login === identity.login) {
      const username = comment.user.login;
      const reply = (body: string) => octokit.rest.pulls.createReplyForReviewComment({
        owner, repo, pull_number: pr.number, comment_id: rootId, body,
      });
      const access = await octokit.rest.repos.getCollaboratorPermissionLevel({ owner, repo, username })
        .then(r => r.data.permission).catch(() => null);
      if (!access || !['admin', 'maintain', 'write'].includes(access)) {
        await reply('I could not verify write access to this repository. No dismissal memory was changed.');
        return;
      }
      let response: string;
      try {
        if (feedback.undo) {
          response = this.deps.memory.forget(target.repoId, rootId)
            ? 'Removed this finding from dismissal memory.' : 'There was no saved dismissal for this finding.';
        } else {
          this.deps.memory.save({
            repoId: target.repoId, pr: pr.number, rootId, path: root.path,
            finding: truncate(root.body.split('\n')[0] ?? '', 300),
            reason: feedback.reason, author: username,
          });
          response = 'Okay, noted. I saved this finding as a false positive in this repository’s dismissal memory. I’ll consider it when reviewing this file again. Reply with `/undismiss` to undo.';
        }
      } catch (err) {
        logger.error({ err }, 'Could not update dismissal memory');
        response = 'I could not update dismissal memory. Please try again.';
      }
      await reply(response);
      return;
    }
    if (!this.shouldContinue(comment.body, comment.user?.login ?? '', history.at(-1), true)) return;
    await octokit.rest.reactions
      .createForPullRequestReviewComment({ owner, repo, comment_id: comment.id, content: 'eyes' })
      .catch(() => undefined);

    // Preserve the original finding even in a long exchange.
    const thread = (history.length > 20 ? [history[0]!, ...history.slice(-19)] : history)
      .map((c) => ({ author: c.user?.login ?? 'unknown', body: truncate(c.body, 4000), isBot: c.user?.login === identity.login }));


    const line = comment.line ?? comment.original_line ?? null;
    const indexReady = !!store.getRepo(target.repoId)?.indexed_sha;
    const contextBlocks: string[] = [];
    let snippet: string | undefined;
    const content = await getFileContent(octokit, owner, repo, comment.path, comment.commit_id).catch(() => null);
    if (content && line) {
      snippet = codeBlock(numberedLines(content, line - 30, line + 30), fenceLanguage(comment.path));
      const parsed = extractSymbols(comment.path, content);
      const symbol = enclosingSymbol(parsed.symbols, line);
      if (symbol && indexReady) {
        const block = assembler.callersBlock(target.repoId, { path: comment.path, symbol, content, parsed, signatureChanged: false }, new Set([comment.path]));
        if (block) contextBlocks.push(`#### ${block.title}\n${block.body}`);
      }
    }
    if (indexReady) {
      contextBlocks.push(...(await this.related(target, [`${comment.path}\n${comment.body}\n${comment.diff_hunk}`], new Set([comment.path]), logger)));
    }
    const rulebook = await assembler.loadRulebook(octokit, target, pr.base.sha);

    const prompt = buildReplyPrompt({
      pr: { number: pr.number, title: pr.title, body: truncate(pr.body ?? '', 4000), author: pr.user?.login ?? 'unknown' },
      location: { path: comment.path, line, diffHunk: truncate(comment.diff_hunk, 6000) },
      codeSnippet: snippet,
      thread,
      question: comment.body,
      rulebook: rulebook ? truncate(rulebook.content, 8000) : undefined,
      contextBlocks,
    });
    const body = await this.generate(prompt, logger);
    await octokit.rest.pulls.createReplyForReviewComment({ owner, repo, pull_number: pr.number, comment_id: rootId, body });
    logger.info('Replied in review thread');
  }

  /** Reply in the PR conversation (issue_comment.created on a pull request). */
  async replyInConversation(target: RepoTarget, prNumber: number, comment: { id: number; body: string; user: { login: string } | null }): Promise<void> {
    if (/^\s*\/?stop[.!]?\s*$/i.test(comment.body)) return;
    const { app, store, identity, assembler } = this.deps;
    const logger = this.deps.logger.child({ repo: target.fullName, pr: prNumber, comment: comment.id });
    const octokit = await app.getInstallationOctokit(target.installationId);
    const { owner, repo } = target;
    if (this.mentionsBot(comment.body) && this.feedback(comment.body)) {
      await octokit.rest.issues.createComment({ owner, repo, issue_number: prNumber,
        body: 'Please reply directly to the inline AI finding so I know which one to remember. No memory was changed.' });
      return;
    }
    const login = comment.user?.login ?? '';
    const issueComments = (await octokit.paginate(octokit.rest.issues.listComments, { owner, repo, issue_number: prNumber, per_page: 100 }))
      .filter(c => c.id < comment.id).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    if (!this.shouldContinue(comment.body, login, issueComments.at(-1))) return;
    const chat = this.chatRe.test(comment.body.trim()) || issueComments.at(-1)?.user?.login === identity.login &&
      issueComments.at(-1)?.body?.endsWith(this.chatMarker(login));
    await octokit.rest.reactions.createForIssueComment({ owner, repo, comment_id: comment.id, content: 'eyes' }).catch(() => undefined);

    const { data: pr } = await octokit.rest.pulls.get({ owner, repo, pull_number: prNumber });
    const [reviews, files] = await Promise.all([
      octokit.paginate(octokit.rest.pulls.listReviews, { owner, repo, pull_number: prNumber, per_page: 100 }),
      octokit.paginate(octokit.rest.pulls.listFiles, { owner, repo, pull_number: prNumber, per_page: 100 }),
    ]);

    const thread: Array<{ author: string; body: string; isBot: boolean; at: string }> = [];
    const lastBotReview = [...reviews].reverse().find((r) => r.user?.login === identity.login && r.body);
    if (lastBotReview) thread.push({ author: identity.login, body: truncate(lastBotReview.body, 6000), isBot: true, at: lastBotReview.submitted_at ?? '' });
    for (const c of issueComments.slice(-15)) {
      thread.push({ author: c.user?.login ?? 'unknown', body: truncate(c.body ?? '', 3000), isBot: c.user?.login === identity.login, at: c.created_at });
    }
    thread.sort((a, b) => a.at.localeCompare(b.at));

    let diffBudget = 30_000;
    const diffParts: string[] = [];
    for (const f of files.map(toFileDiff)) {
      const rendered = renderFileDiff(f, 400).text;
      const cost = estimateTokens(rendered);
      if (cost > diffBudget) {
        diffParts.push(`### ${f.path} (${f.status}, +${f.additions} -${f.deletions}) — omitted for length`);
        continue;
      }
      diffBudget -= cost;
      diffParts.push(rendered);
    }

    const contextBlocks = store.getRepo(target.repoId)?.indexed_sha
      ? await this.related(target, [comment.body], new Set(files.map((f) => f.filename)), logger)
      : [];
    const rulebook = await assembler.loadRulebook(octokit, target, pr.base.sha);

    const prompt = buildReplyPrompt({
      pr: { number: prNumber, title: pr.title, body: truncate(pr.body ?? '', 4000), author: pr.user?.login ?? 'unknown' },
      diffOverview: diffParts.join('\n\n'),
      thread: thread.map(({ at: _at, ...m }) => m),
      question: comment.body,
      rulebook: rulebook ? truncate(rulebook.content, 8000) : undefined,
      contextBlocks,
    });
    const answer = await this.generate(prompt, logger);
    const body = chat ? answer + '\n\n_Reply here to continue, or type /stop to end chat._\n' + this.chatMarker(login) : answer;
    await octokit.rest.issues.createComment({ owner, repo, issue_number: prNumber, body: `> ${truncate(comment.body.split('\n')[0] ?? '', 200)}\n\n${body}` });
    logger.info('Replied in PR conversation');
  }

  async postHelp(target: RepoTarget, prNumber: number): Promise<void> {
    const octokit = await this.deps.app.getInstallationOctokit(target.installationId);
    const h = this.deps.identity.handle;
    const body = [
      '**AI reviewer — commands**',
      '- @' + h + ' chat <question> starts a conversation. Type /stop to end it.',
      '- Reply to my inline finding with `false positive: reason` to remember it, or `/undismiss` to forget it (write access required).',
      '',
      `- \`@${h} review\`: run a full review of the current head commit`,
      `- \`@${h} index\`: re-index the repository's default branch`,
      `- \`@${h} <question>\`: ask about this PR, here or in any inline review thread`,
      '',
      `Reviews run automatically when a PR is opened or updated. Add the \`${this.deps.config.SKIP_LABEL}\` label to opt a PR out.`,
    ].join('\n');
    await octokit.rest.issues.createComment({ owner: target.owner, repo: target.repo, issue_number: prNumber, body });
  }

  /** Best-effort acknowledgement reaction; never throws. */
  async react(target: RepoTarget, commentId: number, content: '+1' | 'eyes' | 'rocket'): Promise<void> {
    try {
      const octokit: InstallationOctokit = await this.deps.app.getInstallationOctokit(target.installationId);
      await octokit.rest.reactions.createForIssueComment({ owner: target.owner, repo: target.repo, comment_id: commentId, content });
    } catch (err) {
      this.deps.logger.debug({ err: errorMessage(err) }, 'Could not add reaction');
    }
  }

  private async related(target: RepoTarget, queries: string[], exclude: Set<string>, logger: Logger): Promise<string[]> {
    try {
      const hits: SearchHit[] = await this.deps.assembler.relatedCode(target.repoId, queries.map((q) => truncate(q, 2000)), exclude, 4);
      return hits.map((h) => {
        const where = h.kind === 'symbol' ? `${h.path}:${h.startLine}-${h.endLine} (\`${h.symbolName}\`)` : `${h.path} (summary)`;
        const text = h.kind === 'symbol' ? codeBlock(h.text.split('\n').slice(1).join('\n'), fenceLanguage(h.path)) : h.text;
        return `#### Related: ${where}\n${text}`;
      });
    } catch (err) {
      logger.debug({ err: errorMessage(err) }, 'Related-code lookup failed for reply');
      return [];
    }
  }

  private async generate(prompt: string, logger: Logger): Promise<string> {
    const { gemini, config, identity } = this.deps;
    try {
      const { text } = await gemini.generateText({
        role: 'review',
        systemInstruction: REPLY_SYSTEM_PROMPT,
        prompt,
        maxOutputTokens: 4096,
        temperature: 0.3,
        thinkingLevel: config.REVIEW_THINKING_LEVEL,
      });
      // Never @mention ourselves (avoids reply loops) and keep within GitHub's comment size limit.
      const selfMention = new RegExp(`@${escapeRegExp(identity.handle)}\\b`, 'gi');
      return truncate(text.replace(selfMention, `\`@${identity.handle}\``), 60_000);
    } catch (err) {
      if (err instanceof QuotaExhaustedError) {
        logger.warn('Reply skipped: review model quota exhausted');
        return QUOTA_REPLY;
      }
      throw err;
    }
  }
}
