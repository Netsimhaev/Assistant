import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { closePool, withBusiness, withBusinessTransaction } from '../db/pool.js';
import { resetDatabase, testDb } from '../test/db.js';
import { buildCharter } from '../test/fixtures.js';
import { installCharter } from '../charter/store.js';
import { Plan } from '../domain/plan.js';
import type { CharterConnection, ConnectionBinding } from '../domain/connection.js';
import type { PolicyBundle } from '../domain/policy.js';
import type { TrustLevel } from '../domain/trust.js';
import { createJob, loadJob, transition, linkWhatsAppMessage, type Job } from './jobs.js';
import { AdapterRegistry } from './adapters/registry.js';
import { createMailAdapter, type MailMessage } from './adapters/mail.js';
import { envCredentials } from './credentials.js';
import { runPlan, runPlanForJob } from './run-plan.js';
import { closeVerifiedJobs } from './verify.js';
import { applyDecision } from './resume.js';
import { decide } from '../governance/approvals.js';
import { bindPlanToJob, planHashOf, recordStepCompletion } from './plan-store.js';
import { recordInbound, settleMessage } from '../whatsapp/store.js';
import { saveInstruction } from '../governance/instructions.js';
import { confirmChoice, createConfirmation } from '../governance/instruction-confirmations.js';
import { REASK_REASON } from './command-reask.js';
import { cutLine, READS_ON_DASHBOARD_LINE } from '../external/render-reads.js';
import { WHATSAPP_MESSAGE_MAX_CHARS } from './command-confirm.js';
import { loadRecentOwnerReads, recordExternalRead } from '../external/store.js';
import type { BossMessenger } from '../whatsapp/messenger.js';
import {
  awaitingApprovalText,
  classifyJob,
  failedText,
  FAILED_GENERIC_TEXT,
  NOT_IMPLEMENTED_TEXT,
  NOT_PERMITTED_TEXT,
  PERFORMED_ON_CONFIRMATION_TEXT,
  PERFORMED_TEXT,
  reportWhatsAppJobs,
  type JobVerdict,
} from './whatsapp-report.js';
import type { AdapterResult, ExternalAdapter } from './adapters/types.js';

const BUSINESS = 'test-business';
/** 12:00 Asia/Jerusalem — outside the fixture's 20:00–07:00 quiet window. */
const NOON = new Date('2026-08-18T09:00:00.000Z');
const PREFIX = 'TEST_CRED_';

const MAIL_CONNECTION: CharterConnection = {
  system: 'office-mail',
  label: 'תיבת המשרד',
  channel: 'api',
  serves: ['mail.send'],
  target: null,
  subprocessor: null,
};

const MAIL_LIVE: ConnectionBinding = {
  system: 'office-mail',
  status: 'live',
  endpoint: null,
  credentialRef: 'OFFICE_MAIL',
  provider: null,
  lastOkAt: null,
  lastError: null,
};

const CREDENTIALS = envCredentials({ [`${PREFIX}OFFICE_MAIL`]: 'pw' }, PREFIX);

let charterCounter = 0;

/** A fresh, uniquely-versioned charter for each test — tests run against a shared DB. */
async function install(
  overrides: Parameters<typeof buildCharter>[0] = {},
): Promise<PolicyBundle> {
  charterCounter += 1;
  return withBusiness(BUSINESS, (bdb) => installCharter(
    bdb,
    buildCharter({ ...overrides, version: `wa-report-${charterCounter}` })
  ));
}

async function reload(jobId: string): Promise<Job> {
  const loaded = await withBusiness(BUSINESS, (db) => loadJob(db, jobId));
  if (loaded === null) throw new Error('job vanished');
  return loaded;
}

/** A job walked through to `execute`, the same shape `runDueJobs` hands `runPlan`. */
async function jobInExecute(bundle: PolicyBundle, provenance: TrustLevel = 'boss'): Promise<Job> {
  const job = await withBusiness(BUSINESS, (db) => createJob(db, {
    charterVersion: bundle.charterVersion,
    provenance,
  }));
  for (const to of ['understand', 'plan', 'execute'] as const) {
    await withBusiness(BUSINESS, (db) => transition(db, job.jobId, { to, actor: 'orchestrator', reason: 'setup' }));
  }
  return reload(job.jobId);
}

/**
 * The WhatsApp half of the door's own bookkeeping: an inbound message
 * recorded and linked to the job it opened, settled `'handled'` — the state
 * `runWhatsAppDoor` leaves a successfully-instructed message in. Real rows,
 * through the real store, because `reportWhatsAppJobs`'s own query joins
 * against them.
 */
async function linkToWhatsApp(jobId: string): Promise<{ messageId: string }> {
  const message = await withBusiness(BUSINESS, (db) => recordInbound(
    db,
    {
      providerMessageId: `PM-${jobId}`,
      senderNumber: '+972500000000',
      senderKind: 'principal',
      body: 'בדיקה',
      mediaKind: null,
      providerTimestamp: new Date().toISOString(),
    },
  ));
  if (message === null) throw new Error('setup: duplicate inbound message id');
  await withBusiness(BUSINESS, (db) => linkWhatsAppMessage(db, jobId, message.id));
  await withBusiness(BUSINESS, (db) => settleMessage(db, message.id, 'handled', {}));
  return { messageId: message.id };
}

async function messageState(messageId: string): Promise<string> {
  const { rows } = await testDb().query<{ state: string }>(
    'SELECT state FROM whatsapp_messages WHERE id = $1',
    [messageId],
  );
  const row = rows[0];
  if (row === undefined) throw new Error('expected a whatsapp_messages row');
  return row.state;
}

/** Narrows a `JobVerdict` to its `'report'` arm, failing loudly on `'defer'`. */
function asReport(verdict: JobVerdict): Extract<JobVerdict, { status: 'report' }> {
  if (verdict.status !== 'report') throw new Error(`expected a report verdict, got '${verdict.status}'`);
  return verdict;
}

/**
 * A stalling adapter that never settles — the same shape
 * `resume-plan.test.ts`'s own `stalling()` uses, reproduced here (not
 * imported: it is one small object literal, and importing a test-only helper
 * across files is more coupling than the four lines are worth) so this file
 * can drive a REAL `adapter_timeout` → `unknown`/`performed: null` row
 * through `execute.ts` itself, rather than hand-writing one.
 */
function stallingMailAdapter(): ExternalAdapter {
  return {
    system: 'office-mail',
    channel: 'api',
    serves: ['mail.send'],
    async execute(): Promise<AdapterResult> {
      return new Promise<AdapterResult>(() => {
        /* never settles */
      });
    },
  };
}

function fakeMessenger(): BossMessenger & {
  sentTexts: string[];
  sentJobIds: (string | null)[];
} {
  const sentTexts: string[] = [];
  const sentJobIds: (string | null)[] = [];
  return {
    channel: 'whatsapp',
    sentTexts,
    sentJobIds,
    async send(input) {
      sentTexts.push(input.text);
      sentJobIds.push(input.jobId);
      return { ok: true };
    },
  };
}

