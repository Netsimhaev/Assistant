/**
 * Delivering a finished web research run to the owner (spec §6.6).
 *
 * The channels are the owner-update channels he already chose
 * (`action_update_settings`: WhatsApp, email, screen — at least one, defaults
 * email + screen); there is no setting of its own. The screen is the
 * dashboard's `/research` (Task 13) and needs no send.
 *
 * **Claim first, then send.** `claimDelivery` stamps `delivered_at` before a
 * byte goes out, so a sweep racing the runner, or a repeat call, sends
 * nothing (Review Focus 3: delivered once). The cost, the same one
 * `action_updates` accepts: a crash between the claim and the sends loses the
 * message — never a second send.
 *
 * **Never throws past the claim.** Each send is raced against `withDeadline`
 * and caught on its own, so a dead relay costs neither the other channel nor
 * the caller. What happened on each channel is written to one `audit_log` row
 * (states only — never the question or a finding) and returned.
 *
 * **The sent text carries the run's id** (`מזהה עדכון: <runId>`). Both seams
 * derive their idempotency key from the content, and two runs with the same
 * question and findings would otherwise be byte-identical — the mail server
 * would drop the second while `sendAlert` reports `ok` (CLAUDE.md, the
 * `action-updates.ts` docblock).
 *
 * Every value from a page was cleaned by `verifyFindings` and is cleaned
 * again by `renderResearchWhatsApp`; the question and the reason pass
 * `stripBidiControls` + `toOneLine` here.
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { appendAudit } from '../audit/log.js';
import { activeCharterVersion } from '../charter/store.js';
import { config } from '../config.js';
import type { BusinessDb } from '../db/pool.js';
import { loadActionUpdateSettings } from '../governance/action-update-settings.js';
import { NOTIFY_TIMEOUT_MS, withDeadline } from '../governance/notify.js';
import { stripBidiControls, toOneLine } from '../util/bidi.js';
import { canonicalHash } from '../util/canonical.js';
import type { BossMessenger } from '../whatsapp/messenger.js';
import type { VerifiedFindings } from './findings.js';
import { renderResearchWhatsApp, topShots } from './render.js';
import { claimDelivery, loadShots, type ResearchRun } from './store.js';

/** At most this many screenshots go out on WhatsApp (spec §6.6). */
export const MAX_WHATSAPP_SHOTS = 3;

/** The line the owner reads first on a run that stopped before it finished. */
export const INTERRUPTED_HE = 'המחקר נקטע — אלה הממצאים עד עכשיו';
export const FAILED_HE = 'המחקר באינטרנט לא הצליח';

export type ChannelState = 'sent' | 'failed' | 'skipped_not_connected';

export interface DeliverDeps {
  messenger: BossMessenger | null;
  notify: { sendAlert?(subject: string, body: string): Promise<{ ok: boolean; error?: string }> } | null;
  dashboardBaseUrl: string;
  /** Test seam: the per-send deadline. Defaults to `NOTIFY_TIMEOUT_MS`. */
  timeoutMs?: number;
  /** Test seam: where `stored_path` is relative to. Defaults to `DOCUMENT_ROOT`. */
  documentRoot?: string;
}

export type DeliverResult =
  | { delivered: false }
  | { delivered: true; email: ChannelState | null; whatsapp: ChannelState | null; shotsSent: number };

const clean = (s: string): string => toOneLine(stripBidiControls(s));

/** The empty findings of a run that found nothing (or died before it could say). */
export const NO_FINDINGS: VerifiedFindings = Object.freeze({
  items: [],
  blocked: [],
  sortedByPrice: true,
  truncated: false,
}) as VerifiedFindings;

function researchLink(base: string): string {
  return `${base.replace(/\/+$/, '')}/research`;
}

/** The owner-facing text, without the id line. */
export function renderDelivery(run: ResearchRun, findings: VerifiedFindings, link: string): string {
  if (run.state === 'failed') {
    const lines = [`${FAILED_HE}: ${clean(run.question)}`];
    const reason = run.reason === null ? '' : clean(run.reason);
    if (reason !== '') lines.push(reason);
    lines.push(clean(link));
    return lines.join('\n');
  }
  const body = renderResearchWhatsApp(findings, run.question, link);
  return run.state === 'interrupted' ? `${INTERRUPTED_HE}\n${body}` : body;
}

