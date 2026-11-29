/**
 * The one check behind `attachScreenshotId` (isolated browser, Task 12), run
 * by the instruction door (`waStepProblem`), by `runPlan` for the whole plan
 * before anything is bound or sent, and again on the effective payload right
 * before the adapter call. One function, so the three cannot drift.
 *
 * Positive, in order: the key is on `wa.send_message` only; never beside
 * `attachDocumentId` (two files, two rules — refused rather than choosing);
 * never on a conversation reply (the exception is for an owner-initiated
 * send, nothing wider); a non-empty id; and `screenshotOfJob` binds it to THIS
 * job — the job `buildScreenshotQuestion` created and stamped on the research
 * run. A missing job id is refused, never treated as "not checked".
 */
import type { BusinessDb } from '../db/pool.js';
import {
  WA_ATTACHMENT_CONFLICT_CODE,
  WA_ATTACHMENT_CONFLICT_HE,
  WA_SCREENSHOT_NOT_BOUND_CODE,
  WA_SCREENSHOT_NOT_BOUND_HE,
  waCarriesAttachment,
  waCarriesConversation,
  waCarriesScreenshot,
  waScreenshotId,
} from '../domain/wa-attachment.js';
import { screenshotOfJob } from './store.js';

export interface ScreenshotProblem {
  code: typeof WA_SCREENSHOT_NOT_BOUND_CODE | typeof WA_ATTACHMENT_CONFLICT_CODE;
  he: string;
}

export async function waScreenshotProblem(
  db: BusinessDb,
  toolName: string,
  input: Record<string, unknown>,
  jobId: string | null | undefined,
): Promise<ScreenshotProblem | null> {
  if (!waCarriesScreenshot(input)) return null;
  const notBound: ScreenshotProblem = { code: WA_SCREENSHOT_NOT_BOUND_CODE, he: WA_SCREENSHOT_NOT_BOUND_HE };
  if (toolName !== 'wa.send_message') return notBound;
  if (waCarriesAttachment(input)) return { code: WA_ATTACHMENT_CONFLICT_CODE, he: WA_ATTACHMENT_CONFLICT_HE };
  if (waCarriesConversation(input)) return notBound;
  const shotId = waScreenshotId(input);
  if (shotId === null || typeof jobId !== 'string' || jobId === '') return notBound;
  return (await screenshotOfJob(db, jobId, shotId)) === null ? notBound : null;
}