describe('reportWhatsAppJobs', () => {
  beforeEach(async () => {
    await resetDatabase();
    charterCounter = 0;
  });

  afterAll(async () => {
    await closePool();
  });

  /**
   * THE TEST THIS WHOLE SUB-PROJECT TURNS ON.
   *
   * `file.write` is classified (`artifact.write`), owned by `prod.docs`, local
   * (no channel — `isOutbound('file.write')` is `false`), and has no handler
   * in `local-tools.ts`'s `HANDLERS`. `runLocalTool` therefore returns
   * `{ performed: false, reason: 'not_implemented' }`; `performStep` records
   * that as a SUCCESSFUL step outcome; the step is recorded `completed`;
   * `closeVerifiedJobs` closes the job. A report keyed on the phase alone
   * would say "done" about a file that was never written. Run through the
   * real engine — `runPlanForJob`, not a hand-built `job_step_results` row —
   * so this proves the plumbing end to end: `runLocalTool`'s boolean reaches
   * `StepEffect.performed`, which reaches the column migration 037 added,
   * which this report classifies on.
   *
   * Asserts exact equality against the exported constant, not a substring of
   * prose (fix round 1, item 7) — a rewording changes one string and no test.
   */
  it('reports "not performed" for a job whose steps all returned not_implemented', async () => {
    const bundle = await install();
    const job = await jobInExecute(bundle);
    const { messageId } = await linkToWhatsApp(job.jobId);

    const plan = Plan.parse({
      goal: 'ליצור קובץ עם סיכום',
      steps: [
        {
          id: 's1',
          agent: 'prod.docs',
          intent: 'write a summary file',
          toolName: 'file.write',
          input: { path: 'summary.txt', content: 'סיכום' },
        },
      ],
    });

    const run = await withBusiness(job.businessId, (db) => runPlanForJob(db, {
      job,
      bundle,
      plan,
      registry: new AdapterRegistry([]),
      credentials: envCredentials({}, 'NONE_'),
      counterpartyTags: [],
      rampLevel: 'auto',
      now: NOON,
    }));
    expect(run.status).toBe('done');

    const closed = await withBusiness(BUSINESS, (db) => closeVerifiedJobs(db));
    expect(closed.closed).toContain(job.jobId);
    expect((await reload(job.jobId)).phase).toBe('closed');

    const messenger = fakeMessenger();
    const report = await withBusiness(BUSINESS, (db) => reportWhatsAppJobs(db, { messenger }));

    expect(report.reported).toBe(1);
    expect(report.errored).toEqual([]);
    expect(messenger.sentTexts[0]).toBe(NOT_IMPLEMENTED_TEXT);
    expect(messenger.sentJobIds[0]).toBe(job.jobId);

    // A `closed` job claims the TERMINAL marker, not the interim one.
    expect(await messageState(messageId)).toBe('reported');
  });

  /**
   * The mirror case: a step that genuinely ran, through the channel branch of
   * `performStep` (not the local-tool branch the test above exercises) —
   * `StepEffect.performed` is set to `true` unconditionally there, because
   * reaching it at all already means the adapter returned `ok: true`.
   */
  it('reports what was performed for a job whose steps really performed', async () => {
    const bundle = await install({
      connections: [MAIL_CONNECTION],
      knownCounterpartyEmailDomain: 'b.com',
    });
    const job = await jobInExecute(bundle);
    await linkToWhatsApp(job.jobId);

    const sent: MailMessage[] = [];
    const mail = createMailAdapter({
      system: 'office-mail',
      transport: {
        async send(message) {
          sent.push(message);
          return { messageId: `MSG-${sent.length}` };
        },
      },
    });

    const plan = Plan.parse({
      goal: 'לענות במייל',
      steps: [
        {
          id: 's1',
          agent: 'comms.email',
          intent: 'reply',
          toolName: 'mail.send',
          input: {
            to: 'a@b.com',
            inReplyTo: 'm1',
            counterpartyId: 'c_812',
            subject: 'שלום',
            body: 'תודה על הפנייה',
          },
        },
      ],
    });

    const run = await withBusiness(job.businessId, (db) => runPlan(db, {
      job,
      bundle,
      plan,
      registry: new AdapterRegistry([mail]),
      bindings: [MAIL_LIVE],
      credentials: CREDENTIALS,
      counterpartyTags: [],
      rampLevel: 'auto',
      now: NOON,
    }));
    expect(run.status).toBe('done');
    expect(sent).toHaveLength(1);

    const closed = await withBusiness(BUSINESS, (db) => closeVerifiedJobs(db));
    expect(closed.closed).toContain(job.jobId);

    const messenger = fakeMessenger();
    const report = await withBusiness(BUSINESS, (db) => reportWhatsAppJobs(db, { messenger }));

    expect(report.reported).toBe(1);
    expect(messenger.sentTexts[0]).toBe(PERFORMED_TEXT);
  });

  /**
   * Fix round 1, Important 4. The engine's OWN failure reason on this path is
   * English prose (`verify.ts`'s `outcome unknown for … — the call went out
   * and no authoritative answer came back; nothing confirms it happened`),
   * with no code prefix `FAILURE_REASON_HE` could possibly match. Driven
   * through the real engine (an `adapter_timeout` → `unknown` row, closed by
   * `closeVerifiedJobs`) specifically so this reaches `failedText` with a
   * reason production can actually produce — the previous version of this
   * test was green only because it hand-wrote a Hebrew reason production
   * never emits.
   */
  it('reports a generic Hebrew failure, never the engine’s own English reason, for an unmapped code', async () => {
    const bundle = await install();
    const job = await jobInExecute(bundle);
    await linkToWhatsApp(job.jobId);

    const plan = Plan.parse({
      goal: 'ליצור קובץ',
      steps: [{ id: 's1', agent: 'prod.docs', intent: 'x', toolName: 'file.write', input: {} }],
    });
    const binding = await withBusiness(BUSINESS, (db) => bindPlanToJob(db, job.jobId, plan));
    if (binding.status === 'conflict') throw new Error('unreachable');

    await withBusinessTransaction(BUSINESS, async (tx) => {
      await recordStepCompletion(tx, {
        jobId: job.jobId, planHash: binding.planHash, stepId: 's1',
        externalId: null, status: 'unknown', performed: null,
      });
    });
    await withBusiness(BUSINESS, (db) => transition(db, job.jobId, { to: 'verify', actor: 'orchestrator', reason: 'setup' }));

    const closed = await withBusiness(BUSINESS, (db) => closeVerifiedJobs(db));
    expect(closed.failed.map((f) => f.jobId)).toContain(job.jobId);
    expect((await reload(job.jobId)).phase).toBe('failed');

    const messenger = fakeMessenger();
    const report = await withBusiness(BUSINESS, (db) => reportWhatsAppJobs(db, { messenger }));

    expect(report.reported).toBe(1);
    expect(messenger.sentTexts[0]).toBe(FAILED_GENERIC_TEXT);
    // Never leaked, whatever happens to the mapping table later.
    expect(messenger.sentTexts[0]).not.toMatch(/[A-Za-z]/);
  });

  /**
   * The other half of Important 4: a code the table DOES know, in exactly
   * the shape `execute.ts` actually writes it (`${code} — ${message}`, where
   * `message` here is a credential ref — English, by construction). The
   * owner reads the Hebrew translation, never the ref.
   */
  it('maps a known engine failure code to Hebrew, without forwarding the raw reason', async () => {
    const bundle = await install();
    const job = await jobInExecute(bundle);
    await linkToWhatsApp(job.jobId);

    const rawReason = 'credential_unavailable — OFFICE_MAIL';
    await withBusiness(BUSINESS, (db) => transition(db, job.jobId, { to: 'failed', actor: 'orchestrator', reason: rawReason }));

    const messenger = fakeMessenger();
    const report = await withBusiness(BUSINESS, (db) => reportWhatsAppJobs(db, { messenger }));

    expect(report.reported).toBe(1);
    expect(messenger.sentTexts[0]).toBe(failedText(rawReason));
    expect(messenger.sentTexts[0]).not.toContain('OFFICE_MAIL');
    expect(messenger.sentTexts[0]).not.toContain('credential_unavailable');
  });

  /**
   * Fix round 1, Minor 6. Branch 5's catch-all must not reuse the last
   * `job_steps.reason` as if it were a failure cause — for a job closed or
   * halted outside the normal path, that reason is routinely a non-failure
   * sentence.
   */
  it('does not misattribute a non-failure reason on the branch-5 catch-all', async () => {
    const bundle = await install();
    const job = await withBusiness(BUSINESS, (db) => createJob(db, {
      charterVersion: bundle.charterVersion,
      provenance: 'boss',
    }));
    await linkToWhatsApp(job.jobId);
    await withBusiness(BUSINESS, (db) => transition(db, job.jobId, { to: 'understand', actor: 'orchestrator', reason: 'setup' }));

    // `understand → closed` directly, no bound plan at all — the record
    // cannot possibly support a "performed" claim, so this lands on branch 5
    // regardless of what the transition's own reason says.
    await withBusiness(BUSINESS, (db) => transition(db, job.jobId, {
      to: 'closed',
      actor: 'orchestrator',
      reason: 'closed after the curator pass',
    }));

    const messenger = fakeMessenger();
    await withBusiness(BUSINESS, (db) => reportWhatsAppJobs(db, { messenger }));

    expect(messenger.sentTexts[0]).toBe(FAILED_GENERIC_TEXT);
    expect(messenger.sentTexts[0]).not.toContain('curator');
  });

  /**
   * CRITICAL 1, fix round 1 — the test this round exists for. `await_approval`
   * is not terminal: the first version of this module claimed the message
   * straight to `'reported'` on the interim notice, so the owner never heard
   * the real outcome of an approval-gated instruction. Both halves, in one
   * flow: the interim sentence once, nothing on a redundant pass, and the
   * real terminal sentence once the job actually closes.
   */
  it('reports the interim notice once, then still reports the real outcome once the job closes', async () => {
    const bundle = await install({
      connections: [MAIL_CONNECTION],
      knownCounterpartyEmailDomain: 'b.com',
    });
    const job = await jobInExecute(bundle);
    const { messageId } = await linkToWhatsApp(job.jobId);

    const sent: MailMessage[] = [];
    const mail = createMailAdapter({
      system: 'office-mail',
      transport: {
        async send(message) {
          sent.push(message);
          return { messageId: `MSG-${sent.length}` };
        },
      },
    });

    // No `inReplyTo`: classifies `email.initiate`, whose charter base is
    // `approve_required` — `needsApproval`'s second disjunct fires regardless
    // of the risk band, so this queues a card rather than sending.
    const plan = Plan.parse({
      goal: 'לפתוח פנייה חדשה',
      steps: [
        {
          id: 's1',
          agent: 'comms.email',
          intent: 'first contact',
          toolName: 'mail.send',
          input: { to: 'a@b.com', counterpartyId: 'c_812', subject: 'שלום', body: 'פנייה ראשונה' },
        },
      ],
    });

    const first = await withBusiness(job.businessId, (db) => runPlan(db, {
      job, bundle, plan,
      registry: new AdapterRegistry([mail]),
      bindings: [MAIL_LIVE],
      credentials: CREDENTIALS,
      counterpartyTags: [],
      rampLevel: 'auto',
      now: NOON,
    }));
    expect(first.status).toBe('halted');
    expect((await reload(job.jobId)).phase).toBe('await_approval');

    const { rows } = await testDb().query<{ approval_id: string }>(
      'SELECT approval_id FROM approval_requests WHERE job_id = $1',
      [job.jobId],
    );
    const approvalId = rows[0]?.approval_id;
    if (approvalId === undefined) throw new Error('expected a queued approval');

    // Pass 1: the interim notice.
    const messenger = fakeMessenger();
    const interimReport = await withBusiness(BUSINESS, (db) => reportWhatsAppJobs(db, {
      messenger, dashboardBaseUrl: 'http://127.0.0.1:9999',
    }));
    expect(interimReport.reported).toBe(1);
    expect(messenger.sentTexts[0]).toBe(
      awaitingApprovalText(`http://127.0.0.1:9999/a/${approvalId}`),
    );
    expect(await messageState(messageId)).toBe('reported_interim');

    // Pass 2: nothing changed — no duplicate interim notice.
    const secondPass = await withBusiness(BUSINESS, (db) => reportWhatsAppJobs(db, { messenger }));
    expect(secondPass.reported).toBe(0);
    expect(messenger.sentTexts).toHaveLength(1);
    expect(await messageState(messageId)).toBe('reported_interim');

    // The owner approves from the dashboard; the plan runs to completion.
    await withBusiness(BUSINESS, (db) => applyDecision(db, approvalId, 'approved', { by: 'p_boss', channel: 'dashboard' }));
    const second = await withBusiness(BUSINESS, async (db) => runPlan(db, {
      job: await reload(job.jobId), bundle, plan,
      registry: new AdapterRegistry([mail]),
      bindings: [MAIL_LIVE],
      credentials: CREDENTIALS,
      counterpartyTags: [],
      rampLevel: 'auto',
      now: NOON,
    }));
    expect(second.status).toBe('done');
    expect(sent).toHaveLength(1);
    await withBusiness(BUSINESS, (db) => closeVerifiedJobs(db));
    expect((await reload(job.jobId)).phase).toBe('closed');

    // Pass 3: the real, terminal report — the one the owner was actually
    // waiting for.
    const terminalReport = await withBusiness(BUSINESS, (db) => reportWhatsAppJobs(db, { messenger }));
    expect(terminalReport.reported).toBe(1);
    expect(messenger.sentTexts).toHaveLength(2);
    expect(messenger.sentTexts[1]).toBe(PERFORMED_TEXT);
    expect(await messageState(messageId)).toBe('reported');

    // And report-once holds for the terminal claim too.
    const fourthPass = await withBusiness(BUSINESS, (db) => reportWhatsAppJobs(db, { messenger }));
    expect(fourthPass.reported).toBe(0);
    expect(messenger.sentTexts).toHaveLength(2);
  });

  /**
   * Fix round 2, item 1 (supersedes fix round 1's version of this test, which
   * sent `FAILED_GENERIC_TEXT` and claimed `'interim'` — a final-sounding
   * sentence for a job that had not reached a terminal phase). The approval
   * was decided (by `decide` alone, without `resumeAfterDecision` —
   * simulating the race where the job's own phase read still says
   * `await_approval` a moment before the scheduler moves it on). Round 1
   * already ruled that "waiting for approval" must not describe a wait that
   * has passed; round 2 adds that NOTHING else may speak for this job either
   * — so the pass sends nothing, claims nothing, and counts the candidate as
   * `deferred` rather than inventing an answer.
   */
  it('defers — sends and claims nothing — once the approval has already been decided', async () => {
    const bundle = await install({
      connections: [MAIL_CONNECTION],
      knownCounterpartyEmailDomain: 'b.com',
    });
    const job = await jobInExecute(bundle);
    const { messageId } = await linkToWhatsApp(job.jobId);

    const mail = createMailAdapter({
      system: 'office-mail',
      transport: {
        async send() {
          throw new Error('perform must not run in this test');
        },
      },
    });

    const plan = Plan.parse({
      goal: 'לפתוח פנייה חדשה',
      steps: [
        {
          id: 's1',
          agent: 'comms.email',
          intent: 'first contact',
          toolName: 'mail.send',
          input: { to: 'a@b.com', counterpartyId: 'c_812', subject: 'שלום', body: 'פנייה ראשונה' },
        },
      ],
    });

    const run = await withBusiness(job.businessId, (db) => runPlan(db, {
      job, bundle, plan,
      registry: new AdapterRegistry([mail]),
      bindings: [MAIL_LIVE],
      credentials: CREDENTIALS,
      counterpartyTags: [],
      rampLevel: 'auto',
      now: NOON,
    }));
    expect(run.status).toBe('halted');

    const { rows } = await testDb().query<{ approval_id: string }>(
      'SELECT approval_id FROM approval_requests WHERE job_id = $1',
      [job.jobId],
    );
    const approvalId = rows[0]?.approval_id;
    if (approvalId === undefined) throw new Error('expected a queued approval');

    // `decide` alone — the row leaves `pending`, but the job's own phase is
    // untouched (still `await_approval`), the exact race window named above.
    await withBusiness(BUSINESS, (bdb) => decide(bdb, approvalId, 'approved', { by: 'p_boss', channel: 'dashboard' }));
    expect((await reload(job.jobId)).phase).toBe('await_approval');

    const messenger = fakeMessenger();
    const report = await withBusiness(BUSINESS, (db) => reportWhatsAppJobs(db, { messenger }));

    expect(report.reported).toBe(0);
    expect(report.deferred).toBe(1);
    expect(report.errored).toEqual([]);
    expect(messenger.sentTexts).toHaveLength(0);
    // No claim at all — not even the interim one. The message is exactly as
    // `linkToWhatsApp` left it, untouched, so the next pass sees it again.
    expect(await messageState(messageId)).toBe('handled');
  });

  /**
   * The pre-existing item fix round 2 folded in by adjacency:
   * `pendingApprovalForJob` now filters `expires_at > now()`, mirroring
   * `unspentApprovalFor`'s own reasoning — an unswept EXPIRED card is a
   * different reachable cause of "no live row" from the decided-race above,
   * and must defer the same way rather than handing the owner a link to a
   * card he can no longer action.
   */
  it('defers when the approval has expired but the sweep has not run yet', async () => {
    const bundle = await install({
      connections: [MAIL_CONNECTION],
      knownCounterpartyEmailDomain: 'b.com',
    });
    const job = await jobInExecute(bundle);
    const { messageId } = await linkToWhatsApp(job.jobId);

    const mail = createMailAdapter({
      system: 'office-mail',
      transport: {
        async send() {
          throw new Error('perform must not run in this test');
        },
      },
    });

    const plan = Plan.parse({
      goal: 'לפתוח פנייה חדשה',
      steps: [
        {
          id: 's1',
          agent: 'comms.email',
          intent: 'first contact',
          toolName: 'mail.send',
          input: { to: 'a@b.com', counterpartyId: 'c_812', subject: 'שלום', body: 'פנייה ראשונה' },
        },
      ],
    });

    const run = await withBusiness(job.businessId, (db) => runPlan(db, {
      job, bundle, plan,
      registry: new AdapterRegistry([mail]),
      bindings: [MAIL_LIVE],
      credentials: CREDENTIALS,
      counterpartyTags: [],
      rampLevel: 'auto',
      now: NOON,
    }));
    expect(run.status).toBe('halted');

    const { rows } = await testDb().query<{ approval_id: string }>(
      'SELECT approval_id FROM approval_requests WHERE job_id = $1',
      [job.jobId],
    );
    const approvalId = rows[0]?.approval_id;
    if (approvalId === undefined) throw new Error('expected a queued approval');

    // The fuse burned out, but `expireOverdue` has not swept it yet — still
    // `state = 'pending'`, just past its own `expires_at`.
    await testDb().query(
      `UPDATE approval_requests SET expires_at = now() - interval '1 hour' WHERE approval_id = $1`,
      [approvalId],
    );

    const messenger = fakeMessenger();
    const report = await withBusiness(BUSINESS, (db) => reportWhatsAppJobs(db, { messenger }));

    expect(report.reported).toBe(0);
    expect(report.deferred).toBe(1);
    expect(messenger.sentTexts).toHaveLength(0);
    expect(await messageState(messageId)).toBe('handled');
  });

  /**
   * Fix round 2, item 1 — the compound case round 1's review named as
   * "the same shape, worse". A job in `await_approval` whose EARLIER step
   * already recorded `performed: false` must still get the waiting sentence
   * with the link, not `NOT_IMPLEMENTED_TEXT` with no link at all: the phase
   * check runs unconditionally, before branch 1 ever looks at `recorded`.
   */
  it('reports awaiting-approval, not not_implemented, when an earlier step already recorded performed:false', async () => {
    const bundle = await install({
      connections: [MAIL_CONNECTION],
      knownCounterpartyEmailDomain: 'b.com',
    });
    const job = await jobInExecute(bundle);
    const { messageId } = await linkToWhatsApp(job.jobId);

    const mail = createMailAdapter({
      system: 'office-mail',
      transport: {
        async send() {
          throw new Error('perform must not run — s2 should queue before s3 would ever send');
        },
      },
    });

    // s1 (local, not_implemented) → s2 (first contact, queues approval).
    const plan = Plan.parse({
      goal: 'ליצור קובץ ואז לפתוח פנייה חדשה',
      steps: [
        {
          id: 's1',
          agent: 'prod.docs',
          intent: 'write a file',
          toolName: 'file.write',
          input: { path: 'x.txt', content: 'x' },
        },
        {
          id: 's2',
          agent: 'comms.email',
          intent: 'first contact',
          toolName: 'mail.send',
          input: { to: 'a@b.com', counterpartyId: 'c_812', subject: 'שלום', body: 'פנייה ראשונה' },
          dependsOn: ['s1'],
        },
      ],
    });

    const run = await withBusiness(job.businessId, (db) => runPlan(db, {
      job, bundle, plan,
      registry: new AdapterRegistry([mail]),
      bindings: [MAIL_LIVE],
      credentials: CREDENTIALS,
      counterpartyTags: [],
      rampLevel: 'auto',
      now: NOON,
    }));
    expect(run.status).toBe('halted');
    expect((await reload(job.jobId)).phase).toBe('await_approval');

    const { rows } = await testDb().query<{ approval_id: string }>(
      'SELECT approval_id FROM approval_requests WHERE job_id = $1',
      [job.jobId],
    );
    const approvalId = rows[0]?.approval_id;
    if (approvalId === undefined) throw new Error('expected a queued approval');

    const messenger = fakeMessenger();
    const report = await withBusiness(BUSINESS, (db) => reportWhatsAppJobs(db, {
      messenger, dashboardBaseUrl: 'http://127.0.0.1:9999',
    }));

    expect(report.reported).toBe(1);
    expect(report.deferred).toBe(0);
    expect(messenger.sentTexts[0]).toBe(awaitingApprovalText(`http://127.0.0.1:9999/a/${approvalId}`));
    expect(messenger.sentTexts[0]).not.toContain(NOT_IMPLEMENTED_TEXT);
    expect(await messageState(messageId)).toBe('reported_interim');
  });

  /**
   * Fix round 2, item 2. Every action class sits at `draft_only` today, so a
   * gate denial — not an adapter throwing, not a timeout — is the DOMINANT
   * way a WhatsApp job reaches `failed`. Driven through the real gate
   * (`rampLevel: 'draft_only'`, exactly as `evaluateAutonomy` would compute it
   * before any class has earned a promotion) so the reason string is the
   * real `draft_only:persist_as_draft — …` the engine actually writes.
   */
  it('reports "not permitted", not "failed", for a real gate denial', async () => {
    const bundle = await install();
    const job = await jobInExecute(bundle);
    const { messageId } = await linkToWhatsApp(job.jobId);

    const plan = Plan.parse({
      goal: 'ליצור קובץ',
      steps: [{ id: 's1', agent: 'prod.docs', intent: 'x', toolName: 'file.write', input: { path: 'x', content: 'x' } }],
    });

    const run = await withBusiness(job.businessId, (db) => runPlan(db, {
      job, bundle, plan,
      registry: new AdapterRegistry([]),
      bindings: [],
      credentials: envCredentials({}, 'NONE_'),
      counterpartyTags: [],
      rampLevel: 'draft_only',
      now: NOON,
    }));
    expect(run.status).toBe('halted');
    expect((await reload(job.jobId)).phase).toBe('failed');

    const messenger = fakeMessenger();
    const report = await withBusiness(BUSINESS, (db) => reportWhatsAppJobs(db, { messenger }));

    expect(report.reported).toBe(1);
    expect(messenger.sentTexts[0]).toBe(NOT_PERMITTED_TEXT);
    expect(messenger.sentTexts[0]).not.toBe(FAILED_GENERIC_TEXT);
    expect(messenger.sentTexts[0]).not.toMatch(/[A-Za-z]/);
    expect(await messageState(messageId)).toBe('reported');
  });

  /**
   * Fix round 3, item 1. `forbidden.id` is `` `forbidden:${rule.id}` ``
   * (`charter/compile.ts`'s `compileRules`) — a FIXED prefix, not a charter
   * author's free-form string, so `deny(forbidden.id, …)` carries exactly
   * the same shape `budget_exceeded`/`risk_blocked:` already do. This test
   * drives a REAL charter-defined forbidden rule (not one of the three
   * built-in ones `buildCharter` ships by default — a fresh one, scoped to
   * `artifact.write`, so the denial fires on an ordinary local tool with no
   * connection or adapter needed) through the real gate.
   */
  it('reports "not permitted" for a real forbidden-rule denial, under the charter’s own rule id', async () => {
    const bundle = await install({
      forbidden: [
        {
          id: 'no_file_writes_in_this_test',
          description: 'לעולם לא לכתוב קבצים בבדיקה הזו.',
          actionClasses: ['artifact.write'],
        },
      ],
    });
    const job = await jobInExecute(bundle);
    const { messageId } = await linkToWhatsApp(job.jobId);

    const plan = Plan.parse({
      goal: 'ליצור קובץ',
      steps: [{ id: 's1', agent: 'prod.docs', intent: 'x', toolName: 'file.write', input: { path: 'x', content: 'x' } }],
    });

    const run = await withBusiness(job.businessId, (db) => runPlan(db, {
      job, bundle, plan,
      registry: new AdapterRegistry([]),
      bindings: [],
      credentials: envCredentials({}, 'NONE_'),
      counterpartyTags: [],
      rampLevel: 'auto',
      now: NOON,
    }));
    expect(run.status).toBe('halted');
    if (run.status !== 'halted') throw new Error('unreachable');
    // Not an autonomy-ramp denial this time — a hard, unconditional
    // prohibition, which fires regardless of ramp level. `halted.reason` is
    // `outcome.code` for a `refused` outcome (`run-plan.ts`), i.e. the
    // gate's own `decision.code` — the forbidden rule's namespaced id.
    expect(run.reason).toBe('forbidden:no_file_writes_in_this_test');
    expect((await reload(job.jobId)).phase).toBe('failed');

    const messenger = fakeMessenger();
    const report = await withBusiness(BUSINESS, (db) => reportWhatsAppJobs(db, { messenger }));

    expect(report.reported).toBe(1);
    expect(messenger.sentTexts[0]).toBe(NOT_PERMITTED_TEXT);
    expect(messenger.sentTexts[0]).not.toBe(FAILED_GENERIC_TEXT);
    expect(messenger.sentTexts[0]).not.toContain('no_file_writes_in_this_test');
    expect(await messageState(messageId)).toBe('reported');
  });

  /**
   * Fix round 2, item 4(a). The round-1 version of this proof lived ONLY as
   * a raw-row assertion in `resume-plan.test.ts` — it pinned the WRITER
   * (`execute.ts`), never the owner-facing READ. This drives the identical
   * real `adapter_timeout` → `unknown` row through `execute.ts`, then reads
   * it back through `classifyJob` — the function that actually decides what
   * the owner hears — and asserts the outcome is NOT `not_implemented`.
   * Mutating `execute.ts`'s `performed: null` to `performed: false` (see the
   * task report's mutation transcript) flips this test's own outcome.
   */
  it('reads an honestly-unknown row as failed, never not_implemented, through the classifier the owner’s text comes from', async () => {
    const bundle = await install({
      connections: [MAIL_CONNECTION],
      knownCounterpartyEmailDomain: 'b.com',
    });
    const job = await jobInExecute(bundle);
    await linkToWhatsApp(job.jobId);

    const plan = Plan.parse({
      goal: 'להזמין מהספק',
      steps: [
        {
          id: 's1',
          agent: 'comms.email',
          intent: 'reply',
          toolName: 'mail.send',
          input: { to: 'a@b.com', inReplyTo: 'm1', counterpartyId: 'c_812', subject: 'הזמנה', body: 'x' },
        },
      ],
    });

    const run = await withBusiness(job.businessId, (db) => runPlan(db, {
      job, bundle, plan,
      registry: new AdapterRegistry([stallingMailAdapter()]),
      bindings: [MAIL_LIVE],
      credentials: CREDENTIALS,
      counterpartyTags: [],
      rampLevel: 'auto',
      now: NOON,
      adapterTimeoutMs: 25,
    }));
    expect(run.status).toBe('halted');
    if (run.status !== 'halted') throw new Error('unreachable');
    expect(run.reason).toBe('deferred');

    // THE assertion fix round 3, item 2 exists for: the owner-facing read,
    // asserted FIRST — not after a fixture-row check that would otherwise
    // catch the `performed: null → false` mutation before this ever runs.
    // `classifyJob` takes `phase` as a plain argument — simulating the job
    // having reached `failed` (as `closeVerifiedJobs` would eventually leave
    // it) without needing to actually resolve the hang first.
    const verdict = asReport(await withBusiness(BUSINESS, (db) => classifyJob(db, job.jobId, 'failed')));
    expect(verdict.outcome).toBe('failed');
    expect(verdict.outcome).not.toBe('not_implemented');

    // The raw row, checked AFTER — corroborating evidence, not the proof.
    const { rows } = await testDb().query<{ status: string; performed: boolean | null }>(
      'SELECT status, performed FROM job_step_results WHERE job_id = $1',
      [job.jobId],
    );
    expect(rows).toEqual([{ status: 'unknown', performed: null }]);
  });

  it('reports a job once and never again', async () => {
    const bundle = await install();
    const job = await jobInExecute(bundle);
    await linkToWhatsApp(job.jobId);

    await withBusiness(BUSINESS, (db) => transition(db, job.jobId, {
      to: 'failed',
      actor: 'orchestrator',
      reason: 'שגיאה חד-פעמית',
    }));

    const messenger = fakeMessenger();
    const first = await withBusiness(BUSINESS, (db) => reportWhatsAppJobs(db, { messenger }));
    expect(first.reported).toBe(1);
    expect(messenger.sentTexts).toHaveLength(1);

    const second = await withBusiness(BUSINESS, (db) => reportWhatsAppJobs(db, { messenger }));
    expect(second.reported).toBe(0);
    // Nothing new sent — the second call found no unreported candidate at all.
    expect(messenger.sentTexts).toHaveLength(1);
  });

  it('ignores jobs that did not come from WhatsApp', async () => {
    const bundle = await install();
    const job = await withBusiness(BUSINESS, (db) => createJob(db, {
      charterVersion: bundle.charterVersion,
      provenance: 'boss',
    }));
    // Never linked — `whatsapp_message_id` stays NULL.
    await withBusiness(BUSINESS, (db) => transition(db, job.jobId, {
      to: 'understand',
      actor: 'orchestrator',
      reason: 'setup',
    }));
    await withBusiness(BUSINESS, (db) => transition(db, job.jobId, {
      to: 'closed',
      actor: 'orchestrator',
      reason: 'closed outside the door entirely',
    }));

    const messenger = fakeMessenger();
    const report = await withBusiness(BUSINESS, (db) => reportWhatsAppJobs(db, { messenger }));

    expect(report.reported).toBe(0);
    expect(messenger.sentTexts).toHaveLength(0);
  });

  /**
   * Fix round 1, Important 3 (the review's numbering, distinct from the
   * decided-approval test above) — the phase filter had no test and no
   * mutation. Deleting `AND j.phase IN (...)` from `reportCandidates` fails
   * nothing without this: every other test uses a terminal or awaiting job,
   * or an unlinked one.
   */
  it('ignores a WhatsApp job still running in execute', async () => {
    const bundle = await install();
    const job = await jobInExecute(bundle);
    const { messageId } = await linkToWhatsApp(job.jobId);
    // Left in `execute` on purpose — no further transition.

    const messenger = fakeMessenger();
    const report = await withBusiness(BUSINESS, (db) => reportWhatsAppJobs(db, { messenger }));

    expect(report.reported).toBe(0);
    expect(messenger.sentTexts).toHaveLength(0);
    // Untouched — a job still running must not have its one report burned.
    expect(await messageState(messageId)).toBe('handled');
  });

  /**
   * Fix round 1, Important 2. `classifyJob` → `loadPlanBody` throws BY
   * DESIGN on a stored plan that no longer parses, and candidates are
   * oldest-first — without isolation, the poison job (created first) would
   * sit first forever and starve every WhatsApp job behind it.
   */
  it('isolates one job whose record cannot be read from the rest of the pass', async () => {
    const bundle = await install();

    const poison = await jobInExecute(bundle);
    await linkToWhatsApp(poison.jobId);
    const poisonPlan = Plan.parse({
      goal: 'x',
      steps: [{ id: 's1', agent: 'prod.docs', intent: 'x', toolName: 'file.write', input: {} }],
    });
    const binding = await withBusiness(BUSINESS, (db) => bindPlanToJob(db, poison.jobId, poisonPlan));
    if (binding.status === 'conflict') throw new Error('unreachable');
    // Corrupt the stored plan body in place so `loadPlanBody` throws when
    // this pass reaches it.
    await testDb().query(
      `UPDATE job_plans SET plan = '{"not":"a plan"}'::jsonb WHERE job_id = $1`,
      [poison.jobId],
    );
    await withBusiness(BUSINESS, (db) => transition(db, poison.jobId, {
      to: 'failed', actor: 'orchestrator', reason: 'irrelevant', 
    }));

    // Created after the poison job, so `ORDER BY updated_at ASC` places it
    // second — exactly the position the starvation bug would never reach.
    const healthy = await jobInExecute(bundle);
    await linkToWhatsApp(healthy.jobId);
    await withBusiness(BUSINESS, (db) => transition(db, healthy.jobId, {
      to: 'failed', actor: 'orchestrator', reason: 'שגיאה רגילה', 
    }));

    const messenger = fakeMessenger();
    const report = await withBusiness(BUSINESS, (db) => reportWhatsAppJobs(db, { messenger }));

    expect(report.errored).toEqual([poison.jobId]);
    expect(report.reported).toBe(1);
    expect(messenger.sentJobIds).toEqual([healthy.jobId]);
  });
});

