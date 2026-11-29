/**
 * The local tool executor: what happens when a step reaches nothing outside
 * the instance.
 *
 * Thirty-nine of the tools an agent may hold are local — they need no
 * connection, no credential and no adapter, so `performStep` never had
 * anywhere to send them. Until now it returned `{ output: null }` for all of
 * them and the step was recorded `completed`, which meant a plan that
 * "recalled what we know about this supplier" proceeded on nothing and
 * recorded success for having done so.
 *
 * **Two rules shape this file.**
 *
 * *A tool with no handler says so.* It does not fail — a plan that drafts
 * before it sends is an ordinary plan, and failing every one of them would
 * break what works today to make a point. But it returns a result that names
 * itself `not_implemented`, so the step's record says what happened instead of
 * implying an effect that never occurred.
 *
 * *A handler validates its own input.* Nothing anywhere declares the shape of
 * `memory.write_entity`'s payload — the planner invents it from the tool's
 * name — so each handler parses what it was given and a shape it cannot use is
 * a stated failure, never a silent write of something malformed. `zod` does
 * the parsing, and the error carries the field that was wrong.
 *
 * The memory family was the whole of what the owner authorised the assistant
 * to do on its own initiative — record and remember. `doc.fetch` joined it for
 * a different reason: it is the tool the intent registry's one delegation
 * target (`know.reader`) calls, and a child job whose single step completes
 * with `not_implemented` would run a delegation end to end and teach the
 * parent nothing — see `intent-registry.ts`'s reachability check. Every other
 * local tool remains honestly unimplemented rather than stubbed into something
 * that looks like it worked.
 */
import { z } from 'zod';
import { config } from '../config.js';
import { transaction, type BusinessDb } from '../db/pool.js';
import { AgentId } from '../domain/audit.js';
import { SafeLookupKey } from '../domain/charter.js';
import { ContextRef, ResultEnvelopePayload } from '../domain/envelope.js';
import type { PolicyBundle } from '../domain/policy.js';
import { renderArtifactFull } from '../documents/brief.js';
import { readDocument } from '../documents/read.js';
import { loadLatestReading } from '../documents/reading-store.js';
import { loadArtifacts, readingsToday } from '../documents/store.js';
import {
  verifyDraft,
  type Judge,
  type VerifyDraftInput,
  type VerifyDraftResult,
} from '../sdk/gov-verify.js';
import type { ReadOutcome, ReadRequest } from '../sdk/know-reader.js';
import {
  loadEnvelopeForChildJob,
  loadHelpRequestFromParentJob,
  loadResultForChildJob,
} from '../governance/envelope-store.js';
import { saveNotJudged, saveVerdict } from '../governance/verdict-store.js';
import { composeVerificationAnswer } from './verification-answer.js';
import {
  recallMemories,
  retireMemories,
  writeMemory,
  type MemoryKind,
  type MemoryRecord,
} from '../memory/store.js';
import { requestHelp } from './delegate.js';
import { loadJob, transition } from './jobs.js';
import { StepChannelError } from './step-error.js';
import type { Importance, LedgerStage } from '../domain/ledger.js';
import { loadActiveCharter } from '../charter/store.js';
import { attachedDocumentsForJob, loadInstructionForJob } from '../governance/instructions.js';
import {
  LEADING_HEBREW_PARTICLE,
  TRAILING_PUNCTUATION,
} from '../governance/typed-recipients.js';
import type { InstructionRecord } from '../governance/instructions.js';
import {
  createLedgerItem,
  loadLedgerItem,
  updateLedgerItem,
  LedgerItemNotFoundError,
  type LedgerPatch,
} from '../ledger/store.js';
import {
  counterpartyEmailIsVerified,
  LedgerAddInput,
  ledgerAddRuleProblem,
  LedgerUpdateInput,
  ledgerUpdateRuleProblem,
  normalisedCounterpartyEmail,
} from '../ledger/ledger-input.js';
import { listCriticalRules, loadLedgerSettings, matchesCriticalRule } from '../ledger/settings.js';
import { extractDomain, normaliseDomainString } from '../util/address.js';
import { DocSaveInput, runDocSave } from '../production/save.js';
import {
  DocProduceInput,
  productionLanguage,
  sourceAmbiguousNote,
  sourceMissingNote,
  UNAUTHORISED_ADDRESS_NOTE,
} from '../production/produce-input.js';
import { resolveSourceDocuments } from '../production/source-resolver.js';
import { createProduction, type ProductionDestination } from '../production/store.js';
import { PRODUCTION_TOOLS_MISSING_REASON } from '../production/render-error.js';
import { authorisedRecipients } from '../governance/typed-recipients.js';
import { toOneLine } from '../util/bidi.js';
import { WebResearchInput } from '../web/research-input.js';
import { webSigned } from '../web/signature.js';
import { createRun, runsToday } from '../web/store.js';
import type { Runtime } from './runtime.js';
import { localParts, localToInstant } from '../util/local-time.js';
import { capFor, loadRuntimeSettings } from '../tenancy/runtime-settings.js';

export interface LocalToolContext {
  jobId: string;
  /** The business is `db.businessId` — there is no second id to disagree with it. */
  db: BusinessDb;
  /**
   * Where produced files live (`doc.save` reads the approved version from
   * under it). Threaded from the scheduler like the production loop's; this
   * entry point alone falls back to `config.documentRoot`.
   */
  documentRoot?: string;
  /**
   * The active charter — required by `doc.fetch` (`readDocument` needs it to
   * build the reading prompt) and by nothing else today. Optional here so the
   * memory-family tests that predate this field do not have to supply one;
   * `doc.fetch`'s own handler throws a clear internal error if it is missing,
   * because that is a wiring bug, not a malformed payload.
   */
  bundle?: PolicyBundle;
  /**
   * The one step that costs money, injectable so a test can drive `doc.fetch`
   * without an API key — the same seam `ReadDocumentOptions.reader` already
   * is. Defaults to the real `runKnowReader` inside `readDocument` itself when
   * omitted.
   */
  reader?: (request: ReadRequest) => Promise<ReadOutcome>;
  /**
   * Replaces `verifyDraft` WHOLESALE for `assert.evaluate` — the seam this
   * module's own tests use to drive the handler's branching (a refusal, a
   * second delegation, a throw) without standing up the real function.
   *
   * **Nothing in production threads this, and that is deliberate.** A
   * replacement decides for itself whether to delegate, and the scheduler's
   * own seam is `judge` below for exactly that reason — see its docblock.
   */
  verifier?: (input: VerifyDraftInput) => Promise<VerifyDraftResult>;
  /**
   * Replaces only the BILLED call inside `verifyDraft` — `judgeWithModel` —
   * and leaves every other thing `verifyDraft` does alone.
   *
   * This is the seam the scheduler threads (`schedulerPass` → `runDueJobs` →
   * `runPlanForJob` → here), and the split from `verifier` above is a control,
   * not tidiness. One shared name reached both of production's `verifyDraft`
   * call sites — the conductor's delegation-opening one and this judging one —
   * so a caller that REPLACED the function silently disabled `requestHelp`:
   * no envelope, no parked parent, and `ConductResult.verificationFailed`
   * still 0, because a replacement that returns a `Verdict` looks exactly
   * like success. That is a green run over a loop that never ran. Narrowing
   * the production seam to the billed call makes disabling the delegation
   * impossible to do by accident: a `Judge` cannot decide not to delegate.
   */
  judge?: Judge;
  /**
   * The agent this step runs as — required by `agent.request_help` (it is
   * `requestHelp`'s `from`, the requesting agent recorded on the envelope)
   * and read by nothing else today. Optional here so every test that
   * predates delegation, and every handler that has no use for it, is
   * unaffected.
   */
  agent?: AgentId;
  /**
   * Whether this server can produce documents — `runtime.production`,
   * threaded from `runDueJobs`. Read by `doc.produce` alone: absent or
   * unavailable, it refuses up front (`PRODUCTION_TOOLS_MISSING_REASON`)
   * and no production row is written, rather than queue a request the loop
   * would only fail.
   */
  production?: Runtime['production'];
}

/**
 * What a local handler returns — the value that lands in the step's record.
 *
 * `performed` is required at the TYPE level, not left to convention — fix
 * round 1, Important 5. `performStep` (`run-plan.ts`) reads
 * `output['performed'] === true` to set `StepEffect.performed`, which is what
 * `job_step_results.performed` (migration 037) ends up holding and what the
 * WhatsApp report classifies on. Before this, `LocalToolResult` was a bare
 * `Record<string, unknown>`, so a future handler that forgot to state the
 * field would compile clean — and every step it genuinely performed would be
 * reported to the owner as `not_implemented`, because the read has no
 * permissive default (correctly: an unreadable value is never a permissive
 * one). The intersection makes the omission a compile error instead, at the
 * one seam every handler already passes through — the alternative, an
 * invariant test enumerating handlers, is exactly the "list written by hand"
 * shape this codebase keeps paying for.
 */
