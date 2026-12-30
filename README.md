# AI PR Reviewer (self-hosted, Gemini free tier)

A self-hosted GitHub App that reviews pull requests like a senior staff engineer. It looks for bugs, security holes, race conditions and cross-file breaking changes, and stays quiet about formatting.

It keeps a **local code index** of each repository: symbols, call graph, import graph and vector embeddings, stored in SQLite with sqlite-vec. Every review is grounded in how the changed code is used elsewhere in the repo. Everything runs on one Node.js process with **no paid infrastructure**.

- **Single-pass reviews:** a PR review costs **2 Gemini calls**: one batched embedding call for retrieval and one structured-output generation call.
- **Incremental:** on new pushes, only the commits since the last review are reviewed. Re-indexing on `push` to the default branch only re-embeds files whose git blob changed.
- **Native GitHub UX:** you get one combined review with a summary, a risk score and line-anchored comments with one-click ```` ```suggestion ```` blocks. You can @mention the bot in any thread to ask follow-ups.

---

## Contents

1. [How it works](#how-it-works)
2. [Setup](#setup-step-by-step)
   1. [Get a free Gemini API key](#1-get-a-free-gemini-api-key)
   2. [Create a smee.io channel](#2-create-a-smeeio-channel-for-local-testing)
   3. [Create the GitHub App](#3-create-the-github-app)
   4. [Install the app on a repository](#4-install-the-app-on-a-repository)
   5. [Configure and run](#5-configure-and-run)
   6. [Try it](#6-try-it)
3. [Commands and repository customisation](#commands-and-repository-customisation)
4. [Configuration reference](#configuration-reference)
5. [Free-tier tuning](#free-tier-tuning)
6. [Production deployment](#production-deployment)
7. [Security model](#security-model)
8. [Troubleshooting](#troubleshooting)
9. [Project layout](#project-layout)
10. [Development](#development)

---

## How it works

```
GitHub ──webhook──▶ Express (signature check, 202 in <10ms) ──▶ in-process job queue
                                                                 (per-PR / per-repo serialised,
                                                                  bursts of pushes coalesced)
  installation.created ─┐
  push → default branch ├─▶ INDEXER
  POST /index ──────────┘     Git Trees API (1 call) → diff blob SHAs vs. stored → fetch only changed
                              files (blobs, or 1 tarball when many) → .gitignore / .codereviewignore /
                              lockfile / binary filtering → symbol extraction (TypeScript compiler AST
                              for TS/JS; regex + block matching for Py, Go, Java, Kotlin, Rust, Ruby,
                              PHP, C#, C/C++, Swift, Scala) → batch summaries (flash-lite, ~20
                              files/call) → embeddings (≤100 chunks/call) → SQLite + sqlite-vec

  pull_request.opened / reopened / ready_for_review / synchronize
                        └──▶ REVIEWER
                              1. diff: full PR, or compare(last_reviewed_sha...head) on synchronize
                              2. context:  • rulebook (.codereview.md / .cursorrules from BASE branch)
                                           • changed symbols → callers (call graph + import graph)
                                           • signature changes vs. indexed default branch
                                           • removed/renamed exports still imported elsewhere
                                           • definitions the changed code calls
                                           • top-K similar code (1 batched embedding call)
                              3. ONE gemini call with responseSchema → {summary, risk, inline_comments}
                              4. drop confidence < 0.75, validate every anchor against the PR diff,
                                 dedupe against earlier bot comments, rank & cap
                              5. ONE octokit.pulls.createReview (summary + all inline comments)

  pull_request_review_comment.created (@bot) ─▶ threaded reply (thread + code + call graph + RAG)
  issue_comment.created (@bot …)             ─▶ command (review / index / help) or answer
