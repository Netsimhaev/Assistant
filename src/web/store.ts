/**
 * Storage for web research runs (migration 087): one row per question the
 * owner asked the assistant to look up on the open web, plus the screenshots
 * it kept. Every call goes through a `BusinessDb`, so RLS scopes it; the
 * `business_id` filter is still written out (two walls).
 *
 * State moves only by conditional UPDATE (`claimRun`, `setState`): two
 * schedulers or a late heartbeat can race, and the loser must see `false`/
 * `null`, never overwrite the winner.
 */
import { join } from 'node:path';
import { ulid } from 'ulid';
import { config } from '../config.js';
import type { BusinessDb } from '../db/pool.js';

export type ResearchState = 'queued' | 'running' | 'awaiting_human' | 'done' | 'interrupted' | 'failed';

/**
 * What a finished run found. Its shape is owned by the research agent's
 * parser (a later task); the store keeps it as opaque JSON.
 */
export type VerifiedFindings = Record<string, unknown>;

export interface ResearchRun {
  runId: string;
  jobId: string;
  question: string;
  constraints: string | null;
  maxSites: number;
  sendScreenshotTo: string | null;
  state: ResearchState;
  findings: VerifiedFindings | null;
  reason: string | null;
  searches: number;
  pages: number;
  leaseOwner: string | null;
  leaseUntil: Date | null;
  humanUntil: Date | null;
  screenshotJobId: string | null;
  createdAt: Date;
  finishedAt: Date | null;
  deliveredAt: Date | null;
}

interface RunRow {
  run_id: string;
  job_id: string;
  question: string;
  constraints: string | null;
  max_sites: number;
  send_screenshot_to: string | null;
  state: ResearchState;
  findings: VerifiedFindings | null;
  reason: string | null;
  searches: number;
  pages: number;
  lease_owner: string | null;
  lease_until: Date | null;
  human_until: Date | null;
  screenshot_job_id: string | null;
  created_at: Date;
  finished_at: Date | null;
  delivered_at: Date | null;
}

const COLUMNS = `run_id, job_id, question, constraints, max_sites, send_screenshot_to, state, findings, reason,
  searches, pages, lease_owner, lease_until, human_until, screenshot_job_id, created_at, finished_at, delivered_at`;

/** A lease not renewed within this long is stale (heartbeat is every 30 s). */
export const LEASE_SECONDS = 90;

function toRun(row: RunRow): ResearchRun {
  return {
    runId: row.run_id,
    jobId: row.job_id,
    question: row.question,
    constraints: row.constraints,
    maxSites: row.max_sites,
    sendScreenshotTo: row.send_screenshot_to,
    state: row.state,
    findings: row.findings,
    reason: row.reason,
    searches: row.searches,
    pages: row.pages,
    leaseOwner: row.lease_owner,
    leaseUntil: row.lease_until,
    humanUntil: row.human_until,
    screenshotJobId: row.screenshot_job_id,
    createdAt: row.created_at,
    finishedAt: row.finished_at,
    deliveredAt: row.delivered_at,
  };
}

export async function createRun(
  db: BusinessDb,
  input: { jobId: string; question: string; constraints: string | null; maxSites: number; sendScreenshotTo: string | null },
): Promise<ResearchRun> {
  const { rows } = await db.query<RunRow>(
    `INSERT INTO web_research_runs (business_id, run_id, job_id, question, constraints, max_sites, send_screenshot_to)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING ${COLUMNS}`,
    [db.businessId, ulid(), input.jobId, input.question, input.constraints, input.maxSites, input.sendScreenshotTo],
  );
  return toRun(rows[0]!);
}

/** `queued → running` once; a second claimer gets `null`. */
export async function claimRun(db: BusinessDb, runId: string, leaseOwner: string): Promise<ResearchRun | null> {
  const { rows } = await db.query<RunRow>(
    `UPDATE web_research_runs
        SET state = 'running', lease_owner = $3, lease_until = now() + make_interval(secs => $4)
      WHERE business_id = $1 AND run_id = $2 AND state = 'queued'
      RETURNING ${COLUMNS}`,
    [db.businessId, runId, leaseOwner, LEASE_SECONDS],
  );
  const row = rows[0];
  return row === undefined ? null : toRun(row);
}