export type LocalToolResult = Record<string, unknown> & { performed: boolean };

type LocalHandler = (
  input: Record<string, unknown>,
  ctx: LocalToolContext,
) => Promise<LocalToolResult>;

/**
 * `subjectKey` under the same guard the charter uses for an entity id.
 *
 * A memory subject is a lookup key, and `__proto__` as a key is the exact
 * shape that turned a signed charter into global prototype pollution once
 * already. The value here arrives from a model's JSON, which is the same
 * origin, so it gets the same guard rather than a second opinion about it.
 */
const SubjectKey = SafeLookupKey.min(1).max(200);
const Attribute = SafeLookupKey.min(1).max(200);

/**
 * A body must be an object, not a bare string.
 *
 * The store writes JSONB and recall reads fields back out of it; a string
 * would recall as a string and every consumer would have to guess which shape
 * it got. Passthrough rather than a closed schema: what is worth remembering
 * about a supplier is not a list this file can write in advance.
 */
const Body = z.record(z.string(), z.unknown());

const WriteEntityInput = z.object({
  entityId: SubjectKey,
  attributes: Body,
  sourceRef: z.string().max(500).optional(),
});

const UpsertPreferenceInput = z.object({
  subject: SubjectKey,
  preference: Attribute,
  value: z.unknown(),
  sourceRef: z.string().max(500).optional(),
});

const WriteChunkInput = z.object({
  subject: SubjectKey,
  text: z.string().min(1).max(2_000),
  sourceRef: z.string().max(500).optional(),
});

const RetireInput = z.object({
  kind: z.enum(['entity', 'preference', 'chunk']),
  subject: SubjectKey,
  preference: Attribute.optional(),
  reason: z.string().min(1).max(500),
});

const RecallInput = z.object({
  subject: SubjectKey.optional(),
  query: z.string().max(200).optional(),
  kind: z.enum(['entity', 'preference', 'chunk']).optional(),
  limit: z.number().int().positive().optional(),
});

/**
 * `documentId` is the one field this handler actually needs; it arrives here
 * because `requestHelp` (`orchestrator/delegate.ts`) merges the resolved
 * context ref into the step's input before binding the child's plan — a
 * `ContextRef` carries a pointer, never text, and this is where the pointer is
 * followed. `question` rides along from the registry's payload and is not
 * read yet: `readDocument` always produces the same structured `Reading`
 * regardless of phrasing, so there is nothing for it to steer today.
 */
const DocFetchInput = z.object({
  documentId: SafeLookupKey,
  question: z.string().min(1).max(500).optional(),
});

/**
 * `agent.request_help`'s own payload. **The field naming the target agent
 * must be `to`** — `delegationProblems` (`governance/delegation.ts`) and the
 * gate's own stage-3 check (`policy/engine.ts`) both read `step.input['to']`
 * directly off the plan step, before this handler ever runs; a planner that
 * named it anything else would pass neither check and never reach here at
 * all, but a handler that parsed a differently-named field would silently
 * agree with a planner that got it wrong.
 *
 * `contextRefs` is optional and defaults to `[]` — most intents need none,
 * and `resolveIntent`'s own `requiresContextRef` is what actually decides
 * whether that is fatal, inside `requestHelp` itself.
 */
/**
 * `assert.evaluate`'s payload — `gov.verify`'s own step, the second half of a
 * verification whose first half already delegated.
 *
 * `subjectJobId` and `ctx.jobId` are deliberately different jobs and neither
 * substitutes for the other: the verdict is filed under the job whose draft is
 * being judged, while the step runs inside the `gov.verify` job that did the
 * delegating. `VerifyDraftInput.subjectJobId`'s own docblock says what
 * conflating them costs.
 *
 * `question` is carried, not re-derived: the handler passes it through to the
 * judge exactly as the plan wrote it, and never reads it. Capped at 500 to
 * match `MAX_QUESTION_CHARS`, which `verifyDraft` parses again on its own.
 */
const AssertEvaluateInput = z.object({
  subjectJobId: z.string().min(1),
  documentId: z.string().min(1),
  draftText: z.string(),
  question: z.string().min(1).max(500),
});

const RequestHelpToolInput = z.object({
  to: AgentId,
  intent: z.string().min(1).max(200),
  payload: z.unknown().optional(),
  contextRefs: z.array(ContextRef).optional(),
});

/** Fails the step with the field that was wrong, never a bare "invalid". */
function parseOrFail<T>(schema: z.ZodType<T>, input: unknown, toolName: string): T {
  const parsed = schema.safeParse(input);
  if (parsed.success) return parsed.data;
  const first = parsed.error.issues[0];
  const where = first === undefined ? '' : ` (${first.path.join('.') || 'root'}: ${first.message})`;
  // Not retryable: the same malformed payload will be malformed on the next
  // pass too, and a plan that keeps being retried is a plan that keeps holding
  // the scheduler's window.
  throw new StepChannelError('local_tool_bad_input', `${toolName}${where}`, false);
}

/**
 * What a recalled memory looks like to the step that asked for it.
 *
 * `provenance` is included on every item, deliberately and without an option
 * to omit it. A memory written while reading a stranger's document is a claim
 * that stranger made, and the thing that reads this back has to be able to
 * tell that from something the owner said. Stripping it here would undo the
 * only control the memory store has.
 */
function renderRecalled(memories: MemoryRecord[]): LocalToolResult {
  return {
    // The read genuinely ran — zero results is a true answer, not a
    // non-event. Shared by both `memory.recall` and `memory.recall_shallow`.
    performed: true,
    count: memories.length,
    memories: memories.map((m) => ({
      kind: m.kind,
      subject: m.subjectKey,
      attribute: m.attribute,
      body: m.body,
      provenance: m.provenance,
      sourceRef: m.sourceRef,
      recordedAt: m.createdAt.toISOString(),
    })),
  };
}

async function write(
  kind: MemoryKind,
  ctx: LocalToolContext,
  fields: { subjectKey: string; attribute?: string; body: Record<string, unknown>; sourceRef?: string },
): Promise<LocalToolResult> {
  const written = await writeMemory(
    ctx.db,
    {
      jobId: ctx.jobId,
      kind,
      subjectKey: fields.subjectKey,
      ...(fields.attribute !== undefined ? { attribute: fields.attribute } : {}),
      body: fields.body,
      ...(fields.sourceRef !== undefined ? { sourceRef: fields.sourceRef } : {}),
    },
  );
  // The provenance is echoed back so the step's own record shows the trust
  // level this memory will carry forever after.
  //
  // `performed: true` — `writeMemory` either wrote the row or threw, and this
  // line is only reached on the former. `performStep` (`run-plan.ts`) reads
  // this field verbatim into `StepEffect.performed`, which is what
  // `job_step_results.performed` (migration 037) ends up holding.
  return {
    performed: true,
    recorded: true,
    memoryId: written.memoryId,
    kind: written.kind,
    subject: written.subjectKey,
    provenance: written.provenance,
  };
}

/**
 * The ledger's one boundary: only a job the owner himself opened may write it.
 *
 * `ledger.add`/`ledger.update` sit in `READ_ONLY_TOOLS` (spec §7.1 — a
 * classified tool would enter the boss-command path and ask a confirmation
 * question L1 forbids), so stages 5–9 of the gate never see them. This check
 * is what stands in their place, and it reads BOTH facts from the database by
 * `(business_id, job_id)` — never from the tool input and never from a
 * context claim: the stored `jobs.provenance` must be `boss`, and a
 * `boss_instructions` row must exist for the job (born at the instruction
 * door, not some other path that happens to stamp `boss`). Same reasoning as
 * `writeMemory` and `confirmedCommandCovers`.
 */
export async function assertLedgerWriter(db: BusinessDb, jobId: string): Promise<void> {
  const { rows } = await db.query<{ ok: boolean }>(
    `SELECT (j.provenance = 'boss'
             AND EXISTS (SELECT 1 FROM boss_instructions i
                          WHERE i.business_id = j.business_id AND i.job_id = j.job_id)) AS ok
       FROM jobs j
      WHERE j.business_id = $1 AND j.job_id = $2`,
    [db.businessId, jobId],
  );
  if (rows[0]?.ok !== true) {
    throw new StepChannelError(
      'ledger_not_boss_instruction',
      `ledger writes are only for a job opened by the owner's instruction (job ${jobId})`,
      false,
    );
  }
}

