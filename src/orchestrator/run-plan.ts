import type { ActionClass } from '../domain/action.js';
import { config } from '../config.js';
import type { ConnectionBinding } from '../domain/connection.js';
import { DENY_CODES, type PolicyBundle } from '../domain/policy.js';
import type { AutonomyLevel } from '../domain/trust.js';
import type { ReadOutcome, ReadRequest } from '../sdk/know-reader.js';
import { planProblems, topologicalOrder, type Plan, type PlanStep } from '../domain/plan.js';
import { ingestsExternalContent, isOutbound } from '../policy/classify.js';
import { classifyCall, isExternalTool, resolveExternalCall } from '../policy/external-class.js';
import type { ExternalSystem } from '../domain/external-system.js';
import { canonicalHash } from '../util/canonical.js';
import { unspentApprovalFor } from '../governance/approvals.js';
import { delegationProblems } from '../governance/delegation.js';
import { OAuthGrantError } from '../governance/oauth-grants.js';
import type { ApprovalNotifier } from '../governance/notify.js';
import type { AdapterRegistry } from './adapters/registry.js';
import type { AdapterResult, ExternalAdapter } from './adapters/types.js';
import { loadBindings, recordBindingOutcome } from './bindings.js';
import { deriveTargetId, resolveChannel } from './channels.js';
import type { CredentialSource } from './credentials.js';
import { executeStep, type StepEffect, type StepOutcome } from './execute.js';
import { loadJob, transition } from './jobs.js';
import {
  AmbiguousCredentialRefError,
  OAuthGrantRevokedError,
  OAuthMisconfiguredError,
  OAuthRefreshRejectedError,
  OAuthRefreshTransientError,
} from './oauth-token.js';
import { bindPlanToJob, completedSteps } from './plan-store.js';
import { planStepIsFeasible } from './catalogue.js';
import { StepChannelError } from './step-error.js';
import { runLocalTool, type LocalToolContext } from './local-tools.js';
import { ATTACHMENT_TOOL, ATTACHMENTS_KEY, AttachmentRefs } from '../domain/attachment-ref.js';
import { deliveryVersionOf, resolveAttachments, resolveStoredDocument, type ResolvedAttachment } from '../production/attachments.js';
import type { Job } from './jobs.js';
import {
  WA_ATTACHMENT_WITHOUT_CONVERSATION_CODE,
  WA_ATTACHMENT_WITHOUT_CONVERSATION_HE,
  WA_ATTACHMENT_NOT_CARD_CODE,
  waAttachmentWithoutConversation,
} from '../domain/wa-attachment.js';
import { jobIsCardOfConversation } from '../whatsapp/contact-conversations.js';
import { waScreenshotProblem } from '../web/screenshot-binding.js';
import type { BusinessDb } from '../db/pool.js';

/**
 * How long one external call may take before it is abandoned.
 *
 * A step that never returns holds the whole plan — and the job's phase —
 * open indefinitely, which is worse than a failure the scheduler can retry.
 *
 * Enforced by racing the adapter, not only by handing it an `AbortSignal`.
 * The signal is advisory: an adapter or a transport that never checks it —
 * or a socket that ignores it — leaves the promise pending forever, and a
 * timeout nobody enforces is a comment. Both are passed: the signal so a
 * well-behaved adapter can stop its own work and release the connection,
 * the race so a badly-behaved one cannot hold the job.
 */
const ADAPTER_TIMEOUT_MS = 60_000;

export interface RunPlanRequest {
  /**
   * Must be loaded fresh — after any read this job has already performed —
   * not carried over from an earlier load.
   *
   * `runPlan` reads `job.contentIngested` straight off this object and never
   * reloads it; a stale copy taken before a step marked content ingested
   * would let `provenanceChainDerived` compute `true` for a chain that has, in
   * fact, read something. Production is safe today because the only caller,
   * `runPlanForJob` via `run-due.ts`, re-reads the job under that job's
   * per-job advisory lock immediately before calling in here — but that
   * freshness lives entirely in the caller and nothing in this type enforces
   * it, so state it here for whoever calls `runPlan` next.
   */
  job: Job;
  bundle: PolicyBundle;
  plan: Plan;
  /**
   * Which adapter implements which system.
   *
   * Injected rather than reached for globally, so a test drives a recording
   * adapter and no test ever sends a real message.
   */
  registry: AdapterRegistry;
  /** Whether each connection the charter permits currently works. */
  bindings: readonly ConnectionBinding[];
  /** Turns a binding's `credentialRef` into an actual secret. */
  credentials: CredentialSource;
  counterpartyTags: string[];
  rampLevel: AutonomyLevel;
  now?: Date;
  /**
   * Overrides `ADAPTER_TIMEOUT_MS` for one run.
   *
   * Exists so a test can prove the deadline is enforced without waiting a
   * minute for it. Production callers leave it unset and get the constant.
   */
  adapterTimeoutMs?: number;
  /**
   * Where produced files live — read by a `mail.send` attachment and by
   * `doc.save`. Threaded from the scheduler; `runPlan` alone falls back to
   * `config.documentRoot`.
   */
  documentRoot?: string;
  /** Passed through to the gate so a queued approval reaches the owner. */
  notify?: { notifier: ApprovalNotifier; dashboardBaseUrl: string };
  /**
   * The one local step that costs money: `doc.fetch`, threaded down to
   * `runLocalTool`'s `ctx.reader` and from there to `readDocument`. Injectable
   * for the same reason `conductPendingDocuments` threads `options.reader` —
   * a test driving a delegation end to end through `runPlan`/`runDueJobs`
   * would otherwise reach the real, billed `runKnowReader`, which (unlike
   * `makePlan`) has no `refuseUnderTest` guard of its own. Production callers
   * leave this unset and `readDocument` falls back to `runKnowReader`.
   */
  reader?: (request: ReadRequest) => Promise<ReadOutcome>;
  /**
   * The second local step that costs money: the judge inside
   * `assert.evaluate`, threaded down to `runLocalTool`'s `ctx.judge` and from
   * there into `VerifyDraftInput.judge`. Injectable for exactly the reason
   * `reader` is — a test driving the verification loop end to end through
   * `runPlan`/`runDueJobs` would otherwise reach the real `judgeWithModel`, a
   * billed Agent SDK call.
   *
   * `judgeWithModel` does carry its own `refuseUnderTest` guard, so this seam
   * is not the only thing standing between a test run and a bill — but a test
   * relying on that guard proves nothing about the loop, because the guard
   * throws and the step fails. This seam is what lets the loop actually
   * complete without a key.
   *
   * **The judge and not `LocalToolContext.verifier`**, which replaces
   * `verifyDraft` outright: a replacement also owns the delegation branch, so
   * threading it from here would let a caller turn `requestHelp` off while
   * every result still looked like success. See `LocalToolContext.judge`.
   * Production callers leave this unset and the real judge runs.
   */
  judge?: LocalToolContext['judge'];
  /**
   * Whether this server can produce documents (`runtime.production`), for
   * `doc.produce` alone — threaded to `LocalToolContext.production`.
   */
  production?: LocalToolContext['production'];
  /**
   * The hard cap carried by the envelope that opened THIS JOB as a
   * delegation's child, forwarded to every step's `GateContext.autonomyCeiling`.
   *
   * `runPlan` does not look this up itself — `run-due.ts` does, because it is
   * the party that already knows which job it is about to run and can ask
   * `agent_envelopes` (via `loadEnvelopeForChildJob`) whether some envelope
   * governs it. Absent for a root job no delegation ever opened.
   */
  autonomyCeiling?: AutonomyLevel;
}

