/**
 * The research runner, with a fake browser host, researcher and search, over
 * the real database. What is under test is the wiring the scheduler process
 * gives a run: the claim, the per-call signature and kill-switch checks, the
 * provenance flip, the search cap, the screenshots, the save and the single
 * delivery — never the model.
 */
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installCharter } from '../charter/store.js';
import { config } from '../config.js';
import { closePool, withBusiness } from '../db/pool.js';
import type { CharterConnection } from '../domain/connection.js';
import type { TrustLevel } from '../domain/trust.js';
import { saveActionUpdateSettings } from '../governance/action-update-settings.js';
import { trip } from '../governance/killswitch.js';
import { upsertBinding } from '../orchestrator/bindings.js';
import { createJob } from '../orchestrator/jobs.js';
import { ResearchToolRefusal, toolErrorText, type WebResearchInput } from '../sdk/web-researcher.js';
import { webShotDir } from '../tenancy/paths.js';
import { resetDatabase, testDb, TEST_BUSINESS } from '../test/db.js';
import { buildCharter } from '../test/fixtures.js';
import type { BossMessenger } from '../whatsapp/messenger.js';
import type { BrowserHost, BrowserSession, PageSnapshot } from './browser-host.js';
import { INTERRUPTED_EMPTY_HE, INTERRUPTED_HE, INTERRUPTED_SHOTS_HE } from './deliver.js';
import type { EgressProxy } from './egress-proxy.js';
import { createLiveHumanBridge } from './live.js';
import { createResearchRunner, SIGNATURE_LOST_HE, type ResearchDelivery } from './runner.js';
import { HUMAN_LIMIT_TEXT, HUMAN_SAME_SITE_TEXT, WEB_HUMAN_REQUESTS_PER_RUN } from './run-one.js';
import type { SearchProvider } from './search.js';
import { claimRun, createRun } from './store.js';

const w = <T>(fn: Parameters<typeof withBusiness<T>>[1]) => withBusiness(TEST_BUSINESS, fn);

const WEB: CharterConnection = {
  system: 'web',
  label: 'דפדפן מבודד',
  channel: 'browser',
  serves: ['web.research'],
  target: null,
  subprocessor: null,
};

const PAGE = 'https://shop.example/fridge';

function snapshotOf(url: string): PageSnapshot {
  return { url, title: 'מקרר', text: 'מקרר דגם X במחיר 1,990 ₪', tree: '- link [ref=e1]', refs: new Map([['e1', true]]), captcha: false };
}

function fakeHost(log: { opened: number; closed: number }): BrowserHost {
  return {
    async open() {
      log.opened += 1;
      const visited = new Map<string, string>();
      let current = PAGE;
      const session: BrowserSession = {
        research: true,
        async navigate(url) {
          current = url;
          const s = snapshotOf(url);
          visited.set(url, s.text);
          return s;
        },
        async snapshot() {
          const s = snapshotOf(current);
          visited.set(current, s.text);
          return s;
        },
        async navClick() {
          return snapshotOf(current);
        },
        async screenshot() {
          return { png: Buffer.from(`png of ${current}`), url: current, title: 'מקרר' };
        },
        async frame() {
          return { jpeg: Buffer.alloc(0), width: 1, height: 1 };
        },
        async clickAt() {},
        async scroll() {},
        visited: () => visited,
        pages: () => visited.size,
        async close() {
          log.closed += 1;
        },
      };
      return session;
    },
  };
}

const fakeProxy = async (): Promise<EgressProxy> => ({ port: 1, refused: () => 0, close: async () => {} });

const fakeSearch: SearchProvider = {
  async search() {
    return [{ title: 'חנות', url: PAGE, snippet: 'מקרר' }];
  },
};

function findingsJson(shotId: string | null = null): string {
  return JSON.stringify({
    items: [
      {
        site: 'חנות',
        url: PAGE,
        title: 'מקרר',
        price: { text: '1,990 ₪', currency: 'ILS' },
        details: [],
        screenshotRef: shotId,
      },
    ],
    blocked: [],
  });
}

type Researcher = (input: WebResearchInput) => Promise<{ raw: string; costUsd: number | null }>;

interface Sent {
  texts: string[];
  files: number;
}

