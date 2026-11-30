/**
 * The background research runner — one per scheduler process (spec §10.2).
 *
 * `schedulerPass` only STARTS runs (`startQueued`) and sweeps dead ones
 * (`sweepStale`); a run itself (`runOne`) is a detached promise the runner
 * tracks, outside the business's pass and its deadline: a ten-minute browse
 * must not count against a pass that is bounded at two.
 *
 * **At most `WEB_RESEARCH_CONCURRENCY` (2) runs in this process**, across all
 * businesses — a Chromium tree per run is the cost. A slot is reserved before
 * the claim, so two `startQueued` calls in flight cannot overshoot.
 *
 * **A stale lease is interrupted and delivered once (Review Focus 3).** A row
 * still `running`/`awaiting_human` whose lease ran out has no worker: its
 * process died. `saveFindings` ends it `interrupted` with nothing (the run's
 * verified findings exist only at its end, and a crash never reached it) and
 * only the sweeper that won that conditional update delivers — through
 * `claimDelivery`, so even two winners could not send twice. A run of THIS
 * runner is never swept by it: its own heartbeat decides its fate.
 *
 * `drain()` waits for every run in flight; the process calls it on shutdown.
 */
import { hostname } from 'node:os';
import { ulid } from 'ulid';
import { withBusiness } from '../db/pool.js';
import type { runWebResearcher } from '../sdk/web-researcher.js';
import type { BrowserHost } from './browser-host.js';
import { deliverResearch, NO_FINDINGS } from './deliver.js';
import type { EgressProxy } from './egress-proxy.js';
import {
  INTERRUPTED_REASON_HE,
  runOne,
  SKIP_HUMAN,
  WEB_HUMAN_WAIT_MS,
  WEB_RESEARCH_HEARTBEAT_MS,
  WEB_RESEARCH_STOP_GRACE_MS,
  WEB_RESEARCH_TIMEOUT_MS,
  type HumanBridge,
  type ResearchDelivery,
  type RunControl,
} from './run-one.js';
import type { SearchProvider } from './search.js';
import { clearLiveRows } from './live.js';
import { claimRun, queuedRuns, saveFindings, staleRuns, type ResearchRun } from './store.js';

export { SIGNATURE_LOST_HE } from './run-one.js';
export type { HumanBridge, ResearchDelivery } from './run-one.js';

/** Runs at once in one process (spec §10.2). */
export const WEB_RESEARCH_CONCURRENCY = 2;

const NO_DELIVERY: ResearchDelivery = { messenger: null };

export interface ResearchRunnerDeps {
  host: BrowserHost;
  search: SearchProvider | null;
  researcher: typeof runWebResearcher;
  proxy: () => Promise<EgressProxy>;
  concurrency?: number;
  /** The dashboard base the delivery links to (`ServerRuntime.dashboardBaseUrl`). */
  dashboardBaseUrl?: string;
  /** The CAPTCHA live view (`createLiveHumanBridge`, `live.ts`). Default: every CAPTCHA site is skipped. */
  humanBridge?: HumanBridge;
  /** Task 12's "send the screenshot to …?" question. Default: nothing. */
  onScreenshotRequest?: (businessId: string, run: ResearchRun, shotId: string, delivery: ResearchDelivery) => Promise<void>;
  /** Test seams; production leaves them unset. */
  timeoutMs?: number;
  heartbeatMs?: number;
  stopGraceMs?: number;
  humanWaitMs?: number;
  /**
   * Whether the business is still active (`run-scheduler.ts` builds it from
   * `getBusiness` in `src/tenancy/`). Required: a runner that cannot tell
   * would keep researching for a suspended business.
   */
  isBusinessActive: (businessId: string) => Promise<boolean>;
}

export interface ResearchRunner {
  /** Claims and starts queued runs of this business while slots are free. Returns how many started. */
  startQueued(businessId: string, delivery?: ResearchDelivery): Promise<number>;
  /** Ends this business's runs whose lease ran out, and delivers each once. Returns how many it ended. */
  sweepStale(businessId: string, delivery?: ResearchDelivery): Promise<number>;
  active(): number;
  /**
   * Soft-stops every run in flight (shutdown): each refuses its next tool,
   * the agent returns what it has, and the run ends `interrupted` with its
   * own findings. Call `drain()` after it.
   */
  stopAll(reason: string): void;
  drain(): Promise<void>;
}