/**
 * A step this run did not perform, because an earlier run of the same plan
 * already did.
 *
 * Its own status rather than a synthesised `done`. A `done` outcome carries
 * `spendRecorded`, and this run recorded no spend — the earlier one may well
 * have. Reporting `false` there was quietly untrue, and the ledger, not this
 * record, is the answer to what was charged.
 */
export interface SkippedOutcome {
  status: 'skipped';
  /** The handle returned by the run that actually did the work. */
  externalId: string | null;
}

export interface StepRecord {
  stepId: string;
  outcome: StepOutcome | SkippedOutcome;
  /**
   * The provider's handle on whatever this step created — a message id, an
   * order number — or `null` when the step created nothing, ran locally, or
   * did not reach an adapter at all.
   *
   * Kept because `verify` has no other way to ask the far end what actually
   * happened: without it the adapter's own answer to "what did you create"
   * was read and dropped on the floor. It survives a deferral: a step skipped
   * on resume reports the handle the run that actually did the work returned.
   */
  externalId: string | null;
  /**
   * True when an earlier run of this same plan already completed this step and
   * this run did not re-run it.
   *
   * Reported rather than hidden: "the mail went out just now" and "the mail
   * went out yesterday and we did not send it again" are different facts, and
   * a caller deciding what to tell the owner needs to tell them apart.
   *
   * Mirrors `outcome.status === 'skipped'` exactly. Kept as a flag so a caller
   * can filter records without narrowing the outcome union.
   */
  skipped: boolean;
}

export type RunPlanResult =
  | { status: 'rejected'; code: string; reason: string }
  | { status: 'done'; steps: StepRecord[] }
  | { status: 'halted'; steps: StepRecord[]; at: string; reason: string };

/**
 * Execute a plan, in dependency order, one step at a time.
 *
 * Sequential on purpose. The DAG says which steps *could* run together, but
 * running them together means two gate decisions racing on the same budget and
 * two audit entries racing for the same chain tail — and the audit chain
 * serialises anyway. Concurrency here would buy latency the system does not
 * need and cost determinism it cannot spare.
 *
 * The plan is validated whole before anything runs. A step naming a tool its
 * agent does not own would fail at that step, leaving the ones before it
 * already done; rejecting the plan is the cheaper failure by far.
 *
 * **A halted plan resumes where it stopped.** Quiet hours and a retryable
 * channel failure move the job's phase and this function returns; the steps
 * that had already finished are on record, each written in the same
 * transaction as the phase change that followed it. A job the scheduler wakes
 * and hands back here runs the same plan again, skips those steps, and picks
 * up at the one that stopped. A skipped step is still reported, marked
 * `skipped`.
 *
 * **An approval a human already granted is now honoured on resume.** Before
 * each step that has not already completed, `runPlan` hashes the step's
 * ORIGINAL input the same way `buildFacts` does (`canonicalHash(step.input)`)
 * and asks `unspentApprovalFor` for an approved, unconsumed row under that
 * hash for this job. Approvals carry no step id — the gate that creates one
 * only ever sees a tool call — so the input hash is the join key both sides
 * already share. A match travels into `executeStep` as `approvalId`, and the
 * gate spends it (TOCTOU hash check included) instead of recomputing
 * `needsApproval` and enqueuing a second request. An approval-with-edit's
 * edited input is substituted inside `executeStep` itself, after this lookup
 * has already found the row by its ORIGINAL hash — the two hashes live in two
 * different columns on purpose (`input_hash` vs `input_hash_at_decision`), and
 * this function only ever reads the first.
 *
 * The plan is bound to the job on the first run. A second run offering a
 * different plan is rejected with `plan_changed_mid_flight` *if any step has
 * actually executed*: completed steps belong to the plan that produced them,
 * and there is no correct automatic way to carry them onto a re-plan — least
 * of all by matching step ids, which two unrelated plans may well share. If
 * nothing has executed there is nothing to merge onto, the binding is simply
 * replaced, and re-planning after a step-one failure works. See
 * `bindPlanToJob`.
 *
 * Resumption is at-least-once. A crash between an adapter returning and the
 * completion committing leaves the step done and unrecorded, and the resumed
 * run does it again; `recordStepCompletion` (`plan-store.ts`) states that
 * limit and why no transaction can remove it. `AdapterCall.idempotencyKey` is
 * the only defence past that point, and only for a far end that honours it.
 */
