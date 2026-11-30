/**
 * One web research run, from claim to delivery (spec §6.1 step 4, §10.1–10.4).
 *
 * The runner (`runner.ts`) claims the row and calls this detached, outside
 * the business's scheduler pass and its deadline. In order:
 *
 *  1. **Signature at start.** `webSigned` (charter names `web` on the browser
 *     channel AND a live binding). Not signed → `failed`, "הדפדפן נותק", the
 *     browser never opens, the owner is told.
 *  2. A fresh proxy and a fresh research browser.
 *  3. **Heartbeat** every 30 s. A heartbeat that finds the lease gone (another
 *     process swept the row, Review Focus 3) aborts at once, and this worker
 *     neither saves nor delivers — the sweeper already did.
 *  4. **Before every tool call**, on a connection of its own: the signature
 *     again and the kill switch (`checkKillSwitch(db, 'ops.web', true)`).
 *     Either failing STOPS the run (Review Focus 4): that call and every one
 *     after it is refused with a sentence telling the agent to return its
 *     findings now, and after a grace period the agent is hard-aborted.
 *     The run ends `interrupted` with whatever it verified.
 *  5. **The first read of third-party text** — a search result or a page —
 *     marks the job's `content_ingested` and flips the gate binding's
 *     provenance to `open_web` for the rest of the run (§10.1). Before the
 *     read, never after: the direction that is safe to get wrong.
 *  6. Searches count against `webSearchesPerDay` (0 = off) BEFORE the call;
 *     over the cap is a refusal the agent reads, never a crash.
 *  7. The overall bound `WEB_RESEARCH_TIMEOUT_MS`, paused while a human is
 *     asked to help (Task 10's live view), is a soft stop like step 4.
 *  8. `verifyFindings` (the code decides what is shown), `saveFindings`,
 *     `deliverResearch`, and the screenshot follow-up (Task 12).
 *
 * **No connection is held across the run.** Every database touch is its own
 * `withBusiness`, and the gate binding LENDS a fresh connection to each
 * decision (`withDb`) rather than holding one for ten minutes.
 *
 * The browser and the proxy are closed as soon as the agent is done, before
 * the save and the delivery — always, whatever happened.
 */
import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ulid } from 'ulid';
import { loadActiveCharter } from '../charter/store.js';
import { withBusiness } from '../db/pool.js';
import type { TrustLevel } from '../domain/trust.js';
import { checkKillSwitch } from '../governance/killswitch.js';
import { loadJob, markContentIngested } from '../orchestrator/jobs.js';
import {
  ResearchToolRefusal,
  WEB_RESEARCH_MAX_PAGES,
  type ResearchGateBinding,
  type ResearchTools,
  type runWebResearcher,
} from '../sdk/web-researcher.js';
import { webShotDir } from '../tenancy/paths.js';
import { capFor, loadRuntimeSettings } from '../tenancy/runtime-settings.js';
import type { BossMessenger } from '../whatsapp/messenger.js';
import type { BrowserHost, BrowserSession, PageSnapshot } from './browser-host.js';
import { deliverResearch, NO_FINDINGS } from './deliver.js';
import type { EgressProxy } from './egress-proxy.js';
import { verifyFindings, type VerifiedFindings } from './findings.js';
import { topShots } from './render.js';
import { hostOf, PausableTimer, withSkippedCaptchas } from './run-helpers.js';
import type { SearchProvider } from './search.js';
import { webSigned } from './signature.js';
import {
  heartbeat,
  incrementSearches,
  insertScreenshot,
  recordPages,
  saveFindings,
  searchesToday,
  type ResearchRun,
} from './store.js';

/** The overall bound of a run (spec §6.2), paused while a human is asked to help. */
export const WEB_RESEARCH_TIMEOUT_MS = 600_000;
/** How often a running run renews its lease (stale after `LEASE_SECONDS`, 90 s). */
export const WEB_RESEARCH_HEARTBEAT_MS = 30_000;
/** The longest the run waits for the owner to solve a CAPTCHA (spec §6.7). */
export const WEB_HUMAN_WAIT_MS = 300_000;
/** After a stop, how long the agent has to return its findings before it is aborted. */
export const WEB_RESEARCH_STOP_GRACE_MS = 60_000;
/**
 * The most times one run may ask the owner for help (a CAPTCHA). Each ask is
 * a WhatsApp message to the owner and up to `WEB_HUMAN_WAIT_MS` of paused
 * clock, so an agent that keeps asking must not be able to keep pinging him.
 */
export const WEB_HUMAN_REQUESTS_PER_RUN = 2;