function delivery(sent: Sent): ResearchDelivery {
  const messenger: BossMessenger = {
    channel: 'whatsapp',
    async send({ text }) {
      sent.texts.push(text);
      return { ok: true };
    },
    async sendFile() {
      sent.files += 1;
      return { ok: true };
    },
  };
  return { messenger };
}

let jobId: string;

async function seedRun(): Promise<string> {
  const run = await w((db) =>
    createRun(db, { jobId, question: 'מחיר מקרר', constraints: null, maxSites: 3, sendScreenshotTo: null }),
  );
  return run.runId;
}

async function bindWeb(status: 'live' | 'disconnected'): Promise<void> {
  await w((db) =>
    upsertBinding(
      db,
      { system: 'web', status, endpoint: null, credentialRef: null, provider: null, lastOkAt: null, lastError: null },
      { by: 'test' },
    ),
  );
}

async function runRow(runId: string): Promise<{ state: string; reason: string | null; findings: { items: unknown[] } | null; delivered_at: Date | null }> {
  const { rows } = await testDb().query(
    `SELECT state, reason, findings, delivered_at FROM web_research_runs WHERE run_id = $1`,
    [runId],
  );
  return rows[0];
}

function runner(researcher: Researcher, extra: Partial<Parameters<typeof createResearchRunner>[0]> = {}, log = { opened: 0, closed: 0 }) {
  return createResearchRunner({
    host: fakeHost(log),
    search: fakeSearch,
    researcher: researcher as Parameters<typeof createResearchRunner>[0]['researcher'],
    proxy: fakeProxy,
    dashboardBaseUrl: 'https://dash.example',
    stopGraceMs: 2_000,
    isBusinessActive: async () => true,
    ...extra,
  });
}

beforeEach(async () => {
  await resetDatabase();
  const bundle = await w((db) => installCharter(db, buildCharter({ connections: [WEB] })));
  await bindWeb('live');
  await w((db) => saveActionUpdateSettings(db, { toWhatsApp: true, toEmail: false, toScreen: true }, { updatedBy: 'test' }));
  const job = await w((db) => createJob(db, { charterVersion: bundle.charterVersion, provenance: 'boss', title: 'מחקר' }));
  jobId = job.jobId;
});
afterEach(async () => {
  await rm(webShotDir(TEST_BUSINESS), { recursive: true, force: true });
});
afterAll(async () => {
  await closePool();
});