export async function runPlan(db: BusinessDb, request: RunPlanRequest): Promise<RunPlanResult> {
  const { job, bundle, plan } = request;
  // One source of truth for the business: the connection's. A job of another
  // business run on this connection would bind, record and audit under the
  // wrong one.
  if (job.businessId !== db.businessId) {
    throw new Error(`runPlan: job ${job.jobId} is not of the connection's business`);
  }

  // The phase, before anything is written down.
  //
  // `executeStep` checks this too, but it checks it per step — far too late.
  // `bindPlanToJob` runs first and stores the job's one and only plan row, so
  // a call on a job that is not executable used to look like a benign refusal
  // while having permanently bound the job to a plan that never ran. When the
  // job later reached `execute` with its real plan it was rejected
  // `plan_changed_mid_flight`, and nothing deletes a `job_plans` row. No
  // adversary needed: `runPlanForJob` racing a scheduler that moved the job to
  // `followup` a millisecond earlier was enough to lose the work.
  //
  // It belongs here for the same reason the tool allowlist does — the whole
  // plan is judged before any part of it takes effect.
  if (job.phase !== 'execute') {
    return {
      status: 'rejected',
      code: 'job_not_executable',
      reason: `job ${job.jobId} is in phase ${job.phase}, not execute`,
    };
  }

  const problems = planProblems(plan);
  if (problems.length > 0) {
    return { status: 'rejected', code: 'malformed_plan', reason: describe(problems[0]!) };
  }

  // Layer one of two. The gate answers "is it permitted right now" per call;
  // this answers "can the charter ever serve this plan" for the plan as a
  // whole — the same split the channel already has (feasibility at validation,
  // availability at execution), and for the same reason: a step that fails
  // alone leaves the steps before it already done.
  const delegationIssues = delegationProblems(plan, bundle.collaborationGraph);
  if (delegationIssues.length > 0) {
    const first = delegationIssues[0]!;
    return {
      status: 'rejected',
      code: 'malformed_plan',
      reason: `צעד ${first.stepId}: ${first.from} אינו רשאי לבקש עזרה מ-${first.to}`,
    };
  }

  for (const step of plan.steps) {
    if (!planStepIsFeasible(step.agent, step.toolName)) {
      return {
        status: 'rejected',
        code: 'tool_not_allowlisted',
        reason: `step ${step.id}: ${step.agent} may not use ${step.toolName}`,
      };
    }
    // An external-system step that names no signed operation is refused
    // here, for the whole plan, before any step runs — the gate would refuse
    // it at stage 3 anyway, but by then the steps before it would already be
    // done. Same function the gate calls, so the two cannot disagree about
    // which operation a step is.
    if (isExternalTool(step.toolName)) {
      // Ruling T7-c: the owner approved the exact request shown under the
      // charter version this job was created with. A charter re-signed since
      // would run another definition — another URL, another class — so the
      // whole plan is refused before anything is bound or sent.
      if (job.charterVersion !== bundle.charterVersion) {
        return {
          status: 'rejected',
          code: 'external_definition_changed',
          reason: `צעד ${step.id}: הגדרת המערכת החיצונית השתנתה אחרי שאישרת — צריך לבקש שוב`,
        };
      }
      const resolved = resolveExternalCall(bundle.externalSystems, step.toolName, step.input);
      if (!resolved.ok) {
        return {
          status: 'rejected',
          code: DENY_CODES.externalOperationUnknown,
          reason: `step ${step.id}: ${resolved.reason}`,
        };
      }
    }

    // Task 12: a research screenshot goes out only from the job its run bound
    // (`screenshotOfJob`). Checked for the whole plan, before anything is
    // bound or a byte is read; `stepAttachments` checks it again on the
    // effective payload right before the adapter call.
    const shot = await waScreenshotProblem(db, step.toolName, step.input, job.jobId);
    if (shot !== null) {
      return { status: 'rejected', code: shot.code, reason: `step ${step.id}: ${shot.he}` };
    }

    // Defence in depth behind the instruction door's `waStepProblem`: a
    // WhatsApp step that names a stored file but no conversation is refused
    // for the whole plan, before anything is bound or sent, whatever path
    // bound it. `stepAttachments` refuses the same shape again on the
    // effective payload.
    if (waAttachmentWithoutConversation(step.toolName, step.input)) {
      return {
        status: 'rejected',
        code: WA_ATTACHMENT_WITHOUT_CONVERSATION_CODE,
        reason: `step ${step.id}: ${WA_ATTACHMENT_WITHOUT_CONVERSATION_HE}`,
      };
    }

    const mismatch = classMismatch(step, bundle.externalSystems);
    if (mismatch !== null) {
      // The planner's expectation is advisory, but a disagreement about what
      // an action *is* means the plan was reasoned about as something other
      // than what will happen. That is worth stopping for.
      return {
        status: 'rejected',
        code: 'action_class_mismatch',
        reason: `step ${step.id}: ${mismatch}`,
      };
    }

    // A local step reaches nothing outside the instance and so has no channel
    // to resolve — see `needsChannel`. Requiring one for every step made a
    // plan of ordinary reads (`crm.read`, `memory.recall`,
    // `escalate_to_human`) rejected outright, even though the planner's own
    // catalogue advertises those tools.
    if (!needsChannel(step.toolName)) continue;

    // The FIRST of two resolutions. This one asks whether the charter could
    // ever serve this step at all — feasibility — and it rejects the plan
    // whole, because a step that fails on its own leaves every step before it
    // already done. Availability is asked again at execution time, below.
    //
    // `unavailable` is deliberately NOT rejected here: a binding that is down
    // right now is an execution-time fact, and refusing it here would lose
    // the audit trail that the second resolution leaves behind.
    const channel = resolveChannel(bundle, request.bindings, step.toolName, targetIdOf(step, bundle.externalSystems));
    if (channel.status === 'no_channel') {
      return {
        status: 'rejected',
        code: 'no_channel_for_tool',
        reason: `step ${step.id}: no_channel_for_tool — ${channel.reason}`,
      };
    }
    if (channel.status === 'ambiguous') {
      return {
        status: 'rejected',
        code: 'ambiguous_channel',
        reason: `step ${step.id}: ambiguous_channel — ${channel.systems.join(', ')}`,
      };
    }
    // A charter may declare a system the code does not implement yet, and that
    // is a fine state to be in. Discovering it mid-execution is not.
    if (
      channel.status === 'resolved' &&
      request.registry.resolve(channel.system, channel.channel, step.toolName) === null
    ) {
      return {
        status: 'rejected',
        code: 'no_adapter_for_system',
        reason: `step ${step.id}: no_adapter_for_system — ${channel.system}`,
      };
    }
  }

  // The plan is bound to the job before a single step runs, so that a re-plan
  // is refused rather than half-applied on top of work already done. A re-plan
  // over a job that has executed *nothing* is not that, and is allowed —
  // `bindPlanToJob` draws the line.
  const binding = await bindPlanToJob(db, job.jobId, plan);
  if (binding.status === 'conflict') {
    return {
      status: 'rejected',
      code: 'plan_changed_mid_flight',
      reason:
        `job ${job.jobId} has already executed steps of plan ` +
        `${binding.storedHash.slice(0, 12)}; ${binding.offeredHash.slice(0, 12)} is a ` +
        'different plan and its steps cannot be merged onto work that has already happened',
    };
  }
  const planHash = binding.planHash;
  const alreadyDone = await completedSteps(db, job.jobId, planHash);

  // The three conditions of the spec, combined positively. Computed once for
  // the whole plan rather than per step: a plan that reads anything was
  // authored by a planner that had read it, so ordering within the plan says
  // nothing about which steps the content could have influenced — a plan
  // containing a reader disqualifies every step in it, including steps that
  // run before the reader. See docs/superpowers/specs/2026-08-24-boss-provenance-chain-design.md §4.
  const planIngests = plan.steps.some((step) => ingestsExternalContent(step.toolName));
  const provenanceChainDerived = job.provenance === 'boss' && !planIngests && !job.contentIngested;

  const records: StepRecord[] = [];
  let current = job;

  for (const step of topologicalOrder(plan)) {
    if (alreadyDone.has(step.id)) {
      // An earlier run of THIS plan finished this step. Re-running it would
      // send the message a second time; the phase is left alone because
      // nothing happened in this run to move it.
      const externalId = alreadyDone.get(step.id) ?? null;
      records.push({
        stepId: step.id,
        outcome: { status: 'skipped', externalId },
        externalId,
        skipped: true,
      });
      continue;
    }

    // An approval a human already granted for this exact step, found by the
    // one thing both sides agree on before the step has an identity of its
    // own to a fresh gate call: the ORIGINAL input's hash. See
    // `unspentApprovalFor` for why a step id cannot be the join key, and why
    // this deliberately does not look at any edit — that substitution is
    // `executeStep`'s job, after the approval has been found.
    const approvalId = await unspentApprovalFor(db, { jobId: current.jobId, inputHash: canonicalHash(step.input) });

    const outcome = await executeStep(db, {
      job: current,
      stepId: step.id,
      agent: step.agent,
      bundle,
      toolName: step.toolName,
      toolInput: step.input,
      perform: async (redacted, effective) => performStep(db, request, step, redacted, effective),
      counterpartyTags: request.counterpartyTags,
      rampLevel: request.rampLevel,
      planHash,
      ...(request.now !== undefined ? { now: request.now } : {}),
      ...(approvalId !== null ? { approvalId } : {}),
      ...(request.notify !== undefined ? { notify: request.notify } : {}),
      ...(provenanceChainDerived ? { provenanceChainDerived } : {}),
      ...(request.autonomyCeiling !== undefined ? { autonomyCeiling: request.autonomyCeiling } : {}),
    });
    records.push({
      stepId: step.id,
      outcome,
      externalId: outcome.status === 'done' ? outcome.externalId : null,
      skipped: false,
    });

    if (outcome.status !== 'done') {
      // Anything other than `done` ends the run here: an approval to wait for,
      // a window to sleep through, or a refusal. The remaining steps are not
      // abandoned — the job carries the phase that says what happens next.
      return {
        status: 'halted',
        steps: records,
        at: step.id,
        reason: outcome.status === 'refused' ? outcome.code : outcome.status,
      };
    }

    // executeStep moves the job to `verify` after each step. A plan with more
    // steps to run has to come back to `execute`, and that transition is
    // recorded like every other.
    const reloaded = await loadJob(db, current.jobId);
    if (reloaded === null) return { status: 'halted', steps: records, at: step.id, reason: 'job vanished' };
    current = reloaded;

    if (records.length < plan.steps.length && current.phase === 'verify') {
      current = await transition(db, current.jobId, {
        to: 'execute',
        actor: 'orchestrator',
        reason: `next step after ${step.id}`,
      });
    }
  }

  // The plan is finished. If the job is still in `execute`, no step ran in
  // this pass — every one was already recorded, or the last one was — and the
  // phase never moved. `LEGAL_TRANSITIONS` has no `execute → closed`, so a
  // caller acting on this `done` would throw on the next move. Advance it here
  // instead, exactly as a step that actually ran would have.
  if (current.phase === 'execute') {
    current = await transition(db, current.jobId, {
      to: 'verify',
      actor: 'orchestrator',
      reason: 'plan complete — every step already recorded',
    });
  }

  return { status: 'done', steps: records };
}

