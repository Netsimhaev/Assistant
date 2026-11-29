/**
 * What `run-scheduler.ts` prints after every pass.
 *
 * Pulled into its own module (Task 10 fix round 1, F4) so it can be imported
 * by a test without importing `run-scheduler.ts` itself — that file runs
 * side-effecting top-level code the moment it is loaded (`buildServerRuntime()`,
 * `startScheduler()` over `runAllBusinesses`, `process.on`), which a unit
 * test on `logErrored` alone must not trigger. `run-scheduler.ts` imports
 * this and calls it; nothing else changes about how or when it runs.
 */
import type { SchedulerPassResult } from './scheduler.js';
import type { TenantPassReport } from './tenants.js';

/**
 * A job stuck in `execute` — one `runDueJobs` threw on, one with no plan
 * bound, one permanently rejected (`no_active_charter`, `job_not_executable`,
 * a malformed plan, …), or one whose phase moved out from under the lock —
 * never reaches `onError`; `runDueJobs` isolates every one of these into its
 * own bucket on `RunDueResult` instead (see that interface's docblock). Under
 * `ORDER BY updated_at ASC` a job that cannot advance sorts first on every
 * pass, so with enough such jobs the `LIMIT 20` window fills up and no other
 * job of that business runs at all. `errored` alone reported none of this:
 * `unbound` and a rejected `ran` entry were silent forever, and `phaseMoved`
 * was silent for the one pass it happened on. Surfacing all four is what this
 * function does.
 *
 * One of the four no longer starves the window: an unbound job is now moved
 * to `failed` by `runDueJobs` itself before it reaches this bucket (I2, see
 * `RunDueResult.unbound`), so it is reported once and then gone. The other
 * three still sit where they were — a permanently rejected `ran` entry and a
 * job `runDueJobs` threw on both keep their frozen `updated_at`, and deciding
 * a terminal disposition for those (an attempt counter, a dead-letter phase)
 * is still a policy call for its own change.
 */