/**
 * `classifyJob` exercised directly — fix round 1, item 7: assertions on the
 * `ReportOutcome` itself, not on substrings of the prose built from it.
 * Lighter-weight than the full `reportWhatsAppJobs` tests above: a bound
 * plan and hand-written `job_step_results` rows, the same shape
 * `verify.test.ts` already uses for `closeVerifiedJobs`.
 */
describe('classifyJob', () => {
  beforeEach(async () => {
    await resetDatabase();
    charterCounter = 0;
  });

  afterAll(async () => {
    await closePool();
  });

  const PLAN = Plan.parse({
    goal: 'x',
    steps: [{ id: 's1', agent: 'prod.docs', intent: 'x', toolName: 'file.write', input: {} }],
  });

  async function jobWithBoundPlan(): Promise<{ jobId: string; planHash: string }> {
    const bundle = await install();
    const job = await withBusiness(BUSINESS, (db) => createJob(db, { charterVersion: bundle.charterVersion, provenance: 'boss' }));
    for (const to of ['understand', 'plan', 'execute'] as const) {
      await withBusiness(BUSINESS, (db) => transition(db, job.jobId, { to, actor: 'orchestrator', reason: 'setup' }));
    }
    await withBusiness(BUSINESS, (db) => bindPlanToJob(db, job.jobId, PLAN));
    return { jobId: job.jobId, planHash: planHashOf(PLAN) };
  }

  it('branch 1 outranks the phase — not_implemented regardless of what the phase says', async () => {
    const { jobId, planHash } = await jobWithBoundPlan();
    await withBusinessTransaction(BUSINESS, async (tx) => {
      await recordStepCompletion(tx, {
        jobId, planHash, stepId: 's1',
        externalId: null, status: 'completed', performed: false,
      });
    });
    // `classifyJob` takes `phase` as a plain argument — the same value
    // `reportCandidates` would have read off `jobs.phase` — and never
    // re-reads the row itself, so passing `'closed'` here exercises branch 1
    // against the phase branch 4 would otherwise have claimed, without
    // needing the job to actually be there.
    const verdict = asReport(await withBusiness(BUSINESS, (db) => classifyJob(db, jobId, 'closed')));
    expect(verdict.outcome).toBe('not_implemented');
  });

  it('branch 4 requires every declared step to have a completed row, not just some', async () => {
    const { jobId, planHash } = await jobWithBoundPlan();
    // No row at all for 's1' — the only declared step.
    const verdict = asReport(await withBusiness(BUSINESS, (db) => classifyJob(db, jobId, 'closed')));
    expect(verdict.outcome).toBe('failed');
    expect(verdict.failReason).toBeNull();

    await withBusinessTransaction(BUSINESS, async (tx) => {
      await recordStepCompletion(tx, {
        jobId, planHash, stepId: 's1',
        externalId: null, status: 'completed', performed: true,
      });
    });
    const second = asReport(await withBusiness(BUSINESS, (db) => classifyJob(db, jobId, 'closed')));
    expect(second.outcome).toBe('performed');
  });

  /**
   * Fix round 2, item 4(b). The round-1 version of this test constructed
   * ONLY the `performed: null` row and asserted `outcome === 'failed'` —
   * which passes via branch 2 (`phase === 'failed'`) regardless of whether
   * branch 1 exists at all, because `null === false` is false either way.
   * Deleting branch 1 entirely left that test green. Pairing it with the
   * `performed: false` case closes the gap: THAT case can only reach
   * `not_implemented` through branch 1 — delete branch 1 and it falls to
   * branch 4 instead (`status === 'completed'` alone), flipping the outcome
   * to `'performed'` and failing this test for real.
   */
  it('treats an honestly-unknown row differently from a genuinely not-performed one', async () => {
    // Case A: performed: false, status: completed — must trigger branch 1.
    const a = await jobWithBoundPlan();
    await withBusinessTransaction(BUSINESS, async (tx) => {
      await recordStepCompletion(tx, {
        jobId: a.jobId, planHash: a.planHash, stepId: 's1',
        externalId: null, status: 'completed', performed: false,
      });
    });
    const verdictA = asReport(await withBusiness(BUSINESS, (db) => classifyJob(db, a.jobId, 'failed')));
    expect(verdictA.outcome).toBe('not_implemented');

    // Case B: performed: null, status: unknown — must NOT trigger branch 1,
    // and must not be mistaken for "not implemented" either (ruling 4).
    const b = await jobWithBoundPlan();
    await withBusinessTransaction(BUSINESS, async (tx) => {
      await recordStepCompletion(tx, {
        jobId: b.jobId, planHash: b.planHash, stepId: 's1',
        externalId: null, status: 'unknown', performed: null,
      });
    });
    const verdictB = asReport(await withBusiness(BUSINESS, (db) => classifyJob(db, b.jobId, 'failed')));
    expect(verdictB.outcome).toBe('failed');
  });

  /**
   * Fix round 2, item 1, as a direct unit test rather than the full
   * end-to-end flow the `reportWhatsAppJobs` describe block above exercises:
   * `await_approval` with no live `pending` row defers, full stop — no
   * `performed: false` row, no bound plan at all, nothing else in the record
   * can override it.
   */
  it('defers an await_approval job with no live approval row, regardless of any recorded step', async () => {
    const { jobId } = await jobWithBoundPlan();
    await withBusinessTransaction(BUSINESS, async (tx) => {
      await recordStepCompletion(tx, {
        jobId, planHash: planHashOf(PLAN), stepId: 's1',
        externalId: null, status: 'completed', performed: false,
      });
    });

    const verdict = await withBusiness(BUSINESS, (db) => classifyJob(db, jobId, 'await_approval'));
    expect(verdict.status).toBe('defer');
  });
});