/**
 * Load the business's bindings, then run the plan.
 *
 * The thin entry point that makes `loadBindings` reachable from production.
 * `runPlan` takes `bindings` as a parameter so a test can inject them without
 * a table write; left at that, the store would compile and nobody would read
 * it — the exact shape of defect this codebase has hit four times.
 */
export type RunPlanForJobRequest = Omit<RunPlanRequest, 'bindings'>;

export async function runPlanForJob(
  db: BusinessDb,
  request: RunPlanForJobRequest,
): Promise<RunPlanResult> {
  const bindings = await loadBindings(db);
  return runPlan(db, { ...request, bindings });
}

/**
 * Turn one of `oauthCredentials.resolve`'s own thrown error classes into a
 * `StepChannelError` with the retryability spec §3.4's classification table
 * assigns it. Anything else — a generic error from the fallback's own DB
 * read, say — is returned UNCHANGED, so it still propagates as a genuine,
 * uncategorised failure rather than being silently absorbed here.
 *
 * Revoked, a rejected refresh, an ambiguous ref, and a missing local
 * configuration are all terminal: none of them self-heals on a retry, and
 * §3.4 groups "no grant row, or revoked" with "provider rejects the
 * refresh" under the same verdict as a static secret that was never
 * provisioned (`credential_unavailable`). A transient refresh failure —
 * network trouble, a provider 5xx, or this module's own deadline racing out
 * (`withOAuthDeadline` in `oauth-token.ts` throws the identical class for
 * both) — is retryable, matching §3.4's "network fault or 5xx on refresh".
 *
 * `OAuthGrantError` (`governance/oauth-grants.ts`) is a sixth class, not one
 * of `oauthCredentials`'s own five: `recordRefresh` and `markNeedsReauth`
 * both throw it when their own `UPDATE ... WHERE revoked_at IS NULL` touches
 * no row — the shape a concurrent revoke lands in, between `oauthCredentials`
 * reading a live grant and its own write landing a moment later. Left
 * unmapped it fell through to `return error` below and reached
 * `execute.ts`'s bare catch as a plain `Error`: `adapter_threw` — the generic
 * bucket every unrecognised throw lands in, indistinguishable there from a
 * genuine bug. `adapter_threw` happens to be non-retryable, which is the
 * RIGHT answer here by accident, not by design: the grant is gone by the
 * time this fires (the owner revoked it mid-refresh), so retrying cannot
 * help either way. What was actually missing is the READABLE code — the
 * audit trail and the job's `failed` reason said `adapter_threw` for a race
 * that has a name, instead of the same `oauth_grant_revoked` a plain revoked
 * grant already gets one branch up (final fix wave, item 3).
 *
 * Fix-round 1, finding I5.
 */
