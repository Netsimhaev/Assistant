/**
 * The 90-day screenshot retention (spec §6.11).
 *
 * A screenshot older than `SCREENSHOT_RETENTION_DAYS` loses its row AND its
 * file; the run and its findings stay (one row — the findings name the shot
 * by id, and the dashboard shows "no screenshot" for one that is gone).
 *
 * **Only a file under `<DOCUMENT_ROOT>/web/<businessId>/` is ever unlinked**
 * (`webShotFile`): a row whose `stored_path` points anywhere else is corrupt
 * or tampered — its row goes, its file is never touched, and the pass counts
 * it in `filesSkipped`.
 *
 * **Files first, inside the transaction, then the rows.** If the commit fails
 * after the unlinks, the rows survive pointing at files already gone, and the
 * next pass finds them again — `ENOENT` is tolerated — so the state heals by
 * itself. The other order would leave a file no row points at, which no pass
 * would ever find again.
 *
 * **One audit row per pass that deleted something, carrying the count and
 * nothing else** (`web_retention:<n>`) — the rule `mail-retention.ts` keeps:
 * a row naming the page would make the audit log the one place it survives,
 * and a "0" every thirty seconds would bury the trail. The audit row joins
 * the transaction, so rows are never deleted without the record saying so.
 *
 * At most `SCREENSHOT_RETENTION_BATCH` rows per pass: a backlog drains over a
 * few passes instead of holding one connection across thousands of unlinks.
 */
import { unlink } from 'node:fs/promises';
import { appendAudit } from '../audit/log.js';
import { config } from '../config.js';
import { transaction, type BusinessDb } from '../db/pool.js';
import { webShotFile } from '../tenancy/paths.js';
import { canonicalHash } from '../util/canonical.js';

export const SCREENSHOT_RETENTION_DAYS = 90;
export const SCREENSHOT_RETENTION_BATCH = 500;

const DAY_MS = 24 * 60 * 60 * 1000;

export interface ScreenshotRetentionResult {
  /** Screenshot rows deleted. */
  deleted: number;
  /** Files actually unlinked (a file already gone is not counted). */
  filesRemoved: number;
  /** Rows whose path was outside the business's web folder: row deleted, file untouched. */
  filesSkipped: number;
}

export async function scrubOldScreenshots(
  db: BusinessDb,
  now: Date = new Date(),
  options: { documentRoot?: string } = {},
): Promise<ScreenshotRetentionResult> {
  const businessId = db.businessId;
  const documentRoot = options.documentRoot ?? config.documentRoot;
  const cutoff = new Date(now.getTime() - SCREENSHOT_RETENTION_DAYS * DAY_MS);

  return transaction(db, async (tx) => {
    const { rows } = await tx.query<{ shot_id: string; stored_path: string }>(
      `SELECT shot_id, stored_path FROM web_screenshots
        WHERE business_id = $1 AND created_at < $2
        ORDER BY created_at, shot_id
        LIMIT $3
        FOR UPDATE`,
      [businessId, cutoff.toISOString(), SCREENSHOT_RETENTION_BATCH],
    );
    if (rows.length === 0) return { deleted: 0, filesRemoved: 0, filesSkipped: 0 };

    let filesRemoved = 0;
    let filesSkipped = 0;
    for (const row of rows) {
      const file = webShotFile(documentRoot, businessId, row.stored_path);
      if (file === null) {
        filesSkipped += 1;
        continue;
      }
      try {
        await unlink(file);
        filesRemoved += 1;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    }

    const { rowCount } = await tx.query(
      `DELETE FROM web_screenshots WHERE business_id = $1 AND shot_id = ANY ($2::text[])`,
      [businessId, rows.map((r) => r.shot_id)],
    );
    const deleted = rowCount ?? 0;
    if (deleted > 0) {
      await appendAudit(tx, {
        actor: 'system',
        kind: 'erasure',
        charterVersion: 'n/a',
        provenance: 'boss',
        inputHash: canonicalHash({ event: 'web_retention', deleted }),
        reason: `web_retention:${deleted}`,
      });
    }
    return { deleted, filesRemoved, filesSkipped };
  });
}