/** Extends the lease; false when the run is gone, finished, or leased to someone else. */
export async function heartbeat(db: BusinessDb, runId: string, leaseOwner: string): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE web_research_runs SET lease_until = now() + make_interval(secs => $4)
      WHERE business_id = $1 AND run_id = $2 AND lease_owner = $3 AND state IN ('running', 'awaiting_human')`,
    [db.businessId, runId, leaseOwner, LEASE_SECONDS],
  );
  return (rowCount ?? 0) > 0;
}

export interface StatePatch {
  humanUntil?: Date | null;
  reason?: string | null;
  screenshotJobId?: string | null;
  deliveredAt?: Date | null;
  pages?: number;
}

/** Moves the run to `to` only if it is currently in one of `from`; false otherwise. */
export async function setState(
  db: BusinessDb,
  runId: string,
  from: ResearchState[],
  to: ResearchState,
  patch: StatePatch = {},
): Promise<boolean> {
  const sets = ['state = $4'];
  const params: unknown[] = [db.businessId, runId, from, to];
  const add = (column: string, value: unknown): void => {
    params.push(value);
    sets.push(`${column} = $${params.length}`);
  };
  if (patch.humanUntil !== undefined) add('human_until', patch.humanUntil);
  if (patch.reason !== undefined) add('reason', patch.reason);
  if (patch.screenshotJobId !== undefined) add('screenshot_job_id', patch.screenshotJobId);
  if (patch.deliveredAt !== undefined) add('delivered_at', patch.deliveredAt);
  if (patch.pages !== undefined) add('pages', patch.pages);
  const { rowCount } = await db.query(
    `UPDATE web_research_runs SET ${sets.join(', ')}
      WHERE business_id = $1 AND run_id = $2 AND state = ANY($3::text[])`,
    params,
  );
  return (rowCount ?? 0) > 0;
}

/** Ends the run with its findings. Only a run not already finished is touched. */
export async function saveFindings(
  db: BusinessDb,
  runId: string,
  findings: VerifiedFindings,
  state: 'done' | 'interrupted' | 'failed',
  reason: string | null,
): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE web_research_runs
        SET findings = $3, state = $4, reason = $5, finished_at = now(), lease_until = NULL
      WHERE business_id = $1 AND run_id = $2 AND state IN ('queued', 'running', 'awaiting_human')`,
    [db.businessId, runId, JSON.stringify(findings), state, reason],
  );
  return (rowCount ?? 0) > 0;
}

export async function insertScreenshot(
  db: BusinessDb,
  input: { runId: string; url: string; title: string; storedPath: string; sha256: string; shotId?: string },
): Promise<string> {
  // The runner picks the id first: the file is named after it before the row exists.
  const shotId = input.shotId ?? ulid();
  await db.query(
    `INSERT INTO web_screenshots (business_id, shot_id, run_id, url, title, stored_path, sha256)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [db.businessId, shotId, input.runId, input.url, input.title, input.storedPath, input.sha256],
  );
  return shotId;
}

/** Start of the charter-zone day, as SQL — the same expression the panel's spend-today uses. */
const DAY_START = `(date_trunc('day', now() AT TIME ZONE $2) AT TIME ZONE $2)`;

/** Runs created since local midnight in `timeZone` (the charter's zone). */
export async function runsToday(db: BusinessDb, timeZone: string): Promise<number> {
  const { rows } = await db.query<{ n: string }>(
    `SELECT count(*) AS n FROM web_research_runs WHERE business_id = $1 AND created_at >= ${DAY_START}`,
    [db.businessId, timeZone],
  );
  return Number(rows[0]?.n ?? 0);
}

/**
 * Searches made today: the sum of `searches` over runs CREATED today. A run
 * that straddles midnight counts all its searches on the day it started —
 * simple, and it errs toward counting early.
 */
export async function searchesToday(db: BusinessDb, timeZone: string): Promise<number> {
  const { rows } = await db.query<{ n: string }>(
    `SELECT coalesce(sum(searches), 0) AS n FROM web_research_runs
      WHERE business_id = $1 AND created_at >= ${DAY_START}`,
    [db.businessId, timeZone],
  );
  return Number(rows[0]?.n ?? 0);
}

export async function incrementSearches(db: BusinessDb, runId: string): Promise<void> {
  await db.query(
    `UPDATE web_research_runs SET searches = searches + 1 WHERE business_id = $1 AND run_id = $2`,
    [db.businessId, runId],
  );
}

/** Runs still marked live whose lease ran out — their worker is gone. */
export async function staleRuns(db: BusinessDb): Promise<ResearchRun[]> {
  const { rows } = await db.query<RunRow>(
    `SELECT ${COLUMNS} FROM web_research_runs
      WHERE business_id = $1 AND state IN ('running', 'awaiting_human') AND lease_until < now()
      ORDER BY created_at, run_id`,
    [db.businessId],
  );
  return rows.map(toRun);
}

/** Queued runs of this business, oldest first. */
export async function queuedRuns(db: BusinessDb, limit: number): Promise<ResearchRun[]> {
  const { rows } = await db.query<RunRow>(
    `SELECT ${COLUMNS} FROM web_research_runs
      WHERE business_id = $1 AND state = 'queued'
      ORDER BY created_at, run_id
      LIMIT $2`,
    [db.businessId, limit],
  );
  return rows.map(toRun);
}

/** Pages landed on — written when the run ends. */
export async function recordPages(db: BusinessDb, runId: string, pages: number): Promise<void> {
  await db.query(`UPDATE web_research_runs SET pages = $3 WHERE business_id = $1 AND run_id = $2`, [
    db.businessId,
    runId,
    pages,
  ]);
}

/**
 * The claim on delivering a finished run: stamps `delivered_at` once, BEFORE
 * anything is sent (the `action_updates` order — record first, then send). A
 * second deliverer — a sweep racing the runner, or a repeat call — gets
 * `false` and sends nothing. A crash between the claim and the sends loses
 * the message; it is never sent twice.
 */
export async function claimDelivery(db: BusinessDb, runId: string): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE web_research_runs SET delivered_at = now()
      WHERE business_id = $1 AND run_id = $2 AND delivered_at IS NULL
        AND state IN ('done', 'interrupted', 'failed')`,
    [db.businessId, runId],
  );
  return (rowCount ?? 0) > 0;
}