function mapOAuthTokenError(error: unknown): unknown {
  if (error instanceof OAuthGrantRevokedError) {
    return new StepChannelError('oauth_grant_revoked', error.message, false);
  }
  if (error instanceof OAuthGrantError) {
    return new StepChannelError('oauth_grant_revoked', error.message, false);
  }
  if (error instanceof OAuthRefreshRejectedError) {
    return new StepChannelError('oauth_refresh_rejected', error.message, false);
  }
  if (error instanceof OAuthMisconfiguredError) {
    return new StepChannelError('oauth_misconfigured', error.message, false);
  }
  if (error instanceof AmbiguousCredentialRefError) {
    return new StepChannelError('oauth_ambiguous_ref', error.message, false);
  }
  if (error instanceof OAuthRefreshTransientError) {
    return new StepChannelError('oauth_refresh_transient', error.message, true);
  }
  return error;
}

/**
 * Perform one step's side effect against the system that serves it.
 *
 * The SECOND resolution, and it runs *after* `evaluateToolCall` has permitted
 * the call — `executeStep` only reaches `perform` once the gate has allowed and
 * the intent is recorded. A connection that dropped between planning and
 * execution therefore leaves an audit trail instead of vanishing.
 *
 * Every failure leaves by way of `StepChannelError`, which `executeStep`
 * catches and turns into an outcome. Nothing here returns a value that could
 * be mistaken for a completed action.
 */