/**
 * `failedText` is a pure function — no DB, no async — so its mapping table
 * (fix round 2, item 3) is tested directly rather than only through a full
 * `reportWhatsAppJobs` flow for every one of the three reason shapes it has
 * to parse.
 */
describe('failedText', () => {
  it('maps the run-due namespace, whose own shape has no " — " to split on', () => {
    expect(failedText('run_due: no_plan_bound')).toContain('תוכנית פעולה');
    expect(failedText('run_due: no_plan_bound')).not.toContain('run_due');
    expect(failedText('run_due: plan_changed_mid_flight')).toContain('באמצע הביצוע');
  });

  // The real reason format `run-due.ts` writes for a `runPlan` rejection.
  it('maps the two external-plan rejections runPlan records as run_due: <code>', () => {
    expect(failedText('run_due: external_definition_changed')).toBe(
      'הניסיון לבצע את ההוראה נכשל: הגדרת המערכת החיצונית השתנתה אחרי שאישרת — צריך לבקש שוב.',
    );
    expect(failedText('run_due: external_operation_unknown')).toBe(
      'הניסיון לבצע את ההוראה נכשל: הפעולה שהתבקשה במערכת החיצונית אינה מופיעה בהגדרה שנחתמה.',
    );
  });

  it('maps delegation_refused:<code> as a prefix, regardless of the inner code', () => {
    expect(failedText('delegation_refused:not_permitted — she said no')).toContain('נדחתה');
    expect(failedText('delegation_refused:unknown_intent — she said no')).toContain('נדחתה');
    expect(failedText('delegation_refused:not_permitted — she said no')).not.toContain('she said no');
  });

  it('maps the web.research refusals to their own Hebrew sentence', () => {
    const codes = ['research_not_boss_instruction', 'web_not_connected', 'web_research_cap', 'web_research_disabled'];
    const texts = codes.map((code) => failedText(`${code} — x`));
    for (const text of texts) {
      expect(text).not.toBe(FAILED_GENERIC_TEXT);
      expect(text).toMatch(/[א-ת]/);
    }
    expect(new Set(texts).size).toBe(codes.length);
  });

  it('maps the one wired adapter’s own codes', () => {
    expect(failedText('no_recipient — אין נמען')).toContain('כתובת תקינה');
    expect(failedText('delivery_unknown — ambiguous')).toContain('לאשר אם ההודעה');
  });

  it('maps the mailbox adapter’s reply refusals to a readable sentence', () => {
    expect(failedText('reply_target_unknown — לא נמצא')).toBe(
      'הניסיון לבצע את ההוראה נכשל: לא נמצא המייל שאליו מבקשים לענות בתיבת העסק.',
    );
    expect(failedText('not_a_reply — x')).toBe('הניסיון לבצע את ההוראה נכשל: פרטי השרשור של התשובה אינם תקינים.');
    expect(failedText('reply_recipient_mismatch — x')).toBe(
      'הניסיון לבצע את ההוראה נכשל: תשובה בתוך שיחה נשלחת רק לשולח המקורי.',
    );
    expect(failedText('reply_target_lookup_failed — x')).not.toBe(FAILED_GENERIC_TEXT);
  });

  it('maps every attachment refusal (document production §8.2) to its own Hebrew sentence', () => {
    const codes = [
      'attachment_not_found',
      'attachment_hash_mismatch',
      'attachment_name_mismatch',
      'attachment_too_large',
      'attachment_too_large_microsoft',
      'attachment_invalid',
      'attachments_not_supported',
    ];
    const texts = codes.map((code) => failedText(`${code} — x`));
    for (const text of texts) {
      expect(text).not.toBe(FAILED_GENERIC_TEXT);
      expect(text).toMatch(/[א-ת]/);
    }
    expect(new Set(texts).size).toBe(codes.length);
  });

  it('maps every doc.save refusal (document production §9.2) to its own Hebrew sentence', () => {
    const codes = [
      'save_not_supported',
      'save_no_base_folder',
      'save_base_outside_business',
      'save_not_found',
      'save_hash_mismatch',
      'save_name_mismatch',
      'save_folder_refused',
      'save_names_exhausted',
      'save_verify_failed',
    ];
    const texts = codes.map((code) => failedText(`${code} — x`));
    for (const text of texts) {
      expect(text).not.toBe(FAILED_GENERIC_TEXT);
      expect(text).toMatch(/[א-ת]/);
    }
    expect(new Set(texts).size).toBe(codes.length);
  });

  it('falls through to the generic text for anything unmapped, in every shape', () => {
    expect(failedText(null)).toBe(FAILED_GENERIC_TEXT);
    expect(failedText('some_future_code — details')).toBe(FAILED_GENERIC_TEXT);
    expect(failedText('a sentence with no code shape at all')).toBe(FAILED_GENERIC_TEXT);
    expect(failedText('run_due: some_future_run_due_code')).toBe(FAILED_GENERIC_TEXT);
  });
});