describe('research runner', () => {
  it('runs a queued run to done and delivers once', async () => {
    const runId = await seedRun();
    const log = { opened: 0, closed: 0 };
    const sent: Sent = { texts: [], files: 0 };
    const r = runner(async ({ tools }) => {
      await tools.navigate(PAGE);
      return { raw: findingsJson(), costUsd: null };
    }, {}, log);
    expect(await r.startQueued(TEST_BUSINESS, delivery(sent))).toBe(1);
    await r.drain();
    const row = await runRow(runId);
    expect(row.state).toBe('done');
    expect(row.findings?.items).toHaveLength(1);
    expect(row.delivered_at).not.toBeNull();
    expect(sent.texts).toHaveLength(1);
    expect(sent.texts[0]).toContain('1,990');
    expect(log).toEqual({ opened: 1, closed: 1 });
    // Nothing left to start, and nothing to deliver again.
    expect(await r.startQueued(TEST_BUSINESS, delivery(sent))).toBe(0);
    expect(await r.sweepStale(TEST_BUSINESS, delivery(sent))).toBe(0);
    expect(sent.texts).toHaveLength(1);
  });

  it('never more than 2 at once', async () => {
    const ids = [await seedRun(), await seedRun(), await seedRun()];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let concurrent = 0;
    let peak = 0;
    const r = runner(async () => {
      concurrent += 1;
      peak = Math.max(peak, concurrent);
      await gate;
      concurrent -= 1;
      return { raw: '{"items":[],"blocked":[]}', costUsd: null };
    });
    const sent: Sent = { texts: [], files: 0 };
    expect(await r.startQueued(TEST_BUSINESS, delivery(sent))).toBe(2);
    expect(r.active()).toBe(2);
    expect(await r.startQueued(TEST_BUSINESS, delivery(sent))).toBe(0);
    // Let both researchers get going before releasing them.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(peak).toBe(2);
    release();
    await r.drain();
    expect(r.active()).toBe(0);
    expect(await r.startQueued(TEST_BUSINESS, delivery(sent))).toBe(1);
    await r.drain();
    expect(peak).toBe(2);
    for (const id of ids) expect((await runRow(id)).state).toBe('done');
  });

  it('signature lost at start: failed, the browser never opened, the owner told', async () => {
    const runId = await seedRun();
    await bindWeb('disconnected');
    const log = { opened: 0, closed: 0 };
    const sent: Sent = { texts: [], files: 0 };
    let called = false;
    const r = runner(async () => {
      called = true;
      return { raw: '', costUsd: null };
    }, {}, log);
    expect(await r.startQueued(TEST_BUSINESS, delivery(sent))).toBe(1);
    await r.drain();
    const row = await runRow(runId);
    expect(row.state).toBe('failed');
    expect(row.reason).toBe(SIGNATURE_LOST_HE);
    expect(called).toBe(false);
    expect(log.opened).toBe(0);
    expect(sent.texts).toHaveLength(1);
    expect(sent.texts[0]).toContain(SIGNATURE_LOST_HE);
  });

  it('kill switch mid-run interrupts and keeps findings', async () => {
    const runId = await seedRun();
    const sent: Sent = { texts: [], files: 0 };
    let refusal: unknown = null;
    const r = runner(async ({ tools }) => {
      await tools.navigate(PAGE);
      await w((db) => trip(db, 'all', 'test', 'עצירה'));
      try {
        await tools.snapshot();
      } catch (error) {
        refusal = error;
      }
      // The agent returns what it gathered after the refusal.
      return { raw: findingsJson(), costUsd: null };
    });
    await r.startQueued(TEST_BUSINESS, delivery(sent));
    await r.drain();
    expect(refusal).toBeInstanceOf(ResearchToolRefusal);
    const row = await runRow(runId);
    expect(row.state).toBe('interrupted');
    expect(row.findings?.items).toHaveLength(1);
    expect(sent.texts).toHaveLength(1);
    expect(sent.texts[0]!.split('\n')[0]).toBe(INTERRUPTED_HE);
  });

  it('revoked signature mid-run interrupts (Review Focus 4)', async () => {
    const runId = await seedRun();
    const sent: Sent = { texts: [], files: 0 };
    let refusal: unknown = null;
    let afterRefusal: unknown = null;
    const r = runner(async ({ tools }) => {
      await tools.navigate(PAGE);
      await bindWeb('disconnected');
      try {
        await tools.navigate(PAGE);
      } catch (error) {
        refusal = error;
      }
      // Every later tool refuses too — the run is stopping.
      try {
        await tools.search('עוד');
      } catch (error) {
        afterRefusal = error;
      }
      return { raw: findingsJson(), costUsd: null };
    });
    await r.startQueued(TEST_BUSINESS, delivery(sent));
    await r.drain();
    expect(refusal).toBeInstanceOf(ResearchToolRefusal);
    expect(afterRefusal).toBeInstanceOf(ResearchToolRefusal);
    const row = await runRow(runId);
    expect(row.state).toBe('interrupted');
    expect(row.findings?.items).toHaveLength(1);
    expect(sent.texts[0]!.split('\n')[0]).toBe(INTERRUPTED_HE);
  });

  it('a researcher that never returns after a stop is hard-aborted and the run still ends interrupted', async () => {
    const runId = await seedRun();
    const sent: Sent = { texts: [], files: 0 };
    const r = runner(
      async ({ tools, signal }) => {
        await tools.navigate(PAGE);
        await w((db) => trip(db, 'all', 'test', 'עצירה'));
        await tools.snapshot().catch(() => undefined);
        await new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
        return { raw: '', costUsd: null };
      },
      { stopGraceMs: 50 },
    );
    await r.startQueued(TEST_BUSINESS, delivery(sent));
    await r.drain();
    const row = await runRow(runId);
    expect(row.state).toBe('interrupted');
    expect(row.findings?.items).toEqual([]);
    expect(sent.texts).toHaveLength(1);
    // No agent answer and no screenshot: no misleading empty list (R5).
    expect(sent.texts[0]!.split('\n')[0]).toBe(INTERRUPTED_EMPTY_HE);
  });

  it('a hard-aborted run that took screenshots sends the pages it captured (R5)', async () => {
    const runId = await seedRun();
    const sent: Sent = { texts: [], files: 0 };
    const r = runner(
      async ({ tools, signal }) => {
        await tools.navigate(PAGE);
        await tools.screenshot();
        await w((db) => trip(db, 'all', 'test', 'עצירה'));
        await tools.snapshot().catch(() => undefined);
        await new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
        return { raw: '', costUsd: null };
      },
      { stopGraceMs: 50 },
    );
    await r.startQueued(TEST_BUSINESS, delivery(sent));
    await r.drain();
    expect((await runRow(runId)).state).toBe('interrupted');
    expect(sent.texts[0]!.split('\n')[0]).toBe(INTERRUPTED_SHOTS_HE);
    expect(sent.texts[0]).toContain(PAGE);
    expect(sent.files).toBe(1);
  });

  it('stopAll soft-stops a run in flight: it ends interrupted with its own findings', async () => {
    const runId = await seedRun();
    const sent: Sent = { texts: [], files: 0 };
    let navigated!: () => void;
    const ready = new Promise<void>((resolve) => (navigated = resolve));
    const r = runner(async ({ tools }) => {
      await tools.navigate(PAGE);
      navigated();
      // Keep browsing until a tool refuses — the stop.
      for (;;) {
        try {
          await tools.snapshot();
        } catch {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      return { raw: findingsJson(), costUsd: null };
    });
    await r.startQueued(TEST_BUSINESS, delivery(sent));
    await ready;
    r.stopAll('shutdown');
    await r.drain();
    const row = await runRow(runId);
    expect(row.state).toBe('interrupted');
    expect(row.findings?.items).toHaveLength(1);
    expect(sent.texts[0]!.split('\n')[0]).toBe(INTERRUPTED_HE);
  });

  it(`request_human is capped at ${WEB_HUMAN_REQUESTS_PER_RUN} per run; the refusals reach the agent and nothing reaches the owner`, async () => {
    await seedRun();
    const sent: Sent = { texts: [], files: 0 };
    let bridged = 0;
    const outcomes: string[] = [];
    const r = runner(
      async ({ tools }) => {
        for (const site of ['https://a.example/x', 'https://b.example/x', 'https://c.example/x', 'https://d.example/x']) {
          await tools.navigate(site);
          try {
            outcomes.push(await tools.requestHuman('captcha'));
          } catch (error) {
            outcomes.push(toolErrorText(error));
          }
        }
        return { raw: '{"items":[],"blocked":[]}', costUsd: null };
      },
      {
        humanBridge: async ({ messenger }) => {
          bridged += 1;
          await messenger?.send({ text: 'help', jobId: null });
          return 'skipped';
        },
      },
    );
    await r.startQueued(TEST_BUSINESS, delivery(sent));
    await r.drain();
    expect(bridged).toBe(2);
    expect(outcomes).toEqual(['skipped', 'skipped', HUMAN_LIMIT_TEXT, HUMAN_LIMIT_TEXT]);
    // Two owner messages for help, then the delivery — nothing for the refused asks.
    expect(sent.texts.filter((t) => t === 'help')).toHaveLength(2);
  });

  it('request_human for a host already skipped in this run is refused without asking the owner', async () => {
    await seedRun();
    let bridged = 0;
    const outcomes: string[] = [];
    const r = runner(
      async ({ tools }) => {
        await tools.navigate(PAGE);
        outcomes.push(await tools.requestHuman('captcha'));
        await tools.navigate('https://shop.example/other');
        try {
          outcomes.push(await tools.requestHuman('captcha'));
        } catch (error) {
          outcomes.push(toolErrorText(error));
        }
        return { raw: '{"items":[],"blocked":[]}', costUsd: null };
      },
      {
        humanBridge: async () => {
          bridged += 1;
          return 'timeout';
        },
      },
    );
    await r.startQueued(TEST_BUSINESS, delivery({ texts: [], files: 0 }));
    await r.drain();
    expect(bridged).toBe(1);
    expect(outcomes).toEqual(['timeout', HUMAN_SAME_SITE_TEXT]);
  });

  it('a business that is no longer active stops the run at its next tool call (interrupted)', async () => {
    const runId = await seedRun();
    let active = true;
    let navigated = 0;
    const errors: string[] = [];
    const r = runner(
      async ({ tools }) => {
        await tools.navigate(PAGE);
        navigated += 1;
        active = false;
        try {
          await tools.navigate('https://shop.example/two');
          navigated += 1;
        } catch (error) {
          errors.push(toolErrorText(error));
        }
        return { raw: findingsJson(), costUsd: null };
      },
      { isBusinessActive: async () => active },
    );
    await r.startQueued(TEST_BUSINESS, delivery({ texts: [], files: 0 }));
    await r.drain();
    expect(navigated).toBe(1);
    expect(errors[0]).toContain('research stopped');
    expect((await runRow(runId)).state).toBe('interrupted');
  });

  it('a human bridge that never answers resolves timeout after the human wait', async () => {
    await seedRun();
    const outcomes: string[] = [];
    const r = runner(
      async ({ tools }) => {
        await tools.navigate(PAGE);
        outcomes.push(await tools.requestHuman('captcha'));
        return { raw: '{"items":[],"blocked":[]}', costUsd: null };
      },
      { humanBridge: () => new Promise(() => undefined), humanWaitMs: 50 },
    );
    await r.startQueued(TEST_BUSINESS, delivery({ texts: [], files: 0 }));
    await r.drain();
    expect(outcomes).toEqual(['timeout']);
  });

  it('timeout resolves \'timeout\' and the site is blocked: captcha (live bridge, owner told once)', async () => {
    const runId = await seedRun();
    const sent: Sent = { texts: [], files: 0 };
    const outcomes: string[] = [];
    const r = runner(
      async ({ tools }) => {
        await tools.navigate(PAGE);
        outcomes.push(await tools.requestHuman('captcha'));
        return { raw: '{"items":[],"blocked":[]}', costUsd: null };
      },
      {
        humanBridge: createLiveHumanBridge({ dashboardBaseUrl: 'https://dash.example', pollMs: 10, waitMs: 100 }),
        humanWaitMs: 10_000,
      },
    );
    await r.startQueued(TEST_BUSINESS, delivery(sent));
    await r.drain();
    expect(outcomes).toEqual(['timeout']);
    expect(sent.texts[0]).toBe(
      `האתר shop.example ביקש לוודא שאני לא רובוט — לחץ כאן: https://dash.example/research/${runId}/live`,
    );
    const { rows } = await testDb().query(`SELECT findings, human_until FROM web_research_runs WHERE run_id = $1`, [runId]);
    expect(rows[0].findings.blocked).toEqual([{ site: 'shop.example', reason: 'captcha' }]);
    expect(rows[0].human_until).toBeNull();
    const live = await testDb().query(`SELECT 1 FROM web_live_frames WHERE run_id = $1`, [runId]);
    expect(live.rowCount).toBe(0);
  });

  it('a stop during the live wait ends it at once and the run is interrupted', async () => {
    const runId = await seedRun();
    const outcomes: string[] = [];
    const r = runner(
      async ({ tools }) => {
        await tools.navigate(PAGE);
        outcomes.push(await tools.requestHuman('captcha'));
        return { raw: '{"items":[],"blocked":[]}', costUsd: null };
      },
      { humanBridge: createLiveHumanBridge({ dashboardBaseUrl: 'https://dash.example', pollMs: 10, waitMs: 60_000 }) },
    );
    await r.startQueued(TEST_BUSINESS, delivery({ texts: [], files: 0 }));
    const end = Date.now() + 5_000;
    while (Date.now() < end) {
      const { rowCount } = await testDb().query(`SELECT 1 FROM web_live_frames WHERE run_id = $1`, [runId]);
      if ((rowCount ?? 0) > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const started = Date.now();
    r.stopAll('shutdown');
    await r.drain();
    // Well inside the 2 s stop grace: the wait itself was ended, not the agent aborted.
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(outcomes).toEqual(['timeout']);
    expect((await runRow(runId)).state).toBe('interrupted');
  });

  it('stale lease becomes interrupted and is delivered once (Review Focus 3)', async () => {
    const runId = await seedRun();
    await w((db) => claimRun(db, runId, 'a-dead-worker'));
    await testDb().query(`UPDATE web_research_runs SET lease_until = now() - interval '1 minute' WHERE run_id = $1`, [runId]);
    // A dead worker's live rows (M3): the sweep removes them with the run.
    await testDb().query(
      `INSERT INTO web_live_frames (business_id, run_id, frame, width, height) VALUES ($1, $2, '\\xff'::bytea, 1, 1)`,
      [TEST_BUSINESS, runId],
    );
    await testDb().query(
      `INSERT INTO web_live_commands (business_id, command_id, run_id, kind) VALUES ($1, 'c1', $2, 'done')`,
      [TEST_BUSINESS, runId],
    );
    const sent: Sent = { texts: [], files: 0 };
    const r = runner(async () => ({ raw: '', costUsd: null }));
    expect(await r.sweepStale(TEST_BUSINESS, delivery(sent))).toBe(1);
    const liveLeft =
      ((await testDb().query(`SELECT 1 FROM web_live_frames WHERE run_id = $1`, [runId])).rowCount ?? 0) +
      ((await testDb().query(`SELECT 1 FROM web_live_commands WHERE run_id = $1`, [runId])).rowCount ?? 0);
    expect(liveLeft).toBe(0);
    expect(await r.sweepStale(TEST_BUSINESS, delivery(sent))).toBe(0);
    const row = await runRow(runId);
    expect(row.state).toBe('interrupted');
    expect(row.delivered_at).not.toBeNull();
    expect(sent.texts).toHaveLength(1);
    expect(sent.texts[0]!.split('\n')[0]).toBe(INTERRUPTED_EMPTY_HE);
  });

  it('a run whose lease was taken over mid-run is not saved or delivered by the worker that lost it', async () => {
    const runId = await seedRun();
    const sent: Sent = { texts: [], files: 0 };
    const r = runner(
      async ({ tools, signal }) => {
        await tools.navigate(PAGE);
        // Another process swept it: the lease is no longer ours.
        await testDb().query(
          `UPDATE web_research_runs SET state = 'interrupted', lease_until = NULL, finished_at = now() WHERE run_id = $1`,
          [runId],
        );
        await new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
        return { raw: '', costUsd: null };
      },
      { heartbeatMs: 20 },
    );
    await r.startQueued(TEST_BUSINESS, delivery(sent));
    await r.drain();
    expect(sent.texts).toHaveLength(0);
    expect((await runRow(runId)).delivered_at).toBeNull();
  });

  it('search over the daily cap returns an error to the agent, not a crash', async () => {
    const runId = await seedRun();
    await testDb().query(
      `INSERT INTO business_runtime_settings (business_id, web_searches_per_day) VALUES ($1, 1)
       ON CONFLICT (business_id) DO UPDATE SET web_searches_per_day = 1`,
      [TEST_BUSINESS],
    );
    const seen: string[] = [];
    const r = runner(async ({ tools }) => {
      seen.push(`results:${(await tools.search('מקרר')).length}`);
      try {
        await tools.search('מקרר זול');
      } catch (error) {
        seen.push(toolErrorText(error));
      }
      return { raw: '{"items":[],"blocked":[]}', costUsd: null };
    });
    await r.startQueued(TEST_BUSINESS, delivery({ texts: [], files: 0 }));
    await r.drain();
    expect(seen[0]).toBe('results:1');
    expect(seen[1]).toMatch(/limit/);
    expect((await runRow(runId)).state).toBe('done');
    const { rows } = await testDb().query(`SELECT searches FROM web_research_runs WHERE run_id = $1`, [runId]);
    expect(rows[0].searches).toBe(1);
  });

  it('provenance passed to the gate is open_web after the first page', async () => {
    await seedRun();
    const seen: TrustLevel[] = [];
    const r = runner(async ({ tools, binding }) => {
      seen.push(binding.provenance);
      await tools.navigate(PAGE);
      seen.push(binding.provenance);
      return { raw: '{"items":[],"blocked":[]}', costUsd: null };
    });
    await r.startQueued(TEST_BUSINESS, delivery({ texts: [], files: 0 }));
    await r.drain();
    expect(seen).toEqual(['boss', 'open_web']);
    const { rows } = await testDb().query(`SELECT content_ingested FROM jobs WHERE job_id = $1`, [jobId]);
    expect(rows[0].content_ingested).toBe(true);
  });

  it('search results flip provenance too — they are third-party text', async () => {
    await seedRun();
    const seen: TrustLevel[] = [];
    const r = runner(async ({ tools, binding }) => {
      await tools.search('מקרר');
      seen.push(binding.provenance);
      return { raw: '{"items":[],"blocked":[]}', costUsd: null };
    });
    await r.startQueued(TEST_BUSINESS, delivery({ texts: [], files: 0 }));
    await r.drain();
    expect(seen).toEqual(['open_web']);
  });

  it('the gate binding lends a connection per decision, never holds one', async () => {
    await seedRun();
    let lent = 0;
    const r = runner(async ({ binding }) => {
      expect(binding.db).toBeUndefined();
      await binding.withDb!(async (db) => {
        lent += 1;
        expect(db.businessId).toBe(TEST_BUSINESS);
      });
      return { raw: '{"items":[],"blocked":[]}', costUsd: null };
    });
    await r.startQueued(TEST_BUSINESS, delivery({ texts: [], files: 0 }));
    await r.drain();
    expect(lent).toBe(1);
  });

  it('screenshot paths are under DOCUMENT_ROOT/web/<business>', async () => {
    const runId = await seedRun();
    const sent: Sent = { texts: [], files: 0 };
    const r = runner(async ({ tools }) => {
      await tools.navigate(PAGE);
      const { shotId } = await tools.screenshot();
      return { raw: findingsJson(shotId), costUsd: null };
    });
    await r.startQueued(TEST_BUSINESS, delivery(sent));
    await r.drain();
    const { rows } = await testDb().query(`SELECT shot_id, stored_path, sha256 FROM web_screenshots WHERE run_id = $1`, [runId]);
    expect(rows).toHaveLength(1);
    const full = join(config.documentRoot, rows[0].stored_path);
    expect(full).toBe(join(webShotDir(TEST_BUSINESS), runId, `${rows[0].shot_id}.png`));
    expect(existsSync(full)).toBe(true);
    // The shot is the one the item named, so it went out with the text.
    expect(sent.files).toBe(1);
  });

  it('a screenshot request is handed on after delivery when the run asked for one', async () => {
    const run = await w((db) =>
      createRun(db, { jobId, question: 'מחיר מקרר', constraints: null, maxSites: 3, sendScreenshotTo: '+972541234567' }),
    );
    const asked: string[] = [];
    const r = runner(
      async ({ tools }) => {
        await tools.navigate(PAGE);
        const { shotId } = await tools.screenshot();
        return { raw: findingsJson(shotId), costUsd: null };
      },
      { onScreenshotRequest: async (businessId, req, shotId) => void asked.push(`${businessId}:${req.runId}:${shotId}`) },
    );
    await r.startQueued(TEST_BUSINESS, delivery({ texts: [], files: 0 }));
    await r.drain();
    expect(asked).toHaveLength(1);
    expect(asked[0]!.startsWith(`${TEST_BUSINESS}:${run.runId}:`)).toBe(true);
  });

  it('request_human is skipped until the live view exists, and the default bridge says so', async () => {
    await seedRun();
    const outcomes: string[] = [];
    const r = runner(async ({ tools }) => {
      await tools.navigate(PAGE);
      outcomes.push(await tools.requestHuman('captcha'));
      return { raw: '{"items":[],"blocked":[]}', costUsd: null };
    });
    await r.startQueued(TEST_BUSINESS, delivery({ texts: [], files: 0 }));
    await r.drain();
    expect(outcomes).toEqual(['skipped']);
  });

  it('unparseable findings end the run failed with a reason, and the owner hears it', async () => {
    const runId = await seedRun();
    const sent: Sent = { texts: [], files: 0 };
    const r = runner(async () => ({ raw: 'no json here', costUsd: null }));
    await r.startQueued(TEST_BUSINESS, delivery(sent));
    await r.drain();
    const row = await runRow(runId);
    expect(row.state).toBe('failed');
    expect(row.reason).not.toBeNull();
    expect(sent.texts).toHaveLength(1);
  });
});