async function performStep(
  db: BusinessDb,
  request: RunPlanRequest,
  step: PlanStep,
  redactedInput: unknown,
  effectiveInput: Record<string, unknown>,
): Promise<StepEffect> {
  // First, before a local handler or any channel is touched: a step whose
  // attachments do not resolve to the exact approved bytes fails here, final,
  // and no adapter is ever called (spec §8.2, ruling C16).
  const documentRoot = request.documentRoot ?? config.documentRoot;
  const attachments = await stepAttachments(db, step.toolName, effectiveInput, request.job, documentRoot);

  if (!needsChannel(step.toolName)) {
    // A local step never carries attachments: `stepAttachments` above already
    // refused the key on every tool but `mail.send`, which is not local, so a
    // local handler never sees a file reference it would silently ignore.
    //
    // A local step: nothing leaves the instance, so there is nothing to
    // connect to — and since 12/09 there is somewhere to send it. `runLocalTool`
    // performs the tools that have a handler (the memory family) and returns an
    // explicit `not_implemented` for the rest, which is the honest version of
    // what this branch used to do silently: return `null` and let the step be
    // recorded as completed, so a plan that "recalled what we know" proceeded
    // on nothing and reported success for it.
    //
    // `effectiveInput` and not `redactedInput`. Redaction exists to keep the
    // charter's patterns off the wire, and nothing here reaches a wire; a
    // memory written from the redacted payload would record the mask instead
    // of the fact. The gate has already permitted this exact payload, which is
    // the same reason `performStep` routes the outbound case by it.
    const output = await runLocalTool(step.toolName, effectiveInput, {
      db,
      jobId: request.job.jobId,
      // Only `doc.fetch` reads `bundle` and `reader` today (readDocument
      // needs the active charter to build its prompt, and `reader` is the
      // seam a test drives instead of a live model call); `judge` is
      // `assert.evaluate`'s equivalent seam, and no other local handler
      // reads any of the three.
      // `agent` is `agent.request_help`'s: it is `requestHelp`'s `from`,
      // the requesting agent recorded on the envelope — and it comes from the
      // step, not from any part of the payload a hostile document could
      // shape.
      bundle: request.bundle,
      agent: step.agent,
      ...(request.reader !== undefined ? { reader: request.reader } : {}),
      ...(request.judge !== undefined ? { judge: request.judge } : {}),
      ...(request.production !== undefined ? { production: request.production } : {}),
      documentRoot,
    });
    // No `externalId`: nothing outside the instance issued a handle, and
    // inventing one would tell `verify` it had a far end to ask.
    //
    // `output.parked` is `agent.request_help`'s signal that `requestHelp`
    // already moved this job's phase itself — see `StepEffect.parked`'s own
    // docblock. Every other local handler's result never carries this key.
    //
    // `performed` is read off `runLocalTool`'s own result, strictly —
    // `=== true`, never a default — because every handler in `HANDLERS`
    // states it explicitly, `not_implemented` included. Reading anything else
    // out of `output`'s shape here (its presence, its other keys) would be
    // exactly the sniffing `StepEffect.performed`'s own docblock refuses.
    return {
      output,
      externalId: null,
      performed: output['performed'] === true,
      ...(output['parked'] === true ? { parked: true } : {}),
    };
  }

  // Routed by the payload the gate actually judged, not by the one the plan
  // first proposed. On an approval-with-edit those differ, and choosing the
  // connection from the proposal means the ceiling that was enforced and the
  // credential that was used belong to two different counterparties.
  const resolution = resolveChannel(
    request.bundle,
    request.bindings,
    step.toolName,
    deriveTargetId(step.toolName, effectiveInput, actionClassOf(step, request.bundle.externalSystems)),
  );
  if (resolution.status !== 'resolved') {
    // Retryable. A binding that is `disconnected`, or a row that has not been
    // written yet, is the textbook transient condition: it may be live again
    // in five minutes, and the scheduler already runs that loop. Failing the
    // job terminally for it threw away work that nothing was wrong with.
    throw new StepChannelError('channel_unavailable', JSON.stringify(resolution), true);
  }

  const adapter = request.registry.resolve(resolution.system, resolution.channel, step.toolName);
  if (adapter === null) {
    throw new StepChannelError('no_adapter_for_system', resolution.system);
  }

  const binding = request.bindings.find((b) => b.system === resolution.system);
  const credentialRef = binding?.credentialRef ?? null;
  // `.catch` here, not a bare `await`: `oauthCredentials.resolve`
  // (`oauth-token.ts`) throws five error classes of its own — plus
  // `OAuthGrantError` (`governance/oauth-grants.ts`) when a concurrent
  // revoke lands between its read and its own write — on top of whatever
  // the fallback can throw.
  //
  // **What this mapping actually buys is classification, not containment.**
  // `execute.ts`'s `executeStep` already catches every throw here with a
  // BARE `catch` around `perform` (this function is `perform`) — nothing
  // escapes uncaught, and no job is left frozen in `execute`. Without this
  // mapping, that bare catch sees an ordinary `Error`, records it as
  // `adapter_threw`, and treats it as NON-retryable — which TERMINALLY FAILS
  // the job. The mapping exists so an `OAuthRefreshTransientError` (a
  // network blip, a provider 5xx, or this module's own deadline firing)
  // instead becomes a *retryable* `StepChannelError`, so the job sleeps to
  // `followup` and gets another try, rather than failing for good over
  // something that may simply work on the next scheduler pass (fix-round 1,
  // finding I5; spec §4.4 was narrowed to permit this one change to
  // `performStep`; corrected in the final fix wave, item 3 — three places
  // claimed this throw would go uncaught, and none of them do).
  // `mapOAuthTokenError` rethrows anything it does not recognise unchanged,
  // so a genuine infrastructure failure (the fallback's own DB blip, say)
  // still propagates as before — only the six named classes are converted.
  // Every branch below is UNREACHABLE for a static secret:
  // `storedCredentials.resolve` never throws any of them, so the mail path's
  // behaviour is unchanged.
  const credential =
    credentialRef === null
      ? null
      : await request.credentials
          .resolve(credentialRef, request.job.businessId)
          .catch((error: unknown) => {
            throw mapOAuthTokenError(error);
          });
  if (credentialRef !== null && credential === null) {
    // NOT retryable, unlike `channel_unavailable` above. A ref that does not
    // resolve is a misconfiguration — a misspelling, or a secret that was
    // never provisioned — and waiting five minutes does not provision it.
    // Retrying here would spin until someone read the logs anyway.
    throw new StepChannelError('credential_unavailable', credentialRef);
  }

  const result = await callWithDeadline(
    adapter,
    {
      toolName: step.toolName,
      // The gate's redacted payload, never `step.input`. This is the only
      // payload an adapter ever sees.
      input: redactedInput,
      credential,
      // The host this binding points the connection at, or null for the
      // adapter's own default.
      endpoint: binding?.endpoint ?? null,
      // The job's own business, as the credential above was resolved for.
      businessId: request.job.businessId,
      // Stable across retries of this same attempt, so an ambiguous timeout
      // cannot become a second real order.
      idempotencyKey: canonicalHash({
        jobId: request.job.jobId,
        stepId: step.id,
        // The approved payload, for the same reason the routing above uses it:
        // the key is supposed to describe what was actually sent. Hashing the
        // proposal instead gave two different approved edits of one step the
        // same key, so a far end honouring it would have deduplicated the
        // second real send away.
        input: effectiveInput,
      }),
      // Resolved from the effective payload above; `[]` when the step has none.
      attachments,
      // The bundle the gate judged with, so an adapter built from a charter
      // version can refuse a step judged under another (`external.ts`).
      judgedCharterVersion: request.bundle.charterVersion,
      signal: AbortSignal.timeout(request.adapterTimeoutMs ?? ADAPTER_TIMEOUT_MS),
    },
    request.adapterTimeoutMs ?? ADAPTER_TIMEOUT_MS,
  );

  // A 401 from the RESOURCE call — not the refresh call `oauth-token.ts`
  // already handles — is the one signal that proves a still-unexpired
  // cached access token is already bad at the provider. Without this, the
  // scheduler's retry (this same job, sleeping to `followup` and waking up
  // again) replays the identical stale token from the cache until its own
  // recorded expiry catches up on its own, failing every attempt in between
  // for a reason a fresh token would not have had (spec §3.4 row 5, "one
  // refresh and one retry"; final fix wave, item 12). `'unauthorized'` is
  // `google-calendar.ts`'s own code for exactly this response — the only
  // adapter today that resolves an OAuth-backed credential at all; a second
  // one would need adding here too, or this would need to become a declared
  // field on `AdapterResult` instead of a code string match.
  // `credentials.invalidate` is OPTIONAL on `CredentialSource` (most
  // implementations have nothing cached to forget) and synchronous — see
  // that interface's own docblock.
  if (!result.ok && result.code === 'unauthorized' && credentialRef !== null) {
    request.credentials.invalidate?.(credentialRef, request.job.businessId);
  }

  // The binding's health, after the fact rather than before it. `last_ok_at`
  // and `last_error` have had no writer since the table was created — see
  // `recordBindingOutcome`'s own docblock for the full reasoning, including
  // why a failure here never touches `status`. `errorCode`/`errorMessage`
  // come from `result` alone, the adapter's own classification of what just
  // happened — never from `credential` or anything else in this closure that
  // might carry a secret. `.catch` and not a bare `await`: this is display,
  // not control, and a bookkeeping UPDATE that fails must not turn a step
  // that actually succeeded (or failed for its own, already-handled reason)
  // into something this function reports differently.
  //
  // FOUR failure paths never reach this call at all, and both fields stay
  // stale for each of them. Three happen BEFORE this point, because there is
  // no `AdapterResult` yet to record: `channel_unavailable` (the binding
  // resolved but is not `live`), `credential_unavailable` (the ref did not
  // resolve), and the five OAuth-derived `StepChannelError`s `performStep`
  // throws above via `mapOAuthTokenError` — those last ones already have a
  // home of their own, the grant's `needsReauthAt`, written by the token
  // service. The fourth, `adapter_timeout`, is different in kind: it happens
  // DURING this call — `callWithDeadline`'s own race rejects before `result`
  // is ever assigned, so a chronically timing-out connection leaves both
  // health fields stale with nothing here ever running for it. No `finally`
  // fixes that without also running on the happy path this call already
  // covers; a connection that only ever times out is a gap this function does
  // not close.
  await recordBindingOutcome(db, {
    system: resolution.system,
    ok: result.ok,
    ...(result.ok ? {} : { errorCode: result.code, errorMessage: result.message }),
  }).catch(() => {
    /* display, not control — see recordBindingOutcome's docblock */
  });

  // Acting on the result is the whole point. Ignoring it would record an
  // unimplemented browser call as an order placed, and send the confirmation.
  if (!result.ok) {
    // `outcomeUnknown` only beside `retryable`: a final failure moves the job
    // to `failed`, where no completion row is written in any case.
    throw new StepChannelError(
      result.code,
      result.message,
      result.retryable,
      result.retryable && result.outcomeUnknown === true,
    );
  }
  // `performed: true` unconditionally — reaching this line at all already
  // means the adapter returned `ok: true` (the `throw` above is the only exit
  // for `ok: false`), which is the adapter's own affirmation that the call
  // landed. See `StepEffect.performed`'s own docblock.
  return { output: result.output, externalId: result.externalId, performed: true };
}

