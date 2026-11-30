import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closePool, withBusiness } from '../db/pool.js';
import { resetDatabase, TEST_BUSINESS, testDb } from '../test/db.js';
import {
  SHOT_RECIPIENT,
  SHOT_TITLE,
  SHOT_URL,
  cleanShots,
  confirmAndRun,
  installShotCharter,
  seedResearchShot,
} from '../test/research-screenshot.js';
import { WA_RECIPIENT_REFUSAL } from '../orchestrator/whatsapp-recipient.js';
import { askScreenshotQuestion, buildScreenshotQuestion, SCREENSHOT_REFUSED_PREFIX } from './screenshot-question.js';
import { screenshotOfJob } from './store.js';
import type { BossMessenger } from '../whatsapp/messenger.js';

beforeEach(async () => {
  await resetDatabase();
});
afterEach(async () => {
  await cleanShots();
});
afterAll(async () => {
  await closePool();
});

const CLEAN_TITLE = 'טיסה לאילת — חברת התעופה';

async function jobCount(): Promise<number> {
  const { rows } = await testDb().query<{ n: string }>('SELECT count(*) AS n FROM jobs WHERE business_id = $1', [TEST_BUSINESS]);
  return Number(rows[0]!.n);
}

describe('buildScreenshotQuestion', () => {
  it('question is built only for a valid recipient', async () => {
    const bundle = await installShotCharter();
    const seed = await seedResearchShot(bundle);
    const built = await withBusiness(TEST_BUSINESS, (db) => buildScreenshotQuestion(db, seed.run, seed.shotId, 'whatsapp'));
    if (!('jobId' in built)) throw new Error(`refused: ${built.refused}`);

    const { rows: jobs } = await testDb().query(
      'SELECT provenance, phase FROM jobs WHERE business_id = $1 AND job_id = $2',
      [TEST_BUSINESS, built.jobId],
    );
    expect(jobs[0]).toMatchObject({ provenance: 'boss', phase: 'plan' });
    const { rows: instr } = await testDb().query(
      'SELECT text, text_origin FROM boss_instructions WHERE business_id = $1 AND job_id = $2',
      [TEST_BUSINESS, built.jobId],
    );
    expect(instr[0]).toMatchObject({ text: `תמצאי טיסה לאילת ותשלחי צילום ל-${SHOT_RECIPIENT}`, text_origin: 'typed' });
    const { rows: plans } = await testDb().query<{ plan: { steps: { toolName: string; input: Record<string, unknown> }[] } }>(
      'SELECT plan FROM job_plans WHERE business_id = $1 AND job_id = $2',
      [TEST_BUSINESS, built.jobId],
    );
    expect(plans[0]!.plan.steps).toHaveLength(1);
    expect(plans[0]!.plan.steps[0]).toMatchObject({
      toolName: 'wa.send_message',
      input: { to: SHOT_RECIPIENT, body: `${CLEAN_TITLE} — ${SHOT_URL}`, attachScreenshotId: seed.shotId },
    });
    const { rows: conf } = await testDb().query<{ state: string; channel: string; presented_text: string }>(
      'SELECT state, channel, presented_text FROM instruction_confirmations WHERE business_id = $1 AND job_id = $2',
      [TEST_BUSINESS, built.jobId],
    );
    expect(conf[0]).toMatchObject({ state: 'pending', channel: 'whatsapp' });
    expect(conf[0]!.presented_text).toContain(`יישלח צילום: ${CLEAN_TITLE}`);
    expect(conf[0]!.presented_text).toContain(SHOT_URL);
    const { rows: run } = await testDb().query<{ screenshot_job_id: string | null }>(
      'SELECT screenshot_job_id FROM web_research_runs WHERE business_id = $1 AND run_id = $2',
      [TEST_BUSINESS, seed.run.runId],
    );
    expect(run[0]!.screenshot_job_id).toBe(built.jobId);
  });

  it('refuses a recipient only heard in a recording: no job, no question, no binding', async () => {
    const bundle = await installShotCharter();
    const seed = await seedResearchShot(bundle, { textOrigin: 'transcribed' });
    const before = await jobCount();
    const built = await withBusiness(TEST_BUSINESS, (db) => buildScreenshotQuestion(db, seed.run, seed.shotId, 'whatsapp'));
    // The refusal is the recipient rule's own sentence: the check ran.
    expect(built).toEqual({ refused: WA_RECIPIENT_REFUSAL });
    expect(await jobCount()).toBe(before);
    const { rows } = await testDb().query('SELECT 1 FROM instruction_confirmations WHERE business_id = $1', [TEST_BUSINESS]);
    expect(rows).toHaveLength(0);
    const { rows: run } = await testDb().query<{ screenshot_job_id: string | null }>(
      'SELECT screenshot_job_id FROM web_research_runs WHERE business_id = $1 AND run_id = $2',
      [TEST_BUSINESS, seed.run.runId],
    );
    expect(run[0]!.screenshot_job_id).toBeNull();
  });

  it('refuses a screenshot of another run, and a second question for the same run', async () => {
    const bundle = await installShotCharter();
    const a = await seedResearchShot(bundle);
    const b = await seedResearchShot(bundle);
    const foreign = await withBusiness(TEST_BUSINESS, (db) => buildScreenshotQuestion(db, a.run, b.shotId, 'whatsapp'));
    expect('refused' in foreign).toBe(true);

    const first = await withBusiness(TEST_BUSINESS, (db) => buildScreenshotQuestion(db, a.run, a.shotId, 'whatsapp'));
    expect('jobId' in first).toBe(true);
    const before = await jobCount();
    const second = await withBusiness(TEST_BUSINESS, (db) => buildScreenshotQuestion(db, a.run, a.shotId, 'whatsapp'));
    expect('refused' in second).toBe(true);
    expect(await jobCount()).toBe(before);
  });
});

