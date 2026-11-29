/**
 * The CAPTCHA live view's scheduler half (spec §6.7): the bridge that moves
 * a run to `awaiting_human`, tells the owner once, relays frames and his
 * clicks through the database, and puts the run back. Real Postgres; a fake
 * browser session that records what reached it.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closePool, withBusiness } from '../db/pool.js';
import { resetDatabase, testDb, TEST_BUSINESS } from '../test/db.js';
import type { BossMessenger } from '../whatsapp/messenger.js';
import type { BrowserSession, PageSnapshot } from './browser-host.js';
import { createLiveHumanBridge, humanLinkText, insertLiveCommand } from './live.js';
import { claimRun, createRun, type ResearchRun } from './store.js';

const w = <T>(fn: Parameters<typeof withBusiness<T>>[1]) => withBusiness(TEST_BUSINESS, fn);

interface Recorder {
  clicks: Array<[number, number]>;
  scrolls: number[];
}

function fakeSession(rec: Recorder): BrowserSession {
  const snap: PageSnapshot = { url: 'https://shop.example/', title: '', text: '', tree: '', refs: new Map(), captcha: true };
  return {
    research: true,
    navigate: async () => snap,
    snapshot: async () => snap,
    navClick: async () => snap,
    screenshot: async () => ({ png: Buffer.alloc(0), url: snap.url, title: '' }),
    frame: async () => ({ jpeg: Buffer.from([0xff, 0xd8, 0xff, 0xd9]), width: 800, height: 600 }),
    clickAt: async (x, y) => void rec.clicks.push([x, y]),
    scroll: async (dy) => void rec.scrolls.push(dy),
    visited: () => new Map(),
    pages: () => 0,
    close: async () => undefined,
  };
}

function messenger(texts: string[]): BossMessenger {
  return {
    channel: 'whatsapp',
    async send({ text }) {
      texts.push(text);
      return { ok: true };
    },
  };
}

async function runningRun(): Promise<ResearchRun> {
  const run = await w((db) =>
    createRun(db, { jobId: 'job-x', question: 'מחיר', constraints: null, maxSites: 3, sendScreenshotTo: null }),
  );
  const claimed = await w((db) => claimRun(db, run.runId, 'me'));
  return claimed!;
}

async function row(runId: string): Promise<{ state: string; human_until: Date | null; secs: number | null }> {
  const { rows } = await testDb().query(
    `SELECT state, human_until, extract(epoch FROM human_until - now())::float AS secs FROM web_research_runs WHERE run_id = $1`,
    [runId],
  );
  return rows[0];
}

async function waitFor(check: () => Promise<boolean>, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('condition not reached');
}

const frameExists = (runId: string) => async () =>
  ((await testDb().query(`SELECT 1 FROM web_live_frames WHERE run_id = $1`, [runId])).rowCount ?? 0) > 0;

async function liveRows(runId: string): Promise<number> {
  const f = await testDb().query(`SELECT 1 FROM web_live_frames WHERE run_id = $1`, [runId]);
  const c = await testDb().query(`SELECT 1 FROM web_live_commands WHERE run_id = $1`, [runId]);
  return (f.rowCount ?? 0) + (c.rowCount ?? 0);
}

beforeEach(async () => {
  await resetDatabase();
});
afterAll(async () => {
  await closePool();
});

describe('CAPTCHA live bridge', () => {
  it('entering awaiting_human sends one WhatsApp link', async () => {
    const run = await runningRun();
    const texts: string[] = [];
    const rec: Recorder = { clicks: [], scrolls: [] };
    const bridge = createLiveHumanBridge({ dashboardBaseUrl: 'https://dash.example/', pollMs: 10 });
    const outcome = bridge({
      businessId: TEST_BUSINESS,
      run,
      session: fakeSession(rec),
      reason: 'captcha',
      site: 'shop.‮example\n',
      messenger: messenger(texts),
      signal: new AbortController().signal,
    });
    await waitFor(frameExists(run.runId));
    const live = await row(run.runId);
    expect(live.state).toBe('awaiting_human');
    expect(live.secs).toBeGreaterThan(290);
    expect(live.secs).toBeLessThanOrEqual(300);
    expect(texts).toEqual([
      `האתר shop.example ביקש לוודא שאני לא רובוט — לחץ כאן: https://dash.example/research/${run.runId}/live`,
    ]);
    await w((db) => insertLiveCommand(db, run.runId, { kind: 'done' }));
    expect(await outcome).toBe('solved');
    expect(texts).toHaveLength(1);
    const after = await row(run.runId);
    expect(after.state).toBe('running');
    expect(after.human_until).toBeNull();
    expect(await liveRows(run.runId)).toBe(0);
  });

  it('click command reaches the session, once and in order', async () => {
    const run = await runningRun();
    const rec: Recorder = { clicks: [], scrolls: [] };
    const bridge = createLiveHumanBridge({ dashboardBaseUrl: 'https://dash.example', pollMs: 10 });
    const outcome = bridge({
      businessId: TEST_BUSINESS,
      run,
      session: fakeSession(rec),
      reason: 'captcha',
      site: 'shop.example',
      messenger: null,
      signal: new AbortController().signal,
    });
    await waitFor(frameExists(run.runId));
    await w((db) => insertLiveCommand(db, run.runId, { kind: 'click', x: 5, y: 6 }));
    await waitFor(async () => rec.clicks.length === 1);
    await w((db) => insertLiveCommand(db, run.runId, { kind: 'scroll', dy: -300 }));
    await waitFor(async () => rec.scrolls.length === 1);
    await w((db) => insertLiveCommand(db, run.runId, { kind: 'skip' }));
    expect(await outcome).toBe('skipped');
    expect(rec.clicks).toEqual([[5, 6]]);
    expect(rec.scrolls).toEqual([-300]);
    expect((await row(run.runId)).state).toBe('running');
    expect(await liveRows(run.runId)).toBe(0);
  });

  it('times out on its own wait, puts the run back and clears the frame', async () => {
    const run = await runningRun();
    const texts: string[] = [];
    const bridge = createLiveHumanBridge({ dashboardBaseUrl: 'https://dash.example', pollMs: 10, waitMs: 120 });
    const outcome = await bridge({
      businessId: TEST_BUSINESS,
      run,
      session: fakeSession({ clicks: [], scrolls: [] }),
      reason: 'captcha',
      site: 'shop.example',
      messenger: messenger(texts),
      signal: new AbortController().signal,
    });
    expect(outcome).toBe('timeout');
    expect(texts).toHaveLength(1);
    expect((await row(run.runId)).state).toBe('running');
    expect(await liveRows(run.runId)).toBe(0);
  });

  it('a run that is not running is never moved and the owner is not told', async () => {
    const run = await runningRun();
    await testDb().query(`UPDATE web_research_runs SET state = 'interrupted' WHERE run_id = $1`, [run.runId]);
    const texts: string[] = [];
    const bridge = createLiveHumanBridge({ dashboardBaseUrl: 'https://dash.example', pollMs: 10 });
    const outcome = await bridge({
      businessId: TEST_BUSINESS,
      run,
      session: fakeSession({ clicks: [], scrolls: [] }),
      reason: 'captcha',
      site: 'shop.example',
      messenger: messenger(texts),
      signal: new AbortController().signal,
    });
    expect(outcome).toBe('skipped');
    expect(texts).toEqual([]);
    expect((await row(run.runId)).state).toBe('interrupted');
  });

  it('an abort (stop) ends the wait as timeout and puts the run back', async () => {
    const run = await runningRun();
    const controller = new AbortController();
    const bridge = createLiveHumanBridge({ dashboardBaseUrl: 'https://dash.example', pollMs: 10 });
    const outcome = bridge({
      businessId: TEST_BUSINESS,
      run,
      session: fakeSession({ clicks: [], scrolls: [] }),
      reason: 'captcha',
      site: null,
      messenger: null,
      signal: controller.signal,
    });
    await waitFor(frameExists(run.runId));
    controller.abort();
    expect(await outcome).toBe('timeout');
    expect((await row(run.runId)).state).toBe('running');
    expect(await liveRows(run.runId)).toBe(0);
  });

  it('the link text falls back when there is no site', () => {
    expect(humanLinkText(null, 'https://d.example', 'R1')).toBe(
      'האתר שנפתח ביקש לוודא שאני לא רובוט — לחץ כאן: https://d.example/research/R1/live',
    );
  });
});
