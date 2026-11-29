/**
 * "Send the screenshot to Dana?" — the boss-command question a finished web
 * research run raises when its instruction named a WhatsApp recipient for the
 * screenshot (isolated browser, spec §6.10, Task 12).
 *
 * The research job itself never sends: part 1 splits "photograph and send"
 * in two, so no plan waits inside a long run. When the run ends, this module
 * builds a NEW boss job (`provenance: 'boss'`, a literal) carrying a copy of
 * the research instruction (text and origin), binds a one-step plan —
 * `wa.send_message { to, body: "<title> — <url>", attachScreenshotId }` —
 * parks it in `plan` with an `instruction_confirmations` row, and stamps the
 * run's `screenshot_job_id` with the new job. That stamp is the ONLY thing
 * that lets an initiated WhatsApp carry a file (`screenshotOfJob`): the step
 * then runs on the owner's "כן" under `confirmedCommandCovers`, exactly like
 * any confirmed command — the 24-hour window counts from that "כן".
 *
 * The recipient is re-validated by `waStepProblem` against the research
 * instruction BEFORE anything is created: a number only heard in a recording,
 * or a contact removed since, yields no job and no question — the owner is
 * told why in one line (`askScreenshotQuestion`).
 */
import { loadActiveCharter } from '../charter/store.js';
import { listManagedContacts } from '../business/settings-contacts.js';
import { transaction, withBusiness, type BusinessDb } from '../db/pool.js';
import { Plan, type PlanStep } from '../domain/plan.js';
import { loadInstructionForJob, saveInstruction } from '../governance/instructions.js';
import { createConfirmation, markConfirmationDelivered, type ConfirmationOption } from '../governance/instruction-confirmations.js';
import { renderConfirmationQuestion } from '../orchestrator/command-echo.js';
import { WHATSAPP_MESSAGE_MAX_CHARS, WHATSAPP_QUESTION_TOO_LONG } from '../orchestrator/command-confirm.js';
import { createJob, transition } from '../orchestrator/jobs.js';
import { bindPlanToJob, planHashOf } from '../orchestrator/plan-store.js';
import { waRecipientNote, waRecipientSource, waStepProblem } from '../orchestrator/whatsapp-recipient.js';
import { stripBidiControls, toOneLine } from '../util/bidi.js';
import type { BossMessenger } from '../whatsapp/messenger.js';
import { claimScreenshotJob, loadRun, type ResearchRun } from './store.js';

/** Opens the one WhatsApp line the owner gets when no question could be built. */
export const SCREENSHOT_REFUSED_PREFIX = 'לא אשאל על שליחת צילום המסך:';

const ALREADY_ASKED = 'כבר נשאלה שאלה על שליחת צילום המסך של המחקר הזה.';
const NO_RECIPIENT = 'המחקר לא ביקש לשלוח צילום מסך.';
const SHOT_NOT_OF_RUN = 'צילום המסך אינו שייך למחקר הזה.';
const NO_INSTRUCTION = 'לא נמצאה ההוראה שביקשה את המחקר.';
const NO_CHARTER = 'אין תקנון פעיל.';

class AlreadyAsked extends Error {}
class StepRefused extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

/** A web page's own words, safe to show and to send: no bidi controls, one line. */
function clean(text: string): string {
  return toOneLine(stripBidiControls(text));
}