describe('reportWhatsAppJobs — boss commands (spec §4.6)', () => {
  beforeEach(async () => {
    await resetDatabase();
    charterCounter = 0;
  });

  afterAll(async () => {
    await closePool();
  });

  const SEND_PLAN = Plan.parse({
    goal: 'לשלוח',
    steps: [
      {
        id: 's1',
        agent: 'comms.email',
        intent: 'send',
        toolName: 'mail.send',
        input: { to: 'dana@example.com', subject: 'x', body: 'y' },
        expectedActionClass: 'email.initiate',
      },
    ],
  });

  /**
   * A job walked to `execute` with `SEND_PLAN` bound and `s1` recorded
   * completed + performed. `instruction` adds the door's row; `confirm`
   * adds a confirmation and says "כן" to it; `reaskOf` names an old job.
   */
  async function seed(o: {
    instruction: boolean;
    confirm: boolean;
    reaskOf?: string;
  }): Promise<string> {
    const bundle = await install();
    const job = await withBusiness(BUSINESS, (db) => createJob(db, { charterVersion: bundle.charterVersion, provenance: 'boss' }));
    if (o.instruction) {
      await withBusiness(BUSINESS, (bdb) => saveInstruction(bdb, { jobId: job.jobId, text: 'תשלחי לדנה', textOrigin: 'typed' }));
    }
    for (const to of ['understand', 'plan'] as const) {
      await withBusiness(BUSINESS, (db) => transition(db, job.jobId, { to, actor: 'orchestrator', reason: 'setup' }));
    }
    const binding = await withBusiness(BUSINESS, (db) => bindPlanToJob(db, job.jobId, SEND_PLAN));
    if (binding.status === 'conflict') throw new Error('setup: plan conflict');
    await withBusiness(BUSINESS, (bdb) => createConfirmation(bdb, {
        jobId: job.jobId,
        options: [{ label: 'לשלוח', planHash: binding.planHash, plan: SEND_PLAN, contactSource: null }],
        presentedText: 'לשלוח?',
        channel: 'whatsapp',
        ...(o.reaskOf !== undefined ? { reaskOf: o.reaskOf } : {}),
      }));
    if (o.confirm) {
      expect(await withBusiness(BUSINESS, (bdb) => confirmChoice(bdb, job.jobId, binding.planHash, 'p_boss'))).toBe(true);
    }
    await withBusiness(BUSINESS, (db) => transition(db, job.jobId, { to: 'execute', actor: 'orchestrator', reason: 'setup' }));
    await withBusinessTransaction(BUSINESS, async (tx) => {
      await recordStepCompletion(tx, {
        jobId: job.jobId, planHash: binding.planHash, stepId: 's1',
        externalId: 'MSG-1', status: 'completed', performed: true,
      });
    });
    return job.jobId;
  }

  async function close(jobId: string): Promise<void> {
    for (const to of ['verify', 'remember', 'closed'] as const) {
      await withBusiness(BUSINESS, (db) => transition(db, jobId, { to, actor: 'orchestrator', reason: 'setup' }));
    }
  }

  it('a confirmed command that performed is reported "בוצע לפי אישורך."', async () => {
    const jobId = await seed({ instruction: true, confirm: true });
    await close(jobId);
    await linkToWhatsApp(jobId);
    const messenger = fakeMessenger();
    await withBusiness(BUSINESS, (db) => reportWhatsAppJobs(db, { messenger }));
    expect(PERFORMED_ON_CONFIRMATION_TEXT).toBe('בוצע לפי אישורך.');
    expect(messenger.sentTexts).toEqual([PERFORMED_ON_CONFIRMATION_TEXT]);
  });

  it('a confirmed command that ran an ext.read reports the fields after the sentence', async () => {
    const jobId = await seed({ instruction: true, confirm: true });
    await withBusiness(BUSINESS, (db) =>
      recordExternalRead(db, {
        jobId, stepId: 's1', systemId: 'crm', operation: 'lookup',
        fields: [{ label: 'שם', value: 'דנה‮' }],
      }),
    );
    await close(jobId);
    await linkToWhatsApp(jobId);
    const messenger = fakeMessenger();
    await withBusiness(BUSINESS, (db) => reportWhatsAppJobs(db, { messenger }));
    expect(messenger.sentTexts).toEqual([`${PERFORMED_ON_CONFIRMATION_TEXT}

מcrm — lookup:
שם: דנה`]);
  });

  it('an unreadable charter still sends the report, with ids for labels (M-b)', async () => {
    const jobId = await seed({ instruction: true, confirm: true });
    await withBusiness(BUSINESS, (db) =>
      recordExternalRead(db, {
        jobId, stepId: 's1', systemId: 'crm', operation: 'lookup',
        fields: [{ label: 'שם', value: 'דנה' }],
      }),
    );
    await close(jobId);
    await linkToWhatsApp(jobId);
    await testDb().query(
      `UPDATE charter_versions SET charter = jsonb_set(charter::jsonb, '{schemaVersion}', to_jsonb('0'::text))
        WHERE business_id = $1`,
      [BUSINESS],
    );
    const messenger = fakeMessenger();
    const out = await withBusiness(BUSINESS, (db) => reportWhatsAppJobs(db, { messenger }));
    expect(out.errored).toEqual([]);
    expect(messenger.sentTexts).toEqual([`${PERFORMED_ON_CONFIRMATION_TEXT}

מcrm — lookup:
שם: דנה`]);
  });

  it('the dashboard query returns reads of instruction jobs only', async () => {
    const owned = await seed({ instruction: true, confirm: true });
    const other = await seed({ instruction: false, confirm: true });
    for (const jobId of [owned, other]) {
      await withBusiness(BUSINESS, (db) =>
        recordExternalRead(db, { jobId, stepId: 's1', systemId: 'crm', operation: 'lookup', fields: [{ label: 'a', value: 'b' }] }),
      );
    }
    const rows = await withBusiness(BUSINESS, (db) => loadRecentOwnerReads(db));
    expect(rows.map((r) => r.jobId)).toEqual([owned]);
  });

  it('a performed job with no reads reports exactly the sentence', async () => {
    const jobId = await seed({ instruction: true, confirm: true });
    await close(jobId);
    await linkToWhatsApp(jobId);
    const messenger = fakeMessenger();
    await withBusiness(BUSINESS, (db) => reportWhatsAppJobs(db, { messenger }));
    expect(messenger.sentTexts).toEqual(['בוצע לפי אישורך.']);
  });

  it('a failed job that has reads gets no block', async () => {
    const jobId = await seed({ instruction: true, confirm: true });
    await withBusiness(BUSINESS, (db) =>
      recordExternalRead(db, { jobId, stepId: 's1', systemId: 'crm', operation: 'lookup', fields: [{ label: 'a', value: 'b' }] }),
    );
    await withBusiness(BUSINESS, (db) => transition(db, jobId, { to: 'failed', actor: 'orchestrator', reason: 'adapter_timeout' }));
    await linkToWhatsApp(jobId);
    const messenger = fakeMessenger();
    await withBusiness(BUSINESS, (db) => reportWhatsAppJobs(db, { messenger }));
    expect(messenger.sentTexts).toHaveLength(1);
    expect(messenger.sentTexts[0]).not.toContain('crm');
  });

  it('long values keep the whole message within the WhatsApp limit and end on a cut line', async () => {
    const jobId = await seed({ instruction: true, confirm: true });
    await withBusiness(BUSINESS, (db) =>
      recordExternalRead(db, {
        jobId, stepId: 's1', systemId: 'crm', operation: 'lookup',
        fields: Array.from({ length: 30 }, (_, i) => ({ label: `f${i}`, value: 'x'.repeat(500) })),
      }),
    );
    await close(jobId);
    await linkToWhatsApp(jobId);
    const messenger = fakeMessenger();
    await withBusiness(BUSINESS, (db) => reportWhatsAppJobs(db, { messenger }));
    const sent = messenger.sentTexts[0]!;
    expect(sent.length).toBeLessThanOrEqual(WHATSAPP_MESSAGE_MAX_CHARS);
    const last = sent.split('\n').at(-1)!;
    expect(last === READS_ON_DASHBOARD_LINE || /^… ועוד \d+ שורות שלא הוצגו$/.test(last)).toBe(true);
    if (last !== READS_ON_DASHBOARD_LINE) {
      // 30 fields in all; the cut line must count exactly the field lines not shown.
      const shown = sent.split('\n').filter((l) => /^f\d+: x+$/.test(l)).length;
      expect(last).toBe(cutLine(30 - shown));
    }
  });

  it('the confirmation sentence is for confirmed commands only', async () => {
    // A job with no door row, and a door job whose confirmation is still
    // pending: both keep the ordinary sentence.
    const noInstruction = await seed({ instruction: false, confirm: true });
    const notConfirmed = await seed({ instruction: true, confirm: false });
    for (const jobId of [noInstruction, notConfirmed]) {
      await close(jobId);
      expect(asReport(await withBusiness(BUSINESS, (db) => classifyJob(db, jobId, 'closed'))).outcome).toBe('performed');
    }
    const confirmed = await seed({ instruction: true, confirm: true });
    await close(confirmed);
    expect(asReport(await withBusiness(BUSINESS, (db) => classifyJob(db, confirmed, 'closed'))).outcome).toBe('performed_on_confirmation');
    // Closed only: a halted job, even with every step done, is not "done on your word".
    expect(asReport(await withBusiness(BUSINESS, (db) => classifyJob(db, confirmed, 'halted'))).outcome).toBe('performed');
    await linkToWhatsApp(noInstruction);
    const messenger = fakeMessenger();
    await withBusiness(BUSINESS, (db) => reportWhatsAppJobs(db, { messenger }));
    expect(messenger.sentTexts).toEqual([PERFORMED_TEXT]);
  });

  it('a re-asked job is not reported; its successor reports once on the same message', async () => {
    const oldJobId = await seed({ instruction: true, confirm: true });
    await withBusiness(BUSINESS, (db) => transition(db, oldJobId, { to: 'failed', actor: 'orchestrator', reason: 'adapter_timeout' }));
    const { messageId } = await linkToWhatsApp(oldJobId);
    const newJobId = await seed({ instruction: true, confirm: true, reaskOf: oldJobId });
    await withBusiness(BUSINESS, (db) => linkWhatsAppMessage(db, newJobId, messageId));

    // The old job has failed and the successor is still running: nothing.
    const messenger = fakeMessenger();
    await withBusiness(BUSINESS, (db) => reportWhatsAppJobs(db, { messenger }));
    expect(messenger.sentTexts).toEqual([]);
    expect(await messageState(messageId)).toBe('handled');

    await close(newJobId);
    await withBusiness(BUSINESS, (db) => reportWhatsAppJobs(db, { messenger }));
    await withBusiness(BUSINESS, (db) => reportWhatsAppJobs(db, { messenger }));
    expect(messenger.sentTexts).toEqual([PERFORMED_ON_CONFIRMATION_TEXT]);
    expect(messenger.sentJobIds).toEqual([newJobId]);
    expect(await messageState(messageId)).toBe('reported');
  });

  it('a job failed for a re-ask still being built is not reported as failed', async () => {
    const jobId = await seed({ instruction: true, confirm: true });
    await withBusiness(BUSINESS, (db) => transition(db, jobId, { to: 'followup', actor: 'orchestrator', reason: 'x' }));
    await withBusiness(BUSINESS, (db) => transition(db, jobId, { to: 'failed', actor: 'orchestrator', reason: REASK_REASON }));
    await linkToWhatsApp(jobId);
    const messenger = fakeMessenger();
    await withBusiness(BUSINESS, (db) => reportWhatsAppJobs(db, { messenger }));
    expect(messenger.sentTexts).toEqual([]);
  });
});

