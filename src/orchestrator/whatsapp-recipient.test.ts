import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closePool, withBusiness } from '../db/pool.js';
import type { PlanStep } from '../domain/plan.js';
import { WA_ATTACHMENT_CONFLICT_HE, WA_SCREENSHOT_NOT_BOUND_HE } from '../domain/wa-attachment.js';
import { resetDatabase, TEST_BUSINESS } from '../test/db.js';
import { SHOT_RECIPIENT, cleanShots, installShotCharter, seedResearchShot } from '../test/research-screenshot.js';
import { buildScreenshotQuestion } from '../web/screenshot-question.js';
import { WA_RECIPIENT_REFUSAL, waStepProblem } from './whatsapp-recipient.js';

beforeEach(async () => {
  await resetDatabase();
});
afterEach(async () => {
  await cleanShots();
});
afterAll(async () => {
  await closePool();
});

const TYPED = { text: `תשלחי ל-${SHOT_RECIPIENT}`, textOrigin: 'typed' as const };

function step(input: Record<string, unknown>): PlanStep {
  return { id: 's1', agent: 'comms.whatsapp', intent: 'send', toolName: 'wa.send_message', input, dependsOn: [], expectedActionClass: null };
}

describe('waStepProblem — attachScreenshotId', () => {
  it('accepts a screenshot only on the job the research run bound', async () => {
    const bundle = await installShotCharter();
    const seed = await seedResearchShot(bundle);
    const built = await withBusiness(TEST_BUSINESS, (db) => buildScreenshotQuestion(db, seed.run, seed.shotId, 'whatsapp'));
    if (!('jobId' in built)) throw new Error('refused');
    const s = step({ to: SHOT_RECIPIENT, body: 'x', attachScreenshotId: seed.shotId });

    const bound = await withBusiness(TEST_BUSINESS, (db) => waStepProblem(db, s, { ...TYPED, jobId: built.jobId }));
    expect(bound).toBeNull();
    const noJob = await withBusiness(TEST_BUSINESS, (db) => waStepProblem(db, s, TYPED));
    expect(noJob?.reason).toBe(WA_SCREENSHOT_NOT_BOUND_HE);
    const otherJob = await withBusiness(TEST_BUSINESS, (db) => waStepProblem(db, s, { ...TYPED, jobId: seed.researchJobId }));
    expect(otherJob?.reason).toBe(WA_SCREENSHOT_NOT_BOUND_HE);
  });

  it('refuses a screenshot beside a stored document, and on a conversation reply', async () => {
    const bundle = await installShotCharter();
    const seed = await seedResearchShot(bundle);
    const built = await withBusiness(TEST_BUSINESS, (db) => buildScreenshotQuestion(db, seed.run, seed.shotId, 'whatsapp'));
    if (!('jobId' in built)) throw new Error('refused');
    const both = step({ to: SHOT_RECIPIENT, body: 'x', attachScreenshotId: seed.shotId, attachDocumentId: 'DOC-1' });
    expect((await withBusiness(TEST_BUSINESS, (db) => waStepProblem(db, both, { ...TYPED, jobId: built.jobId })))?.reason)
      .toBe(WA_ATTACHMENT_CONFLICT_HE);
    const reply = step({ to: SHOT_RECIPIENT, body: 'x', attachScreenshotId: seed.shotId, conversationId: 'CONV-1' });
    expect((await withBusiness(TEST_BUSINESS, (db) => waStepProblem(db, reply, { ...TYPED, jobId: built.jobId })))?.reason)
      .toBe(WA_SCREENSHOT_NOT_BOUND_HE);
  });

  it('still checks the recipient on a bound screenshot step', async () => {
    const bundle = await installShotCharter();
    const seed = await seedResearchShot(bundle);
    const built = await withBusiness(TEST_BUSINESS, (db) => buildScreenshotQuestion(db, seed.run, seed.shotId, 'whatsapp'));
    if (!('jobId' in built)) throw new Error('refused');
    const s = step({ to: '+972509999999', body: 'x', attachScreenshotId: seed.shotId });
    const r = await withBusiness(TEST_BUSINESS, (db) => waStepProblem(db, s, { ...TYPED, jobId: built.jobId }));
    expect(r?.reason).toBe(WA_RECIPIENT_REFUSAL);
  });
});