export function logErrored(result: SchedulerPassResult, businessId: string | null): void {
  // Every line names the business it is about once the scheduler runs more
  // than one (spec §5.3). `null` — said, not omitted — is a pass reported on
  // its own (the tests of this module). Shadowing `console` keeps each line
  // below as it was.
  const prefix = businessId === null ? '' : `[${businessId}] `;
  const console = {
    log: (message: string): void => globalThis.console.log(`${prefix}${message}`),
    error: (message: string): void => globalThis.console.error(`${prefix}${message}`),
  };
  // A folder that is missing, unreadable, or blocked by a plain file where a
  // directory belongs (see `scheduler.ts`'s docblock above `schedulerPass`)
  // is recorded here, once per pass for as long as it persists — never
  // thrown, because a broken inbox must not stop the approvals and plans
  // below it from running.
  if (result.scanError !== null) {
    console.error(`document inbox scan failed: ${result.scanError}`);
  }
  // The mailbox poll: a thrown pass, or a provider failure the poll itself
  // reported. `mail === null` is "no mailbox connected", not a failure.
  if (result.mailError !== null) {
    console.error(`mailbox poll failed: ${result.mailError}`);
  }
  // External systems (Stage D): the scan and the learning loop. A thrown
  // stage, and every per-system warning (an unreadable charter, a system
  // whose scan or learning faulted) — codes and class names only, never
  // provider text.
  if (result.externalScanError !== null) console.error(`external scan failed: ${result.externalScanError}`);
  for (const warning of result.externalScan?.warnings ?? []) console.error(`external scan: ${warning}`);
  if (result.externalLearnError !== null) console.error(`external learning failed: ${result.externalLearnError}`);
  for (const warning of result.externalLearn?.warnings ?? []) console.error(`external learning: ${warning}`);
  // Mail body retention (`mail-retention.ts`): a failed pass leaves bodies
  // past their year in place until the next one succeeds.
  if (result.mailRetentionError !== null) {
    console.error(`mail body retention failed: ${result.mailRetentionError}`);
  }
  // Screenshot retention (`web/retention.ts`): a failed pass leaves shots past
  // their 90 days in place until the next one succeeds.
  if (result.screenshotRetentionError !== null) {
    console.error(`screenshot retention failed: ${result.screenshotRetentionError}`);
  }
  // Boss-command confirmations: the expiry statement or the settle sweep's
  // query threw. Nothing is lost — expiry and the sweep both read the record
  // again next pass, and the sweep closes, runs or fails every job parked in
  // `plan` on a non-pending confirmation, however many passes it missed.
  if (result.expiredConfirmationsError !== null) {
    console.error(`confirmation expiry failed: ${result.expiredConfirmationsError}`);
  }
  // One job the sweep could not move this pass; it is found again next pass.
  for (const job of result.settledConfirmations.errored) {
    console.error(`confirmation for job ${job.jobId} could not be settled: ${job.error}`);
  }
  // Boss-command re-asks (`command-reask.ts`): a job that threw is found
  // again next pass; one with no WhatsApp channel is listed on the dashboard.
  if (result.reaskError !== null) {
    console.error(`command re-ask failed: ${result.reaskError}`);
  }
  for (const job of result.reasked.errored) {
    console.error(`command job ${job.jobId} could not be re-asked: ${job.error}`);
  }
  if (result.reasked.notConnected > 0 || result.reasked.sendFailed > 0 || result.reasked.tooLong > 0) {
    console.error(
      `${result.reasked.notConnected + result.reasked.sendFailed + result.reasked.tooLong} re-ask question(s) did not reach WhatsApp — the dashboard lists them`,
    );
  }
  if (result.mail !== null && result.mail.status !== 'ok') {
    console.error(`mailbox poll: ${result.mail.status}${result.mail.error !== undefined ? ` (${result.mail.error})` : ''}`);
  }
  // A gap is mail that will never be read (no backfill) — an operator must
  // see it the pass it happens; the audit row (`mail_cursor_gap`) keeps it.
  if (result.mail?.gap === true) {
    console.error('mailbox cursor expired and was re-taken: mail that arrived in between was not read');
  }
  // Spec §2.6: "no WhatsApp notices" must not look like "nothing to notify".
  if (result.mail !== null && result.mail.unnotified > 0) {
    console.log(`${result.mail.unnotified} mail(s) from people had no WhatsApp channel to notify the owner on`);
  }
  // `ConductResult.verificationFailed` (fix round 1's Important 3) is exactly
  // this file's own rule applied to a bucket that, until now, had no printer
  // at all: "visible, unlike a bare swallow" was true only to a test.
  // `conduct` is `null` when no document inbox is configured, in which case
  // there is nothing to have failed.
  if (result.conduct !== null && result.conduct.verificationFailed > 0) {
    // Fix round 3, item 4(b): "see the audit trail" over-promised. A job that
    // reached `execute` before failing carries its own reason on the
    // transition that closed it (`beginVerification`'s own `reason:` string).
    // A job that never got that far — `createJob` itself threw — leaves no
    // job row at all, so there is no trail to point at; this count is the
    // only trace such a failure leaves.
    console.error(
      `${result.conduct.verificationFailed} card(s) this pass had gov.verify fail to open — ` +
        `a job that reached execute records why on its own failed transition; a failure inside ` +
        `createJob itself leaves no job to look up, and this count is the only trace of it`,
    );
  }
  // Delegation resumption's own buckets, same rule: a parent moved to
  // `failed` over corrupted bookkeeping (`resume-delegated.ts`'s
  // `failCorruptedParent`) or a parent freed only because its envelope's
  // deadline ran out are both facts an operator needs to see, not just a
  // count nobody reads.
  for (const parent of result.delegated.errored) {
    console.error(`delegation parent ${parent.jobId} errored: ${parent.error}`);
  }
  for (const jobId of result.delegated.timedOut) {
    console.error(`delegation parent ${jobId} woke on its envelope's deadline — its child never answered`);
  }
  for (const job of result.due.errored) {
    console.error(`job ${job.jobId} errored: ${job.error}`);
  }
  for (const jobId of result.due.unbound) {
    console.error(`job ${jobId} was in execute with no plan bound; moved to failed`);
  }
  for (const job of result.due.ran) {
    if (job.status === 'rejected') {
      console.error(`job ${job.jobId} rejected: ${job.detail ?? '(no detail)'}`);
    }
  }
  for (const jobId of result.due.phaseMoved) {
    console.error(`job ${jobId} moved out of execute between the scan and the lock`);
  }
  // The close pass has its own buckets, and the same rule applies to them:
  // one nobody prints is one that does not exist. A job stopped short of
  // `closed` is the only kind an operator can act on — a clean close is not
  // news, so `verified.closed` is deliberately silent.
  for (const job of result.verified.failed) {
    console.error(`job ${job.jobId} stopped before closing: ${job.detail}`);
  }
  for (const jobId of result.verified.unbound) {
    console.error(`job ${jobId} is in verify with no plan bound`);
  }
  for (const job of result.verified.errored) {
    console.error(`job ${job.jobId} errored while closing: ${job.error}`);
  }
  // Fix round 1, F2 — the text must say what actually happened, not just
  // "both loops skipped". `reportWhatsAppJobs` isolates per-candidate
  // failures into `ReportResult.errored` (below), but `reportCandidates`'
  // own `db.query` sits outside that loop and can itself reject — in which
  // case the door already ran to completion (`whatsappDoor` is non-null) and
  // only the report failed. The two cases are told apart on `whatsappDoor`,
  // the same signal `schedulerPass`'s own `whatsappMessenger` guard uses to
  // decide whether the report block even runs.
  if (result.whatsappError !== null) {
    if (result.whatsappDoor === null) {
      console.error(`WhatsApp loops skipped this pass: ${result.whatsappError}`);
    } else {
      console.error(`WhatsApp report failed after the door ran this pass: ${result.whatsappError}`);
    }
  }
  // Fix round B, finding 3 — `DoorResult.malformedSenderCount`'s own
  // docblock on why this is counted apart from `recordedOnly`: a
  // `senderNumber` the gateway handed up in a shape `authorityNumberKey`
  // cannot parse is a GATEWAY CONTRACT VIOLATION, not a stranger, and round
  // A's own finding (the wrong "bare international form" ledger
  // instruction) is exactly the drift this line exists to surface the
  // moment it happens, rather than on the day the owner wonders why he
  // never hears back.
  if (result.whatsappDoor !== null && result.whatsappDoor.malformedSenderCount > 0) {
    console.error(
      `${result.whatsappDoor.malformedSenderCount} WhatsApp message(s) this pass arrived with a ` +
        `senderNumber the gateway contract does not allow — check the gateway, not the sender`,
    );
  }
  // A boss-command confirmation the owner answered on WhatsApp that could not
  // be applied. He was told to retry on the dashboard, and the settle sweep
  // moves the job on; this is the only trace of why.
  if (result.whatsappDoor !== null) {
    for (const job of result.whatsappDoor.confirmErrored) {
      console.error(`WhatsApp confirmation for job ${job.jobId} could not be applied: ${job.error}`);
    }
  }
  // Task 8's own report-round ruling: counting `deferred` is what stops a job
  // permanently stuck on a crashed resume from becoming invisible silence —
  // but that justification is only true once something actually reads the
  // counter, which until this file printed it, nothing did. A single pass
  // with a few deferred candidates is routine (a decided-not-yet-resumed
  // race, resolved by the next pass); a count that keeps climbing pass after
  // pass is the pathological case this line exists to surface.
  if (result.whatsappReport !== null && result.whatsappReport.deferred > 0) {
    console.log(`${result.whatsappReport.deferred} WhatsApp-opened job(s) deferred this pass`);
  }
  if (result.whatsappReport !== null && result.whatsappReport.errored.length > 0) {
    for (const jobId of result.whatsappReport.errored) {
      console.error(`WhatsApp report for job ${jobId} errored — its own record could not be read`);
    }
  }
  // Same rule one pass further along. A class whose evaluation threw would
  // otherwise look exactly like a class with nothing due — it would simply
  // never promote, every pass, and say nothing. A move itself is not an
  // error, but it is a change to what the assistant may do unasked, so it is
  // worth a line an operator sees.
  if (result.autonomyError !== null) {
    console.error(`autonomy evaluation failed: ${result.autonomyError}`);
  }
  for (const actionClass of result.autonomy.errored) {
    console.error(`autonomy evaluation failed for ${actionClass}`);
  }
  for (const actionClass of result.autonomy.promoted) {
    console.log(`autonomy raised for ${actionClass}`);
  }
  for (const actionClass of result.autonomy.demoted) {
    console.log(`autonomy lowered for ${actionClass}`);
  }
  // Fix round 1, item 2 — the most serious gap this round found. `digest` is
  // `null` when the schedule is off, in which case there is nothing to have
  // failed; it is non-null and carries its OWN `errored` (not a sibling
  // top-level field, because `runDigests` fails per-kind-loop, not per-pass)
  // whenever `loadActiveCharter` threw inside it. Before this branch, an
  // installation with the digest switched on and a charter that cannot be
  // parsed failed on EVERY pass, forever, printing nothing — `run-scheduler.ts`
  // wires `logErrored` as the only reporting path in production, so a bucket
  // with no printer here is invisible there too. Same class of silent failure
  // the WhatsApp branch already closed twice (a duplicate-keyed alert the
  // mail server swallowed; a bridge warning indistinguishable from "nothing
  // to send") — this is the identical shape one module over.
  if (result.digest !== null && result.digest.errored !== null) {
    console.error(`digest failed: ${result.digest.errored}`);
  }
  // Shadow mode (H3): an update that failed or could not be sent is an
  // autonomous action the owner may not have heard about. The row still
  // exists and the screen still shows it, but an operator should know.
  if (result.actionUpdatesError !== null) {
    console.error(`action updates failed: ${result.actionUpdatesError}`);
  }
  if (result.actionUpdates.emailFailed > 0 || result.actionUpdates.whatsappFailed > 0) {
    console.error(
      `action updates: ${result.actionUpdates.emailFailed} email and ` +
        `${result.actionUpdates.whatsappFailed} WhatsApp send(s) failed this pass`,
    );
  }
  if (result.actionUpdates.skippedNotConnected > 0) {
    console.error(
      `action updates: ${result.actionUpdates.skippedNotConnected} send(s) skipped — ` +
        `a channel set to receive updates is not connected`,
    );
  }
  if (result.ledgerEvidenceError !== null) {
    console.error(`ledger evidence failed: ${result.ledgerEvidenceError}`);
  }
  if (result.ledgerError !== null) {
    console.error(`ledger pass failed: ${result.ledgerError}`);
  }
  if (result.meetingsError !== null) {
    console.error(`meetings sweep failed: ${result.meetingsError}`);
  }
  if (result.meetings !== null && result.meetings.errored.length > 0) {
    console.error(
      `meetings sweep: ${result.meetings.errored.length} meeting(s) errored: ` +
        result.meetings.errored.map((e) => `${e.meetingId}: ${e.error}`).join('; '),
    );
  }
  if (result.ledgerEvidence !== null && result.ledgerEvidence.errored.length > 0) {
    console.error(
      `ledger evidence: ${result.ledgerEvidence.errored.length} item(s) errored: ` +
        result.ledgerEvidence.errored.map((e) => `${e.itemId}: ${e.error}`).join('; '),
    );
  }
  if (result.ledger !== null && result.ledger.errored.length > 0) {
    console.error(
      `ledger pass: ${result.ledger.errored.length} item(s) errored: ` +
        result.ledger.errored.map((e) => `${e.itemId}: ${e.error}`).join('; '),
    );
  }
  // Web research (`src/web/runner.ts`): the sweep/start threw.
  if (result.webResearchError !== null) {
    console.error(`web research stage failed: ${result.webResearchError}`);
  }
  // Document cards returned after a failed delivery (`production/card.ts`).
  if (result.deliveriesReraisedError !== null) {
    console.error(`document card re-raise failed: ${result.deliveriesReraisedError}`);
  } else if (result.deliveriesReraised !== null) {
    for (const e of result.deliveriesReraised.errored) {
      console.error(`document card ${e.cardId} re-raise errored: ${e.error}`);
    }
  }
  // Document production (`src/production/loop.ts`). Three different facts,
  // and they must not read alike: it threw; it did not run at all (no
  // production tools on this server — every queued request waits); it ran.
  // A run with nothing to do is silent, like every other clean bucket here.
  if (result.documentProductionsError !== null) {
    console.error(`document production failed: ${result.documentProductionsError}`);
  } else if (result.documentProductions === null) {
    // Once per process: the condition is a fixed fact about this server, and
    // the line every 30s would bury everything else in the log.
    if (!productionNoticeLogged) {
      productionNoticeLogged = true;
      console.log(
        'document production did not run: production tools are not installed ' +
          '(DOCUMENT_SOFFICE_PATH / DOCUMENT_CHROMIUM_PATH) — each request fails with the tools reason',
      );
    }
  } else {
    const d = result.documentProductions;
    if (d.advanced > 0 || d.ready > 0 || d.failedChecks > 0 || d.failed > 0 || d.skipped > 0) {
      console.log(
        `document production: ${d.advanced} stage move(s), ${d.ready} ready, ` +
          `${d.failedChecks} stopped at checks, ${d.failed} failed, ${d.skipped} skipped`,
      );
    }
    for (const e of d.errored) console.error(`document production ${e.productionId} errored: ${e.error}`);
    for (const id of d.originJobMissing) {
      console.error(`document production ${id} finished, but its origin job no longer exists`);
    }
  }
}

