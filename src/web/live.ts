/**
 * The CAPTCHA live view — the scheduler half (spec §6.7, Ruling B6).
 *
 * When a site shows a CAPTCHA the research agent calls `request_human`, and
 * `run-one.ts` asks this bridge. The bridge:
 *
 *  1. moves the run `running → awaiting_human` with `human_until = now() +
 *     wait` (conditional — a run that is no longer running is never moved,
 *     and the owner is not told);
 *  2. tells the owner ONCE on WhatsApp, with a link to the dashboard page
 *     `/research/<runId>/live` (the site name cleaned: it came from a page);
 *  3. every second writes the browser's current frame to `web_live_frames`
 *     and consumes the owner's commands from `web_live_commands`, oldest
 *     first — `click` → `clickAt`, `scroll` → `scroll`, `done` → 'solved',
 *     `skip` → 'skipped';
 *  4. on its own deadline or an abort answers 'timeout';
 *  5. always — whatever happened — deletes the run's frame and command rows
 *     and moves the run back `awaiting_human → running`.
 *
 * **The relay is the database, on purpose.** The dashboard and the scheduler
 * are separate processes; a row that exists only while the run waits, and
 * that RLS scopes to the business, opens no channel the owner's session does
 * not already gate. Every database touch is its own `withBusiness` — no
 * connection is held across the wait.
 *
 * **A command is applied once.** The consume is one conditional UPDATE
 * (`consumed_at IS NULL … RETURNING`), so two loops — or a repeat poll —
 * cannot both apply the same click. There is no keyboard relay (part 1).
 */
import { ulid } from 'ulid';
import { transaction, withBusiness, type BusinessDb } from '../db/pool.js';
import { stripBidiControls, toOneLine } from '../util/bidi.js';
import { WEB_HUMAN_WAIT_MS, type HumanBridge } from './run-one.js';

/** How often the bridge writes a frame and reads the owner's commands. */
export const LIVE_POLL_MS = 1_000;
/** The stand-in when the run has no site to name. */
const NO_SITE_HE = 'שנפתח';
/** The bounds of one scroll the owner may send. */
export const LIVE_SCROLL_MAX = 2_000;

export type LiveCommand =
  | { kind: 'click'; x: number; y: number }
  | { kind: 'scroll'; dy: number }
  | { kind: 'done' }
  | { kind: 'skip' };

/** The one WhatsApp line the owner gets (spec §6.7). */
export function humanLinkText(site: string | null, dashboardBaseUrl: string, runId: string): string {
  const cleaned = site === null ? '' : toOneLine(stripBidiControls(site)).trim();
  const name = cleaned === '' ? NO_SITE_HE : cleaned;
  const base = dashboardBaseUrl.replace(/\/+$/, '');
  return `האתר ${name} ביקש לוודא שאני לא רובוט — לחץ כאן: ${base}/research/${encodeURIComponent(runId)}/live`;
}

/** Deletes every live row (frame and commands) of the run. */
export async function clearLiveRows(db: BusinessDb, runId: string): Promise<void> {
  await db.query(`DELETE FROM web_live_frames WHERE business_id = $1 AND run_id = $2`, [db.businessId, runId]);
  await db.query(`DELETE FROM web_live_commands WHERE business_id = $1 AND run_id = $2`, [db.businessId, runId]);
}

/**
 * `running → awaiting_human`, `human_until` on the database clock — and, in
 * the same transaction, any live rows an earlier wait left behind are
 * deleted, so nothing from that wait can be applied in this one. False (and
 * nothing deleted) when the run is not running.
 */
export async function enterAwaitingHuman(db: BusinessDb, runId: string, waitMs: number): Promise<boolean> {
  return transaction(db, async (tx) => {
    const { rowCount } = await tx.query(
      `UPDATE web_research_runs
          SET state = 'awaiting_human', human_until = now() + make_interval(secs => $3)
        WHERE business_id = $1 AND run_id = $2 AND state = 'running'`,
      [tx.businessId, runId, waitMs / 1000],
    );
    if ((rowCount ?? 0) === 0) return false;
    await clearLiveRows(tx, runId);
    return true;
  });
}