/**
 * `doc.produce`'s boundary, in place of gate stages 5–10 it skips as a
 * read-only tool (spec §5.2 (א)): the SAME SQL as `assertLedgerWriter` —
 * stored `jobs.provenance = 'boss'` AND a `boss_instructions` row for the job,
 * both read from the database by `(business_id, job_id)`, never from the
 * payload or a context claim. A mail, a document or the conductor cannot
 * queue a production. Runs before the payload is parsed.
 */
export async function assertProductionWriter(db: BusinessDb, jobId: string): Promise<void> {
  const { rows } = await db.query<{ ok: boolean }>(
    `SELECT (j.provenance = 'boss'
             AND EXISTS (SELECT 1 FROM boss_instructions i
                          WHERE i.business_id = j.business_id AND i.job_id = j.job_id)) AS ok
       FROM jobs j
      WHERE j.business_id = $1 AND j.job_id = $2`,
    [db.businessId, jobId],
  );
  if (rows[0]?.ok !== true) {
    throw new StepChannelError(
      'production_not_boss_instruction',
      `document production is only for a job opened by the owner's instruction (job ${jobId})`,
      false,
    );
  }
}

/**
 * `web.research`'s boundary, the same SQL as `assertProductionWriter`: stored
 * `jobs.provenance = 'boss'` AND a `boss_instructions` row, read from the
 * database, never from the payload. A mail, a document or the conductor
 * cannot start a browsing run. Runs before the payload is parsed.
 */
export async function assertResearchWriter(db: BusinessDb, jobId: string): Promise<void> {
  const { rows } = await db.query<{ ok: boolean }>(
    `SELECT (j.provenance = 'boss'
             AND EXISTS (SELECT 1 FROM boss_instructions i
                          WHERE i.business_id = j.business_id AND i.job_id = j.job_id)) AS ok
       FROM jobs j
      WHERE j.business_id = $1 AND j.job_id = $2`,
    [db.businessId, jobId],
  );
  if (rows[0]?.ok !== true) {
    throw new StepChannelError(
      'research_not_boss_instruction',
      `web research is only for a job opened by the owner's instruction (job ${jobId})`,
      false,
    );
  }
}

/** The same "can this server produce" test the production loop applies (`loop.ts`). */
function productionToolsUp(production: LocalToolContext['production']): boolean {
  return production?.available === true && production.sofficePath !== null && production.chromiumPath !== null;
}

interface LedgerEnv {
  db: BusinessDb;
  timeZone: string;
  dailyHour: number;
  bundle: PolicyBundle;
}

async function ledgerEnv(ctx: LocalToolContext): Promise<LedgerEnv> {
  const db = ctx.db;
  await assertLedgerWriter(db, ctx.jobId);
  const active = await loadActiveCharter(ctx.db);
  if (active === null) throw new Error(`runLocalTool: ledger tools need an active charter (${ctx.db.businessId})`);
  const settings = await loadLedgerSettings(db);
  return { db, timeZone: active.charter.identity.timezone, dailyHour: settings.dailyHour, bundle: active.bundle };
}

function dailyTime(hour: number): string {
  return `${String(hour).padStart(2, '0')}:00`;
}

function ledgerBadInput(tool: string, why: string): StepChannelError {
  return new StepChannelError('local_tool_bad_input', `${tool} (${why})`, false);
}

function toStages(titles: string[]): LedgerStage[] {
  return titles.map((title) => ({ title, done: false }));
}

/** Does `domain` appear as a whole token (or an address's domain) in this text? */
function domainTypedIn(domain: string, text: string): boolean {
  return text.split(/\s+/).some((raw) => {
    const token = raw.replace(LEADING_HEBREW_PARTICLE, '').replace(TRAILING_PUNCTUATION, '');
    if (token === '') return false;
    if (normaliseDomainString(token) === domain) return true;
    return token.includes('@') && extractDomain(token) === domain;
  });
}

/**
 * Whether a planner-supplied domain may be stored on the row.
 *
 * The domain later decides evidence closure (a mail from it closes the item),
 * so it is authority, and the planner may have lifted it from a memory block
 * a stranger's document wrote. Kept only from a positive source: typed
 * verbatim in a TYPED instruction, known to the charter (exact, like
 * `knownToCharter`), or EQUAL to a VERIFIED email's domain. Never a parent of
 * it: `co.il` from `dana@acme.co.il` would let any .co.il sender close the item.
 * Anything else is dropped to NULL — the item itself still stands.
 */
function domainIsVouched(
  domain: string,
  instruction: InstructionRecord | null,
  verifiedEmail: string | null,
  env: LedgerEnv,
): boolean {
  if (env.bundle.knownCounterparties.emailDomains.includes(domain)) return true;
  if (instruction !== null && instruction.textOrigin === 'typed' && domainTypedIn(domain, instruction.text)) {
    return true;
  }
  const emailDomain = verifiedEmail === null ? null : extractDomain(verifiedEmail);
  return emailDomain !== null && emailDomain === domain;
}

/**
 * The handlers, by tool name. A positive list: a tool absent from it is
 * unimplemented, and `runLocalTool` says so rather than guessing.
 */
