import { expect, it, vi } from 'vitest';
import { ReplyHandler } from '../src/reviewer/replyHandler.js';
import { silentLogger } from './helpers.js';
import { openDatabase } from '../src/storage/database.js';
import { DismissalMemory } from '../src/reviewer/dismissalMemory.js';
import { TEST_DIM } from './helpers.js';

const user = { login: 'dev' };
const bot = { login: 'reviewer[bot]' };
const target = { owner: 'o', repo: 'r', repoId: 1, installationId: 2, fullName: 'o/r' };
const history: { user: typeof user; body: string; id: number }[] = [];
const prompts: string[] = [];
const client = {
  paginate: async (method: string) => method === 'comments' ? history.map(c => ({ ...c, created_at: String(c.id) })) : [],
  rest: {
    reactions: { createForIssueComment: vi.fn(async () => {}) },
    issues: { listComments: 'comments', createComment: async ({body}: {body: string}) => history.push({ id: history.length + 1, user: bot, body }) },
    pulls: { get: async () => ({ data: { number: 1, base: { sha: 'a' } } }) },
  },
};
const handler = new ReplyHandler({
  app: { getInstallationOctokit: async () => client }, config: {}, logger: silentLogger,
  identity: { login: bot.login, handle: 'reviewer' },
  assembler: { loadRulebook: async () => null }, store: { getRepo: () => null },
  gemini: { generateText: async ({ prompt }: { prompt: string }) => { prompts.push(prompt); return { text: 'Consider zero.' }; } },
} as never);

it('keeps the same developer in chat until stop, without replying to other people', async () => {
  async function send(body: string, author = user) {
    const c = { body, id: history.length + 1, user: author };
    history.push(c);
    await handler.replyInConversation(target, 1, c);
  }
  await send('@reviewer chat Why?');
  await send('What about missing values?');
  expect(prompts[1]).toContain('Consider zero.');
  expect(prompts[1]).toContain('What about missing values?');
  await send('/stop');
  await send('Unrelated');
  expect(prompts).toHaveLength(2);
  await send('@reviewer chat Another question');
  await send('Unrelated', { login: 'other' });
  expect(prompts).toHaveLength(3);
});

it('requires a bot turn or explicit mention for inline replies', () => {
  expect(handler.shouldContinue('Why?', 'dev', { user: bot }, true)).toBe(true);
  expect(handler.shouldContinue('Why?', 'dev', { user }, true)).toBe(false);
  expect(handler.shouldContinue('@else thoughts?', 'dev', { user: bot }, true)).toBe(false);
  expect(handler.shouldContinue('@reviewer explain', 'dev', { user }, true)).toBe(true);
  expect(handler.isOwnComment({ login: 'another', type: 'Bot' })).toBe(true);
});


it('saves only authorized inline dismissals, scopes feedback and supports undo', async () => {
  const { db } = openDatabase({ path: ':memory:', embeddingDim: TEST_DIM, embeddingModel: 'm', logger: silentLogger });
  const memory = new DismissalMemory(db);
  const replies: string[] = [];
  let permission = 'read';
  const root = { id: 10, path: 'rain.py', user: bot, body: 'Unexpected zero' };
  const api = {
    paginate: async () => [root],
    rest: {
      pulls: { listReviewComments: 'threads', createReplyForReviewComment: async ({ body }: { body: string }) => replies.push(body) },
      repos: { getCollaboratorPermissionLevel: async () => ({data: {permission}}) },
    },
  };
  const chat = new ReplyHandler({ app: {getInstallationOctokit: async () => api}, memory, logger: silentLogger,
    identity: {login: bot.login, handle: 'reviewer'} } as never);
  const send = (body: string) => chat.replyInReviewThread(target, { number: 7, title: '', body: '', user, base: {sha: 'abc'} },
    { id: 11, body, user, path: root.path, in_reply_to_id: 10, commit_id: 'abc', diff_hunk: '' });
  try {
    await send('this is a false positive');
    expect(replies.pop()).toContain('No dismissal memory was changed');
    expect(memory.context(1, [root.path])).toHaveLength(0);
    permission = 'write';
    await send('this is flase positive');
    expect(replies.pop()).toContain('I saved');
    await send('@reviewer false positive: dry days are excluded');
    const stored = new DismissalMemory(db);
    expect(stored.context(1, [root.path])).toHaveLength(1);
    expect(stored.context(1, [root.path])[0]?.body).toContain('dry days are excluded');
    expect(stored.context(2, [root.path])).toHaveLength(0);
    expect(stored.context(1, ['other.py'])).toHaveLength(0);
    await send('/undismiss');
    expect(stored.context(1, [root.path])).toHaveLength(0);
    db.close();
    await send('/dismiss');
    expect(replies.pop()).toContain('could not update');
  } finally {
    if (db.open) db.close();
  }
});