/**
 * `awaiting_human → running` (conditional) FIRST, then the run's live rows
 * deleted — one transaction. The state moves first so the dashboard's
 * conditional insert (which requires `awaiting_human`) can no longer add a
 * row after the delete.
 */
export async function leaveAwaitingHuman(db: BusinessDb, runId: string): Promise<void> {
  await transaction(db, async (tx) => {
    await tx.query(
      `UPDATE web_research_runs SET state = 'running', human_until = NULL
        WHERE business_id = $1 AND run_id = $2 AND state = 'awaiting_human'`,
      [tx.businessId, runId],
    );
    await clearLiveRows(tx, runId);
  });
}

export async function writeLiveFrame(
  db: BusinessDb,
  runId: string,
  frame: { jpeg: Buffer; width: number; height: number },
): Promise<void> {
  await db.query(
    `INSERT INTO web_live_frames (business_id, run_id, frame, width, height, updated_at)
     VALUES ($1, $2, $3, $4, $5, now())
     ON CONFLICT (business_id, run_id)
     DO UPDATE SET frame = EXCLUDED.frame, width = EXCLUDED.width, height = EXCLUDED.height, updated_at = now()`,
    [db.businessId, runId, frame.jpeg, frame.width, frame.height],
  );
}

/**
 * Claims every unconsumed command of the run's CURRENT wait, oldest first.
 * Each is returned to exactly one caller. A row created before this wait
 * started (`human_until − waitMs`, the instant `enterAwaitingHuman` stamped)
 * is never taken: a click meant for an earlier CAPTCHA is not applied to a
 * later one.
 */
export async function takeLiveCommands(db: BusinessDb, runId: string, waitMs: number): Promise<LiveCommand[]> {
  const { rows } = await db.query<{
    command_id: string;
    kind: string;
    x: number | null;
    y: number | null;
    dy: number | null;
    created_at: Date;
  }>(
    `UPDATE web_live_commands SET consumed_at = now()
      WHERE business_id = $1 AND run_id = $2 AND consumed_at IS NULL
        AND created_at >= (
          SELECT r.human_until - make_interval(secs => $3) FROM web_research_runs r
           WHERE r.business_id = $1 AND r.run_id = $2 AND r.state = 'awaiting_human')
      RETURNING command_id, kind, x, y, dy, created_at`,
    [db.businessId, runId, waitMs / 1000],
  );
  rows.sort((a, b) => a.created_at.getTime() - b.created_at.getTime() || (a.command_id < b.command_id ? -1 : 1));
  const out: LiveCommand[] = [];
  for (const r of rows) {
    if (r.kind === 'click' && r.x !== null && r.y !== null) out.push({ kind: 'click', x: r.x, y: r.y });
    else if (r.kind === 'scroll' && r.dy !== null) out.push({ kind: 'scroll', dy: r.dy });
    else if (r.kind === 'done') out.push({ kind: 'done' });
    else if (r.kind === 'skip') out.push({ kind: 'skip' });
  }
  return out;
}

/**
 * The dashboard's write: one command — conditional, in the same statement, on
 * the run being this business's, `awaiting_human` and inside `human_until`.
 * False when it was not (no check-then-insert window). `command_id` is a
 * ULID, so ties on `created_at` keep insertion order.
 */