const HANDLERS: Record<string, LocalHandler> = {
  /**
   * A row in the task ledger, written straight from the owner's instruction —
   * no question asked (spec L1). `assertLedgerWriter` runs FIRST, before the
   * payload is even parsed, so a non-boss job learns nothing about the shape.
   */
  'ledger.add': async (input, ctx) => {
    const env = await ledgerEnv(ctx);
    const parsed = parseOrFail(LedgerAddInput, input, 'ledger.add');

    const ruleProblem = ledgerAddRuleProblem(parsed);
    if (ruleProblem !== null) throw ledgerBadInput('ledger.add', ruleProblem);
    const counterpartyEmail = normalisedCounterpartyEmail(parsed.counterpartyEmail);

    const suppliedDomain =
      parsed.counterpartyDomain === undefined ? null : normaliseDomainString(parsed.counterpartyDomain);

    const instruction = await loadInstructionForJob(env.db, ctx.jobId);
    const counterpartyEmailVerified =
      counterpartyEmail === null
        ? false
        : counterpartyEmailIsVerified(counterpartyEmail, instruction, env.bundle.knownCounterparties);
    const counterpartyDomain =
      suppliedDomain !== null &&
      domainIsVouched(suppliedDomain, instruction, counterpartyEmailVerified ? counterpartyEmail : null, env)
        ? suppliedDomain
        : null;
    const counterpartyDomainDropped = suppliedDomain !== null && counterpartyDomain === null;

    const dueAt =
      parsed.dueDate === undefined
        ? null
        : localToInstant(parsed.dueDate, parsed.dueTime ?? dailyTime(env.dailyHour), env.timeZone);

    const facts = {
      family: parsed.family,
      amountMinor: parsed.amountMinor ?? null,
      counterpartyName: parsed.counterpartyName ?? null,
      counterpartyEmail,
      counterpartyDomain,
    };
    let importance: Importance;
    let importanceManual = false;
    if (parsed.critical === true) {
      importance = 'critical';
      importanceManual = true;
    } else {
      const rules = await listCriticalRules(env.db);
      importance = matchesCriticalRule(facts, rules) ? 'critical' : 'normal';
    }

    const item = await createLedgerItem(
      env.db,
      {
        ...facts,
        description: parsed.description,
        dueAt,
        dueIsDateOnly: dueAt !== null && parsed.dueTime === undefined,
        importance,
        importanceManual,
        counterpartyEmailVerified,
        reference: parsed.reference ?? null,
        stages: toStages(parsed.stages ?? []),
        proposedStages: parsed.proposedStages === undefined ? null : toStages(parsed.proposedStages),
        originJobId: ctx.jobId,
      },
      { by: 'boss' },
    );
    return {
      performed: true,
      itemId: item.itemId,
      family: item.family,
      dueAt: item.dueAt === null ? null : item.dueAt.toISOString(),
      importance: item.importance,
      counterpartyEmailVerified: item.counterpartyEmailVerified,
      counterpartyDomainDropped,
    };
  },

  /**
   * A change to an existing row: a stage done, a new date, a correction.
   * Status is never touched — a new date on a `stuck` or closed item does not
   * reopen it; reopening is the owner's command, not a planner step.
   */
  'ledger.update': async (input, ctx) => {
    const env = await ledgerEnv(ctx);
    const parsed = parseOrFail(LedgerUpdateInput, input, 'ledger.update');
    const item = await loadLedgerItem(env.db, parsed.itemId);
    if (item === null) {
      throw new StepChannelError('ledger_item_not_found', `ledger.update: no item ${parsed.itemId}`, false);
    }
    const ruleProblem = ledgerUpdateRuleProblem(parsed, item);
    if (ruleProblem !== null) throw ledgerBadInput('ledger.update', ruleProblem);

    const patch: LedgerPatch = {};
    if (parsed.description !== undefined) patch.description = parsed.description;
    if (parsed.reference !== undefined) patch.reference = parsed.reference;
    if (parsed.amountMinor !== undefined) patch.amountMinor = parsed.amountMinor;
    if (parsed.critical !== undefined) {
      patch.importance = parsed.critical ? 'critical' : 'normal';
      patch.importanceManual = true;
    }

    if (parsed.dueDate !== undefined || parsed.dueTime !== undefined) {
      // A time alone moves the hour on the date already set; a date alone keeps
      // the existing hour of a timed item (rescheduling a 14:30 meeting does
      // not quietly move it to the morning reminder hour).
      const current = item.dueAt === null ? null : localParts(item.dueAt, env.timeZone);
      const date = parsed.dueDate ?? current?.date;
      if (date === undefined) throw ledgerBadInput('ledger.update', 'dueTime on an item with no date');
      const keptTime = item.dueIsDateOnly ? undefined : current?.time;
      const time = parsed.dueTime ?? keptTime;
      patch.dueAt = localToInstant(date, time ?? dailyTime(env.dailyHour), env.timeZone);
      patch.dueIsDateOnly = time === undefined;
    }

    if (parsed.stages !== undefined || parsed.stagesDone !== undefined) {
      const stages = parsed.stages !== undefined ? toStages(parsed.stages) : item.stages.map((s) => ({ ...s }));
      for (const n of parsed.stagesDone ?? []) {
        const stage = stages[n - 1];
        if (stage === undefined) throw ledgerBadInput('ledger.update', `stage ${n} does not exist`);
        stage.done = true;
      }
      patch.stages = stages;
    }

    let updated;
    try {
      updated = await updateLedgerItem(
        env.db,
        parsed.itemId,
        patch,
        { kind: 'updated', by: 'boss', jobId: ctx.jobId, ...(parsed.note !== undefined ? { note: parsed.note } : {}) },
      );
    } catch (err) {
      if (err instanceof LedgerItemNotFoundError) {
        throw new StepChannelError('ledger_item_not_found', `ledger.update: no item ${parsed.itemId}`, false);
      }
      throw err;
    }
    return {
      performed: true,
      itemId: updated.itemId,
      family: updated.family,
      status: updated.status,
      dueAt: updated.dueAt === null ? null : updated.dueAt.toISOString(),
    };
  },

  'memory.write_entity': async (input, ctx) => {
    const parsed = parseOrFail(WriteEntityInput, input, 'memory.write_entity');
    return write('entity', ctx, {
      subjectKey: parsed.entityId,
      body: parsed.attributes,
      ...(parsed.sourceRef !== undefined ? { sourceRef: parsed.sourceRef } : {}),
    });
  },

  'memory.upsert_preference': async (input, ctx) => {
    const parsed = parseOrFail(UpsertPreferenceInput, input, 'memory.upsert_preference');
    return write('preference', ctx, {
      subjectKey: parsed.subject,
      attribute: parsed.preference,
      body: { value: parsed.value },
      ...(parsed.sourceRef !== undefined ? { sourceRef: parsed.sourceRef } : {}),
    });
  },

  'memory.write_chunk': async (input, ctx) => {
    const parsed = parseOrFail(WriteChunkInput, input, 'memory.write_chunk');
    return write('chunk', ctx, {
      subjectKey: parsed.subject,
      body: { text: parsed.text },
      ...(parsed.sourceRef !== undefined ? { sourceRef: parsed.sourceRef } : {}),
    });
  },

  'memory.retire': async (input, ctx) => {
    const parsed = parseOrFail(RetireInput, input, 'memory.retire');
    const retired = await retireMemories(
      ctx.db,
      {
        kind: parsed.kind,
        subjectKey: parsed.subject,
        ...(parsed.preference !== undefined ? { attribute: parsed.preference } : {}),
        reason: parsed.reason,
      },
    );
    // Zero is a result, not a failure: "there was nothing to retire" is a true
    // answer to the question asked, and reporting it as an error would make
    // the step fail for having found the world already in the desired state.
    // `performed: true` either way — the retirement query ran either way, and
    // zero rows retired is a true answer, not a thing that did not happen.
    return { performed: true, retired };
  },

  'memory.recall': async (input, ctx) => {
    const parsed = parseOrFail(RecallInput, input, 'memory.recall');
    const found = await recallMemories(
      ctx.db,
      {
        ...(parsed.subject !== undefined ? { subjectKey: parsed.subject } : {}),
        ...(parsed.query !== undefined ? { keyword: parsed.query } : {}),
        ...(parsed.kind !== undefined ? { kind: parsed.kind } : {}),
        ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
      },
    );
    return renderRecalled(found);
  },

  // The shallow variant is the same question with a smaller answer — it exists
  // so triage can check "do we know this party at all" without pulling a
  // supplier's whole history into a quarantined agent's context.
  'memory.recall_shallow': async (input, ctx) => {
    const parsed = parseOrFail(RecallInput, input, 'memory.recall_shallow');
    const found = await recallMemories(
      ctx.db,
      {
        ...(parsed.subject !== undefined ? { subjectKey: parsed.subject } : {}),
        ...(parsed.query !== undefined ? { keyword: parsed.query } : {}),
        limit: 3,
      },
    );
    return renderRecalled(found);
  },

  /**
   * Copies an approved produced document into the owner's base folder
   * (document production §9.2). Every path rule, the delivery-job gate and
   * the write-once-and-re-hash live in `production/save.ts`.
   */
  'doc.save': async (input, ctx) => {
    const parsed = parseOrFail(DocSaveInput, input, 'doc.save');
    return runDocSave(ctx.db, parsed, {
      jobId: ctx.jobId,
      documentRoot: ctx.documentRoot ?? config.documentRoot,
    });
  },

  /**
   * Queues a document production (spec §5.5) and parks this job — nothing
   * is drafted here. The production loop (`production/loop.ts`) drafts,
   * builds and checks it, and closes this job from `followup` when it ends.
   *
   * In order: `assertProductionWriter` (before the payload is even parsed),
   * the payload, whether this server can produce at all (refused up front,
   * no row), then three rules applied in code, never trusted from the plan:
   *   - recipients pass `authorisedRecipients` against the stored instruction
   *     text and its `textOrigin` (the existing rule); the rest are dropped
   *     and named on the card (`UNAUTHORISED_ADDRESS_NOTE`, C12);
   *   - sources: explicit ids and hints go through `resolveSourceDocuments`
   *     (this business only); what is ambiguous here (the door already asked
   *     once) or missing is a note, never a guess;
   *   - language: `productionLanguage` — English only on the owner's word.
   * The production row and the park (`execute → followup`, `wake_at NULL`,
   * so `wakeDueJobs` never wakes it) are one transaction: a crash between
   * them would otherwise leave a job in `execute` that queues a second
   * production on its next run.
   *
   * Files the owner attached to the instruction on the dashboard
   * (`attachedDocumentsForJob`, migration 056) are added to the explicit
   * sources whatever the plan said, and recorded as `ownerSourceIds` — the
   * loop fences those as `boss` and every other source as
   * `unknown_external` (`sourceProvenance`, loop.ts). The attached ids come
   * from the instruction row, never from the plan.
   */
  'doc.produce': async (input, ctx) => {
    const db = ctx.db;
    await assertProductionWriter(db, ctx.jobId);
    const parsed = parseOrFail(DocProduceInput, input, 'doc.produce');
    if (!productionToolsUp(ctx.production)) {
      throw new StepChannelError('production_tools_missing', PRODUCTION_TOOLS_MISSING_REASON, false);
    }
    const instruction = await loadInstructionForJob(db, ctx.jobId);
    if (instruction === null) throw new Error(`runLocalTool: doc.produce found no instruction for ${ctx.jobId}`);
    const active = await loadActiveCharter(ctx.db);
    if (active === null) throw new Error(`runLocalTool: doc.produce needs an active charter (${ctx.db.businessId})`);

    const notes: string[] = [];
    let destination: ProductionDestination;
    if (parsed.destination.mode === 'send') {
      const candidates = parsed.destination.to.map((address) => address.trim());
      const authorised = authorisedRecipients({
        instruction: instruction.text,
        textOrigin: instruction.textOrigin,
        actionClass: 'email.initiate',
        candidates,
        known: active.bundle.knownCounterparties,
      });
      for (const address of candidates) {
        if (!authorised.includes(address)) notes.push(`${UNAUTHORISED_ADDRESS_NOTE}: ${toOneLine(address)}`);
      }
      destination = {
        mode: 'send',
        to: [...new Set(authorised)],
        ...(parsed.destination.subject !== undefined ? { subject: parsed.destination.subject } : {}),
        ...(parsed.destination.body !== undefined ? { body: parsed.destination.body } : {}),
      };
    } else {
      destination = parsed.destination;
    }

    const attached = await attachedDocumentsForJob(db, ctx.jobId);
    const sources = await resolveSourceDocuments(
      db,
      parsed.sourceHints ?? [],
      [...new Set([...attached, ...(parsed.sources ?? []).map((source) => source.documentId)])],
      { timeZone: active.charter.identity.timezone },
    );
    for (const { hint } of sources.ambiguous) notes.push(sourceAmbiguousNote(toOneLine(hint)));
    for (const missing of sources.missing) notes.push(sourceMissingNote(toOneLine(missing)));

    const productionId = await transaction(db, async (tx) => {
      const id = await createProduction(
        tx,
        {
          originJobId: ctx.jobId,
          instructionText: instruction.text,
          textOrigin: instruction.textOrigin,
          format: parsed.format,
          language: productionLanguage(parsed.language, instruction.text),
          kind: parsed.kind,
          destination,
          sourceDocumentIds: sources.resolved,
          notes,
          ownerSourceIds: sources.resolved.filter((id) => attached.includes(id)),
        },
      );
      await transition(tx, ctx.jobId, {
        to: 'followup',
        actor: 'orchestrator',
        reason: `doc.produce: production ${id} queued`,
        expectFrom: 'execute',
        wakeAt: null,
      });
      return id;
    });
    return { performed: true, parked: true, productionId };
  },

  /**
   * `web.research` (isolated browser, part 1). In order:
   * `assertResearchWriter` (before the payload is parsed), the payload, the
   * signed + live `web` connection, the daily cap (`webResearchPerDay`;
   * 0 = off), and only then a `queued` run row. The research itself runs in
   * the scheduler's background loop, not here — this step only schedules it.
   */
  'web.research': async (input, ctx) => {
    const db = ctx.db;
    await assertResearchWriter(db, ctx.jobId);
    const parsed = parseOrFail(WebResearchInput, input, 'web.research');
    if (!(await webSigned(db))) {
      throw new StepChannelError('web_not_connected', 'the browser connection is not signed and live', false);
    }
    const cap = capFor(await loadRuntimeSettings(db), 'webResearchPerDay');
    if (cap === 0) {
      throw new StepChannelError('web_research_disabled', 'web research is switched off for this business', false);
    }
    const active = await loadActiveCharter(db);
    if (active === null) throw new Error(`runLocalTool: web.research needs an active charter (${db.businessId})`);
    if ((await runsToday(db, active.charter.identity.timezone)) >= cap) {
      throw new StepChannelError('web_research_cap', `the daily web research cap (${cap}) is reached`, false);
    }
    const run = await createRun(db, {
      jobId: ctx.jobId,
      question: parsed.question,
      constraints: parsed.constraints ?? null,
      maxSites: parsed.maxSites,
      sendScreenshotTo: parsed.sendScreenshotTo ?? null,
    });
    return { performed: true, runId: run.runId };
  },

  /**
   * `know.reader`'s half of a delegation. Resolves the document context ref
   * `requestHelp` merged into the step's input, reads it, and hands back a
   * result shape that says which of the three real outcomes happened —
   * `readDocument` itself never throws for a document, only for a genuine
   * fault (see its own docblock).
   *
   * The job's own `provenance` is loaded rather than trusted from the input,
   * for the same reason `writeMemory` reads it off the job record and not off
   * its caller: a handler that could accept a trust level as a parameter is a
   * handler a hostile payload could use to launder one.
   */
  'doc.fetch': async (input, ctx) => {
    const parsed = parseOrFail(DocFetchInput, input, 'doc.fetch');
    if (ctx.bundle === undefined) {
      throw new Error('runLocalTool: doc.fetch requires ctx.bundle (the active charter)');
    }
    const job = await loadJob(ctx.db, ctx.jobId);
    if (job === null) {
      throw new Error(`runLocalTool: doc.fetch could not load job ${ctx.jobId}`);
    }
    // `DOCUMENT_READS_PER_DAY` bounds document reads for the instance —
    // `conductPendingDocuments`'s inbox loop enforces it for the inbox path,
    // but a delegation's `doc.fetch` step reaches `readDocument` without ever
    // passing through that loop, and without this it would be billed and
    // counted only against `delegationsPerDay`, which bounds a different
    // thing. Checked here directly, never behind `DOCUMENT_INBOX` — that
    // switch is about the inbox scan, not about every read this instance
    // makes. Counts `document_readings` rows the same way the conductor does,
    // which means a cache hit that would cost nothing can still be refused
    // here if the count is already at the ceiling — the same conservative
    // trade the conductor's own docblock names (M1): it can only under-run
    // the budget, never exceed it.
    const readsSoFar = await readingsToday(ctx.db);
    const readsPerDay = capFor(await loadRuntimeSettings(ctx.db), 'documentReadsPerDay');
    if (readsSoFar >= readsPerDay) {
      // `DOCUMENT_READS_PER_DAY=0` is a legitimate ceiling (CLAUDE.md: an
      // operator turning document reads off entirely), and `positiveInt`
      // accepts it. At that value `readsSoFar >= 0` is true before anything
      // has been read, so `retryable: true` would be a lie — "come back
      // later" never becomes true at a cap of zero, and the child would be
      // parked and retried forever. A genuine cap (reached, but nonzero)
      // resets at midnight and stays retryable; the conductor's own answer to
      // an exhausted-but-nonzero cap is also to stop for the day, not to spin.
      //
      // The churn an exhausted nonzero cap causes on the flat five-minute
      // retry is a recorded known issue, deliberately not fixed here — see
      // CLAUDE.md, "בעיות ידועות".
      throw new StepChannelError(
        'document_reads_exhausted',
        `${readsSoFar}/${readsPerDay} document reads already used today`,
        readsPerDay > 0,
      );
    }
    const outcome = await readDocument(
      ctx.db,
      {
        documentId: parsed.documentId,
        bundle: ctx.bundle,
        provenance: job.provenance,
        jobId: ctx.jobId,
      },
      {
        ...(ctx.reader !== undefined ? { reader: ctx.reader } : {}),
      },
    );
    switch (outcome.status) {
      case 'no_artifacts':
        return { performed: false, reason: 'no_artifacts' };
      case 'unreadable':
        return { performed: true, status: 'unreadable', reason: outcome.reason };
      case 'read':
        return { performed: true, status: 'read', reading: outcome.reading, cached: outcome.cached };
    }
  },

  /**
   * The one plan step that opens a delegation. `agent.request_help` reaches
   * nothing outside the instance — the child it opens runs like any other
   * job, through the full gate — so it is a local tool, and this is what was
   * missing since Task 6 built `requestHelp` and nothing in production ever
   * called it: a plan naming this tool landed here and got
   * `{ performed: false, reason: 'not_implemented' }`.
   *
   * **This handler can itself move `ctx.jobId`'s phase, and that is not a
   * bug to route around.** `requestHelp` parks the parent `execute →
   * followup` on the happy path, and its own oscillation guard — the one
   * guard that fails the REQUESTER rather than merely refusing — moves it
   * `execute → failed` directly. Either way the job this handler is running
   * inside of is no longer in the phase `executeStep` found it in, and the
   * `parked: true` this returns is what tells `executeStep` not to try to
   * move it a second time (`StepEffect.parked`).
   *
   * **`parentEnvelope` is derived, never trusted from the payload.** A
   * hostile document cannot claim an ancestry it does not have — the same
   * reasoning `requestHelp` itself applies to `input.parentEnvelope` by
   * re-verifying it against the stored row rather than the caller's object.
   * Here that starts one step earlier: this handler asks `agent_envelopes`
   * directly (`loadEnvelopeForChildJob`, keyed on `ctx.jobId` — the CURRENT
   * job, which may itself be a delegation's child) rather than accepting an
   * envelope id as part of the tool's payload at all, so a second-hop
   * delegation inherits from its real ancestor and a root job gets `null`.
   */
  'agent.request_help': async (input, ctx) => {
    const parsed = parseOrFail(RequestHelpToolInput, input, 'agent.request_help');
    if (ctx.bundle === undefined) {
      throw new Error('runLocalTool: agent.request_help requires ctx.bundle (the active charter)');
    }
    if (ctx.agent === undefined) {
      throw new Error('runLocalTool: agent.request_help requires ctx.agent (the requesting agent)');
    }

    const parentEnvelope = await loadEnvelopeForChildJob(ctx.db, ctx.jobId);

    const result = await requestHelp(ctx.db, {
      parentJobId: ctx.jobId,
      from: ctx.agent,
      to: parsed.to,
      intent: parsed.intent,
      payload: parsed.payload ?? {},
      contextRefs: parsed.contextRefs ?? [],
      bundle: ctx.bundle,
      parentEnvelope,
    });

    if (result.status === 'opened') {
      return {
        performed: true,
        status: 'delegated',
        envelopeId: result.envelopeId,
        childJobId: result.childJobId,
        parked: true,
      };
    }

    if (result.status === 'duplicate') {
      if (result.childJobId === null) {
        // The crash window `requestHelp`'s own docblock names: the envelope
        // committed but no child was ever attached. Not this step's repair to
        // make — retryable, so the scheduler's own retry loop comes back
        // rather than this failing the job outright over a window an
        // operator (or a future pass) may yet close with `attachChildJob`.
        throw new StepChannelError(
          'delegation_orphaned',
          `envelope ${result.envelopeId} has no child job attached`,
          true,
        );
      }

      // Fix round 2, item 2. This used to ask `child.phase` directly and
      // complete only for a terminal one — which had no terminal phase to
      // find for a child `resumeDelegatedJobs` woke the PARENT for on a
      // TIMEOUT: that child is still running by definition. The resumed step
      // then fell through to `delegation_pending` below every single time,
      // and because that threw retryably, `executeStep` deferred through the
      // generic path, which clears `awaiting_envelope_id` on every deferral —
      // `resumeDelegatedJobs` never saw this parent again, its deadline could
      // never fire a second time, and the parent polled on a flat five-minute
      // timer forever instead of resolving.
      //
      // Reading the `result` envelope instead — the durable record
      // `resumeDelegatedJobs` already wrote for a close, a failure, AND a
      // timeout alike — fixes this uniformly: whichever of the three it is,
      // an answer that exists is read and the step completes with it,
      // without asking what phase the child happens to be in right now.
      // Scoped by `result.correlationId` (this delegation's own tree), not
      // just the child job id — `loadResultForChildJob`'s own docblock says
      // why that predicate has to be real rather than a comment.
      const { childJobId: resultChildJobId, correlationId: resultCorrelationId } = result;
      const resultEnvelope = await loadResultForChildJob(
        ctx.db,
        resultChildJobId,
        resultCorrelationId,
      );
      if (resultEnvelope !== null) {
        // Fix round 3, item 1. `ResultEnvelopePayload` is the ONE schema
        // both `resumeDelegatedJobs` (the writer) and this handler (the
        // reader) agree on — `AgentEnvelope.payload` is `z.unknown()` by
        // design, so nothing else enforces it. A hand-narrowed read with an
        // `'unknown'` fallback used to let a payload that failed to parse
        // (missing, non-string, or out-of-enum `outcome`) complete this step
        // as `done` anyway — the exact "a value we could not read treated as
        // a permitting one" shape this project refuses everywhere else
        // (`amount_unreadable`, an unknown data class scored most severe, an
        // unknown calendar action becoming `calendar.cancel`). A `result`
        // envelope that does not parse is a corrupted state, not a
        // completion, and is refused the same way any other corrupted
        // delegation state this handler finds is refused.
        const parsedResult = ResultEnvelopePayload.safeParse(resultEnvelope.payload);
        if (!parsedResult.success) {
          throw new StepChannelError(
            'delegation_result_corrupted',
            `result envelope ${resultEnvelope.id} has an unreadable payload: ` +
              parsedResult.error.issues.map((issue) => issue.message).join('; '),
            false,
          );
        }
        // A child that failed or halted still yields a `done` PARENT step
        // here, deliberately: the parent never fails on its own account of
        // its helper's outcome — that is `resumeDelegatedJobs`'s own decision
        // for the envelope it writes, and this is the other half of it — the
        // failure is carried in `outcome` for whatever reads this step's
        // result next, not re-raised as this step's own failure.
        return {
          performed: true,
          status: 'answered',
          envelopeId: result.envelopeId,
          childJobId: result.childJobId,
          outcome: parsedResult.data.outcome,
        };
      }

      const child = await loadJob(ctx.db, result.childJobId);
      if (child === null) {
        throw new Error(
          `runLocalTool: agent.request_help's child ${result.childJobId} does not exist`,
        );
      }

      // No answer yet — re-park under the SAME envelope rather than throw a
      // `delegation_pending` retry through the generic path. `transition`
      // overwrites `awaiting_envelope_id` on every move rather than merging
      // with it, so a plain retryable throw here would clear the column via
      // `executeStep`'s deferral branch, and `resumeDelegatedJobs` — the ONLY
      // mechanism enforcing this delegation's deadline — would never look at
      // this parent again. Re-parking under the same envelope id keeps that
      // mechanism in charge of the wait instead of an uncapped five-minute
      // poll.
      await transition(ctx.db, ctx.jobId, {
        to: 'followup',
        actor: 'orchestrator',
        reason: `ממתין לתשובת ${parsed.to} על "${parsed.intent}" (מעטפת ${result.envelopeId})`,
        // `envelopeId` names the `job_steps` row for this move, the same way
        // the original park (`delegate.ts`'s `transition(parent.jobId, {to:
        // 'followup', envelopeId: envelope.id, ...})`) does — omitting it
        // left the column `NULL` here while the Hebrew reason string was the
        // only place the envelope id survived.
        envelopeId: result.envelopeId,
        awaitingEnvelopeId: result.envelopeId,
      });
      return {
        performed: false,
        status: 'pending',
        envelopeId: result.envelopeId,
        childJobId: result.childJobId,
        parked: true,
      };
    }

    // result.status === 'refused'. Most refusals leave `ctx.jobId` exactly
    // where `executeStep` found it (`execute`), and the thrown error below is
    // what lets `executeStep`'s own catch block fail it normally. The
    // oscillation guard is the one exception — it already moved the job to
    // `failed` itself (see this handler's own docblock) — so that one case is
    // reported as `parked` instead of thrown, or `executeStep` would try to
    // fail an already-failed job and hit `LEGAL_TRANSITIONS`'s empty entry for
    // it.
    const after = await loadJob(ctx.db, ctx.jobId);
    if (after !== null && after.phase !== 'execute') {
      return {
        performed: false,
        status: 'refused',
        code: result.code,
        reason: result.reason,
        parked: true,
      };
    }
    throw new StepChannelError(`delegation_refused:${result.code}`, result.reason, false);
  },

  /**
   * The second half of `gov.verify`'s check: the step that runs once the
   * helper it asked has an answer.
   *
   * **It resolves the delegation's outcome itself rather than being handed
   * it, because nothing threads one step's output into the next step's
   * input** — `runPlan` uses `completedSteps` only to decide what to skip —
   * and because there is no earlier step to be handed it by: the
   * `gov.verify` job's bound plan is this ONE step. `conduct.ts` calls
   * `requestHelp` directly rather than through a plan step, for a reason its
   * own caller documents: `agent.request_help` classifies to `agent.delegate`,
   * and that job's provenance is `unknown_external`, whose charter ceiling is
   * `draft_only` — a plan step naming it would be refused by gate stage 8
   * before it ever delegated. So this step reads the durable record: the
   * `help_request` envelope it opened (`loadHelpRequestFromParentJob`, keyed
   * on `parent_job_id`) and the `result` envelope `resumeDelegatedJobs` wrote
   * to answer it.
   *
   * `loadEnvelopeForChildJob(ctx.jobId)` is a DIFFERENT question asked of the
   * same table and the two must not be confused: it finds the envelope that
   * caused the `gov.verify` job itself to run — `null` for the root job
   * `conduct.ts` opens — and is passed to `verifyDraft` as `parentEnvelope`,
   * never used to find the answer. Asking it for the answer's envelope
   * returns the ancestor, whose child is this very job, which would make
   * every verification refuse itself.
   *
   * **The judge does not run on a failed or timed-out delegation.** There is
   * no answer to judge, and a verdict formed on an empty answer is
   * indistinguishable on screen from one formed on a real one — worse than no
   * verdict. A row is still written, saying the judge did not run and why,
   * because with no row at all the absence would mean "still running" early
   * and "gave up" later with nothing to tell them apart.
   *
   * `ctx.bundle` is NOT required here, unlike `doc.fetch` and
   * `agent.request_help`: `verifyDraft` loads the active charter itself and
   * refuses to accept one as a parameter (see its own docblock). A guard
   * demanding a field this handler never reads would be the dead-reader shape
   * this project already tracks.
   */
  'assert.evaluate': async (input, ctx) => {
    const parsed = parseOrFail(AssertEvaluateInput, input, 'assert.evaluate');

    const delegation = await loadHelpRequestFromParentJob(ctx.db, ctx.jobId);
    if (delegation === null) {
      throw new StepChannelError(
        'verification_answer_missing',
        `job ${ctx.jobId} opened no delegation to read an answer from`,
        false,
      );
    }
    const childJobId = delegation.childJobId;
    if (childJobId === null) {
      throw new StepChannelError(
        'verification_answer_missing',
        `envelope ${delegation.envelope.id} has no child job to read an answer from`,
        false,
      );
    }
    const resultEnvelope = await loadResultForChildJob(
      ctx.db,
      childJobId,
      delegation.envelope.correlationId,
    );
    if (resultEnvelope === null) {
      throw new StepChannelError(
        'verification_answer_missing',
        `no result envelope for child ${childJobId} under correlation ` +
          `${delegation.envelope.correlationId}`,
        false,
      );
    }
    // The same one schema both sides of a delegation agree on —
    // `AgentEnvelope.payload` is `z.unknown()` by design, so nothing else
    // enforces it, and a payload that cannot be read is never a permitting
    // one. Refused exactly as `agent.request_help` refuses it.
    const payload = ResultEnvelopePayload.safeParse(resultEnvelope.payload);
    if (!payload.success) {
      throw new StepChannelError(
        'delegation_result_corrupted',
        `result envelope ${resultEnvelope.id} has an unreadable payload: ` +
          payload.error.issues.map((issue) => issue.message).join('; '),
        false,
      );
    }

    if (payload.data.outcome !== 'succeeded') {
      // `DelegationOutcome` minus `succeeded` is exactly `NotJudgedReason` —
      // narrowed here, never cast.
      const notJudged = payload.data.outcome;
      await saveNotJudged(ctx.db, parsed.subjectJobId, notJudged);
      return { performed: true, status: 'not_judged', reason: payload.data.outcome };
    }

    // **The CHILD's provenance, never this job's.** `loadLatestReading` is
    // keyed on it, and the row was written by the child: `requestHelp` gives
    // that job `constraints.provenanceCeiling`, which `tightenConstraints`
    // may lower below the delegating job's own level. The two are equal today
    // — both `unknown_external` — and reading the parent's would work by
    // coincidence, not by construction: the moment they diverge, the key
    // misses the reading the child actually wrote and either refuses forever
    // or composes from an older row at the wrong trust level.
    const child = await loadJob(ctx.db, childJobId);
    if (child === null) {
      throw new Error(
        `runLocalTool: assert.evaluate's child job ${childJobId} does not exist`,
      );
    }
    const record = await loadLatestReading(ctx.db, parsed.documentId, child.provenance);
    // Two shapes, one meaning: the delegation succeeded and came back with
    // nothing to judge. `ReadingRecord.content` is `Reading | null`, so a
    // record whose `status` is `unreadable` exists and carries nothing to
    // compose from; and a document with no extracted parts at all makes
    // `doc.fetch` return `no_artifacts` without saving any reading, so the
    // child still completes and no row exists to find. Both are ordinary
    // production states, not corruption.
    //
    // **Filed, not thrown.** A refusal here would write no row, and this
    // table's whole purpose is that absence means "still running" and nothing
    // else — so an unreadable document would have left its card saying that
    // forever. `unreadable` (migration 031) is the third `NotJudgedReason` for
    // exactly this, and it is deliberately not one of the two that come from
    // `DelegationOutcome`: the delegation did not fail.
    if (record === null || record.content === null) {
      await saveNotJudged(ctx.db, parsed.subjectJobId, 'unreadable');
      return { performed: true, status: 'not_judged', reason: 'unreadable' };
    }

    const artifacts = await loadArtifacts(ctx.db, parsed.documentId);
    const verify = ctx.verifier ?? verifyDraft;
    const result = await verify({
      parentJobId: ctx.jobId,
      subjectJobId: parsed.subjectJobId,
      documentId: parsed.documentId,
      draftText: parsed.draftText,
      // The full deterministic extraction, not the truncated prompt brief —
      // `sources` feeds `ungroundedNumbers` only, and a cap there turns
      // grounded numbers into false positives. `conduct.ts` composes the
      // first call's `sources` the same way and for the same reason.
      sources: artifacts.map((artifact) => renderArtifactFull(artifact)),
      question: parsed.question,
      answer: composeVerificationAnswer(record.content),
      // The envelope that caused THIS job to run, if any — passed straight
      // through, and only ever read by the delegating branch `answer`
      // being non-null means we cannot reach.
      parentEnvelope: await loadEnvelopeForChildJob(ctx.db, ctx.jobId),
      // So `verifyDraft`'s own `saveVerdict` and this handler's land on the
      // SAME connection — see `VerifyDraftInput.db`.
      db: ctx.db,
      // The narrow seam: it replaces the billed model call and nothing else,
      // so the delegation branch above it cannot be turned off from outside.
      // Ignored when `ctx.verifier` replaced the whole function — a
      // replacement has no obligation to honour it, which is itself the
      // reason production threads this one and not that one.
      ...(ctx.judge !== undefined ? { judge: ctx.judge } : {}),
    });

    // `'status' in result` alone, not `&& result.status === 'awaiting_delegation'`:
    // the extra clause reads better and defeats the narrowing — `Verdict`
    // carries no `status` at all, so the key's presence IS the discriminant,
    // and with the `&&` TypeScript leaves the else-branch a union `saveVerdict`
    // will not take.
    if ('status' in result) {
      // `answer` was non-null on this call, so `verifyDraft` had no reason to
      // delegate again. Reaching here means its branching changed under us.
      throw new StepChannelError(
        'verification_delegated_again',
        `verifyDraft delegated a second time despite being given an answer ` +
          `(envelope ${result.envelopeId})`,
        false,
      );
    }
    // `verifyDraft` already filed this verdict on its own way out, and this
    // write is deliberately not removed as redundant: an injected `verifier`
    // has no such obligation. Both now run on the same connection — `ctx.db`
    // is threaded into `VerifyDraftInput.db` above — and `saveVerdict` is an
    // upsert on `(business_id, job_id)`, so the second write of the same
    // verdict is the same row.
    await saveVerdict(ctx.db, parsed.subjectJobId, result);
    return { performed: true, status: 'judged' };
  },
};

