import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closePool, withBusiness } from '../db/pool.js';
import { resetDatabase, testDb, TEST_BUSINESS } from '../test/db.js';
import {
  claimRun,
  createRun,
  heartbeat,
  incrementSearches,
  insertScreenshot,
  runsToday,
  saveFindings,
  searchesToday,
  setState,
  staleRuns,
} from './store.js';

const OTHER = 'other-business';
const w = <T>(fn: Parameters<typeof withBusiness<T>>[1]) => withBusiness(TEST_BUSINESS, fn);
const base = { jobId: 'job-1', question: 'מחיר מצלמה', constraints: null, maxSites: 3, sendScreenshotTo: null };

beforeEach(async () => {
  await resetDatabase();
});
afterAll(async () => {
  await closePool();
});

describe('web research store', () => {
  it('creates a queued run and round-trips its fields', async () => {
    const run = await w((db) => createRun(db, { ...base, constraints: 'עד 500', sendScreenshotTo: '+972500000000' }));
    expect(run).toMatchObject({ state: 'queued', question: 'מחיר מצלמה', constraints: 'עד 500', maxSites: 3, searches: 0, pages: 0, findings: null });
  });

  it('claimRun claims once', async () => {
    const run = await w((db) => createRun(db, base));
    const first = await w((db) => claimRun(db, run.runId, 'me'));
    expect(first?.state).toBe('running');
    expect(first?.leaseOwner).toBe('me');
    expect(first?.leaseUntil).not.toBeNull();
    expect(await w((db) => claimRun(db, run.runId, 'you'))).toBeNull();
  });

  it('heartbeat extends the lease only for its owner', async () => {
    const run = await w((db) => createRun(db, base));
    await w((db) => claimRun(db, run.runId, 'me'));
    expect(await w((db) => heartbeat(db, run.runId, 'you'))).toBe(false);
    expect(await w((db) => heartbeat(db, run.runId, 'me'))).toBe(true);
  });

  it('setState refuses an unexpected from-state', async () => {
    const run = await w((db) => createRun(db, base));
    expect(await w((db) => setState(db, run.runId, ['running'], 'awaiting_human'))).toBe(false);
    expect(await w((db) => setState(db, run.runId, ['queued'], 'awaiting_human', { humanUntil: new Date(Date.now() + 1000) }))).toBe(true);
    const { rows } = await testDb().query(`SELECT state, human_until FROM web_research_runs WHERE run_id = $1`, [run.runId]);
    expect(rows[0].state).toBe('awaiting_human');
    expect(rows[0].human_until).not.toBeNull();
  });

  it('staleRuns returns a running row whose lease passed, and not a fresh one', async () => {
    const stale = await w((db) => createRun(db, base));
    const fresh = await w((db) => createRun(db, base));
    await w((db) => claimRun(db, stale.runId, 'a'));
    await w((db) => claimRun(db, fresh.runId, 'b'));
    await testDb().query(`UPDATE web_research_runs SET lease_until = now() - interval '1 minute' WHERE run_id = $1`, [stale.runId]);
    const ids = (await w((db) => staleRuns(db))).map((r) => r.runId);
    expect(ids).toEqual([stale.runId]);
  });

  it('saveFindings stores findings, state, reason and finish time', async () => {
    const run = await w((db) => createRun(db, base));
    await w((db) => saveFindings(db, run.runId, { items: [] }, 'interrupted', 'timeout'));
    const { rows } = await testDb().query(`SELECT state, reason, findings, finished_at FROM web_research_runs WHERE run_id = $1`, [run.runId]);
    expect(rows[0]).toMatchObject({ state: 'interrupted', reason: 'timeout', findings: { items: [] } });
    expect(rows[0].finished_at).not.toBeNull();
  });

  it('insertScreenshot returns a shot id and stores the row', async () => {
    const run = await w((db) => createRun(db, base));
    const id = await w((db) => insertScreenshot(db, { runId: run.runId, url: 'https://a.example/', title: 't', storedPath: 'web/x/1.png', sha256: 'a'.repeat(64) }));
    const { rows } = await testDb().query(`SELECT run_id, url FROM web_screenshots WHERE shot_id = $1`, [id]);
    expect(rows[0]).toEqual({ run_id: run.runId, url: 'https://a.example/' });
  });

  it('runsToday counts by charter-day, not UTC-day', async () => {
    const zone = 'Asia/Jerusalem';
    const a = await w((db) => createRun(db, base));
    const b = await w((db) => createRun(db, base));
    // Local-midnight boundary computed by the database in the same zone, so
    // the test holds in any season.
    const { rows } = await testDb().query<{ start: Date }>(`SELECT date_trunc('day', now() AT TIME ZONE $1) AT TIME ZONE $1 AS start`, [zone]);
    const start = rows[0]!.start;
    await testDb().query(`UPDATE web_research_runs SET created_at = $2 WHERE run_id = $1`, [a.runId, new Date(start.getTime() + 60_000)]);
    await testDb().query(`UPDATE web_research_runs SET created_at = $2 WHERE run_id = $1`, [b.runId, new Date(start.getTime() - 60_000)]);
    expect(await w((db) => runsToday(db, zone))).toBe(1);
  });

  it('searchesToday sums searches of today runs; incrementSearches adds one', async () => {
    const a = await w((db) => createRun(db, base));
    const b = await w((db) => createRun(db, base));
    await w((db) => incrementSearches(db, a.runId));
    await w((db) => incrementSearches(db, a.runId));
    await w((db) => incrementSearches(db, b.runId));
    expect(await w((db) => searchesToday(db, 'Asia/Jerusalem'))).toBe(3);
    await testDb().query(`UPDATE web_research_runs SET created_at = now() - interval '3 days' WHERE run_id = $1`, [b.runId]);
    expect(await w((db) => searchesToday(db, 'Asia/Jerusalem'))).toBe(2);
  });

  it('rows are invisible to another business', async () => {
    const run = await w((db) => createRun(db, base));
    expect(await withBusiness(OTHER, (db) => claimRun(db, run.runId, 'x'))).toBeNull();
    expect(await withBusiness(OTHER, (db) => runsToday(db, 'UTC'))).toBe(0);
    expect(await withBusiness(OTHER, (db) => setState(db, run.runId, ['queued'], 'failed'))).toBe(false);
    const { rows } = await withBusiness(OTHER, (db) => db.query(`SELECT 1 FROM web_research_runs`));
    expect(rows).toHaveLength(0);
  });
});
