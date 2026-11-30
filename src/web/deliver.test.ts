import { createHash } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { config } from '../config.js';
import { __setAppPoolMaxForTest, closePool, withBusiness } from '../db/pool.js';
import { saveActionUpdateSettings } from '../governance/action-update-settings.js';
import { resetDatabase, testDb, TEST_BUSINESS } from '../test/db.js';
import type { BossMessenger } from '../whatsapp/messenger.js';
import { webShotDir } from '../tenancy/paths.js';
import {
  deliverResearch,
  FAILED_HE,
  INTERRUPTED_EMPTY_HE,
  INTERRUPTED_HE,
  INTERRUPTED_SHOTS_HE,
  MAX_WHATSAPP_SHOTS,
  NO_FINDINGS,
  NO_RESULTS_HE,
  type WithDb,
} from './deliver.js';
import type { VerifiedFindings } from './findings.js';
import { createRun, insertScreenshot, saveFindings, type ResearchRun } from './store.js';

const w = <T>(fn: Parameters<typeof withBusiness<T>>[1]) => withBusiness(TEST_BUSINESS, fn);
const scope: WithDb = (fn) => withBusiness(TEST_BUSINESS, fn);

interface Sent {
  texts: string[];
  files: { filename: string; caption: string; bytes: Buffer }[];
  mails: { subject: string; body: string }[];
}

function seams(sent: Sent, opts: { files?: boolean; fail?: 'email' | 'whatsapp' } = {}) {
  const messenger: BossMessenger = {
    channel: 'whatsapp',
    async send({ text }) {
      if (opts.fail === 'whatsapp') throw new Error('bridge down');
      sent.texts.push(text);
      return { ok: true };
    },
    ...(opts.files !== false
      ? {
          async sendFile({ filename, caption, bytes }: { filename: string; caption: string; bytes: Buffer }) {
            sent.files.push({ filename, caption, bytes });
            return { ok: true };
          },
        }
      : {}),
  };
  const notify = {
    async sendAlert(subject: string, body: string) {
      if (opts.fail === 'email') return { ok: false, error: 'smtp' };
      sent.mails.push({ subject, body });
      return { ok: true };
    },
  };
  return { messenger, notify, dashboardBaseUrl: 'https://dash.example', timeoutMs: 200 };
}

async function finishedRun(state: 'done' | 'interrupted' | 'failed', reason: string | null = null): Promise<ResearchRun> {
  const run = await w((db) =>
    createRun(db, { jobId: 'J-1', question: 'מחיר מקרר', constraints: null, maxSites: 3, sendScreenshotTo: null }),
  );
  await w((db) => saveFindings(db, run.runId, {}, state, reason));
  return { ...run, state, reason };
}

async function shot(runId: string, body = 'png-bytes'): Promise<string> {
  const shotId = `SHOT${Math.random().toString(36).slice(2, 10)}`;
  const dir = join(webShotDir(TEST_BUSINESS), runId);
  await mkdir(dir, { recursive: true });
  const bytes = Buffer.from(body);
  await writeFile(join(dir, `${shotId}.png`), bytes);
  await w((db) =>
    insertScreenshot(db, {
      shotId,
      runId,
      url: 'https://shop.example/a',
      title: 'מקרר',
      storedPath: join('web', TEST_BUSINESS, runId, `${shotId}.png`),
      sha256: createHash('sha256').update(bytes).digest('hex'),
    }),
  );
  return shotId;
}

function findings(shotIds: (string | null)[]): VerifiedFindings {
  return {
    items: shotIds.map((shotId, i) => ({
      site: `אתר ${i + 1}`,
      url: `https://shop${i}.example/`,
      title: 'מקרר',
      price: { text: `${1000 + i} ₪`, currency: 'ILS', amount: 1000 + i },
      priceUnverified: false,
      details: [],
      shotId,
    })),
    blocked: [],
    sortedByPrice: true,
    truncated: false,
  };
}

beforeEach(async () => {
  await resetDatabase();
  await w((db) => saveActionUpdateSettings(db, { toWhatsApp: true, toEmail: true, toScreen: true }, { updatedBy: 'test' }));
});
afterEach(async () => {
  await rm(webShotDir(TEST_BUSINESS), { recursive: true, force: true });
});
afterAll(async () => {
  await closePool();
});