const ATTACHMENTS_NOT_SUPPORTED_HE = 'אפשר לצרף קבצים רק למייל שמוסר מסמך שאושר — הפעולה לא בוצעה';
const ATTACHMENT_INVALID_HE = 'פרטי הקובץ המצורף אינם תקינים — המייל לא נשלח';

/**
 * The files a step carries, resolved to the exact approved bytes — or a
 * `StepChannelError`, final, before any adapter call.
 *
 * Read from the EFFECTIVE payload, never the redacted one (ruling C16):
 * `attachments` is a routing field — it chooses WHICH file, as `to` chooses a
 * recipient — so it follows "the approved payload is what routes" (review of
 * 28/08). A charter redaction pattern that matches a hash or a filename must
 * not break a send; the bytes themselves are never redacted, because the owner
 * saw exactly them.
 *
 * Own key only, like every routing read here. Only `mail.send` may carry
 * attachments — the key on any other tool, local ones included, is refused
 * rather than ignored, so a payload that names a file is never quietly acted
 * on without it. And only on a document DELIVERY job (a job a
 * `document_cards.delivery_job_id` in this business names), and only for the
 * version that card shows (`deliveryVersionOf`): a model-written plan that
 * emits the field on any other job, or names any other version, is refused
 * before a file is read.
 */
async function stepAttachments(
  db: BusinessDb,
  toolName: string,
  effectiveInput: Record<string, unknown>,
  job: Job,
  documentRoot: string,
): Promise<ResolvedAttachment[]> {
  // Task 12: a research screenshot, re-checked against THIS job's binding on
  // the effective payload. No bytes are resolved here: the adapter reads the
  // PNG under the business's screenshot folder and re-hashes it against
  // `web_screenshots.sha256` itself.
  const shot = await waScreenshotProblem(db, toolName, effectiveInput, job.jobId);
  if (shot !== null) throw new StepChannelError(shot.code, shot.he, false);
  // WhatsApp to a client or supplier: `attachDocumentId` names ONE stored
  // document of this business; its bytes are re-read and re-hashed here.
  if (toolName === 'wa.send_message' && Object.hasOwn(effectiveInput, 'attachDocumentId')) {
    if (waAttachmentWithoutConversation(toolName, effectiveInput)) {
      throw new StepChannelError(WA_ATTACHMENT_WITHOUT_CONVERSATION_CODE, WA_ATTACHMENT_WITHOUT_CONVERSATION_HE, false);
    }
    // A conversation id alone proves nothing: a model-written step on an
    // owner-ordered job can name a real, open conversation and so refine to
    // `whatsapp.reply`. The file goes out only when THIS job is the current
    // card of THAT conversation, still `carded` — the one path whose
    // attachment the drafter was handed from this run's tier-2 results.
    if (!(await jobIsCardOfConversation(db, job.jobId, effectiveInput['conversationId']))) {
      throw new StepChannelError(WA_ATTACHMENT_NOT_CARD_CODE, WA_ATTACHMENT_WITHOUT_CONVERSATION_HE, false);
    }
    const id = effectiveInput['attachDocumentId'];
    if (typeof id !== 'string' || id === '') throw new StepChannelError('attachment_invalid', ATTACHMENT_INVALID_HE, false);
    const resolved = await resolveStoredDocument(db, id, documentRoot);
    if (!resolved.ok) throw new StepChannelError(resolved.code, resolved.he, false);
    return [resolved.file];
  }
  if (!Object.hasOwn(effectiveInput, ATTACHMENTS_KEY)) return [];
  if (toolName !== ATTACHMENT_TOOL) {
    throw new StepChannelError('attachments_not_supported', ATTACHMENTS_NOT_SUPPORTED_HE, false);
  }
  const refs = AttachmentRefs.safeParse(effectiveInput[ATTACHMENTS_KEY]);
  if (!refs.success) throw new StepChannelError('attachment_invalid', ATTACHMENT_INVALID_HE, false);
  if (refs.data.length === 0) return [];
  // Not merely "a delivery job": every ref must name the very version the
  // owner approved on the card that created this job (Task 14, carry (b)).
  const approved = await deliveryVersionOf(db, job.jobId);
  if (approved === null || refs.data.some((ref) => ref.producedVersionId !== approved)) {
    throw new StepChannelError('attachments_not_supported', ATTACHMENTS_NOT_SUPPORTED_HE, false);
  }
  const resolved = await resolveAttachments(db, refs.data, documentRoot);
  if (!resolved.ok) throw new StepChannelError(resolved.code, resolved.he, false);
  return resolved.files;
}