describe('reportWhatsAppJobs — document production (spec §4)', () => {
  beforeEach(async () => {
    await resetDatabase();
    charterCounter = 0;
  });

  afterAll(async () => {
    await closePool();
  });

  const PRODUCE_PLAN = Plan.parse({
    goal: 'להפיק מכתב',
    steps: [
      {
        id: 's1',
        agent: 'prod.docs',
        intent: 'produce',
        toolName: 'doc.produce',
        input: { format: 'docx', kind: 'letter', request: 'מכתב', destination: { mode: 'save', folder: null } },
      },
    ],
  });

  /** A closed WhatsApp-linked job whose only step is doc.produce; `queued` adds its production row. */
  async function producedJob(queued: boolean): Promise<string> {
    const bundle = await install();
    const job = await jobInExecute(bundle);
    await withBusiness(BUSINESS, (db) => bindPlanToJob(db, job.jobId, PRODUCE_PLAN));
    await linkToWhatsApp(job.jobId);
    if (queued) {
      await testDb().query(
        `INSERT INTO document_productions (production_id, business_id, origin_job_id, instruction_text, text_origin,
                                           format, language, kind, destination, stage)
         VALUES ($1, $2, $3, 'מכתב', 'typed', 'docx', 'he', 'letter', '{"mode":"save","folder":null}', 'ready')`,
        [`DP-${job.jobId}`, BUSINESS, job.jobId],
      );
    }
    await withBusiness(BUSINESS, (db) => transition(db, job.jobId, { to: 'followup', actor: 'orchestrator', reason: 'parked' }));
    await withBusiness(BUSINESS, (db) => transition(db, job.jobId, { to: 'closed', actor: 'orchestrator', reason: 'produced' }));
    return job.jobId;
  }

  it('a job whose only step is doc.produce and that queued a production is not reported — the card is the report', async () => {
    await producedJob(true);
    const messenger = fakeMessenger();
    const report = await withBusiness(BUSINESS, (db) => reportWhatsAppJobs(db, { messenger }));
    expect(report.reported).toBe(0);
    expect(messenger.sentTexts).toEqual([]);

    // Control: the same job with no production row (the handler refused
    // before queueing) IS reported — the exclusion keys on the production.
    const refused = await producedJob(false);
    const second = await withBusiness(BUSINESS, (db) => reportWhatsAppJobs(db, { messenger }));
    expect(second.reported).toBe(1);
    expect(messenger.sentJobIds).toEqual([refused]);
  });
});

