/**
 * Delivering a finished web research run to the owner (spec §6.6).
 *
 * The channels are the owner-update channels he already chose
 * (`action_update_settings`: WhatsApp, email, screen — at least one, defaults
 * email + screen); there is no setting of its own. The screen is the
 * dashboard's `/research` (Task 13) and needs no send.
 *
 * **Three phases, and no connection is held across a send** (R15,
 * hold-and-wait): (1) one connection claims the delivery, reads the settings
 * and the screenshot rows, and is released; (2) the sends run with no
 * connection held — the messenger's `recordAttempt` takes a connection of its
 * own, and holding ours meanwhile is the pattern that drains a pool under
 * load; (3) a fresh connection writes the audit row. Hence a `withDb` scope,
 * not a `db`.
 *
 * **Claim first, then send.** `claimDelivery` stamps `delivered_at` before a
 * byte goes out, so a sweep racing the runner, or a repeat call, sends
 * nothing (Review Focus 3: delivered once). The cost, the same one
 * `action_updates` accepts: a crash between the claim and the sends loses the
 * message — never a second send.
 *
 * **Never throws.** A claim that throws is logged and nothing is sent; each
 * send is raced against `withDeadline` and caught on its own; what happened
 * on each channel is written to one `audit_log` row (states only — never the
 * question or a finding) and returned.
 *
 * **What an interrupted run says depends on what it has (ruling R5).** A run
 * stopped softly returns the agent's own findings and says "these are the
 * findings so far". A run that died with no agent answer (crash, sweep, hard
 * abort) has no verified items — a list would be empty and misleading — so it
 * sends the pages it managed to capture (its screenshot rows: title + url, up
 * to three attached), or, with none, one sentence saying it stopped before
 * anything was gathered. A `done` run with nothing found says so.
 *
 * **The sent text carries the run's id** (`מזהה עדכון: <runId>`). Both seams
 * derive their idempotency key from the content, and two runs with the same
 * question and findings would otherwise be byte-identical — the mail server
 * would drop the second while `sendAlert` reports `ok` (CLAUDE.md, the
 * `action-updates.ts` docblock).
 *
 * Every value from a page passes `stripBidiControls` + `toOneLine` before it
 * reaches the text.
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { appendAudit } from '../audit/log.js';
import { activeCharterVersion } from '../charter/store.js';
import { config } from '../config.js';
import type { BusinessDb } from '../db/pool.js';
import { loadActionUpdateSettings, type ActionUpdateSettings } from '../governance/action-update-settings.js';
import { NOTIFY_TIMEOUT_MS, withDeadline } from '../governance/notify.js';
import { stripBidiControls, toOneLine } from '../util/bidi.js';
import { canonicalHash } from '../util/canonical.js';
import type { BossMessenger } from '../whatsapp/messenger.js';
import type { VerifiedFindings } from './findings.js';
import { renderResearchWhatsApp, topShots } from './render.js';
import { claimDelivery, loadShots, runShots, type ResearchRun, type StoredShot } from './store.js';

/** At most this many screenshots go out on WhatsApp (spec §6.6). */
export const MAX_WHATSAPP_SHOTS = 3;

/** A soft-stopped run that returned verified items. */
export const INTERRUPTED_HE = 'המחקר נקטע — אלה הממצאים עד עכשיו';
/** An interrupted run with no items but some captured pages. */
export const INTERRUPTED_SHOTS_HE = 'המחקר נקטע — אלה הדפים שהספקתי לצלם';
/** An interrupted run with nothing at all. */
export const INTERRUPTED_EMPTY_HE = 'המחקר נקטע לפני שנאספו ממצאים';
/** A finished run that found nothing. */
export const NO_RESULTS_HE = 'לא נמצאו תוצאות';
export const FAILED_HE = 'המחקר באינטרנט לא הצליח';

export type ChannelState = 'sent' | 'failed' | 'skipped_not_connected';

/** Lends a fresh connection for one phase and takes it back. */
export type WithDb = <T>(fn: (db: BusinessDb) => Promise<T>) => Promise<T>;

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