describe('screenshotOfJob', () => {
  it('is non-null only for the run\'s screenshot job and a shot of that run', async () => {
    const bundle = await installShotCharter();
    const a = await seedResearchShot(bundle);
    const b = await seedResearchShot(bundle);
    const built = await withBusiness(TEST_BUSINESS, (db) => buildScreenshotQuestion(db, a.run, a.shotId, 'whatsapp'));
    if (!('jobId' in built)) throw new Error('refused');
    const bound = await withBusiness(TEST_BUSINESS, (db) => screenshotOfJob(db, built.jobId, a.shotId));
    expect(bound).toMatchObject({ title: SHOT_TITLE, url: SHOT_URL });
    expect(await withBusiness(TEST_BUSINESS, (db) => screenshotOfJob(db, built.jobId, b.shotId))).toBeNull();
    expect(await withBusiness(TEST_BUSINESS, (db) => screenshotOfJob(db, a.researchJobId, a.shotId))).toBeNull();
    expect(await withBusiness('other-business', (db) => screenshotOfJob(db, built.jobId, a.shotId))).toBeNull();
  });
});

describe('the yes-window', () => {
  it('the yes-window counts from the confirmation, not from when the research ran', async () => {
    const bundle = await installShotCharter();
    const seed = await seedResearchShot(bundle);
    const built = await withBusiness(TEST_BUSINESS, (db) => buildScreenshotQuestion(db, seed.run, seed.shotId, 'whatsapp'));
    if (!('jobId' in built)) throw new Error('refused');
    // Research and question both three days old; the "כן" is fresh.
    await testDb().query(
      `UPDATE jobs SET created_at = now() - interval '3 days' WHERE business_id = $1`,
      [TEST_BUSINESS],
    );
    const fresh = await confirmAndRun(bundle, built.jobId, { decidedHoursAgo: 0 });
    expect(fresh.result.status).toBe('done');
    expect(fresh.calls).toHaveLength(1);
  });

  it('a "כן" older than 24 hours does not send', async () => {
    const bundle = await installShotCharter();
    const seed = await seedResearchShot(bundle);
    const built = await withBusiness(TEST_BUSINESS, (db) => buildScreenshotQuestion(db, seed.run, seed.shotId, 'whatsapp'));
    if (!('jobId' in built)) throw new Error('refused');
    const stale = await confirmAndRun(bundle, built.jobId, { decidedHoursAgo: 25 });
    expect(stale.result.status).not.toBe('done');
    expect(stale.calls).toHaveLength(0);
  });
});

describe('askScreenshotQuestion', () => {
  function messenger(): BossMessenger & { sent: string[] } {
    const sent: string[] = [];
    return {
      channel: 'whatsapp',
      sent,
      async send(input) {
        sent.push(input.text);
        return { ok: true };
      },
    };
  }

  it('sends the question and marks it delivered', async () => {
    const bundle = await installShotCharter();
    const seed = await seedResearchShot(bundle);
    const m = messenger();
    await askScreenshotQuestion(TEST_BUSINESS, seed.run, seed.shotId, m);
    expect(m.sent).toHaveLength(1);
    expect(m.sent[0]).toContain(`יישלח צילום: ${CLEAN_TITLE}`);
    const { rows } = await testDb().query<{ delivered_at: Date | null }>(
      'SELECT delivered_at FROM instruction_confirmations WHERE business_id = $1',
      [TEST_BUSINESS],
    );
    expect(rows[0]!.delivered_at).not.toBeNull();
  });

  it('tells the owner in one line why there is no question', async () => {
    const bundle = await installShotCharter();
    const seed = await seedResearchShot(bundle, { textOrigin: 'transcribed' });
    const m = messenger();
    await askScreenshotQuestion(TEST_BUSINESS, seed.run, seed.shotId, m);
    expect(m.sent).toEqual([`${SCREENSHOT_REFUSED_PREFIX} ${WA_RECIPIENT_REFUSAL}`]);
  });
});