let productionNoticeLogged = false;

/** Test seam: forget that the "did not run" line was printed. */
export function resetProductionNoticeForTests(): void {
  productionNoticeLogged = false;
}

/**
 * The one line `run-scheduler.ts` prints after every interval (spec §5.3):
 * `N businesses, ran X, failed Y, skipped Z` — plus a line per failed
 * business naming its id and how it failed (`threw` / `deadline`), and the
 * count the interval's budget did not reach. Business ids and counts only,
 * never anything a business's pass was holding: a pass that threw is
 * reported by kind, not by its error message.
 */
export function tenantPassTotal(report: TenantPassReport): number {
  return (
    report.ran.length +
    report.failed.length +
    report.skippedInFlight.length +
    report.skippedInactive.length +
    report.notReached.length
  );
}

export function tenantPassLines(report: TenantPassReport): string[] {
  const total = tenantPassTotal(report);
  const lines = [
    `${total} businesses, ran ${report.ran.length}, failed ${report.failed.length}, ` +
      `skipped ${report.skippedInFlight.length + report.skippedInactive.length}` +
      (report.notReached.length > 0 ? `, not reached ${report.notReached.length}` : ''),
  ];
  for (const f of report.failed) lines.push(`business ${f.businessId}: pass failed (${f.reason})`);
  for (const id of report.skippedInFlight) lines.push(`business ${id}: previous pass still running — skipped`);
  for (const id of report.skippedInactive) lines.push(`business ${id}: no longer active — skipped`);
  return lines;
}

/**
 * Whether an interval is worth a summary line: something failed, was
 * skipped or was not reached, or the number of businesses changed since the
 * last interval (`previousTotal`, null before the first). A quiet, healthy
 * interval prints nothing — a line every thirty seconds saying all is well
 * buries the one that says it is not.
 */
export function tenantPassIsNotable(report: TenantPassReport, previousTotal: number | null): boolean {
  return (
    report.failed.length > 0 ||
    report.skippedInFlight.length > 0 ||
    report.skippedInactive.length > 0 ||
    report.notReached.length > 0 ||
    tenantPassTotal(report) !== previousTotal
  );
}

/** Logs the interval when it is notable; returns the business count for the next call. */
export function logTenantPass(report: TenantPassReport, previousTotal: number | null): number {
  if (tenantPassIsNotable(report, previousTotal)) {
    const [summary, ...rest] = tenantPassLines(report);
    if (summary !== undefined) console.log(summary);
    for (const line of rest) console.error(line);
  }
  return tenantPassTotal(report);
}