export async function insertLiveCommand(db: BusinessDb, runId: string, command: LiveCommand): Promise<boolean> {
  const { rowCount } = await db.query(
    `INSERT INTO web_live_commands (business_id, command_id, run_id, kind, x, y, dy)
     SELECT $1, $2, $3, $4, $5::integer, $6::integer, $7::integer
      WHERE EXISTS (
        SELECT 1 FROM web_research_runs
         WHERE business_id = $1 AND run_id = $3 AND state = 'awaiting_human' AND human_until > now())`,
    [
      db.businessId,
      ulid(),
      runId,
      command.kind,
      command.kind === 'click' ? command.x : null,
      command.kind === 'click' ? command.y : null,
      command.kind === 'scroll' ? command.dy : null,
    ],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * The run is this business's, waiting for the owner, and still inside its
 * window — the one test every live route makes before anything else.
 */
export async function liveRunIsOpen(db: BusinessDb, runId: string): Promise<boolean> {
  const { rowCount } = await db.query(
    `SELECT 1 FROM web_research_runs
      WHERE business_id = $1 AND run_id = $2 AND state = 'awaiting_human' AND human_until > now()`,
    [db.businessId, runId],
  );
  return (rowCount ?? 0) > 0;
}

export async function loadLiveFrame(
  db: BusinessDb,
  runId: string,
): Promise<{ jpeg: Buffer; width: number; height: number } | null> {
  const { rows } = await db.query<{ frame: Buffer; width: number; height: number }>(
    `SELECT frame, width, height FROM web_live_frames WHERE business_id = $1 AND run_id = $2`,
    [db.businessId, runId],
  );
  const r = rows[0];
  return r === undefined ? null : { jpeg: r.frame, width: r.width, height: r.height };
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done(): void {
      clearTimeout(t);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

/** The owner's link may wait this long for the gateway; a hung send does not hold the bridge. */
const LIVE_SEND_DEADLINE_MS = 15_000;
/** One frame may take this long; a hung page costs one picture, not the wait. */
const LIVE_FRAME_DEADLINE_MS = 5_000;

/** `p`, or `null` once `ms` passed or `signal` aborted — whichever comes first. `p` keeps running. */
function bounded<T>(p: Promise<T>, ms: number, signal: AbortSignal): Promise<T | null> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      resolve(null);
      return;
    }
    const settle = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    };
    const onAbort = (): void => {
      settle();
      resolve(null);
    };
    const timer = setTimeout(onAbort, ms);
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (value) => {
        settle();
        resolve(value);
      },
      (error: unknown) => {
        settle();
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface LiveBridgeOptions {
  dashboardBaseUrl: string;
  /** Default `WEB_HUMAN_WAIT_MS`; `run-one.ts` races the same bound. */
  waitMs?: number;
  /** Default `LIVE_POLL_MS`. */
  pollMs?: number;
}

export function createLiveHumanBridge(options: LiveBridgeOptions): HumanBridge {
  const waitMs = options.waitMs ?? WEB_HUMAN_WAIT_MS;
  const pollMs = options.pollMs ?? LIVE_POLL_MS;
  return async ({ businessId, run, session, site, messenger, signal }) => {
    const runId = run.runId;
    const entered = await withBusiness(businessId, (db) => enterAwaitingHuman(db, runId, waitMs));
    if (!entered) return 'skipped';
    try {
      if (messenger !== null) {
        try {
          const sent = await bounded(
            messenger.send({ text: humanLinkText(site, options.dashboardBaseUrl, runId), jobId: run.jobId }),
            LIVE_SEND_DEADLINE_MS,
            signal,
          );
          if (sent === null) console.error(`[${businessId}] live view link: the send did not finish`);
          else if (!sent.ok) console.error(`[${businessId}] live view link not sent`, sent.error ?? '');
        } catch (error) {
          console.error(`[${businessId}] live view link not sent`, errText(error));
        }
      }
      const deadline = Date.now() + waitMs;
      while (!signal.aborted && Date.now() < deadline) {
        try {
          const frame = await bounded(session.frame(), LIVE_FRAME_DEADLINE_MS, signal);
          if (frame !== null) await withBusiness(businessId, (db) => writeLiveFrame(db, runId, frame));
        } catch (error) {
          // A frame that failed costs one second of picture, not the wait.
          console.error(`[${businessId}] live frame failed`, errText(error));
        }
        let commands: LiveCommand[] = [];
        try {
          commands = await withBusiness(businessId, (db) => takeLiveCommands(db, runId, waitMs));
        } catch (error) {
          console.error(`[${businessId}] live commands unreadable`, errText(error));
        }
        for (const command of commands) {
          if (command.kind === 'done') return 'solved';
          if (command.kind === 'skip') return 'skipped';
          try {
            if (command.kind === 'click') await session.clickAt(command.x, command.y);
            else await session.scroll(command.dy);
          } catch (error) {
            console.error(`[${businessId}] live command failed`, errText(error));
          }
        }
        await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())), signal);
      }
      return 'timeout';
    } finally {
      await withBusiness(businessId, (db) => leaveAwaitingHuman(db, runId)).catch((error: unknown) => {
        console.error(`[${businessId}] leaving the live view failed`, errText(error));
      });
    }
  };
}
