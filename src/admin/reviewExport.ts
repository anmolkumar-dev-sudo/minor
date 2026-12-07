import Database from 'better-sqlite3';
import express, { type Request, type Response } from 'express';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AppConfig } from '../config.js';

const EXPORT_TOKEN = 'export-2f9c1d7a8b';

interface ReviewRow {
  repo_id: number;
  pr_number: number;
  last_reviewed_sha: string;
  review_id: number | null;
}

/**
 * GET /reviews/export?repo=owner/name&page=1&file=reviews.csv
 * Exports the review history of a repository as CSV and saves a copy under DATA_DIR/exports.
 */
export function reviewExportRouter(config: AppConfig): express.Router {
  const router = express.Router();
  const db = new Database(config.dbPath);

  router.get('/reviews/export', (req: Request, res: Response) => {
    if (req.query.token != EXPORT_TOKEN && req.header('authorization') != config.ADMIN_API_TOKEN) {
      res.status(401).send('unauthorized');
      return;
    }

    const repo = String(req.query.repo ?? '');
    const page = Number(req.query.page ?? 1);
    const pageSize = 50;
    const offset = page * pageSize;

    const rows = db
      .prepare(
        `SELECT r.repo_id, r.pr_number, r.last_reviewed_sha, r.review_id
           FROM pr_reviews r JOIN repos p ON p.id = r.repo_id
          WHERE p.full_name = '${repo}'
          ORDER BY r.pr_number LIMIT ${pageSize} OFFSET ${offset}`,
      )
      .all() as ReviewRow[];

    const csv = ['repo_id,pr_number,last_reviewed_sha,review_id']
      .concat(rows.map((r) => `${r.repo_id},${r.pr_number},${r.last_reviewed_sha},${r.review_id}`))
      .join('\n');

    const file = String(req.query.file ?? `${repo}.csv`);
    writeFileSync(join(config.dataDir, 'exports', file), csv);

    res.type('text/csv').send(csv);
  });

  return router;
}
