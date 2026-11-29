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
import { withBusiness, type BusinessDb } from '../db/pool.js';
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

/** `running → awaiting_human`, `human_until` on the database clock. False when the run is not running. */
export async function enterAwaitingHuman(db: BusinessDb, runId: string, waitMs: number): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE web_research_runs
        SET state = 'awaiting_human', human_until = now() + make_interval(secs => $3)
      WHERE business_id = $1 AND run_id = $2 AND state = 'running'`,
    [db.businessId, runId, waitMs / 1000],
  );
  return (rowCount ?? 0) > 0;
}

/** Deletes the run's live rows and moves it back `awaiting_human → running` (conditional). */
export async function leaveAwaitingHuman(db: BusinessDb, runId: string): Promise<void> {
  await db.query(`DELETE FROM web_live_frames WHERE business_id = $1 AND run_id = $2`, [db.businessId, runId]);
  await db.query(`DELETE FROM web_live_commands WHERE business_id = $1 AND run_id = $2`, [db.businessId, runId]);
  await db.query(
    `UPDATE web_research_runs SET state = 'running', human_until = NULL
      WHERE business_id = $1 AND run_id = $2 AND state = 'awaiting_human'`,
    [db.businessId, runId],
  );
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

/** Claims every unconsumed command of the run, oldest first. Each is returned to exactly one caller. */
export async function takeLiveCommands(db: BusinessDb, runId: string): Promise<LiveCommand[]> {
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
      RETURNING command_id, kind, x, y, dy, created_at`,
    [db.businessId, runId],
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

/** The dashboard's write: one command. `command_id` is a ULID, so ties on `created_at` keep insertion order. */
export async function insertLiveCommand(db: BusinessDb, runId: string, command: LiveCommand): Promise<void> {
  await db.query(
    `INSERT INTO web_live_commands (business_id, command_id, run_id, kind, x, y, dy)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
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
          const sent = await messenger.send({ text: humanLinkText(site, options.dashboardBaseUrl, runId), jobId: run.jobId });
          if (!sent.ok) console.error(`[${businessId}] live view link not sent`, sent.error ?? '');
        } catch (error) {
          console.error(`[${businessId}] live view link not sent`, errText(error));
        }
      }
      const deadline = Date.now() + waitMs;
      while (!signal.aborted && Date.now() < deadline) {
        try {
          const frame = await session.frame();
          await withBusiness(businessId, (db) => writeLiveFrame(db, runId, frame));
        } catch (error) {
          // A frame that failed costs one second of picture, not the wait.
          console.error(`[${businessId}] live frame failed`, errText(error));
        }
        let commands: LiveCommand[] = [];
        try {
          commands = await withBusiness(businessId, (db) => takeLiveCommands(db, runId));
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
