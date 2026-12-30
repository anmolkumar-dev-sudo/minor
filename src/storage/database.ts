import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import * as sqliteVec from 'sqlite-vec';
import type { Logger } from '../logger.js';
import type { UsageStore } from '../llm/rateLimiter.js';

export type DB = Database.Database;

export interface OpenedDatabase {
  db: DB;
  /** True when the sqlite-vec extension loaded; otherwise vector search falls back to brute force in JS. */
  vecEnabled: boolean;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS repos (
  id              INTEGER PRIMARY KEY,          -- GitHub repository id
  full_name       TEXT NOT NULL,
  installation_id INTEGER NOT NULL,
  default_branch  TEXT,
  indexed_sha     TEXT,
  index_status    TEXT NOT NULL DEFAULT 'pending', -- pending | indexing | ready | error
  index_error     TEXT,
  indexed_at      TEXT,
  stats           TEXT,
  updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_repos_full_name ON repos(full_name);

CREATE TABLE IF NOT EXISTS files (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id        INTEGER NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  path           TEXT NOT NULL,
  blob_sha       TEXT NOT NULL,
  language       TEXT NOT NULL,
  size           INTEGER NOT NULL,
  content        TEXT NOT NULL,
  summary        TEXT NOT NULL DEFAULT '',
  summary_source TEXT NOT NULL DEFAULT 'heuristic', -- llm | heuristic
  imports        TEXT NOT NULL DEFAULT '[]',        -- raw import specifiers (JSON)
  exports        TEXT NOT NULL DEFAULT '[]',        -- exported names (JSON)
  UNIQUE (repo_id, path)
);

CREATE TABLE IF NOT EXISTS symbols (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  file_id        INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  repo_id        INTEGER NOT NULL,
  name           TEXT NOT NULL,
  qualified_name TEXT NOT NULL,
  kind           TEXT NOT NULL,
  start_line     INTEGER NOT NULL,
  end_line       INTEGER NOT NULL,
  signature      TEXT NOT NULL,
  exported       INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_symbols_repo_name ON symbols(repo_id, name);
CREATE INDEX IF NOT EXISTS idx_symbols_file ON symbols(file_id);

CREATE TABLE IF NOT EXISTS calls (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  repo_id INTEGER NOT NULL,
  caller  TEXT,            -- qualified name of the enclosing symbol (NULL = module scope)
  callee  TEXT NOT NULL,   -- bare callee name
  line    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_calls_repo_callee ON calls(repo_id, callee);
CREATE INDEX IF NOT EXISTS idx_calls_file ON calls(file_id);

CREATE TABLE IF NOT EXISTS file_imports (
  file_id     INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  repo_id     INTEGER NOT NULL,
  target_path TEXT NOT NULL,
  PRIMARY KEY (file_id, target_path)
);
CREATE INDEX IF NOT EXISTS idx_file_imports_target ON file_imports(repo_id, target_path);

CREATE TABLE IF NOT EXISTS chunks (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  file_id     INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  repo_id     INTEGER NOT NULL,
  kind        TEXT NOT NULL,     -- file | symbol
  symbol_name TEXT,
  start_line  INTEGER,
  end_line    INTEGER,
  text        TEXT NOT NULL,
  embedding   BLOB               -- L2-normalised float32; NULL until embedded
);
CREATE INDEX IF NOT EXISTS idx_chunks_file ON chunks(file_id);
CREATE INDEX IF NOT EXISTS idx_chunks_pending ON chunks(repo_id) WHERE embedding IS NULL;

CREATE TABLE IF NOT EXISTS dismissed_findings (
  repo_id INTEGER NOT NULL,
  pr INTEGER NOT NULL,
  root_id INTEGER NOT NULL,
  path TEXT NOT NULL,
  finding TEXT NOT NULL,
  reason TEXT NOT NULL,
  author TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (repo_id, root_id)
);

CREATE TABLE IF NOT EXISTS pr_reviews (
  repo_id           INTEGER NOT NULL,
  pr_number         INTEGER NOT NULL,
  last_reviewed_sha TEXT NOT NULL,
  review_id         INTEGER,
  updated_at        TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (repo_id, pr_number)
);

CREATE TABLE IF NOT EXISTS llm_usage (
  model    TEXT NOT NULL,
  day      TEXT NOT NULL,       -- YYYY-MM-DD in America/Los_Angeles (quota reset boundary)
  requests INTEGER NOT NULL DEFAULT 0,
  tokens   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (model, day)
);
`;

export interface OpenDatabaseOptions {
  path: string;
  embeddingModel: string;
  embeddingDim: number;
  logger: Logger;
}

export function openDatabase(opts: OpenDatabaseOptions): OpenedDatabase {
  if (opts.path !== ':memory:') mkdirSync(dirname(opts.path), { recursive: true });
  const db = new Database(opts.path);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.exec(SCHEMA);

  let vecEnabled = false;
  try {
    sqliteVec.load(db);
    vecEnabled = true;
  } catch (err) {
    opts.logger.warn({ err }, 'sqlite-vec failed to load; falling back to brute-force vector search');
  }

  const getMeta = db.prepare<[string], { value: string }>('SELECT value FROM meta WHERE key = ?');
  const setMeta = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  const prevModel = getMeta.get('embedding_model')?.value;
  const prevDim = getMeta.get('embedding_dim')?.value;
  const changed = (prevModel !== undefined && prevModel !== opts.embeddingModel) || (prevDim !== undefined && Number(prevDim) !== opts.embeddingDim);

  db.transaction(() => {
    if (changed) {
      opts.logger.warn(
        { from: `${prevModel}@${prevDim}`, to: `${opts.embeddingModel}@${opts.embeddingDim}` },
        'Embedding model or dimension changed; stored vectors invalidated and will be re-embedded on next index run',
      );
      db.exec('UPDATE chunks SET embedding = NULL');
      if (vecEnabled) db.exec('DROP TABLE IF EXISTS vec_chunks');
    }
    setMeta.run('embedding_model', opts.embeddingModel);
    setMeta.run('embedding_dim', String(opts.embeddingDim));
  })();

  if (vecEnabled) {
    db.exec(
      `CREATE VIRTUAL TABLE IF NOT EXISTS vec_chunks USING vec0(
         chunk_id INTEGER PRIMARY KEY,
         repo_id INTEGER PARTITION KEY,
         embedding FLOAT[${opts.embeddingDim}] distance_metric=cosine
       )`,
    );
    syncVectorIndex(db, opts.logger);
  }
  return { db, vecEnabled };
}

/** Rebuilds vec_chunks from chunks.embedding if they drifted (e.g. DB previously used without sqlite-vec). */
function syncVectorIndex(db: DB, logger: Logger): void {
  const vecCount = (db.prepare('SELECT count(*) AS c FROM vec_chunks').get() as { c: number }).c;
  const embCount = (db.prepare('SELECT count(*) AS c FROM chunks WHERE embedding IS NOT NULL').get() as { c: number }).c;
  if (vecCount === embCount) return;
  logger.warn({ vecCount, embCount }, 'Vector index out of sync with stored embeddings; rebuilding');
  const insert = db.prepare('INSERT INTO vec_chunks (chunk_id, repo_id, embedding) VALUES (?, ?, ?)');
  db.transaction(() => {
    db.exec('DELETE FROM vec_chunks');
    for (const row of db.prepare('SELECT id, repo_id, embedding FROM chunks WHERE embedding IS NOT NULL').iterate() as Iterable<{
      id: number;
      repo_id: number;
      embedding: Buffer;
    }>) {
      insert.run(BigInt(row.id), BigInt(row.repo_id), row.embedding);
    }
  })();
}

/** Persists per-model daily request counts so RPD caps survive restarts. */
export class SqliteUsageStore implements UsageStore {
  private readonly getStmt;
  private readonly incStmt;

  constructor(db: DB) {
    this.getStmt = db.prepare<[string, string], { requests: number; tokens: number }>(
      'SELECT requests, tokens FROM llm_usage WHERE model = ? AND day = ?',
    );
    this.incStmt = db.prepare(
      `INSERT INTO llm_usage (model, day, requests, tokens) VALUES (?, ?, 1, ?)
       ON CONFLICT(model, day) DO UPDATE SET requests = requests + 1, tokens = tokens + excluded.tokens`,
    );
  }

  get(model: string, day: string): { requests: number; tokens: number } {
    return this.getStmt.get(model, day) ?? { requests: 0, tokens: 0 };
  }

  increment(model: string, day: string, tokens: number): void {
    this.incStmt.run(model, day, tokens);
  }
}