describe('deliverResearch', () => {
  it('sends WhatsApp text, up to three screenshots and an email, each carrying the run id and the link', async () => {
    const run = await finishedRun('done');
    const ids = [await shot(run.runId), await shot(run.runId), await shot(run.runId), await shot(run.runId)];
    const sent: Sent = { texts: [], files: [], mails: [] };
    const result = await deliverResearch(scope, run, findings(ids), seams(sent));
    expect(result).toEqual({ delivered: true, email: 'sent', whatsapp: 'sent', shotsSent: MAX_WHATSAPP_SHOTS });
    expect(sent.texts).toHaveLength(1);
    expect(sent.texts[0]).toContain(`מזהה עדכון: ${run.runId}`);
    expect(sent.texts[0]).toContain('https://dash.example/research');
    expect(sent.files.map((f) => f.filename)).toEqual(ids.slice(0, 3).map((id) => `${id}.png`));
    expect(sent.mails).toHaveLength(1);
    expect(sent.mails[0]!.body).toContain(`מזהה עדכון: ${run.runId}`);
    const { rows } = await testDb().query(`SELECT delivered_at FROM web_research_runs WHERE run_id = $1`, [run.runId]);
    expect(rows[0].delivered_at).not.toBeNull();
  });

  it('delivers once: a second call sends nothing', async () => {
    const run = await finishedRun('done');
    const sent: Sent = { texts: [], files: [], mails: [] };
    await deliverResearch(scope, run, NO_FINDINGS, seams(sent));
    const again = await deliverResearch(scope, run, NO_FINDINGS, seams(sent));
    expect(again).toEqual({ delivered: false });
    expect(sent.texts).toHaveLength(1);
    expect(sent.mails).toHaveLength(1);
  });

  it('an interrupted run opens with the interruption sentence', async () => {
    const run = await finishedRun('interrupted');
    const sent: Sent = { texts: [], files: [], mails: [] };
    await deliverResearch(scope, run, findings([null]), seams(sent));
    expect(sent.texts[0]!.split('\n')[0]).toBe(INTERRUPTED_HE);
  });

  it('a failed run says so with its reason and sends no screenshot', async () => {
    const run = await finishedRun('failed', 'הדפדפן נותק');
    const id = await shot(run.runId);
    const sent: Sent = { texts: [], files: [], mails: [] };
    await deliverResearch(scope, run, findings([id]), seams(sent));
    expect(sent.texts[0]).toContain(FAILED_HE);
    expect(sent.texts[0]).toContain('הדפדפן נותק');
    expect(sent.files).toHaveLength(0);
  });

  it('a screenshot whose file changed on disk is not sent', async () => {
    const run = await finishedRun('done');
    const id = await shot(run.runId);
    await writeFile(join(webShotDir(TEST_BUSINESS), run.runId, `${id}.png`), 'tampered');
    const sent: Sent = { texts: [], files: [], mails: [] };
    const result = await deliverResearch(scope, run, findings([id]), seams(sent));
    expect(result).toMatchObject({ shotsSent: 0 });
    expect(sent.files).toHaveLength(0);
  });

  it('a failing channel is recorded, never thrown, and does not cost the other', async () => {
    const run = await finishedRun('done');
    const sent: Sent = { texts: [], files: [], mails: [] };
    const result = await deliverResearch(scope, run, NO_FINDINGS, seams(sent, { fail: 'whatsapp' }));
    expect(result).toMatchObject({ email: 'sent', whatsapp: 'failed' });
    const { rows } = await testDb().query(
      `SELECT reason FROM audit_log WHERE business_id = $1 AND reason LIKE 'web_research_delivered:%'`,
      [TEST_BUSINESS],
    );
    expect(rows.map((r) => r.reason)).toEqual(['web_research_delivered:done:email=sent:whatsapp=failed:shots=0']);
  });

  it('a chosen channel with no seam is skipped_not_connected; an unchosen one stays null', async () => {
    await w((db) => saveActionUpdateSettings(db, { toWhatsApp: true, toEmail: false, toScreen: true }, { updatedBy: 'test' }));
    const run = await finishedRun('done');
    const result = await deliverResearch(scope, run, NO_FINDINGS, { messenger: null, notify: null, dashboardBaseUrl: 'https://d', timeoutMs: 100 });
    expect(result).toEqual({ delivered: true, email: null, whatsapp: 'skipped_not_connected', shotsSent: 0 });
  });

  it('screenshots are skipped when the messenger cannot send files; the text still goes', async () => {
    const run = await finishedRun('done');
    const id = await shot(run.runId);
    const sent: Sent = { texts: [], files: [], mails: [] };
    const result = await deliverResearch(scope, run, findings([id]), seams(sent, { files: false }));
    expect(result).toMatchObject({ whatsapp: 'sent', shotsSent: 0 });
    expect(sent.texts).toHaveLength(1);
  });

  it('an interrupted run with no items but captured pages sends those pages, not an empty list (R5)', async () => {
    const run = await finishedRun('interrupted');
    const ids = [await shot(run.runId), await shot(run.runId), await shot(run.runId), await shot(run.runId)];
    const sent: Sent = { texts: [], files: [], mails: [] };
    const result = await deliverResearch(scope, run, NO_FINDINGS, seams(sent));
    const lines = sent.texts[0]!.split('\n');
    expect(lines[0]).toBe(INTERRUPTED_SHOTS_HE);
    expect(sent.texts[0]).not.toContain(INTERRUPTED_HE);
    expect(sent.texts[0]).toContain('מקרר — https://shop.example/a');
    expect(result).toMatchObject({ shotsSent: MAX_WHATSAPP_SHOTS });
    expect(sent.files).toHaveLength(MAX_WHATSAPP_SHOTS);
    expect(ids).toHaveLength(4);
  });

  it('an interrupted run with nothing at all says it stopped before anything was gathered (R5)', async () => {
    const run = await finishedRun('interrupted');
    const sent: Sent = { texts: [], files: [], mails: [] };
    await deliverResearch(scope, run, NO_FINDINGS, seams(sent));
    expect(sent.texts[0]!.split('\n')[0]).toBe(INTERRUPTED_EMPTY_HE);
    expect(sent.texts[0]).not.toContain(INTERRUPTED_HE);
    expect(sent.files).toHaveLength(0);
  });

  it('a done run with no items says no results were found', async () => {
    const run = await finishedRun('done');
    const sent: Sent = { texts: [], files: [], mails: [] };
    await deliverResearch(scope, run, NO_FINDINGS, seams(sent));
    expect(sent.texts[0]!.split('\n')).toContain(NO_RESULTS_HE);
  });

  it('holds no connection across the sends: a messenger that needs one gets it from a pool of one', async () => {
    const run = await finishedRun('done');
    await __setAppPoolMaxForTest(1);
    try {
      const sent: Sent = { texts: [], files: [], mails: [] };
      const base = seams(sent);
      const messenger: BossMessenger = {
        channel: 'whatsapp',
        async send(input) {
          // The real messenger records each attempt on a connection of its own.
          await withBusiness(TEST_BUSINESS, (db) => db.query('SELECT 1'));
          return base.messenger.send(input);
        },
      };
      const result = await deliverResearch(scope, run, NO_FINDINGS, { ...base, messenger, timeoutMs: 2_000 });
      expect(result).toMatchObject({ whatsapp: 'sent' });
    } finally {
      await __setAppPoolMaxForTest(config.databasePoolMax);
    }
  });

  it('a claim that throws is logged and nothing is sent, never thrown', async () => {
    const run = await finishedRun('done');
    const sent: Sent = { texts: [], files: [], mails: [] };
    const broken: WithDb = async () => {
      throw new Error('pool exhausted');
    };
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await deliverResearch(broken, run, NO_FINDINGS, seams(sent))).toEqual({ delivered: false });
    } finally {
      errors.mockRestore();
    }
    expect(sent.texts).toHaveLength(0);
  });

  it('uses the documented root', () => {
    expect(webShotDir(TEST_BUSINESS).startsWith(config.documentRoot)).toBe(true);
  });
});