export function createResearchRunner(deps: ResearchRunnerDeps): ResearchRunner {
  const concurrency = deps.concurrency ?? WEB_RESEARCH_CONCURRENCY;
  const leaseOwner = `${hostname()}:${process.pid}:${ulid()}`;
  const dashboardBaseUrl = deps.dashboardBaseUrl ?? '';
  const running = new Map<string, { work: Promise<void>; control: RunControl }>();
  let reserved = 0;

  const runDeps = {
    host: deps.host,
    search: deps.search,
    researcher: deps.researcher,
    proxy: deps.proxy,
    dashboardBaseUrl,
    humanBridge: deps.humanBridge ?? SKIP_HUMAN,
    onScreenshotRequest: deps.onScreenshotRequest ?? (async () => undefined),
    leaseOwner,
    timeoutMs: deps.timeoutMs ?? WEB_RESEARCH_TIMEOUT_MS,
    heartbeatMs: deps.heartbeatMs ?? WEB_RESEARCH_HEARTBEAT_MS,
    stopGraceMs: deps.stopGraceMs ?? WEB_RESEARCH_STOP_GRACE_MS,
    humanWaitMs: deps.humanWaitMs ?? WEB_HUMAN_WAIT_MS,
    isBusinessActive: deps.isBusinessActive,
  };

  const free = (): number => concurrency - running.size - reserved;

  return {
    async startQueued(businessId, delivery = NO_DELIVERY) {
      if (free() <= 0) return 0;
      const candidates = await withBusiness(businessId, (db) => queuedRuns(db, free()));
      let started = 0;
      for (const candidate of candidates) {
        if (free() <= 0) break;
        reserved += 1;
        let claimed: ResearchRun | null;
        try {
          claimed = await withBusiness(businessId, (db) => claimRun(db, candidate.runId, leaseOwner));
        } finally {
          reserved -= 1;
        }
        if (claimed === null) continue;
        const run = claimed;
        const control: RunControl = { requested: null, stop: null };
        const work = runOne(runDeps, businessId, run, delivery, control)
          .catch((error: unknown) => {
            // The heartbeat stops with the run; a sweep ends the row after its lease.
            console.error(`[${businessId}] web research run failed`, error instanceof Error ? error.message : error);
          })
          .finally(() => {
            running.delete(run.runId);
          });
        running.set(run.runId, { work, control });
        started += 1;
      }
      return started;
    },

    async sweepStale(businessId, delivery = NO_DELIVERY) {
      const stale = await withBusiness(businessId, (db) => staleRuns(db));
      let ended = 0;
      for (const run of stale) {
        if (running.has(run.runId)) continue;
        // One run at a time, each caught: one failure must not leave the rest unswept.
        try {
          const won = await withBusiness(businessId, (db) =>
            saveFindings(db, run.runId, NO_FINDINGS as unknown as Record<string, unknown>, 'interrupted', INTERRUPTED_REASON_HE),
          );
          if (!won) continue;
          ended += 1;
          // A dead worker never ran its bridge's cleanup: its live rows go with the run.
          await withBusiness(businessId, (db) => clearLiveRows(db, run.runId)).catch(() => undefined);
          // A scope, not a held connection: no connection is held across the sends.
          await deliverResearch(
            (fn) => withBusiness(businessId, fn),
            { ...run, state: 'interrupted', reason: INTERRUPTED_REASON_HE },
            NO_FINDINGS,
            {
              messenger: delivery.messenger,
              notify: delivery.sendAlert !== undefined ? { sendAlert: delivery.sendAlert } : null,
              dashboardBaseUrl,
            },
          );
        } catch (error) {
          console.error(`[${businessId}] web research sweep of a run failed`, error instanceof Error ? error.message : error);
        }
      }
      return ended;
    },

    active: () => running.size,

    stopAll(reason) {
      for (const { control } of running.values()) {
        if (control.stop !== null) control.stop(reason);
        else control.requested = reason;
      }
    },

    async drain() {
      while (running.size > 0) {
        await Promise.allSettled([...running.values()].map((r) => r.work));
      }
    },
  };
}