/** The tools this executor actually performs. Exported for the invariant test. */
export function implementedLocalTools(): string[] {
  return Object.keys(HANDLERS).sort();
}

/**
 * The payload each implemented tool expects, in the words a planner needs.
 *
 * **Nothing else in the system declares this, and the live run of 12/09 is
 * what that costs.** Asked to remember a contact's preference, the planner
 * wrote a `memory.write_entity` step with `name`, `email` and `organization`
 * and no `entityId` at all, and a `memory.upsert_preference` step keyed
 * `preferenceKey`/`preferenceValue` against a subject of
 * `"רונית כהן <ronit@beta-log.example> (בטא לוגיסטיקה)"`. Every one of those is
 * a reasonable reading of the tool's name, and every one of them would have
 * been refused by `parseOrFail` the moment the ramp let the step run.
 *
 * This is the third time the same shape has appeared: the catalogue hands the
 * model a tool name and nothing about how to call it, and the model fills the
 * gap plausibly and wrongly. The read-only-class label was the first, the
 * payload-refined action classes the second. So the contract is declared here,
 * beside the handlers that enforce it, and rendered into the prompts from this
 * constant rather than retyped — the two cannot drift while there is only one
 * of them.
 *
 * `subjectKey` is stressed deliberately. It is a lookup key, so a memory
 * recorded under a sentence can never be recalled by anything but that exact
 * sentence, and the store would fill with subjects nothing ever matches.
 */