/** The browser connection is no longer signed and live (at start, or mid-run). */
export const SIGNATURE_LOST_HE = 'הדפדפן נותק';
/** The stored reason of an interrupted run; what the owner reads is chosen at delivery (ruling R5). */
export const INTERRUPTED_REASON_HE = 'המחקר נקטע';
export const BROWSER_FAILED_HE = 'הדפדפן לא נפתח';
export const UNREADABLE_HE = 'לא הצלחתי לקרוא את הממצאים שהסוכנת החזירה';
export const RESEARCH_ERROR_HE = 'המחקר נעצר בגלל תקלה';

/** What the agent reads once the run is stopping — every tool says it. */
const STOP_TEXT = 'research stopped — return your findings JSON now with what you have';
const SEARCH_OFF_TEXT = 'search is not configured — open sites directly';
const SEARCH_CAP_TEXT = 'the daily search limit is reached — open sites directly';
/** Refusals of `request_human`: nothing goes to the owner, the agent moves on. */
export const HUMAN_LIMIT_TEXT = 'no more help requests in this run — skip this site and continue with others';
export const HUMAN_SAME_SITE_TEXT = 'this site was already skipped in this run — do not ask again; continue with other sites';

/**
 * The live view (`live.ts`, Task 10) plugs in here; the default skips every
 * CAPTCHA site. `site` is the host the agent was last on (from a page — the
 * bridge cleans it); `messenger` is the owner seam of the pass that started
 * the run (null: no WhatsApp).
 */
export type HumanBridge = (input: {
  businessId: string;
  run: ResearchRun;
  session: BrowserSession;
  reason: string;
  site: string | null;
  messenger: BossMessenger | null;
  signal: AbortSignal;
}) => Promise<'solved' | 'skipped' | 'timeout'>;

export const SKIP_HUMAN: HumanBridge = async () => 'skipped';

/** The owner-update seams of the pass that started the run. */
export interface ResearchDelivery {
  messenger: BossMessenger | null;
  sendAlert?(subject: string, body: string): Promise<{ ok: boolean; error?: string }>;
}

export interface RunOneDeps {
  host: BrowserHost;
  search: SearchProvider | null;
  researcher: typeof runWebResearcher;
  proxy: () => Promise<EgressProxy>;
  dashboardBaseUrl: string;
  humanBridge: HumanBridge;
  /** Task 12: the "send the screenshot to …?" question, asked on the delivery's own messenger. */
  onScreenshotRequest: (businessId: string, run: ResearchRun, shotId: string, delivery: ResearchDelivery) => Promise<void>;
  leaseOwner: string;
  timeoutMs: number;
  heartbeatMs: number;
  stopGraceMs: number;
  /** How long a human may take before `request_human` answers 'timeout' (`WEB_HUMAN_WAIT_MS`). */
  humanWaitMs: number;
  /**
   * Whether the business is still registered and active. The status lives in
   * the platform table `businesses`, which the app role cannot read, so the
   * scheduler process injects it (`run-scheduler.ts`, via `src/tenancy/`).
   * A suspended (or deleted) business stops its runs at the next tool call.
   */
  isBusinessActive: (businessId: string) => Promise<boolean>;
}

/**
 * The runner's handle on a run in flight: `stop` is set once the run can be
 * stopped; a stop asked for before then is remembered in `requested` and
 * applied as soon as it can be.
 */
export interface RunControl {
  requested: string | null;
  stop: ((why: string) => void) | null;
}

async function finish(
  deps: RunOneDeps,
  businessId: string,
  run: ResearchRun,
  delivery: ResearchDelivery,
  outcome: { findings: VerifiedFindings; state: 'done' | 'interrupted' | 'failed'; reason: string | null; pages: number },
): Promise<void> {
  const saved = await withBusiness(businessId, async (db) => {
    const ok = await saveFindings(db, run.runId, outcome.findings as unknown as Record<string, unknown>, outcome.state, outcome.reason);
    if (ok) await recordPages(db, run.runId, outcome.pages);
    return ok;
  });
  // Someone else ended it (a sweep after a lost lease): theirs to deliver.
  if (!saved) return;
  const final: ResearchRun = { ...run, state: outcome.state, reason: outcome.reason };
  // A scope, not a held connection: no connection is held across the sends.
  await deliverResearch((fn) => withBusiness(businessId, fn), final, outcome.findings, {
    messenger: delivery.messenger,
    notify: delivery.sendAlert !== undefined ? { sendAlert: delivery.sendAlert } : null,
    dashboardBaseUrl: deps.dashboardBaseUrl,
  });
  if (run.sendScreenshotTo !== null && outcome.state !== 'failed') {
    const shotId = topShots(outcome.findings, 1)[0];
    if (shotId !== undefined) {
      try {
        await deps.onScreenshotRequest(businessId, final, shotId, delivery);
      } catch (error) {
        console.error('web research screenshot request failed', error instanceof Error ? error.message : error);
      }
    }
  }
}