/** Interrupted with no verified items: the captured pages stand in for findings. */
function pagesInsteadOfFindings(run: ResearchRun, findings: VerifiedFindings): boolean {
  return run.state === 'interrupted' && findings.items.length === 0;
}

/** The owner-facing text, without the id line. `shots` matter only for an interrupted run with no items. */
export function renderDelivery(
  run: ResearchRun,
  findings: VerifiedFindings,
  link: string,
  shots: readonly Pick<StoredShot, 'title' | 'url'>[] = [],
): string {
  if (run.state === 'failed') {
    const lines = [`${FAILED_HE}: ${clean(run.question)}`];
    const reason = run.reason === null ? '' : clean(run.reason);
    if (reason !== '') lines.push(reason);
    lines.push(clean(link));
    return lines.join('\n');
  }
  if (pagesInsteadOfFindings(run, findings)) {
    if (shots.length === 0) return [INTERRUPTED_EMPTY_HE, clean(run.question), clean(link)].join('\n');
    return [
      INTERRUPTED_SHOTS_HE,
      clean(run.question),
      ...shots.map((s, k) => `${k + 1}. ${clean(s.title)} — ${clean(s.url)}`),
      clean(link),
    ].join('\n');
  }
  const body = renderResearchWhatsApp(findings, run.question, link);
  if (run.state === 'interrupted') return `${INTERRUPTED_HE}\n${body}`;
  if (findings.items.length === 0) {
    const [head, ...rest] = body.split('\n');
    return [head, NO_RESULTS_HE, ...rest].join('\n');
  }
  return body;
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

interface Prepared {
  businessId: string;
  settings: ActionUpdateSettings;
  shots: StoredShot[];
}

/** Phase 1: claim, read the settings and the shot rows — one connection, released on return. */
async function prepare(withDb: WithDb, run: ResearchRun, findings: VerifiedFindings): Promise<Prepared | null> {
  return withDb(async (db) => {
    if (!(await claimDelivery(db, run.runId))) return null;
    const settings = await loadActionUpdateSettings(db);
    let shots: StoredShot[] = [];
    if (run.state !== 'failed') {
      shots = pagesInsteadOfFindings(run, findings)
        ? await runShots(db, run.runId, MAX_WHATSAPP_SHOTS)
        : await loadShots(db, run.runId, topShots(findings, MAX_WHATSAPP_SHOTS));
    }
    return { businessId: db.businessId, settings, shots };
  });
}

/**
 * Deliver `run` (whose `state`/`reason` are the FINAL ones) with `findings`.
 * Returns `{ delivered: false }` when it was already delivered, or when the
 * claim itself could not be made.
 */
export async function deliverResearch(
  withDb: WithDb,
  run: ResearchRun,
  findings: VerifiedFindings,
  deps: DeliverDeps,
): Promise<DeliverResult> {
  let prepared: Prepared | null;
  try {
    prepared = await prepare(withDb, run, findings);
  } catch (error) {
    console.error('web research delivery claim failed', error instanceof Error ? error.message : error);
    return { delivered: false };
  }
  if (prepared === null) return { delivered: false };
  const { businessId, settings, shots } = prepared;
  const timeoutMs = deps.timeoutMs ?? NOTIFY_TIMEOUT_MS;
  const root = deps.documentRoot ?? config.documentRoot;

  // Phase 2: the sends. No connection is held from here to the audit row.
  let email: ChannelState | null = null;
  let whatsapp: ChannelState | null = null;
  let shotsSent = 0;
  try {
    const text = [renderDelivery(run, findings, researchLink(deps.dashboardBaseUrl), shots), '', `מזהה עדכון: ${run.runId}`].join(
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
        if (whatsapp === 'sent' && sendFile !== undefined) {
          for (const shot of shots) {
            const path = shotFile(root, businessId, shot.storedPath);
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
    // The claim stands (never a second send); the trail says what was attempted.
    console.error('web research delivery failed', error instanceof Error ? error.message : error);
  }

  // Phase 3: the record, on a fresh connection.
  try {
    await withDb(async (db) => {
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
    });
  } catch (error) {
    console.error('web research delivery audit failed', error instanceof Error ? error.message : error);
  }
  return { delivered: true, email, whatsapp, shotsSent };
}