export const LOCAL_TOOL_CONTRACTS: readonly { toolName: string; payload: string }[] = [
  {
    toolName: 'ledger.add',
    payload:
      'שורה בפנקס המשימות — רק כשיש מועד או התחייבות — אחרת זה זיכרון (`memory.*`). ' +
      '`{"family": "money_in"|"money_out"|"meetings"|"warm_leads"|"awaiting_reply"|"projects", ' +
      '"description": עד 500 תווים, "dueDate": "YYYY-MM-DD" (רשות; חובה ל-projects), ' +
      '"dueTime": "HH:MM" (רשות), "critical": true (רשות, רק כשהבעלים אמר שזה קריטי), ' +
      '"counterpartyName": טקסט (רשות), "counterpartyEmail": כתובת (רשות — רק כפי שהבעלים כתב אותה), ' +
      '"counterpartyDomain": דומיין (רשות), "reference": אסמכתא (רשות), "amountMinor": סכום באגורות (רשות), ' +
      '"stages": מערך שלבים שהבעלים נתן (רשות), "proposedStages": הצעה לשלבים (רשות)}` — ' +
      'נכתב רק ממשימה שהבעלים עצמו הורה עליה.',
  },
  {
    toolName: 'ledger.update',
    payload:
      'עדכון שורה קיימת בפנקס — רק כשיש מועד או התחייבות — אחרת זה זיכרון (`memory.*`). ' +
      '`{"itemId": מזהה השורה, "description", "dueDate": "YYYY-MM-DD", "dueTime": "HH:MM", "critical", ' +
      '"reference", "amountMinor", "stagesDone": מספרי שלבים (מ-1) שהושלמו, "stages": רשימת שלבים חדשה, ' +
      '"note": הערה}` — כל השדות מלבד `itemId` רשות. אינו פותח מחדש שורה שנסגרה.',
  },
  {
    toolName: 'memory.write_entity',
    payload:
      '`{"entityId": מזהה יציב וקצר, "attributes": אובייקט, "sourceRef": טקסט (רשות)}` — ' +
      'כל מה שידוע על הישות נכנס לתוך `attributes`, ולא כשדות אחיו.',
  },
  {
    toolName: 'memory.upsert_preference',
    payload:
      '`{"subject": מזהה יציב וקצר, "preference": שם ההעדפה, "value": הערך, "sourceRef": טקסט (רשות)}`.',
  },
  {
    toolName: 'memory.write_chunk',
    payload: '`{"subject": מזהה יציב וקצר, "text": עד 2000 תווים, "sourceRef": טקסט (רשות)}`.',
  },
  {
    toolName: 'memory.retire',
    payload:
      '`{"kind": "entity"|"preference"|"chunk", "subject": המזהה, "preference": שם ההעדפה (רק ל-preference), "reason": למה}`.',
  },
  {
    toolName: 'memory.recall',
    payload:
      '`{"subject": מזהה (רשות), "query": מילת חיפוש (רשות), "kind": סוג (רשות), "limit": מספר (רשות)}` — ' +
      'לפחות אחד מ-`subject` או `query`.',
  },
  {
    toolName: 'memory.recall_shallow',
    payload: 'כמו `memory.recall`, ומחזיר לכל היותר שלוש תוצאות.',
  },
  {
    toolName: 'doc.save',
    payload:
      '`{"producedVersionId": מזהה הגרסה שאושרה, "sha256": הגיבוב שלה, ' +
      '"folder": תיקייה יחסית בתוך תיקיית הבסיס או null, "filename": השם הקנוני של הגרסה}` — ' +
      'לא נקרא ישירות על ידי תוכנית; רץ רק במשימת המסירה של כרטיס מסמך שאושר, ולעולם אינו דורס קובץ.',
  },
  {
    toolName: 'doc.produce',
    payload:
      '`{"format": "xlsx"|"docx"|"pptx"|"pdf", "kind": "contract"|"protocol"|"price_list"|"profit_table"|' +
      '"report"|"letter"|"presentation"|"other", "language": "he"|"en" (רשות; ברירת המחדל עברית, ' +
      'ואנגלית רק כשבעל העסק ביקש במפורש), "request": מה להפיק במשפט אחד או שניים, ' +
      '"destination": `{"mode":"send","to":[כתובות כפי שנאמרו],"subject": (רשות),"body": (רשות)}` או ' +
      '`{"mode":"save","folder": תיקייה יחסית או null}`, "sources": `[{"documentId": מזהה}]` (רשות), ' +
      '"sourceHints": מילים שבהן בעל העסק תיאר מסמך מקור, למשל "המחירון של אלפא" (רשות)}` — ' +
      'צעד יחיד בתוכנית שמבקשת מסמך. הוא רק מתזמן הפקה; המסמך נוצר, נבדק ומוצג לבעל העסק בכרטיס, ' +
      'ושום דבר לא נשלח או נשמר בלי אישורו.',
  },
  {
    toolName: 'web.research',
    payload:
      '`{"question": מה לברר באינטרנט (עד 1000 תווים), "constraints": מגבלות כמו תאריכים או תקציב (רשות), ' +
      '"maxSites": כמה אתרים לכל היותר, 1 עד 10 (רשות), "sendScreenshotTo": מספר וואטסאפ שאליו יישלחו צילומי המסך ' +
      '(רשות, רק איש קשר ששמר בעל העסק או מספר שהקליד בהוראה)}` — צעד יחיד בתוכנית. ' +
      'הוא רק מתזמן מחקר ברקע; הממצאים מגיעים לבעל העסק אחר כך, ושום דבר לא נקנה או נשלח.',
  },
  {
    toolName: 'doc.fetch',
    payload:
      '`{"documentId": מזהה המסמך, "question": טקסט (רשות, עדיין לא נקרא)}` — ' +
      'לא נקרא ישירות על ידי תוכנית; זה הכלי שהצעד היחיד של משימת-בת בהאצלה קורא לו.',
  },
  {
    toolName: 'agent.request_help',
    payload:
      '`{"to": מזהה הסוכן שממנו מבקשים עזרה, "intent": שם הכוונה שהוא תומך בה, ' +
      '"payload": אובייקט לפי סכמת אותה כוונה, "contextRefs": מערך מצביעים (רשות), ' +
      'למשל `[{"kind":"document","documentId": מזהה המסמך}]`}` — ' +
      'שם השדה חייב להיות בדיוק `to`; זה השדה שגם השער וגם בדיקת התוכנית קוראים.',
  },
  {
    toolName: 'assert.evaluate',
    payload:
      '`{"subjectJobId": מזהה המשימה שהטיוטה שלה נבדקת, "documentId": מזהה המסמך, ' +
      '"draftText": הטקסט שנשפט, "question": השאלה שנשאלה (עד 500 תווים)}`.',
  },
];

