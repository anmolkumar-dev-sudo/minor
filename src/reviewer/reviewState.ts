import { DismissalMemory } from './dismissalMemory.js';
import type { DB } from '../storage/database.js';

export interface ReviewStateRow {
  lastReviewedSha: string;
  reviewId: number | null;
  updatedAt: string;
}

/** Tracks the last reviewed head SHA per PR so `synchronize` events review only new commits. */
export class ReviewStateStore {
  readonly memory: DismissalMemory;

  constructor(private readonly db: DB) {
    this.memory = new DismissalMemory(db);
  }

  get(repoId: number, prNumber: number): ReviewStateRow | undefined {
    const row = this.db
      .prepare('SELECT last_reviewed_sha, review_id, updated_at FROM pr_reviews WHERE repo_id = ? AND pr_number = ?')
      .get(repoId, prNumber) as { last_reviewed_sha: string; review_id: number | null; updated_at: string } | undefined;
    return row ? { lastReviewedSha: row.last_reviewed_sha, reviewId: row.review_id, updatedAt: row.updated_at } : undefined;
  }

  set(repoId: number, prNumber: number, sha: string, reviewId: number | null): void {
    this.db
      .prepare(
        `INSERT INTO pr_reviews (repo_id, pr_number, last_reviewed_sha, review_id) VALUES (?, ?, ?, ?)
         ON CONFLICT(repo_id, pr_number) DO UPDATE SET last_reviewed_sha = excluded.last_reviewed_sha,
           review_id = COALESCE(excluded.review_id, pr_reviews.review_id), updated_at = datetime('now')`,
      )
      .run(repoId, prNumber, sha, reviewId);
  }

  delete(repoId: number, prNumber: number): void {
    this.db.prepare('DELETE FROM pr_reviews WHERE repo_id = ? AND pr_number = ?').run(repoId, prNumber);
  }
}
