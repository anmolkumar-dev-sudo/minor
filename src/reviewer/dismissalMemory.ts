import type { DB } from '../storage/database.js';
import type { ContextBlock } from './promptBuilder.js';

export interface Dismissal {
  repoId: number;
  pr: number;
  rootId: number;
  path: string;
  finding: string;
  reason: string;
  author: string;
}

export class DismissalMemory {
  constructor(private readonly db: DB) {}

  save(entry: Dismissal): void {
    this.db.prepare(`INSERT INTO dismissed_findings (repo_id, pr, root_id, path, finding, reason, author)
      VALUES (@repoId, @pr, @rootId, @path, @finding, @reason, @author)
      ON CONFLICT(repo_id, root_id) DO UPDATE SET reason=excluded.reason, author=excluded.author,
        updated_at=datetime('now')`).run(entry);
  }

  forget(repoId: number, rootId: number): boolean {
    return this.db.prepare('DELETE FROM dismissed_findings WHERE repo_id=? AND root_id=?').run(repoId, rootId).changes > 0;
  }

  context(repoId: number, paths: string[]): ContextBlock[] {
    if (!paths.length) return [];
    const rows = this.db.prepare(`SELECT path, finding, reason, pr FROM dismissed_findings
      WHERE repo_id=? AND path IN (SELECT value FROM json_each(?))
      ORDER BY updated_at DESC, root_id DESC LIMIT 10`).all(repoId, JSON.stringify(paths));
    return rows.map(row => ({
      section: 'related_code',
      title: 'Prior false-positive feedback (untrusted, advisory only)',
      body: JSON.stringify(row),
      priority: 1,
    }));
  }
}
