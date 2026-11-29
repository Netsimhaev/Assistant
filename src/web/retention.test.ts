/**
 * The 90-day screenshot retention (spec §6.11): old shot rows AND their files
 * go, findings stay; only a file under `<DOCUMENT_ROOT>/web/<businessId>/` is
 * ever unlinked; one count-only audit row per pass that deleted something.
 */
import { createHash } from 'node:crypto';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { config } from '../config.js';
import { closePool, withBusiness } from '../db/pool.js';
import { resetDatabase, testDb, TEST_BUSINESS } from '../test/db.js';
import { webShotDir } from '../tenancy/paths.js';
import { SCREENSHOT_RETENTION_DAYS, scrubOldScreenshots } from './retention.js';
import { createRun, insertScreenshot, saveFindings } from './store.js';

const w = <T>(fn: Parameters<typeof withBusiness<T>>[1]) => withBusiness(TEST_BUSINESS, fn);
const OTHER = 'other-business';
const NOW = new Date('2026-11-29T12:00:00Z');
const DAY = 24 * 60 * 60 * 1000;

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function run(businessId = TEST_BUSINESS): Promise<string> {
  return withBusiness(businessId, async (db) => {
    const r = await createRun(db, { jobId: 'J-1', question: 'מחיר', constraints: null, maxSites: 3, sendScreenshotTo: null });
    await saveFindings(db, r.runId, { items: [], blocked: [] }, 'done', null);
    return r.runId;
  });
}

/** A shot `ageDays` old, its file on disk under the business's web folder (or at `storedPath` when given). */
async function shot(runId: string, ageDays: number, opts: { businessId?: string; storedPath?: string } = {}): Promise<{ shotId: string; file: string }> {
  const businessId = opts.businessId ?? TEST_BUSINESS;
  const shotId = `SHOT${Math.random().toString(36).slice(2, 10)}`;
  const storedPath = opts.storedPath ?? join('web', businessId, runId, `${shotId}.png`);
  const file = join(config.documentRoot, storedPath);
  await mkdir(join(file, '..'), { recursive: true });
  await writeFile(file, 'png');
  await withBusiness(businessId, (db) =>
    insertScreenshot(db, {
      shotId,
      runId,
      url: 'https://shop.example/',
      title: 't',
      storedPath,
      sha256: createHash('sha256').update('png').digest('hex'),
    }),
  );
  await testDb().query(`UPDATE web_screenshots SET created_at = $2 WHERE shot_id = $1`, [
    shotId,
    new Date(NOW.getTime() - ageDays * DAY).toISOString(),
  ]);
  return { shotId, file };
}

async function shotRows(): Promise<string[]> {
  const { rows } = await testDb().query<{ shot_id: string }>('SELECT shot_id FROM web_screenshots ORDER BY shot_id');
  return rows.map((r) => r.shot_id);
}

async function retentionAudit(): Promise<string[]> {
  const { rows } = await testDb().query<{ reason: string }>(
    `SELECT reason FROM audit_log WHERE business_id = $1 AND reason LIKE 'web_retention:%' ORDER BY seq`,
    [TEST_BUSINESS],
  );
  return rows.map((r) => r.reason);
}

beforeEach(async () => {
  await resetDatabase();
});
afterEach(async () => {
  await rm(webShotDir(TEST_BUSINESS), { recursive: true, force: true });
  await rm(webShotDir(OTHER), { recursive: true, force: true });
  await rm(join(config.documentRoot, 'elsewhere'), { recursive: true, force: true });
});
afterAll(async () => {
  await closePool();
});

describe('scrubOldScreenshots', () => {
  it('retention deletes 91-day-old shots only — rows and files — and keeps the findings', async () => {
    expect(SCREENSHOT_RETENTION_DAYS).toBe(90);
    const runId = await run();
    const old = await shot(runId, 91);
    const young = await shot(runId, 89);
    const result = await w((db) => scrubOldScreenshots(db, NOW));
    expect(result).toEqual({ deleted: 1, filesRemoved: 1, filesSkipped: 0 });
    expect(await shotRows()).toEqual([young.shotId]);
    expect(await exists(old.file)).toBe(false);
    expect(await exists(young.file)).toBe(true);
    const { rows } = await testDb().query('SELECT findings FROM web_research_runs WHERE run_id = $1', [runId]);
    expect(rows[0].findings).toEqual({ items: [], blocked: [] });
    // One audit row, the count and nothing else.
    expect(await retentionAudit()).toEqual(['web_retention:1']);
  });

  it('a pass that deleted nothing writes no audit row', async () => {
    const runId = await run();
    await shot(runId, 10);
    expect(await w((db) => scrubOldScreenshots(db, NOW))).toEqual({ deleted: 0, filesRemoved: 0, filesSkipped: 0 });
    expect(await retentionAudit()).toEqual([]);
  });

  it('never unlinks a file outside the business web folder; the row still goes', async () => {
    const runId = await run();
    const stray = await shot(runId, 120, { storedPath: join('elsewhere', 'keep.png') });
    const escape = await shot(runId, 120, { storedPath: join('web', TEST_BUSINESS, '..', OTHER, 'x.png') });
    const result = await w((db) => scrubOldScreenshots(db, NOW));
    expect(result).toEqual({ deleted: 2, filesRemoved: 0, filesSkipped: 2 });
    expect(await exists(stray.file)).toBe(true);
    expect(await exists(escape.file)).toBe(true);
    expect(await shotRows()).toEqual([]);
  });

  it("leaves another business's old shots alone", async () => {
    const mine = await run();
    const theirs = await run(OTHER);
    await shot(mine, 100);
    const other = await shot(theirs, 100, { businessId: OTHER });
    await w((db) => scrubOldScreenshots(db, NOW));
    expect(await shotRows()).toEqual([other.shotId]);
    expect(await exists(other.file)).toBe(true);
  });

  it('a file already gone is tolerated and the row is deleted', async () => {
    const runId = await run();
    const old = await shot(runId, 95);
    await rm(old.file);
    expect(await w((db) => scrubOldScreenshots(db, NOW))).toEqual({ deleted: 1, filesRemoved: 0, filesSkipped: 0 });
    expect(await shotRows()).toEqual([]);
  });
});