describe('reportWhatsAppJobs — web research (isolated browser part 1)', () => {
  beforeEach(async () => {
    await resetDatabase();
    charterCounter = 0;
  });

  afterAll(async () => {
    await closePool();
  });

  const RESEARCH_PLAN = Plan.parse({
    goal: 'לחפש מחיר',
    steps: [
      {
        id: 's1',
        agent: 'ops.web',
        intent: 'research',
        toolName: 'web.research',
        input: { question: 'כמה עולה מקדחה', maxSites: 3 },
      },
    ],
  });

  /** A closed WhatsApp-linked job whose only step is web.research; `queued` adds its run row. */
  async function researchJob(queued: boolean): Promise<string> {
    const bundle = await install();
    const job = await jobInExecute(bundle);
    await withBusiness(BUSINESS, (db) => bindPlanToJob(db, job.jobId, RESEARCH_PLAN));
    await linkToWhatsApp(job.jobId);
    if (queued) {
      await testDb().query(
        `INSERT INTO web_research_runs (business_id, run_id, job_id, question, max_sites)
         VALUES ($1, $2, $3, 'כמה עולה מקדחה', 3)`,
        [BUSINESS, `WR-${job.jobId}`, job.jobId],
      );
    }
    await withBusiness(BUSINESS, (db) => transition(db, job.jobId, { to: 'verify', actor: 'orchestrator', reason: 'ran' }));
    await withBusiness(BUSINESS, (db) => transition(db, job.jobId, { to: 'remember', actor: 'orchestrator', reason: 'r' }));
    await withBusiness(BUSINESS, (db) => transition(db, job.jobId, { to: 'closed', actor: 'orchestrator', reason: 'queued' }));
    return job.jobId;
  }

  it('a job whose only step is web.research and that queued a run is not reported — the research delivery is the report', async () => {
    await researchJob(true);
    const messenger = fakeMessenger();
    const report = await withBusiness(BUSINESS, (db) => reportWhatsAppJobs(db, { messenger }));
    expect(report.reported).toBe(0);
    expect(messenger.sentTexts).toEqual([]);

    // Control: the same job with no run row IS reported.
    const refused = await researchJob(false);
    const second = await withBusiness(BUSINESS, (db) => reportWhatsAppJobs(db, { messenger }));
    expect(second.reported).toBe(1);
    expect(messenger.sentJobIds).toEqual([refused]);
  });
});