export async function buildScreenshotQuestion(
  db: BusinessDb,
  run: ResearchRun,
  shotId: string,
  channel: 'whatsapp',
): Promise<{ jobId: string; text: string } | { refused: string }> {
  // Read fresh: the caller's copy of the run may predate a question already
  // built. `claimScreenshotJob` still decides a race.
  const current = await loadRun(db, run.runId);
  if (current === null || current.jobId !== run.jobId) return { refused: SHOT_NOT_OF_RUN };
  if (current.screenshotJobId !== null) return { refused: ALREADY_ASKED };
  if (current.sendScreenshotTo === null) return { refused: NO_RECIPIENT };
  const to = current.sendScreenshotTo;

  const { rows: shots } = await db.query<{ title: string; url: string }>(
    `SELECT title, url FROM web_screenshots WHERE business_id = $1 AND run_id = $2 AND shot_id = $3`,
    [db.businessId, run.runId, shotId],
  );
  const shot = shots[0];
  if (shot === undefined) return { refused: SHOT_NOT_OF_RUN };

  const instruction = await loadInstructionForJob(db, run.jobId);
  if (instruction === null) return { refused: NO_INSTRUCTION };
  const instructionCtx = { text: instruction.text, textOrigin: instruction.textOrigin };

  // The recipient, by the very rule an owner-ordered WhatsApp obeys — before
  // anything exists, so a refusal leaves no job behind.
  const title = clean(shot.title);
  const url = clean(shot.url);
  const body = `${title} — ${url}`;
  const sendStep: PlanStep = {
    id: 's1',
    agent: 'comms.whatsapp',
    intent: 'send_screenshot',
    toolName: 'wa.send_message',
    input: { to, body },
    dependsOn: [],
    expectedActionClass: 'whatsapp.initiate',
  };
  const recipient = await waStepProblem(db, sendStep, instructionCtx);
  if (recipient !== null) return { refused: recipient.reason };

  const active = await loadActiveCharter(db);
  if (active === null) return { refused: NO_CHARTER };

  const plan = Plan.parse({
    goal: 'לשלוח צילום מסך מהמחקר',
    steps: [{ ...sendStep, input: { to, body, attachScreenshotId: shotId } }],
  });
  const option: ConfirmationOption = { label: title, planHash: planHashOf(plan), plan, contactSource: null };
  const contacts = await listManagedContacts(db);
  const rendered = renderConfirmationQuestion([option], {
    currency: active.bundle.ceilings.currency,
    systems: active.bundle.externalSystems,
    redactPatterns: active.bundle.redactPatterns,
    whatsapp: {
      timeZone: active.charter.identity.timezone,
      recipientNote: (value: string) => {
        const source = waRecipientSource(value, { contacts, instructionText: instruction.text, textOrigin: instruction.textOrigin });
        return source === null ? null : waRecipientNote(source);
      },
      screenshotNote: (id: string) => (id === shotId ? { title: shot.title, url: shot.url } : null),
    },
  });
  if ('refused' in rendered) return { refused: rendered.refused };

  const job = await createJob(db, {
    charterVersion: active.charter.charterVersion,
    provenance: 'boss',
    title: 'שליחת צילום מסך',
  });
  let built = false;
  try {
    await saveInstruction(db, { jobId: job.jobId, text: instruction.text, textOrigin: instruction.textOrigin });
    for (const phase of ['understand', 'plan'] as const) {
      await transition(db, job.jobId, { to: phase, actor: 'orchestrator', reason: `web research ${run.runId}: screenshot question` });
    }
    const binding = await bindPlanToJob(db, job.jobId, plan);
    if (binding.status !== 'stored' || binding.planHash !== option.planHash) {
      throw new Error(`screenshot question: job ${job.jobId} could not be bound to plan ${option.planHash}`);
    }
    // The stamp, the full check (now with the binding) and the question land
    // together or not at all.
    await transaction(db, async (tx) => {
      if (!(await claimScreenshotJob(tx, run.runId, job.jobId))) throw new AlreadyAsked();
      for (const step of plan.steps) {
        const problem = await waStepProblem(tx, step, { ...instructionCtx, jobId: job.jobId });
        if (problem !== null) throw new StepRefused(problem.reason);
      }
      await createConfirmation(tx, { jobId: job.jobId, options: [option], presentedText: rendered.text, channel });
    });
    built = true;
  } catch (err) {
    if (err instanceof AlreadyAsked) return { refused: ALREADY_ASKED };
    if (err instanceof StepRefused) return { refused: err.reason };
    throw err;
  } finally {
    if (!built) {
      // A job in `plan` with no confirmation is one nothing revisits.
      try {
        await transition(db, job.jobId, { to: 'failed', actor: 'orchestrator', reason: 'screenshot question could not be built' });
      } catch {
        // Best effort: the outcome above is the one to report.
      }
    }
  }
  return { jobId: job.jobId, text: rendered.text };
}

/**
 * The runner's `onScreenshotRequest`: builds the question in its own scope
 * (no connection held across the send) and asks it on WhatsApp. No messenger
 * — the question waits on the dashboard. A refusal reaches the owner as one
 * line. A question longer than one WhatsApp message is never truncated: a
 * pointer to the dashboard goes instead and the row stays undelivered.
 * `delivered_at` is stamped only after a send that returned `ok`.
 */
export async function askScreenshotQuestion(
  businessId: string,
  run: ResearchRun,
  shotId: string,
  messenger: BossMessenger | null,
): Promise<void> {
  const built = await withBusiness(businessId, (db) => buildScreenshotQuestion(db, run, shotId, 'whatsapp'));
  if (messenger === null) return;
  if ('refused' in built) {
    await messenger.send({ text: `${SCREENSHOT_REFUSED_PREFIX} ${built.refused}`, jobId: run.jobId });
    return;
  }
  if (built.text.length > WHATSAPP_MESSAGE_MAX_CHARS) {
    await messenger.send({ text: WHATSAPP_QUESTION_TOO_LONG, jobId: built.jobId });
    return;
  }
  const sent = await messenger.send({ text: built.text, jobId: built.jobId });
  if (!sent.ok) return;
  await withBusiness(businessId, (db) => markConfirmationDelivered(db, built.jobId));
}