export async function runOne(
  deps: RunOneDeps,
  businessId: string,
  run: ResearchRun,
  delivery: ResearchDelivery,
  control: RunControl = { requested: null, stop: null },
): Promise<void> {
  const start = await withBusiness(businessId, async (db) => {
    if (!(await webSigned(db))) return null;
    const active = await loadActiveCharter(db);
    if (active === null) return null;
    const job = await loadJob(db, run.jobId);
    const settings = await loadRuntimeSettings(db);
    return {
      bundle: active.bundle,
      timeZone: active.charter.identity.timezone,
      // A job that cannot be found stamps the lowest trust, never the highest.
      provenance: (job?.provenance ?? 'open_web') as TrustLevel,
      searchCap: capFor(settings, 'webSearchesPerDay'),
    };
  });
  if (start === null) {
    await finish(deps, businessId, run, delivery, { findings: NO_FINDINGS, state: 'failed', reason: SIGNATURE_LOST_HE, pages: 0 });
    return;
  }

  let proxy: EgressProxy | null = null;
  let session: BrowserSession | null = null;
  try {
    proxy = await deps.proxy();
    session = await deps.host.open({ proxyPort: proxy.port, maxPages: WEB_RESEARCH_MAX_PAGES });
  } catch (error) {
    console.error('web research browser failed to open', error instanceof Error ? error.message : error);
    await session?.close().catch(() => undefined);
    await proxy?.close().catch(() => undefined);
    await finish(deps, businessId, run, delivery, { findings: NO_FINDINGS, state: 'failed', reason: BROWSER_FAILED_HE, pages: 0 });
    return;
  }
  const browser = session;

  const controller = new AbortController();
  let stopReason: string | null = null;
  let leaseLost = false;
  let graceTimer: ReturnType<typeof setTimeout> | null = null;
  // The human wait in flight, if any: a stop or a lost lease ends it at once.
  let humanWait: AbortController | null = null;
  controller.signal.addEventListener('abort', () => humanWait?.abort(), { once: true });
  const stop = (why: string): void => {
    if (stopReason !== null) return;
    stopReason = why;
    humanWait?.abort();
    graceTimer = setTimeout(() => controller.abort(), deps.stopGraceMs);
  };
  const timer = new PausableTimer(deps.timeoutMs, () => stop('timeout'));
  control.stop = stop;
  if (control.requested !== null) stop(control.requested);

  const beat = setInterval(() => {
    void withBusiness(businessId, (db) => heartbeat(db, run.runId, deps.leaseOwner))
      .then((ok) => {
        if (!ok && !leaseLost) {
          leaseLost = true;
          controller.abort();
        }
      })
      // A database hiccup: the lease has 90 s; the next beat tries again.
      .catch(() => undefined);
  }, deps.heartbeatMs);

  const binding: ResearchGateBinding = {
    agent: 'ops.web',
    bundle: start.bundle,
    provenance: start.provenance,
    counterpartyTags: [],
    rampLevel: 'draft_only',
    jobId: run.jobId,
    documentRoot: null,
    withDb: (fn) => withBusiness(businessId, fn),
  };

  const guard = async (): Promise<void> => {
    if (leaseLost || stopReason !== null) throw new ResearchToolRefusal(STOP_TEXT);
    const check = await withBusiness(businessId, async (db) => ({
      signed: await webSigned(db),
      kill: await checkKillSwitch(db, 'ops.web', true),
    }));
    // Off the business connection: the status read is the platform pool's.
    if (!(await deps.isBusinessActive(businessId))) {
      stop('business_inactive');
      throw new ResearchToolRefusal(STOP_TEXT);
    }
    if (!check.signed) {
      stop('signature');
      throw new ResearchToolRefusal(STOP_TEXT);
    }
    if (check.kill.blocked) {
      stop('kill_switch');
      throw new ResearchToolRefusal(STOP_TEXT);
    }
  };

  const markRead = async (): Promise<void> => {
    if (binding.provenance === 'open_web') return;
    await withBusiness(businessId, (db) => markContentIngested(db, run.jobId));
    binding.provenance = 'open_web';
  };

  const shots = new Set<string>();
  const skippedHosts = new Set<string>();
  let humanRequests = 0;
  let lastUrl: string | null = null;
  const seen = (s: PageSnapshot): PageSnapshot => {
    lastUrl = s.url;
    return s;
  };

  const tools: ResearchTools = {
    search: async (query) => {
      await guard();
      const provider = deps.search;
      if (provider === null) throw new ResearchToolRefusal(SEARCH_OFF_TEXT);
      const allowed = await withBusiness(businessId, async (db) => {
        if (start.searchCap === 0) return false;
        if ((await searchesToday(db, start.timeZone)) >= start.searchCap) return false;
        // Counted before the call: a search that fails still spent the slot.
        await incrementSearches(db, run.runId);
        return true;
      });
      if (!allowed) throw new ResearchToolRefusal(SEARCH_CAP_TEXT);
      await markRead();
      return provider.search(query, { count: 8, lang: 'he', country: 'IL' });
    },
    navigate: async (url) => {
      await guard();
      await markRead();
      return seen(await browser.navigate(url));
    },
    snapshot: async () => {
      await guard();
      await markRead();
      return seen(await browser.snapshot());
    },
    navClick: async (ref) => {
      await guard();
      await markRead();
      return seen(await browser.navClick(ref));
    },
    screenshot: async () => {
      await guard();
      const shotId = ulid();
      const { png, url, title } = await browser.screenshot();
      const dir = join(webShotDir(businessId), run.runId);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, `${shotId}.png`), png);
      await withBusiness(businessId, (db) =>
        insertScreenshot(db, {
          shotId,
          runId: run.runId,
          url,
          title,
          // Relative to DOCUMENT_ROOT, like `documents.stored_path`.
          storedPath: join('web', businessId, run.runId, `${shotId}.png`),
          sha256: createHash('sha256').update(png).digest('hex'),
        }),
      );
      shots.add(shotId);
      return { shotId };
    },
    requestHuman: async (reason) => {
      await guard();
      // Both refusals send nothing to the owner: the agent reads them and moves on.
      const currentHost = lastUrl === null ? null : hostOf(lastUrl);
      if (currentHost !== null && skippedHosts.has(currentHost)) throw new ResearchToolRefusal(HUMAN_SAME_SITE_TEXT);
      if (humanRequests >= WEB_HUMAN_REQUESTS_PER_RUN) throw new ResearchToolRefusal(HUMAN_LIMIT_TEXT);
      humanRequests += 1;
      timer.pause();
      let outcome: 'solved' | 'skipped' | 'timeout';
      // Raced against the human wait: a bridge that never answers cannot hold the run.
      let waitTimer: ReturnType<typeof setTimeout> | undefined;
      // Its own signal: whichever way the wait ends, the bridge is told to stop
      // relaying (it cleans up its live rows and puts the run back by itself).
      const wait = new AbortController();
      humanWait = wait;
      if (controller.signal.aborted) wait.abort();
      try {
        outcome = await Promise.race([
          deps.humanBridge({
            businessId,
            run,
            session: browser,
            reason,
            site: lastUrl === null ? null : hostOf(lastUrl),
            messenger: delivery.messenger,
            signal: wait.signal,
          }),
          new Promise<'timeout'>((resolve) => {
            waitTimer = setTimeout(() => resolve('timeout'), deps.humanWaitMs);
          }),
        ]);
      } finally {
        if (waitTimer !== undefined) clearTimeout(waitTimer);
        wait.abort();
        humanWait = null;
        timer.start();
      }
      if (outcome !== 'solved' && lastUrl !== null) {
        const host = hostOf(lastUrl);
        if (host !== null) skippedHosts.add(host);
      }
      return outcome;
    },
  };

  let raw: string | null = null;
  let visited: ReadonlyMap<string, string> = new Map();
  let pages = 0;
  try {
    timer.start();
    try {
      raw = (
        await deps.researcher({
          question: run.question,
          constraints: run.constraints,
          maxSites: run.maxSites,
          tools,
          binding,
          signal: controller.signal,
        })
      ).raw;
    } catch (error) {
      if (stopReason === null && !leaseLost) {
        console.error('web research agent failed', error instanceof Error ? error.message : error);
      }
    }
    visited = new Map(browser.visited());
    pages = browser.pages();
  } finally {
    timer.clear();
    clearInterval(beat);
    if (graceTimer !== null) clearTimeout(graceTimer);
    await browser.close().catch(() => undefined);
    await proxy.close().catch(() => undefined);
  }

  if (leaseLost) return;

  const verified = raw === null ? null : verifyFindings(raw, { visited, shots });
  const readable = verified !== null && !('error' in verified) ? withSkippedCaptchas(verified, skippedHosts) : null;
  if (stopReason !== null) {
    await finish(deps, businessId, run, delivery, {
      findings: readable ?? NO_FINDINGS,
      state: 'interrupted',
      reason: INTERRUPTED_REASON_HE,
      pages,
    });
  } else if (readable !== null) {
    await finish(deps, businessId, run, delivery, { findings: readable, state: 'done', reason: null, pages });
  } else {
    await finish(deps, businessId, run, delivery, {
      findings: NO_FINDINGS,
      state: 'failed',
      reason: raw === null ? RESEARCH_ERROR_HE : UNREADABLE_HE,
      pages,
    });
  }
}