/**
 * Tools an agent holds that have NO handler, and where to go instead.
 *
 * Kept apart from `LOCAL_TOOL_CONTRACTS` because that list's invariant is
 * "declared == implemented" (`local-tools.test.ts`), and these three are
 * deliberately not implemented: `tasks.read` is `ingestsExternalContent =
 * true`, so a ledger behind it would mark every job that reads the ledger as
 * having swallowed outside content (spec §11). Rendered into the same prompt
 * section so the planner, holding `ops.tasks`'s old names, is pointed at the
 * ledger rather than writing a step that silently returns `not_implemented`.
 */
export const LOCAL_TOOL_REDIRECTS: readonly { toolName: string; payload: string }[] = [
  'tasks.read',
  'tasks.update_state',
  'followup.schedule',
].map((toolName) => ({
  toolName,
  payload: 'לא ממומש — לפנקס השתמשי ב-ledger.add / ledger.update',
}));

/**
 * Payload contracts of channel tools — performed by an adapter, not a local
 * handler — that the planner would otherwise invent from the tool name.
 *
 * Kept apart from `LOCAL_TOOL_CONTRACTS` for the same reason as the redirects:
 * that list's invariant is "declared == implemented locally". `wa.send_message`
 * (task 13): a message to a saved contact or a number the owner typed; the
 * door refuses any other recipient and a `sendAt` beyond 30 days.
 */