```

**Rate-limit resilience.** Each model has its own limiter:
- **RPM** is a token bucket with capacity 1, so requests are evenly spaced instead of bursting.
- **TPM** is a token bucket sized to your tokens-per-minute quota.
- **RPD** is a daily counter persisted in SQLite. It resets at midnight Pacific time, like Google's quotas.

Error handling:
- **Per-minute HTTP 429:** the client honours Google's `retryDelay` and uses exponential backoff with jitter. It also pauses the other callers queued on that model.
- **Per-day 429:** fails fast. Indexing then degrades gracefully: heuristic summaries are used, and pending embeddings resume on the next run. A review that hits the daily quota posts a one-time notice on the PR.
- **Malformed review JSON:** one retry with a compact-output instruction.
- **GitHub 422 on inline anchors:** the review is reposted with the comments folded into the body, so it is never lost.

---

## Setup (step by step)

**Prerequisites:** Node.js ≥ 20.11 (22 or 24 recommended), npm, and a GitHub account or organisation where you can create Apps.

```bash
git clone <this repo> ai-pr-reviewer && cd ai-pr-reviewer
npm install
cp .env.example .env
```

### 1. Get a free Gemini API key

1. Open **[Google AI Studio → API keys](https://aistudio.google.com/apikey)** and sign in with a Google account.
2. Click **Create API key**, and pick or create a Google Cloud project. No billing account is needed for the free tier.
3. Put the key in `.env` as `GEMINI_API_KEY=...`.
4. Open the **Rate limits** page in AI Studio. Note the RPM, TPM and RPD for the three models you'll use, and copy them into the `*_RPM`, `*_TPM` and `*_RPD` variables (see [Free-tier tuning](#free-tier-tuning)).
5. Check that the model ids in `.env` (`REVIEW_MODEL`, `INDEX_MODEL`, `EMBEDDING_MODEL`) appear in AI Studio's model list. The server checks them at startup and logs a clear error for any id that doesn't resolve.

> On the free tier, Google may use prompts and responses to improve its products. If your code is confidential, use a paid-tier key; the code is identical.

### 2. Create a smee.io channel (for local testing)

GitHub needs a public URL to deliver webhooks to. [smee.io](https://smee.io) relays them to your laptop.

1. Go to **https://smee.io** and click **Start a new channel**. Copy the URL, e.g. `https://smee.io/AbC123xyz`.
2. Keep it for step 3 (the GitHub App's webhook URL) and step 5 (the local relay).

### 3. Create the GitHub App

1. Go to **GitHub → Settings → Developer settings → GitHub Apps → New GitHub App**. For an organisation, use **Org settings → Developer settings → GitHub Apps**.
2. Fill in:
   - **GitHub App name:** e.g. `acme-ai-reviewer`. The name's slug becomes the mention handle (`@acme-ai-reviewer`).
   - **Homepage URL:** anything, e.g. your repo URL.
   - **Webhook → Active:** ✅
   - **Webhook URL:** your smee URL from step 2. In production, use `https://your-host/api/github/webhooks`.
   - **Webhook secret:** a random string, e.g. `openssl rand -hex 32`. Put the same value in `.env` as `GITHUB_WEBHOOK_SECRET`.
3. **Repository permissions:**

   | Permission | Access | Why |
   |---|---|---|
   | Contents | Read-only | read files, trees, blobs, tarballs, compare commits |
   | Pull requests | Read & write | read diffs, post reviews and thread replies |
   | Issues | Read & write | reply in the PR conversation, add 👀/🚀 reactions |
   | Metadata | Read-only | mandatory |

4. **Subscribe to events:** ✅ Pull request, ✅ Pull request review comment, ✅ Issue comment, ✅ Push. Installation events are always delivered.
5. **Where can this GitHub App be installed?** "Only on this account" is fine.
6. Click **Create GitHub App**. On the app page:
   - Copy the **App ID** into `.env` as `GITHUB_APP_ID`.
   - Scroll to **Private keys → Generate a private key**. A `.pem` file downloads. Move it into the project folder (it's git-ignored) and set `GITHUB_PRIVATE_KEY_PATH=./<file>.pem`. Alternatively, paste it inline as `GITHUB_PRIVATE_KEY` with `\n` escapes.
   - Under **General → Webhook**, set the content type to `application/json` (form-encoded also works).

### 4. Install the app on a repository

On the app page, click **Install App**, choose your account and select one or more repositories. With `INDEX_ON_INSTALL=true` (the default), each selected repository is indexed as soon as the server receives the `installation` event. If the server wasn't running yet, the first PR triggers indexing, or you can call `POST /index`.

### 5. Configure and run

Your `.env` needs at minimum:

```dotenv
GITHUB_APP_ID=123456
GITHUB_PRIVATE_KEY_PATH=./acme-ai-reviewer.2026-12-07.private-key.pem
GITHUB_WEBHOOK_SECRET=<the secret from step 3>
GEMINI_API_KEY=<the key from step 1>
ADMIN_API_TOKEN=<optional: long random string to enable POST /index>
```

Start the server and the webhook relay in two terminals:

```bash
# terminal 1 — the reviewer (auto-restarts on code changes)
npm run dev

# terminal 2 — relay GitHub → smee → localhost
npx smee-client --url https://smee.io/AbC123xyz --target http://localhost:3000/api/github/webhooks
```

On startup you should see `GitHub App authenticated`, one `Gemini model available` line per model, and `AI PR reviewer listening`.

### 6. Try it

- **Index on demand** (requires `ADMIN_API_TOKEN`):
  ```bash
  curl -X POST localhost:3000/index -H "Authorization: Bearer $ADMIN_API_TOKEN" \
       -H 'content-type: application/json' -d '{"owner":"acme","repo":"api"}'
  curl localhost:3000/index/acme/api -H "Authorization: Bearer $ADMIN_API_TOKEN"   # status, chunks, pending
  ```
- **Open a pull request** in the installed repo. Within about a minute a review appears, with a summary, a risk score, a walkthrough table and inline comments. Push another commit and you get an *(incremental)* review covering only the new commits.
- **Ask a follow-up:** reply to any inline comment with `@acme-ai-reviewer why is this a race?`.
- **Health:** `curl localhost:3000/healthz` shows queue depth, the vector backend, the configured models and the remaining local daily quota.

---

## Commands and repository customisation

Reply directly to an inline bot finding with `this is a false positive` or `false positive: explain why`. The reviewer checks repository write access and saves the finding title, path, author, PR and thread identifiers, and optional reason in local SQLite. Reply with `/undismiss` in that thread to remove it. This leaves the GitHub discussion intact.

Later reviews can use up to ten recent dismissals for matching file paths in the same repository, subject to prompt space. Feedback is advisory. A concrete risk can still be reported. Keep the data directory persistent across restarts and avoid putting secrets in reasons.

For general chat, use `@bot chat <question>` and reply after each bot answer. An intervening human comment or `/stop` ends the exchange. In inline threads, reply directly after the bot or mention it again.

| In a PR comment | Effect |
|---|---|
| `@bot review` | Force a **full** review of the current head, even for drafts, labelled PRs or an already-reviewed head |
| `@bot index` | Re-index the default branch (incremental) |
| `@bot help` | List the commands |
| `@bot <question>` | Answer using the PR diff, the conversation and related repository code |
| `@bot …` in an inline review thread | Threaded reply using the thread, the surrounding code, callers of the enclosing function and related code |

Only `OWNER`, `MEMBER`, `COLLABORATOR` and `CONTRIBUTOR` authors (or the PR author) can trigger LLM work. This stops drive-by comments on public repos from burning your quota.

| File (repo root) | Purpose |
|---|---|
| `.codereview.md` | Project review rules: "money is integer cents", "all handlers must check `req.user.orgId`", and so on. They're injected into every review as requirements, and violations are at least WARNING. Also read from `.github/codereview.md`. |
| `.cursorrules` | Also used as review rules if present (combined with `.codereview.md`). |
| `.codereviewignore` | gitignore-syntax paths to exclude from indexing **and** review (e.g. `fixtures/**`, `*.sql`). |
| label `skip-ai-review` | Opts a PR out of automatic reviews. Configurable with `SKIP_LABEL`. |

Rule files are always read from the **PR's base branch**, so a PR cannot weaken the rules it is reviewed against.

---

## Configuration reference

All settings are environment variables. `.env` is loaded automatically, and every variable is documented in `.env.example`.

| Variable | Default | Notes |
|---|---|---|
| `GITHUB_APP_ID` | **required** | |
| `GITHUB_PRIVATE_KEY_PATH` / `GITHUB_PRIVATE_KEY` | **one required** | PEM path, or inline PEM (`\n`-escaped or base64) |
| `GITHUB_WEBHOOK_SECRET` | **required** | |
| `GEMINI_API_KEY` | **required** | |
| `REVIEW_MODEL` | `gemini-3.8-flash` | One call per review and per @mention reply |
| `INDEX_MODEL` | `gemini-3.5-flash-lite` | Batch file summaries |
| `EMBEDDING_MODEL` / `EMBEDDING_DIM` | `gemini-embedding-001` / `768` | Changing either invalidates stored vectors; they're re-embedded on the next index run |
| `REVIEW_THINKING_LEVEL` | unset | `MINIMAL`/`LOW`/`MEDIUM`/`HIGH`; set only if the model supports `thinkingLevel` |
| `MIN_CONFIDENCE` | `0.75` | Findings below this are discarded |
| `MAX_INLINE_COMMENTS` | `20` | Extra valid findings go into the summary as "Additional findings" |
| `MAX_PROMPT_TOKENS` | `120000` | Total review prompt budget: the diff gets up to ~60%, retrieved context fills the rest by priority |
| `MAX_REVIEW_FILES` | `60` | Code files first; the rest are listed as not reviewed |
| `REVIEW_DRAFTS` | `false` | |
| `INDEX_ON_INSTALL` | `true` | `false` = index lazily when the first PR arrives |
| `INDEX_LLM_SUMMARIES` | `true` | `false` = heuristic summaries (zero generate calls during indexing) |
| `MAX_LLM_SUMMARIES_PER_RUN` | `400` | Caps flash-lite usage per index run; leftover heuristic summaries are upgraded on later runs |
| `EMBED_SYMBOL_CHUNKS` | `true` | One vector per function/method plus one per file. `false` = one per file |
| `MAX_INDEX_FILES` / `MAX_FILE_BYTES` | `5000` / `256KiB` | |
| `TARBALL_THRESHOLD` | `50` | More changed files than this → one tarball download instead of per-file blob calls |
| `INDEX_WAIT_TIMEOUT_MS` | `600000` | A PR arriving before the first index waits this long, then reviews with diff-only context |
| `JOB_CONCURRENCY` | `2` | Global concurrent jobs. Jobs for the same PR or repo never overlap |
| `ADMIN_API_TOKEN` | unset | Enables `POST /index` and `GET /index/:owner/:repo` |
| `DATA_DIR` | `./data` | SQLite database (`reviewer.db`) and temporary tarball extractions |

---

## Free-tier tuning

The limiter defaults (`REVIEW_RPM=5`, `REVIEW_RPD=100`, `INDEX_RPM=15`, `EMBEDDING_RPM=100`, …) are conservative placeholders. **Set them to the values on your AI Studio rate-limit page**, because Google changes free-tier quotas over time. If a limit is set too high, the server-side 429 handling still keeps things correct; it just retries more.

What each operation costs:

| Operation | Gemini calls |
|---|---|
| PR review (full or incremental) | 1 embedding + 1 generation (plus 1 generation retry only if the JSON was truncated) |
| @mention reply | 1 embedding + 1 generation |
| Initial index of N files | ⌈N / 20⌉ flash-lite calls + ⌈chunks / 100⌉ embedding calls |
| Re-index after a push changing k files | ⌈k / 20⌉ + ⌈changed chunks / 100⌉ |

To stretch a small daily quota:
- Set `INDEX_LLM_SUMMARIES=false` (indexing then uses only embedding calls).
- Set `EMBED_SYMBOL_CHUNKS=false` (roughly 5–10× fewer embedded chunks).
- Lower `MAX_INDEX_FILES`, or add noise to `.codereviewignore`.
- Raise `MIN_CONFIDENCE` for fewer, higher-signal comments.

> **Model ids.** The defaults `gemini-3.8-flash` and `gemini-3.5-flash-lite` are the models this project was specified for. If your key doesn't list them, set `REVIEW_MODEL` and `INDEX_MODEL` to the current Flash and Flash-Lite ids shown in AI Studio. **`text-embedding-004` is no longer available:** Google shut it down on 14 January 2026. That's why the default embedding model is `gemini-embedding-001` (truncated to 768 dimensions and L2-normalised).

---

## Production deployment

```bash
npm ci && npm run build && NODE_ENV=production node dist/index.js
# or
docker build -t ai-pr-reviewer .
docker run -d --name ai-pr-reviewer -p 3000:3000 --env-file .env \
  -v ai-pr-reviewer-data:/data -v $PWD/app.pem:/run/secrets/app.pem:ro \
  -e GITHUB_PRIVATE_KEY_PATH=/run/secrets/app.pem ai-pr-reviewer
```

- Point the GitHub App's webhook URL at `https://<your-host>/api/github/webhooks`, behind TLS (Caddy, nginx, a cloud load balancer, or Cloudflare Tunnel).
- **Persist `DATA_DIR`.** It holds the index, the last-reviewed SHA for each PR and the daily quota counters. If it's lost, the bot recovers the last-reviewed SHA from a hidden marker in its own review bodies, and repositories are re-indexed on the next push or PR.
- **Run a single instance.** The job queue and SQLite are process-local. Webhooks are acknowledged immediately, and jobs are drained for up to 30 s on `SIGTERM`. Deliveries that arrive while the process is down can be redelivered from the GitHub App's **Advanced → Recent deliveries** page.
- Logs are JSON (pino) when stdout isn't a TTY.

---

## Security model

- **Webhook authenticity:** every delivery's `X-Hub-Signature-256` HMAC is verified over the raw body before parsing. Invalid deliveries get `401`.
- **Prompt injection:** the system prompt tells the model to treat PR text, code and comments as untrusted data. Rule files come from the base branch. Model output can only become review comments: it never triggers actions. Suggestions are only shown and are applied by a human click.
- **Quota abuse:** only trusted author associations can trigger LLM work through mentions or commands.
- **Secrets:** `.env*`, `.npmrc`, `.pypirc`, `.netrc`, `*.pem`, `*.key` and SSH keys are never indexed or sent to the model, along with lockfiles, binaries, vendored and generated code. Add more patterns in `.codereviewignore`.
- **Admin API:** disabled unless `ADMIN_API_TOKEN` is set. The token is compared in constant time.
- **Least privilege:** the app needs no admin, workflow or checks permissions, and only reads repository contents.

---

## Troubleshooting

| Symptom | Fix |
|---|---|
| `Invalid configuration` at startup | The message lists each missing or invalid variable. |
| `Could not resolve GitHub App slug` | Wrong `GITHUB_APP_ID`, or the private key doesn't belong to that app. |
| `Gemini model "…" could not be resolved` | The model id isn't available for your key. Copy a current id from AI Studio. |
| Webhooks show `401 invalid signature` | `GITHUB_WEBHOOK_SECRET` doesn't match the app's secret. With smee, make sure the relay targets the exact `WEBHOOK_PATH`. |
| No review on a PR | Check the server logs: drafts, the `skip-ai-review` label and lockfile-only diffs are skipped by design. Comment `@bot review` to force one. |
| `Daily quota exhausted` | Free-tier RPD reached. Reviews resume after midnight Pacific; indexing resumes pending embeddings automatically. |
| Review posted with no inline comments but "Inline findings" in the body | GitHub rejected the line anchors (rare, e.g. a force-push mid-review). The findings are preserved in the body. |
| `sqlite-vec failed to load` warning | Your platform lacks a prebuilt sqlite-vec binary. Search falls back to brute force in JS; this is correct and fast enough for tens of thousands of chunks. |

---

## Project layout

```
src/
  index.ts                  Express webhook server, signature verification, event router, admin API, bootstrap
  config.ts                 zod-validated environment config
  logger.ts                 pino logger
  github/app.ts             GitHub App (octokit), bot identity, file reader
  jobs/jobQueue.ts          per-key serialised, coalescing in-process queue
  llm/gemini.ts             @google/genai wrapper: structured output, embeddings, retry/backoff, 429 classification
  llm/rateLimiter.ts        token buckets (RPM/TPM) + persisted RPD counter
  storage/database.ts       SQLite schema, sqlite-vec loading, embedding-model change detection
  indexer/
    repoWalker.ts           Git Trees/blobs/tarball fetching, .gitignore-aware filtering
    ignoreRules.ts          default ignores, binary detection, scoped .gitignore matcher
    symbolExtractor.ts      language dispatch (TS AST, regex fallback, Vue/Svelte <script>)
    extractors/typescript.ts  TypeScript compiler-API AST extractor
    extractors/generic.ts   regex + brace/indent/`end` block extractor for other languages
    importResolver.ts       import specifier → repo file resolution (TS/JS, Py, Go, Java, Kotlin, Scala, Rust, Ruby, PHP, C/C++)
    summarizer.ts           batched flash-lite summaries with heuristic fallback
    vectorStore.ts          files, symbols, calls, import edges, chunks, vector search
    indexer.ts              full/incremental indexing pipeline
  reviewer/
    diffParser.ts           unified-diff parsing, line-numbered rendering, commentable-line index
    contextAssembler.ts     rulebook, call graph, broken imports, callee defs, semantic retrieval
    promptBuilder.ts        responseSchema, output validation, token-budgeted prompt assembly
    publisher.ts            confidence filter, anchor validation, suggestion formatting, review posting
    reviewer.ts             PR review orchestration (full vs incremental, index readiness, retries)
    replyHandler.ts         @mention replies in threads and PR conversation, commands
    reviewState.ts          last reviewed SHA per PR
  prompts/
    reviewPrompt.ts         the senior-staff-engineer system prompt
    replyPrompt.ts          follow-up reply prompt
    summarizePrompt.ts      indexing summary prompt + schema
test/                       unit tests + end-to-end index→review tests with faked GitHub/Gemini
```

---

## Development

```bash
npm run dev         # tsx watch
npm test            # vitest: unit tests + end-to-end index → review → incremental review
npm run typecheck   # tsc over src + test
npm run build       # emit dist/
```

**Known limitations**
- The call graph is name-based: imports are used to disambiguate, with no type resolution. It's precise for distinctive names and conservative for common ones (`get`, `handle`, …). Dynamic dispatch and reflection aren't followed.
- Non-TS/JS languages use regex extraction rather than a full parser. To add Tree-sitter grammars, implement an extractor in `src/indexer/extractors/` and register it in `symbolExtractor.ts`.
- The index tracks the default branch only. PR-branch code is parsed on the fly for changed files during a review.
- The job queue is in-memory. A crash loses queued (not yet started) jobs; GitHub can redeliver them.
