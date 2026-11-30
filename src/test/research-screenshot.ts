/**
 * Test seed for Task 12: a finished web research run whose instruction asked
 * for its screenshot to be sent on WhatsApp, with one screenshot file on disk
 * and its `web_screenshots` row. Shared by the screenshot-question and runPlan
 * tests so both build the very same world.
 */
import { createHash } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ulid } from 'ulid';
import { buildWhatsAppContactsAmendment } from '../charter/amend-whatsapp-contacts.js';
import { signCharter } from '../charter/sign.js';
import { installCharter } from '../charter/store.js';
import { withBusiness } from '../db/pool.js';
import type { PolicyBundle } from '../domain/policy.js';
import type { InstructionTextOrigin } from '../governance/typed-recipients.js';
import { saveInstruction } from '../governance/instructions.js';
import type { ConnectionBinding } from '../domain/connection.js';
import { browserAdapter } from '../orchestrator/adapters/browser.js';
import { AdapterRegistry } from '../orchestrator/adapters/registry.js';
import type { AdapterCall, ExternalAdapter } from '../orchestrator/adapters/types.js';
import { envCredentials } from '../orchestrator/credentials.js';
import { createJob, loadJob, transition } from '../orchestrator/jobs.js';
import { loadPlanBody } from '../orchestrator/plan-store.js';
import { runPlan, type RunPlanResult } from '../orchestrator/run-plan.js';
import { webShotDir } from '../tenancy/paths.js';
import { createRun, insertScreenshot, loadRun, saveFindings, type ResearchRun } from '../web/store.js';
import { TEST_BUSINESS, testDb } from './db.js';
import { buildCharter } from './fixtures.js';

export const SHOT_RECIPIENT = '+972501234567';
export const SHOT_TITLE = 'טיסה לאילת — ‮חברת התעופה';
export const SHOT_URL = 'https://flights.example/eilat';

export const sha256 = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

export interface ResearchShotSeed {
  bundle: PolicyBundle;
  run: ResearchRun;
  shotId: string;
  bytes: Buffer;
  researchJobId: string;
}

/** Installs the charter (with the signed whatsapp-contacts connection) once per test. */
export async function installShotCharter(): Promise<PolicyBundle> {
  const base = buildCharter();
  await withBusiness(TEST_BUSINESS, (db) => installCharter(db, base));
  return withBusiness(TEST_BUSINESS, (db) =>
    installCharter(db, signCharter(buildWhatsAppContactsAmendment(base, new Date()), { signedByPersonId: 'owner', method: 'dashboard_click' })),
  );
}

export async function seedResearchShot(
  bundle: PolicyBundle,
  opts: { textOrigin?: InstructionTextOrigin; to?: string; title?: string } = {},
): Promise<ResearchShotSeed> {
  const to = opts.to ?? SHOT_RECIPIENT;
  const researchJob = await withBusiness(TEST_BUSINESS, (db) =>
    createJob(db, { charterVersion: bundle.charterVersion, provenance: 'boss', title: 'מחקר' }),
  );
  await withBusiness(TEST_BUSINESS, (db) =>
    saveInstruction(db, {
      jobId: researchJob.jobId,
      text: `תמצאי טיסה לאילת ותשלחי צילום ל-${to}`,
      textOrigin: opts.textOrigin ?? 'typed',
    }),
  );
  const created = await withBusiness(TEST_BUSINESS, (db) =>
    createRun(db, { jobId: researchJob.jobId, question: 'טיסה לאילת', constraints: null, maxSites: 3, sendScreenshotTo: to }),
  );
  const shotId = ulid();
  const bytes = Buffer.from(`png bytes of ${shotId}`);
  const dir = join(webShotDir(TEST_BUSINESS), created.runId);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${shotId}.png`), bytes);
  await withBusiness(TEST_BUSINESS, async (db) => {
    await insertScreenshot(db, {
      shotId,
      runId: created.runId,
      url: SHOT_URL,
      title: opts.title ?? SHOT_TITLE,
      storedPath: join('web', TEST_BUSINESS, created.runId, `${shotId}.png`),
      sha256: sha256(bytes),
    });
    await saveFindings(db, created.runId, { items: [] }, 'done', null);
  });
  const run = await withBusiness(TEST_BUSINESS, (db) => loadRun(db, created.runId));
  if (run === null) throw new Error('run vanished');
  return { bundle, run, shotId, bytes, researchJobId: researchJob.jobId };
}

export async function cleanShots(): Promise<void> {
  await rm(webShotDir(TEST_BUSINESS), { recursive: true, force: true });
}

/**
 * Confirms the screenshot question as the owner's "כן" would (state,
 * chosen hash, `decided_at` = now − `decidedHoursAgo`), moves the job to
 * `execute`, and runs its bound plan through the real `runPlan` with a fake
 * whatsapp-contacts adapter. The dial stays `off`, so only the confirmed-
 * command exemption can let the step through.
 */
export async function confirmAndRun(
  bundle: PolicyBundle,
  jobId: string,
  opts: { decidedHoursAgo?: number } = {},
): Promise<{ result: RunPlanResult; calls: AdapterCall[] }> {
  await testDb().query(
    `UPDATE instruction_confirmations
        SET state = 'confirmed', chosen_plan_hash = options->0->>'planHash',
            decided_at = now() - make_interval(hours => $3)
      WHERE business_id = $1 AND job_id = $2`,
    [TEST_BUSINESS, jobId, opts.decidedHoursAgo ?? 0],
  );
  await withBusiness(TEST_BUSINESS, (db) => transition(db, jobId, { to: 'execute', actor: 'orchestrator', reason: 'test' }));
  const job = await withBusiness(TEST_BUSINESS, (db) => loadJob(db, jobId));
  const stored = await withBusiness(TEST_BUSINESS, (db) => loadPlanBody(db, jobId));
  if (job === null || stored === null) throw new Error('job or plan vanished');
  const calls: AdapterCall[] = [];
  const adapter: ExternalAdapter = {
    system: 'whatsapp-contacts',
    channel: 'api',
    serves: ['wa.send_message'],
    async execute(call) {
      calls.push(call);
      return { ok: true, output: null, externalId: 'M' };
    },
  };
  const binding: ConnectionBinding = {
    system: 'whatsapp-contacts', status: 'live', endpoint: null, credentialRef: null, provider: null, lastOkAt: null, lastError: null,
  };
  const result = await withBusiness(TEST_BUSINESS, (db) =>
    runPlan(db, {
      job,
      bundle,
      plan: stored.plan,
      registry: new AdapterRegistry([adapter], [browserAdapter]),
      bindings: [binding],
      credentials: envCredentials({}, 'X_'),
      counterpartyTags: [],
      rampLevel: 'draft_only',
      now: new Date('2026-08-18T09:00:00.000Z'),
    }),
  );
  return { result, calls };
}