export const CHANNEL_TOOL_CONTRACTS: readonly { toolName: string; payload: string }[] = [
  {
    toolName: 'wa.send_message',
    payload:
      'הודעת וואטסאפ לאיש קשר ששמרת או למספר שהקלדת בהוראה בלבד. ' +
      '`{"to": מספר בינלאומי עם + (למשל "+972541234567"), "body": טקסט ההודעה, ' +
      '"sendAt"?: מועד שליחה עתידי כ-ISO עם אזור זמן (למשל "2026-11-24T09:00:00+02:00"), עד 30 יום קדימה}`. ' +
      'בלי `conversationId` זו הודעה יזומה (`whatsapp.initiate`); בלי `sendAt` היא נשלחת מיד אחרי האישור.',
  },
];

/**
 * The contracts as the text a prompt carries.
 *
 * A stable, sorted rendering: this sits in the cacheable prefix of both
 * prompts, and a byte that moves between calls invalidates the whole prefix.
 */
export function renderLocalToolContracts(): string {
  return [...LOCAL_TOOL_CONTRACTS, ...LOCAL_TOOL_REDIRECTS, ...CHANNEL_TOOL_CONTRACTS]
    .sort((a, b) => a.toolName.localeCompare(b.toolName))
    .map((c) => `- \`${c.toolName}\` — ${c.payload}`)
    .join('\n');
}

/**
 * Run one local step.
 *
 * Returns the result that becomes the step's recorded output. A tool with no
 * handler returns `{ performed: false, reason: 'not_implemented' }` — the step
 * still completes, because it did not fail; it simply did nothing, and now it
 * says which.
 */
export async function runLocalTool(
  toolName: string,
  input: Record<string, unknown>,
  ctx: LocalToolContext,
): Promise<LocalToolResult> {
  // `Object.hasOwn`, not `in` and not a bare index: `HANDLERS` is a plain
  // object, so `constructor` and `toString` would otherwise resolve to a
  // function and be called as a handler. Same rule `isKnownTool` keeps, and
  // for the same reason — a lookup whose meaning is "absent means refuse"
  // must not walk the prototype chain.
  if (!Object.hasOwn(HANDLERS, toolName)) {
    return { performed: false, reason: 'not_implemented', tool: toolName };
  }
  const handler = HANDLERS[toolName] as LocalHandler;
  return handler(input, ctx);
}