async function send(fn: () => Promise<{ ok: boolean }>, timeoutMs: number): Promise<ChannelState> {
  try {
    const result = await withDeadline(fn(), timeoutMs);
    return result.ok ? 'sent' : 'failed';
  } catch {
    return 'failed';
  }
}

/** A stored path that resolves inside `<root>/web/<business>` — anything else is not read. */
function shotFile(root: string, businessId: string, storedPath: string): string | null {
  const base = resolve(root, 'web', businessId);
  const full = resolve(root, storedPath);
  return full.startsWith(base + sep) ? full : null;
}

/**
 * Deliver `run` (whose `state`/`reason` are the FINAL ones) with `findings`.
 * Returns `{ delivered: false }` when it was already delivered.
 */
export async function deliverResearch(
  db: BusinessDb,
  run: ResearchRun,
  findings: VerifiedFindings,
  deps: DeliverDeps,
): Promise<DeliverResult> {
  if (!(await claimDelivery(db, run.runId))) return { delivered: false };
  const timeoutMs = deps.timeoutMs ?? NOTIFY_TIMEOUT_MS;
  const root = deps.documentRoot ?? config.documentRoot;

  let email: ChannelState | null = null;
  let whatsapp: ChannelState | null = null;
  let shotsSent = 0;
  try {
    const settings = await loadActionUpdateSettings(db);
    const text = [renderDelivery(run, findings, researchLink(deps.dashboardBaseUrl)), '', `מזהה עדכון: ${run.runId}`].join(
      '\n',
    );
    const subject = `${run.state === 'failed' ? FAILED_HE : 'תוצאות חיפוש באינטרנט'}: ${clean(run.question)}`.slice(0, 200);

    if (settings.toEmail) {
      const sendAlert = deps.notify?.sendAlert?.bind(deps.notify);
      email = sendAlert === undefined ? 'skipped_not_connected' : await send(() => sendAlert(subject, text), timeoutMs);
    }

    if (settings.toWhatsApp) {
      const messenger = deps.messenger;
      if (messenger === null) {
        whatsapp = 'skipped_not_connected';
      } else {
        whatsapp = await send(() => messenger.send({ text, jobId: run.jobId }), timeoutMs);
        const sendFile = messenger.sendFile?.bind(messenger);
        if (whatsapp === 'sent' && sendFile !== undefined && run.state !== 'failed') {
          const shots = await loadShots(db, run.runId, topShots(findings, MAX_WHATSAPP_SHOTS));
          for (const shot of shots) {
            const path = shotFile(root, db.businessId, shot.storedPath);
            if (path === null) continue;
            let bytes: Buffer;
            try {
              bytes = await readFile(path);
            } catch {
              continue;
            }
            // Re-hashed from disk: a file changed since it was taken is not sent.
            if (createHash('sha256').update(bytes).digest('hex') !== shot.sha256) continue;
            const caption = clean(`${shot.title} — ${shot.url}`).slice(0, 300);
            const state = await send(
              () => sendFile({ filename: `${shot.shotId}.png`, mediaType: 'image/png', bytes, caption, jobId: run.jobId }),
              timeoutMs,
            );
            if (state === 'sent') shotsSent += 1;
          }
        }
      }
    }
  } catch (error) {
    // A database error reading settings or shots: the claim stands (never a
    // second send), and the trail says what was attempted.
    console.error('web research delivery failed', error instanceof Error ? error.message : error);
  }

  try {
    const charterVersion = (await activeCharterVersion(db)) ?? 'none';
    await appendAudit(db, {
      actor: 'ops.web',
      kind: 'tool_result',
      charterVersion,
      provenance: 'open_web',
      jobId: run.jobId,
      inputHash: canonicalHash({ runId: run.runId }),
      reason: `web_research_delivered:${run.state}:email=${email ?? 'none'}:whatsapp=${whatsapp ?? 'none'}:shots=${shotsSent}`,
    });
  } catch (error) {
    console.error('web research delivery audit failed', error instanceof Error ? error.message : error);
  }
  return { delivered: true, email, whatsapp, shotsSent };
}