/**
 * Run one adapter call, and give up on it if it outlasts the deadline.
 *
 * Retryable on expiry: a call that timed out may or may not have landed at the
 * far end, which is precisely the ambiguity `idempotencyKey` exists for. Its
 * own code — `adapter_timeout` — rather than being folded into
 * `channel_unavailable`, because "the far end is unreachable" and "the far end
 * answered too slowly, or not at all, after we already sent it something" are
 * different situations for whoever reads the audit trail.
 */
async function callWithDeadline(
  adapter: ExternalAdapter,
  call: Parameters<ExternalAdapter['execute']>[0],
  timeoutMs: number,
): Promise<AdapterResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new StepChannelError(
            'adapter_timeout',
            `${adapter.system} did not answer within ${timeoutMs}ms`,
            true,
            // The outcome is unknown, not merely unsuccessful. Every other
            // retryable failure carries an adapter's own claim that nothing
            // was created; this one is imposed from outside the adapter and
            // carries no claim at all.
            true,
          ),
        ),
      timeoutMs,
    );
  });

  try {
    return await Promise.race([adapter.execute(call), deadline]);
  } finally {
    // The adapter's own promise may still be pending; nothing here can cancel
    // it beyond the AbortSignal it was already handed. Clearing the timer is
    // what stops a finished call from holding the event loop open.
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Does this step reach outside the instance, and therefore need a channel?
 *
 * `isOutbound` (`policy/classify.ts`) is the single definition of "something
 * leaves this instance", and it already drives the outbound kill switch,
 * redaction and quiet hours. Reusing it means a step is routed through a
 * signed connection under exactly the conditions its payload is redacted
 * under — one list to keep correct rather than two that will disagree.
 *
 * Written as a positive membership test, not as "everything that is not
 * read-only": a local write (`file.write`, the `memory.write_*` family,
 * `charter.apply_amendment`) is classified and still reaches nothing, and
 * demanding a charter connection for a filesystem write would be a rule the
 * charter cannot satisfy.
 *
 * The failure mode to watch is the mirror image: a genuinely outbound tool
 * missing from `OUTBOUND_TOOLS` would skip both the connection requirement
 * and redaction. That is why the invariant in
 * `src/policy/positive-controls.test.ts` ties the list to `addresseeOf`.
 */
function needsChannel(toolName: string): boolean {
  return isOutbound(toolName);
}

/**
 * The action class the gate will settle on for this step.
 *
 * Derived here rather than trusting `expectedActionClass`, which is advisory:
 * the routing decision must follow what the call *is*.
 */
function actionClassOf(step: PlanStep, systems: readonly ExternalSystem[]): ActionClass | null {
  // `classifyCall` is the gate's own derivation: for `ext.read`/`ext.call`
  // the class the owner signed for the named operation, and for every other
  // tool the base class refined by the payload — exactly `buildFacts`.
  return classifyCall(systems, step.toolName, step.input);
}

/** The target this step addresses, derived identically at both resolutions. */
/**
 * The target as the PLAN proposes it — used for the feasibility check during
 * validation, where no approval exists yet and the step's own input is the only
 * payload there is. Execution derives the target from the approved payload
 * instead; see `performStep`.
 */
function targetIdOf(step: PlanStep, systems: readonly ExternalSystem[]): string | null {
  return deriveTargetId(step.toolName, step.input, actionClassOf(step, systems));
}

/**
 * Does the gate agree with the planner about what this step is?
 *
 * Only checked when the planner stated an expectation. Silence is not a claim,
 * and demanding one would push planners toward guessing.
 *
 * Exported so `instruct.ts` can run this same check before a plan is ever
 * bound — a job that reaches `execute` with a class-mismatched step is
 * rejected by `runPlan` on every subsequent pass and `runDueJobs` does not
 * move its phase on that rejection, so the job sits at the front of the
 * scheduler's window forever. Both `classMismatch` and `planStepIsFeasible`
 * (`catalogue.ts`) are pure — no database, no channel — which is exactly what
 * lets the instruction door run them before granting or binding anything,
 * catching the same defect earlier rather than duplicating the check.
 */
export function classMismatch(step: PlanStep, systems: readonly ExternalSystem[]): string | null {
  if (step.expectedActionClass === null) return null;

  const actual = actionClassOf(step, systems);
  if (actual === step.expectedActionClass) return null;

  return `planned as ${step.expectedActionClass}, the gate classifies it as ${actual ?? 'read-only'}`;
}

function describe(problem: NonNullable<ReturnType<typeof planProblems>[number]>): string {
  switch (problem.kind) {
    case 'duplicate_step_id':
      return `duplicate step id ${problem.stepId}`;
    case 'self_dependency':
      return `step ${problem.stepId} depends on itself`;
    case 'unknown_dependency':
      return `step ${problem.stepId} depends on unknown step ${problem.dependsOn}`;
    case 'cycle':
      return `steps form a cycle: ${problem.stepIds.join(' → ')}`;
  }
}