/** One stored screenshot row, for delivery. */
export interface StoredShot {
  shotId: string;
  runId: string;
  url: string;
  title: string;
  storedPath: string;
  sha256: string;
}

/** The named shots of one run, in the order asked for; a shot of another run is never returned. */
export async function loadShots(db: BusinessDb, runId: string, shotIds: readonly string[]): Promise<StoredShot[]> {
  if (shotIds.length === 0) return [];
  const { rows } = await db.query<{
    shot_id: string;
    run_id: string;
    url: string;
    title: string;
    stored_path: string;
    sha256: string;
  }>(
    `SELECT shot_id, run_id, url, title, stored_path, sha256 FROM web_screenshots
      WHERE business_id = $1 AND run_id = $2 AND shot_id = ANY($3::text[])`,
    [db.businessId, runId, [...shotIds]],
  );
  const byId = new Map(rows.map((r) => [r.shot_id, r]));
  return shotIds.flatMap((id) => {
    const r = byId.get(id);
    return r === undefined
      ? []
      : [{ shotId: r.shot_id, runId: r.run_id, url: r.url, title: r.title, storedPath: r.stored_path, sha256: r.sha256 }];
  });
}

/** The first `limit` shots one run took, in the order taken — for a run that died before it could say which mattered. */
export async function runShots(db: BusinessDb, runId: string, limit: number): Promise<StoredShot[]> {
  const { rows } = await db.query<{
    shot_id: string;
    run_id: string;
    url: string;
    title: string;
    stored_path: string;
    sha256: string;
  }>(
    `SELECT shot_id, run_id, url, title, stored_path, sha256 FROM web_screenshots
      WHERE business_id = $1 AND run_id = $2
      ORDER BY created_at, shot_id
      LIMIT $3`,
    [db.businessId, runId, limit],
  );
  return rows.map((r) => ({ shotId: r.shot_id, runId: r.run_id, url: r.url, title: r.title, storedPath: r.stored_path, sha256: r.sha256 }));
}

export async function loadRun(db: BusinessDb, runId: string): Promise<ResearchRun | null> {
  const { rows } = await db.query<RunRow>(
    `SELECT ${COLUMNS} FROM web_research_runs WHERE business_id = $1 AND run_id = $2`,
    [db.businessId, runId],
  );
  const row = rows[0];
  return row === undefined ? null : toRun(row);
}

/**
 * Binds the run to the job that asks to send its screenshot — once. A run
 * already bound (a second question, a race) answers false and nothing moves.
 */
export async function claimScreenshotJob(db: BusinessDb, runId: string, jobId: string): Promise<boolean> {
  const { rowCount } = await db.query(
    `UPDATE web_research_runs SET screenshot_job_id = $3
      WHERE business_id = $1 AND run_id = $2 AND screenshot_job_id IS NULL`,
    [db.businessId, runId, jobId],
  );
  return (rowCount ?? 0) > 0;
}

export interface BoundScreenshot {
  /** Absolute path under `DOCUMENT_ROOT` (`stored_path` is relative to it). */
  path: string;
  sha256: string;
  title: string;
  url: string;
}

/** A `web_screenshots` row of this business by id (no job binding — callers check that first). */
export async function screenshotById(db: BusinessDb, shotId: string): Promise<BoundScreenshot | null> {
  const { rows } = await db.query<{ stored_path: string; sha256: string; title: string; url: string }>(
    `SELECT stored_path, sha256, title, url FROM web_screenshots WHERE business_id = $1 AND shot_id = $2`,
    [db.businessId, shotId],
  );
  const row = rows[0];
  return row === undefined ? null : { path: join(config.documentRoot, row.stored_path), sha256: row.sha256, title: row.title, url: row.url };
}

/**
 * The screenshot `shotId` as `jobId` may send it — non-null ONLY when `jobId`
 * is the `screenshot_job_id` of the research run the shot belongs to, all in
 * this business. The one binding that lets an initiated WhatsApp carry a file
 * (Task 12): any other job, a shot of another run, or another business's row
 * answers null.
 */
export async function screenshotOfJob(db: BusinessDb, jobId: string, shotId: string): Promise<BoundScreenshot | null> {
  const { rows } = await db.query<{ stored_path: string; sha256: string; title: string; url: string }>(
    `SELECT s.stored_path, s.sha256, s.title, s.url
       FROM web_screenshots s
       JOIN web_research_runs r ON r.business_id = s.business_id AND r.run_id = s.run_id
      WHERE s.business_id = $1 AND s.shot_id = $3 AND r.screenshot_job_id = $2`,
    [db.businessId, jobId, shotId],
  );
  const row = rows[0];
  return row === undefined ? null : { path: join(config.documentRoot, row.stored_path), sha256: row.sha256, title: row.title, url: row.url };
}
