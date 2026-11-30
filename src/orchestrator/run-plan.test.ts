/**
 * Task 12: `attachScreenshotId` in `runPlan`. A screenshot goes out on an
 * owner-initiated WhatsApp only from the job the research run itself bound
 * (`web_research_runs.screenshot_job_id`), for a shot of that run. Anything
 * else is refused for the whole plan before a byte is read or an adapter is
 * called — and the refusal's code proves it was this check, not an earlier one.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closePool, withBusiness } from '../db/pool.js';
import { Plan } from '../domain/plan.js';
import { resetDatabase, TEST_BUSINESS, testDb } from '../test/db.js';
import { SHOT_RECIPIENT, cleanShots, confirmAndRun, installShotCharter, seedResearchShot } from '../test/research-screenshot.js';
import { buildScreenshotQuestion } from '../web/screenshot-question.js';
import { saveInstruction } from '../governance/instructions.js';
import { createConfirmation } from '../governance/instruction-confirmations.js';
import { createJob, transition } from './jobs.js';
import { bindPlanToJob, planHashOf } from './plan-store.js';

beforeEach(async () => {
  await resetDatabase();
});
afterEach(async () => {
  await cleanShots();
});
afterAll(async () => {
  await closePool();
});

/** A boss job of its own, confirmed, whose plan names `input` — not the research binding. */
async function unrelatedJob(bundle: Awaited<ReturnType<typeof installShotCharter>>, input: Record<string, unknown>): Promise<string> {
  const plan = Plan.parse({
    goal: 'לשלוח צילום',
    steps: [{ id: 's1', agent: 'comms.whatsapp', intent: 'send', toolName: 'wa.send_message', input, expectedActionClass: 'whatsapp.initiate' }],
  });
  const job = await withBusiness(TEST_BUSINESS, (db) => createJob(db, { charterVersion: bundle.charterVersion, provenance: 'boss' }));
  await withBusiness(TEST_BUSINESS, async (db) => {
    await saveInstruction(db, { jobId: job.jobId, text: `תשלחי ל-${SHOT_RECIPIENT}`, textOrigin: 'typed' });
    for (const to of ['understand', 'plan'] as const) await transition(db, job.jobId, { to, actor: 'orchestrator', reason: 'setup' });
    await bindPlanToJob(db, job.jobId, plan);
    await createConfirmation(db, {
      jobId: job.jobId,
      options: [{ label: 'x', planHash: planHashOf(plan), plan, contactSource: null }],
      presentedText: 'q',
      channel: 'dashboard',
    });
  });
  return job.jobId;
}

describe('attachScreenshotId in runPlan', () => {
  it('runPlan refuses attachScreenshotId on an unrelated job', async () => {
    const bundle = await installShotCharter();
    const seed = await seedResearchShot(bundle);
    // The research run IS bound — to a different job.
    const built = await withBusiness(TEST_BUSINESS, (db) => buildScreenshotQuestion(db, seed.run, seed.shotId, 'whatsapp'));
    expect('jobId' in built).toBe(true);
    const jobId = await unrelatedJob(bundle, { to: SHOT_RECIPIENT, body: 'צילום', attachScreenshotId: seed.shotId });
    const { result, calls } = await confirmAndRun(bundle, jobId);
    expect(result).toMatchObject({ status: 'rejected', code: 'wa_screenshot_not_bound' });
    expect(calls).toHaveLength(0);
  });

  it('positive control: the bound job sends, with no resolved attachment handed by runPlan', async () => {
    const bundle = await installShotCharter();
    const seed = await seedResearchShot(bundle);
    const built = await withBusiness(TEST_BUSINESS, (db) => buildScreenshotQuestion(db, seed.run, seed.shotId, 'whatsapp'));
    if (!('jobId' in built)) throw new Error('refused');
    const { result, calls } = await confirmAndRun(bundle, built.jobId);
    expect(result.status).toBe('done');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.input).toMatchObject({ attachScreenshotId: seed.shotId });
    // The adapter reads and re-hashes the PNG itself; runPlan hands no bytes.
    expect(calls[0]!.attachments).toHaveLength(0);
  });

  it('refuses a step naming both a screenshot and a stored document', async () => {
    const bundle = await installShotCharter();
    const seed = await seedResearchShot(bundle);
    const built = await withBusiness(TEST_BUSINESS, (db) => buildScreenshotQuestion(db, seed.run, seed.shotId, 'whatsapp'));
    if (!('jobId' in built)) throw new Error('refused');
    // Rewrite the bound job's plan to carry both — as a model-written plan could.
    const plan = Plan.parse({
      goal: 'לשלוח צילום',
      steps: [{
        id: 's1', agent: 'comms.whatsapp', intent: 'send', toolName: 'wa.send_message', expectedActionClass: 'whatsapp.initiate',
        input: { to: SHOT_RECIPIENT, body: 'צילום', attachScreenshotId: seed.shotId, attachDocumentId: 'DOC-1', conversationId: 'CONV-1' },
      }],
    });
    await testDb().query('UPDATE job_plans SET plan = $3, plan_hash = $4 WHERE business_id = $1 AND job_id = $2', [
      TEST_BUSINESS, built.jobId, JSON.stringify(plan), planHashOf(plan),
    ]);
    await testDb().query(
      `UPDATE instruction_confirmations SET options = jsonb_set(options, '{0}', $3::jsonb) WHERE business_id = $1 AND job_id = $2`,
      [TEST_BUSINESS, built.jobId, JSON.stringify({ label: 'x', planHash: planHashOf(plan), plan, contactSource: null })],
    );
    const { result, calls } = await confirmAndRun(bundle, built.jobId);
    expect(result).toMatchObject({ status: 'rejected', code: 'wa_attachment_conflict' });
    expect(calls).toHaveLength(0);
  });
});
