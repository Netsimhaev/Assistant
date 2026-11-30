/**
 * Turning "forget this" into exactly what will be deleted.
 *
 * Read-only, and that is the boundary that matters: `executeErasure` deletes
 * precisely what this returns and resolves nothing of its own. Anything this
 * function misses is not deleted, and anything it lists is shown to the owner
 * before a row is touched — which is what makes the preview the truth rather
 * than a decoration (spec §4.4).
 *
 * The anchor is searched in seven places (spec §4.3), and every match closes
 * over to the job or document that carries it, so dependent rows — readings,
 * proposals, extracted parts, step records — come along.
 *
 * **Migration 026 added three tables, and only one of them belongs here.**
 * `autonomy_marks.note` is owner-typed free text about one corrected step —
 * `src/governance/corrections.ts` files it against the job whose step was
 * wrong — and that text is not restricted to naming the counterparty the
 * step happened to be addressed to; a note about who was wrongly cc'd, or
 * who should have been contacted instead, can name someone the job's own
 * plan, title, instructions and authorizations never mention. It is content
 * about a person in exactly the sense `boss_instructions.text` already is,
 * and it is wired in below the same way `boss_instructions` is: BOTH as a
 * `job_id`-scoped deletion target below AND as a contact-anchor discovery
 * source of its own (the `autonomy_marks` query beside the `boss_instructions`
 * one), because a note is exactly the kind of free text that can be the only
 * place in a job that names the person being erased. `autonomy_mode` (one
 * row per business: the owner's dial position) and
 * `autonomy_events` (a promotion/demotion ledger whose `reason` column holds
 * only counts, e.g. "5 מתוך 6 הכרעות אחרונות (83%)") are facts about the
 * SYSTEM's own permissions, not about any counterparty — neither carries a
 * job id, a contact identifier, or any column a person's name could land in
 * during ordinary use. They are left unwired for the same reason
 * `autonomy_ramp` (migration 001) already is: there is nothing counterparty-
 * shaped in them to erase.
 *
 * **Migration 027 added two more, and both are deliberately out of scope.**
 * `credentials` holds a business's own connection secrets — the ciphertext
 * and nonce as `bytea`, plus a ref (`OFFICE_MAIL`), a key id and the platform
 * operator who wrote the row — and the key state (`server_key_state` since
 * migration 067, `credential_key_state` before it) holds one row saying which
 * master key is live. Not a column in either can hold a
 * counterparty's name, address or phone: there is no free text, no job id and
 * no contact identifier anywhere in them, and the secret itself is sealed
 * bytes rather than content about anyone. They are the business's own
 * configuration, so an erasure of a contact or a window has nothing to take
 * from them, and erasing them under a `business` anchor is not a thing this
 * planner offers — no anchor is business-wide. Recorded here rather than
 * assumed, because the standing rule is that a new table holding content must
 * be wired to the executor, and silence about a table is indistinguishable
 * from having forgotten it. Their TEXT columns do fall inside
 * `erasure-invariants.test.ts`'s schema-derived sweep like every other
 * table's — but that sweep can only notice a value it seeded, and nothing
 * seeds one here, so it is a backstop for a future column that received a
 * copy of a probed value, not a proof that these two are empty of content
 * today. The reasoning above is what carries that, and it has to be rechecked
 * if either table ever gains a free-text column.
 *
 * **Migration 028 added two more, and both belong here.** `agent_envelopes`
 * carries `payload` — the content of one agent's request to another, and the
 * ONLY column of this row that can name a counterparty at all: `context_refs`
 * is a closed union of four id-only pointers (`domain/envelope.ts`'s
 * `ContextRef`), `intent` is a registry key, and the rest are hashes,
 * generated ids or enums. `verification_verdicts` carries `verdict`, which
 * quotes the draft it checked. Both are wired below by job id
 * (`AGENT_ENVELOPES_ERASED_PREDICATE`, `VERIFICATION_VERDICTS_ERASED_PREDICATE`),
 * the same way `job_plans` already is. `agent_envelopes` IS also given a
 * discovery query of its own, beside `boss_instructions`'s: `payload` is the
 * calling plan step's own input, so for a plan-issued delegation it is
 * already found through `job_plans.plan` — but a delegation opened by calling
 * `requestHelp` directly, with no plan step behind it (Task 10), has no plan
 * text to be found by, and the discovery query is what reaches that case.
 * See `AGENT_ENVELOPES_ERASED_PREDICATE`'s own docblock for the full trace.
 * `verification_verdicts` got a writer in Task 10 (`gov-verify.ts`'s
 * `verifyDraft`) and a production-reachable WRITING BRANCH once the
 * verification loop closed: `assert.evaluate`'s handler
 * (`orchestrator/local-tools.ts`) resolves `know.reader`'s answer and calls
 * `verifyDraft` with it, so `saveVerdict` really does run. It therefore gets
 * a discovery query of its own beside `boss_instructions`'s — see
 * `VERIFICATION_VERDICTS_ERASED_PREDICATE`'s own docblock for why the answer
 * came out "yes, needed" rather than "no, already covered".
 *
 * **The same branch bound a plan to `gov.verify`'s job, and that opened a
 * DOCUMENT-anchor discovery gap this module had to close.** `conduct.ts`'s
 * `beginVerification` now binds a one-step plan whose input carries
 * `documentId`, the draft text and the question verbatim. A contact anchor
 * already reaches that job through the `job_plans.plan ILIKE` query below. A
 * document anchor did not: its only job discovery was a single query over
 * `proposals`, and the `gov.verify` job has no `proposals` row — so a
 * document-anchored erasure left the draft derived from that very document
 * sitting in `job_plans.plan`. The `job_plans` query added to the document
 * branch below is the closure, written the same positive way the contact
 * anchor's is.
 *
 * **Migration 036 added `whatsapp_messages`, and it is wired in below.**
 * `.sender_number`, `.body` and `.transcript` are content about a person in
 * exactly the sense `boss_instructions.text` already is. It is NOT scoped by
 * `job_id` alone the way `boss_instructions` is, because `whatsapp_messages
 * .job_id` is nullable where `boss_instructions.job_id` is `NOT NULL UNIQUE`:
 * an unclaimed inbound message (still `received`) or a message from a number
 * the business never opened a job for carries no job at all, and
 * `job_id = ANY($2)` alone would leave such a row as unreachable as the
 * orphan `approval_requests` card already was (N1, above). So the predicate
 * has the same three arms that card's does: `job_id = ANY($2)` for a message
 * tied to a job the anchor already found, a contact arm matching
 * `sender_number`/`body`/`transcript` directly for a message with none, and a
 * window arm matching `created_at` for the same reason — a window anchor
 * erases everything CREATED in it, claimed or not. The latter two arms are
 * gated on `job_id IS NULL` (fix round 1, Critical 1) — exactly like
 * `APPROVAL_REQUESTS_MATCHED`'s own second arm — because a message that DOES
 * have a job must be reached only through that job, or a kept job's own
 * message would be deleted directly and a live job outside `jobList` could
 * lose its message with no refusal. **And because of that gate, a job-tied
 * message needs the other half `approval_requests` already has: a discovery
 * query of its own** (fix round 3, the HIGH security-review finding).
 * `boss_instructions`, `autonomy_marks`, `agent_envelopes` and
 * `verification_verdicts` are all both a discovery source (by their own
 * content) and a closure target (by `job_id` membership); `whatsapp_messages`
 * had only the second half, so a contact named only in a job-tied message's
 * own content — a non-opening message on an existing job, or an
 * assistant-authored `recordOutbound` body stored nowhere else — was reached
 * by neither arm and survived a contact erasure permanently. See the
 * `whatsapp_messages` discovery query beside `approval_requests`'s, below.
 * See `WHATSAPP_MESSAGES_ERASED_PREDICATE`'s own docblock for the predicate.
 *
 * **Migration 040 added `digests`, and it belongs here for the reason the
 * feature's own spec names: a digest NAMES failures** — a rejected
 * document's `original_name`, a stalled job's `title`, an expired approval's
 * `summary` (`digest-facts.ts`'s `collectDigestFacts`) — so a document name,
 * a recipient or a contact's name can land in `digests.body` even though
 * nothing else about the digest mentions any of them. Once stored it
 * survives, and "forget about Ronit" has to reach it.
 *
 * **Discovered by its own content alone — there is no job-membership half to
 * this one.** Every other table above that is not itself a discovery source
 * is reached because some OTHER query already put its owning job into
 * `jobIds`. `digests` has no `job_id` column at all (migration 040:
 * `digest_id`, `business_id`, `kind`, `window_start`, `window_end`, `body`,
 * `had_content`, `created_at`, `email_state`, `whatsapp_state` — nothing
 * else) — it is a periodic rollup across many jobs, not a record that
 * belongs to one. So a contact-anchored erasure can only ever find one by
 * searching `body` itself, exactly the way the contact search already
 * searches `jobs.title`; see the `digests` discovery query below.
 *
 * **The window anchor: `created_at`, not `window_start`/`window_end` — the
 * case against this, written down rather than decided silently.** A digest
 * carries two candidate time columns: `created_at` (when this ROW was
 * written) and `window_start`/`window_end` (the period its body
 * SUMMARISES). Every window-anchored predicate elsewhere in this module —
 * `jobs`, the orphan arm of `approval_requests`, the orphan/content arm of
 * `whatsapp_messages` — matches the row's own `created_at`, never the time
 * of the real-world event the row describes, so `created_at` is the
 * convention already kept everywhere else in this module.
 *
 * `created_at` is only an honest stand-in for "content about this period"
 * because it actually tracks `window_end` closely in this deployment:
 * `dueWindow` (`orchestrator/digest-window.ts`) fixes `end` to the
 * SCHEDULED moment the window closes, and `digest-run.ts` stores the row in
 * the very same scheduler pass that computes it ("stored before delivery")
 * — so `created_at` lands within seconds of `window_end`, never days after
 * it. If a digest could be generated long after the period it describes,
 * an owner erasing "last week" by `created_at` could miss a digest whose
 * `window_start`/`window_end` fall entirely inside that week but whose
 * `created_at` landed later — exactly the "content survives because
 * nothing discovers it" shape this module exists to prevent, and worth
 * re-checking if the generation delay ever stops being near-zero.
 *
 * Matching on `window_start`/`window_end` instead was considered and
 * rejected — not because the concern above is wrong, but because it trades
 * one honesty problem for a worse one. A weekly digest's window spans seven
 * days, so ANY anchor overlapping even one of them would delete the whole
 * week's summary — six days of content the owner never asked to erase — and
 * this module has no existing convention for what "overlap" should even
 * mean here (any intersection? full containment?), because no other row in
 * it carries a RANGE rather than a single instant. Over-deletion is treated
 * as seriously as under-deletion everywhere else in this module (see
 * `AGENT_ENVELOPES_ERASED_PREDICATE`'s own docblock: "a `child_job_id` arm
 * was tried here first and reverted" for exactly that reason) — inventing an
 * untested overlap rule for the one table that would need it, instead of
 * reusing the convention every other table here already proves out, is the
 * wrong place to take that risk. `created_at` is the choice that stays
 * consistent with the rest of the module and is honest about the one
 * deployment this project actually ships.
 *
 * No document-anchor discovery is offered for `digests`, and that is the
 * same honesty `approval_requests` already states for its own orphan card:
 * the table carries no document reference of any kind — not even an
 * indirect one through a job — so a predicate pretending a document anchor
 * could reach a digest would be exactly the lie that anchor's own docblock
 * already refuses to write.
 *
 * **Migrations 042/044 added the mailbox: `mail_messages` and `mail_invoices`
 * are wired in below; `mailbox_cursor` is not.** A mail row is the most
 * counterparty-shaped content this module handles — sender, name, reply-to,
 * recipients, subject, the full body, the model's summary, attachment file
 * names — and like `digests` it is discovered by its own columns, not through
 * a job: the contact anchor searches them directly, the window anchor matches
 * `received_at` (when the mail ARRIVED — the real-world event the row records,
 * and the only time column the owner can see on the mail screen; `created_at`
 * trails it by one poll interval at most), and the document anchor reaches
 * only `mail_invoices`, by its `document_id` (see `MAIL_INVOICES_ERASED_
 * PREDICATE` for why the mail itself is not the document). Ids land in
 * `mailIds`, and every mail found then closes over to what it produced: its
 * triage job (`job_id`), its reply job (`reply_job_id`), every EARLIER reply
 * job a re-raise unlinked from it (found by its bound plan naming the mail's
 * `providerMessageId` — `claimFailedReply` nulls `reply_job_id`, so the
 * column alone forgets a predecessor whose plan and card still hold the
 * recipient and the drafted body), and the documents its attachments were
 * ingested as (`attachments[].documentId`, `mail_invoices.document_id`). The
 * existing job-scoped machinery then erases those jobs' plans, cards, step
 * records, WhatsApp copies and memories exactly as it does for any other job.
 *
 * `mailbox_cursor` holds one row per business: the provider, an opaque
 * provider cursor, timestamps and `last_error` — a closed set of codes
 * (`list_<failure>`, `cursor_expired_gap`, `record_failed:<hash>:<n>`, the
 * hash being of a provider id, never an address). Nothing in it can name a
 * counterparty, so it is left out for the same reason `autonomy_mode` is.
 *
 * **Migration 052 added the task ledger: five of its six tables are wired in
 * below, and `ledger_settings` is not.** `ledger_items` holds a free
 * description, the counterparty's name, address and domain, a reference and
 * the project stages; `ledger_events.note` and `ledger_reminders.body` are
 * text written about that item and its counterparty. All three are discovery
 * sources by their own content (the contact anchor), and the item is also
 * reached by its own `created_at` (the window anchor) and by job membership
 * (`origin_job_id = ANY(jobIds)`). Every item found then drags the jobs it
 * produced into `jobIds` — its origin, its nudge (`nudge_job_id`) and every
 * event's `job_id` — because a nudge job's plan carries the counterparty's
 * address, and erasing the row while that plan survives keeps exactly what
 * the owner asked to forget. `ledger_critical_rules` of kind `counterparty`
 * hold a `match` that is a person's name, address or domain: a discovery and
 * deletion target of its own (`ledgerRuleIds`), contact anchor only.
 * `ledger_whatsapp_batches.items` holds item ids and nothing else — no text a
 * name could land in — so it is NOT a discovery source. Each erased id is
 * replaced IN PLACE by '' (a placeholder no item id can equal), and no batch
 * is ever deleted — see `LEDGER_WHATSAPP_BATCHES_SCRUB_SET` for why. `ledger_settings` is one row per business of channels, hours
 * and modes: nothing in it can name anyone, so it is left out for the same
 * reason `autonomy_mode` is.
 *
 * **Migrations 053–058 added document production: four tables are wired in
 * below, `document_settings` is not.** A production is the owner's request
 * for a file, and every content column of it can name the person the file is
 * for: `document_productions.instruction_text` (the request as typed),
 * `.destination` (recipients, subject, body), `.work` (the drafted spec, the
 * previous attempt, the card notes — an unauthorised address is named there)
 * and `.findings`; `document_versions.spec` and its `check1`/`check2`
 * results (a finding's `detail` quotes the spec); `document_cards
 * .delivery_plans` (the plan per option, recipients included); and
 * `document_deliveries.saved_paths` (where `doc.save` wrote each copy — the
 * filename comes from the spec). All of them are discovery sources for the
 * contact anchor, gathered onto one id list, `productionIds`. The window
 * anchor matches a production's own `created_at`; the document anchor takes
 * every production BUILT FROM the document (`source_document_ids`) — the
 * produced file is derived from it, the `gov.verify` precedent above; and job
 * membership takes a production whose origin job, or one of whose delivery
 * jobs, is already in `jobIds`. Every production found then drags in its
 * origin job and every delivery job its cards ever created
 * (`document_deliveries.job_id`, `document_cards.delivery_job_id`): a
 * delivery job's plan carries the recipient and the attachment's name.
 *
 * The produced files go with their rows — the version's `stored_path` and the
 * card's preview image (`check2.previewPath`), joined to the document root
 * here, like `documents`. The copies the owner SAVED into his base folder do
 * not (spec C7): they are his files on his computer. The preview names each
 * one (`savedCopies`, from `document_deliveries.saved_paths`, migrations 057/058)
 * under "נשארים בתיקייה שלך", and nothing deletes them.
 *
 * A production that is still being worked on — a stage that is not terminal,
 * or terminal with its side effects not yet run (`work.finished`) — refuses
 * the erasure (`PRODUCTION_LIVE_CONDITION`): the loop would write a file under
 * a row that is gone, and its origin job, parked with no wake time, would have
 * no one left to close it. The source documents a production was built from
 * are NOT dragged in by a contact or window anchor: they are separate
 * documents with their own anchors (the known gap `MAIL_CONTENT_MATCHES`
 * already names for document text). `boss_instructions.attached_document_ids`
 * (056) is ids only and goes with its row. `document_settings` is one row per
 * business — channels and a base folder — and names no one.
 */
import { isAbsolute, join, normalize, sep } from 'node:path';
import { config } from '../config.js';
import type { BusinessDb, Queryable } from '../db/pool.js';
import { keptIds, type KeptItemKind } from './kept-items.js';
import { LIKE_ESCAPE, likeLiteral } from '../util/like.js';
import { TERMINAL_STAGES } from '../production/store.js';
import { LEARNING_JOB_STALE_MINUTES, signedSystemNames } from '../external/store.js';
import { toOneLine } from '../util/bidi.js';
import { webShotFile } from '../tenancy/paths.js';

export { LIKE_ESCAPE };

/**
 * A contact LIKE pattern matched against a JSONB column, in BOTH of its forms.
 *
 * `jsonb::text` is the JSON serialisation, which escapes `"`, `\` and control
 * characters inside string values. A name like `אלפא בע"מ` (`בע"מ` is ordinary
 * Hebrew), or one stored next to a line break, is therefore `אלפא בע\"מ` in
 * that text, and `col::text ILIKE '%אלפא בע"מ%'` matched nothing: the job was
 * never discovered and the plan copy survived the erasure the owner asked for.
 *
 * The second arm walks every string value (`jsonb_path_query(..., 'strict
 * $.**')`, keeping only `string` nodes) and matches each one UNESCAPED
 * (`#>> '{}'`). The first arm is kept as it was, so the match is a superset of
 * the old one — keys and numbers stay findable — and never narrower. The same
 * `$n` pattern and `LIKE_ESCAPE` serve both arms, so a predicate that uses this
 * keeps its parameter list unchanged in the preview and in the executor.
 *
 * `column` and `param` are code-written identifiers, never user input.
 */
export function jsonbContentMatches(column: string, param: string): string {
  return `(coalesce(${column}::text, '') ILIKE ${param} ${LIKE_ESCAPE}
      OR EXISTS (SELECT 1 FROM jsonb_path_query(${column}, 'strict $.**') AS jv(j)
                  WHERE jsonb_typeof(jv.j) = 'string'
                    AND jv.j #>> '{}' ILIKE ${param} ${LIKE_ESCAPE}))`;
}

export type ErasureAnchor =
  | { kind: 'contact'; identifier: string }
  | { kind: 'window'; fromIso: string; toIso: string }
  | { kind: 'document'; documentId: string };

export interface ErasureItem {
  table: string;
  /**
   * `'fail'` is one row: a job PARKED on a delegation (`phase = 'followup'`,
   * `awaiting_envelope_id` set) whose own `agent_envelopes` row this erasure
   * is about to delete. Clearing the pointer alone (as `scrub` on `jobs`
   * already does, unconditionally) leaves that job in `followup` forever —
   * `resumeDelegatedJobs`'s own docblock calls it that job's ONLY possible
   * mover, `wakeDueJobs` never picks it up (`wake_at` is NULL for a
   * delegation park), and its `job_plans` row is gone in the same
   * transaction regardless. A phase with no reader is the leak this project
   * already names in prose (`LIVE_PHASES`'s docblock, "a job pointing at a
   * plan that no longer exists") — moved to `failed` instead, deliberately,
   * as part of the erasure. See `STRANDED_PARENT_PREDICATE`'s docblock.
   */
  action: 'delete' | 'scrub' | 'fail';
  count: number;
}

export interface ErasureRefusal {
  kind: 'live_job' | 'signed_document';
  detail: string;
}

export interface CalendarEventKept {
  calendarId: string;
  eventId: string;
  start: string | null;
  /** `hold`: a tentative slot the assistant placed (its title may name the client). */
  kind: 'meeting' | 'hold';
}

export interface KeptExclusion {
  itemKind: KeptItemKind;
  itemId: string;
  keptAt: string;
  note: string | null;
}

export interface ErasurePlan {
  anchor: ErasureAnchor;
  jobIds: string[];
  documentIds: string[];
  memoryIds: string[];
  digestIds: string[];
  /**
   * `charter_interview_drafts` rows found by a contact anchor — see
   * `CHARTER_INTERVIEW_DRAFTS_ERASED_PREDICATE`.
   */
  draftIds: string[];
  /** `mail_messages` rows found by the anchor itself — see this module's header. */
  mailIds: string[];
  /** `ledger_items` rows to erase — see this module's header (migration 052). */
  ledgerItemIds: string[];
  /** `ledger_critical_rules` of kind `counterparty` whose `match` names the contact. */
  ledgerRuleIds: string[];
  /** `document_productions` rows to erase — see this module's header (migrations 053–058). */
  productionIds: string[];
  /**
   * `business_colleagues` rows whose name or phone names the contact
   * (migration 073, contact anchor only) — see `BUSINESS_COLLEAGUES_ERASED_PREDICATE`.
   */
  colleagueIds: string[];
  /**
   * True when this business's `setup_packages` row names the contact in its
   * contacts, colleagues or boss number (migration 073, contact anchor only).
   * The row is deleted whole — see `SETUP_PACKAGES_ERASED_PREDICATE`.
   */
  setupPackageMatched: boolean;
  filePaths: string[];
  /**
   * Copies of an erased production that `doc.save` wrote into the owner's
   * base folder, by absolute path. Listed for the owner and NEVER deleted
   * (spec C7) — they are his files. Never in `filePaths`.
   */
  savedCopies: string[];
  /**
   * Produced-file paths a version row names that fall OUTSIDE
   * `produced/<businessId>/<productionId>/` — the only shape the loop writes.
   * Never unlinked: the executor deletes exactly `filePaths`, and a row that
   * points elsewhere is corrupt or tampered, not a file this erasure may
   * touch. Shown to the owner so the refusal is not silent.
   */
  filesNotDeleted: string[];
  /**
   * Calendar events at Google/Microsoft that belong to erased meetings (rows
   * with an `event_id`) and to erased still-held `meeting_holds`. Listed for
   * the owner and NEVER deleted: the calendar is his, and this module has no
   * calendar client at all. Sorted by calendar then event; `start` is an ISO
   * instant or null. Included in `planFingerprint`.
   */
  calendarEventsKept: CalendarEventKept[];
  /** `external_events` rows to erase — see `EXTERNAL_EVENTS_ERASED_PREDICATE`. */
  externalEventIds: string[];
  /**
   * `web_research_runs` to erase, sorted — every run whose `job_id` is in the
   * FINAL `jobIds` (a kept job keeps its run). Its screenshots and live rows
   * go with it — see `WEB_RESEARCH_RUNS_ERASED_PREDICATE`. Non-empty means the
   * preview also says that what the sites and the search provider hold is
   * not deleted. Included in `planFingerprint`.
   */
  webRunIds: string[];
  /**
   * `contact_suggestions` rows to erase, sorted — see
   * `CONTACT_SUGGESTIONS_ERASED_PREDICATE`. Included in `planFingerprint`.
   */
  contactSuggestionIds: string[];
  /**
   * The external systems that held an erased read or event, by their signed
   * label, cleaned to one line and sorted. A label that is not signed any
   * more, or that cleans to the empty string, falls back to the system id;
   * two systems whose labels agree are each shown as `label (id)`, so the
   * owner can tell them apart. Their own records at the provider are NEVER deleted — this
   * module has no client for them — and the preview says so, one line per
   * system. Included in `planFingerprint`.
   */
  externalSystemsKept: string[];
  /**
   * True only for a `contact` anchor whose identifier appears in the ACTIVE
   * (latest) business description. The description is the owner's own text and
   * is never edited or deleted by an erasure — the preview only tells him, so
   * he can edit it himself (business-description spec). Included in
   * `planFingerprint`.
   */
  descriptionMentionsContact: boolean;
  /**
   * True only for a `contact` anchor whose identifier appears in the name or
   * description of any WhatsApp reply topic (migration 085), retired ones
   * included. Topics are the owner's own text and are never edited or
   * deleted by an erasure — the preview only tells him. Included in
   * `planFingerprint`.
   */
  topicMentionsContact: boolean;
  items: ErasureItem[];
  excluded: KeptExclusion[];
  refusals: ErasureRefusal[];
}

/**
 * A phase the owner is still involved in, or the engine is mid-way through.
 * Erasing under one of these leaves a job pointing at a plan that no longer
 * exists (spec §7.1).
 *
 * Exported so `executeErasure` can re-run the identical check, under a row
 * lock, at the top of its transaction — the plan-time refusal below narrows
 * the window a job can be woken into a live phase between the preview and
 * the owner's confirmation, but does not close it. Two definitions of "live"
 * drifting apart would be worse than one shared one (spec §7.1, I4).
 */
export const LIVE_PHASES: readonly string[] = ['execute', 'await_approval'];

/**
 * The `approval_requests` rows an erasure destroys, as ONE predicate.
 *
 * **Why the second arm exists (final review, N1).** `approval_requests.job_id`
 * is TEXT with no NOT NULL and no foreign key (001_spine.sql), and the
 * production path that produces a NULL is real: `GateContext.jobId` is
 * `string | null`, `evaluateToolCall` writes `jobId: ctx.jobId ?? null` into
 * `enqueueApproval`, and `gate-hook.ts` carries the same nullable id for the
 * SDK path that has no job row. Such a card holds the recipient address and
 * the whole message body in `summary`, `detail`, `proposed_input` and
 * `edited_input` — and it closes over to no job, so `job_id = ANY($2)` can
 * never reach it. The contact search above found it and the `job_id IS NOT
 * NULL` filter discarded it: the plan listed nothing and the row survived.
 *
 * **Restricted to `job_id IS NULL`, and that is a positive condition, not a
 * leftover.** A card that HAS a job is already reached through that job — the
 * contact search adds its `job_id` to `jobIds`, and if the owner chose to keep
 * that job the card is kept with it. Widening the content arm past the orphan
 * shape would destroy the cards of a job the owner explicitly kept, which is
 * the opposite failure. The orphan is the only row with no other way in.
 *
 * **Two anchor shapes close it; the third cannot.** A contact anchor matches
 * the four content columns, exactly as the contact search does. A window
 * anchor matches `approval_requests.created_at` inside the window, exactly as
 * the `jobs` search does — an orphan card raised in that window is content
 * from that window, and the window anchor already takes every job created in
 * it regardless of content. A DOCUMENT anchor has no closure available and is
 * deliberately given none: `approval_requests` carries no document reference
 * of any kind, and an orphan card is by definition not reachable through the
 * proposals/readings chain either, so there is no honest predicate to write.
 *
 * Parameters, in both places: `$1` businessId, `$2` jobIds, `$3` the contact
 * LIKE pattern or NULL, `$4`/`$5` the window bounds or NULL. Built by
 * `approvalRequestParams` so the preview and the destruction cannot differ in
 * values any more than they can differ in text.
 */
const APPROVAL_REQUESTS_MATCHED = `business_id = $1
  AND (job_id = ANY ($2)
    OR (job_id IS NULL
        AND (($3::text IS NOT NULL
              AND (${jsonbContentMatches('proposed_input', '$3')}
                OR ${jsonbContentMatches('edited_input', '$3')}
                OR summary ILIKE $3 ${LIKE_ESCAPE}
                OR detail  ILIKE $3 ${LIKE_ESCAPE}))
          OR ($4::timestamptz IS NOT NULL
              AND created_at >= $4::timestamptz
              AND created_at <  $5::timestamptz))))`;

/**
 * The one conditional in spec §5.1.1's delete-versus-scrub table.
 *
 * `approval_requests` is deleted **unless a signature points at it, and then
 * it is scrubbed**. A signature says "this person, at this time, THROUGH THIS
 * APPROVAL, accepted the document" — deleting the approval out from under it
 * leaves the one row recording a human act pointing at nothing. It is the
 * same ethic migration 020 already encodes by making the signature survive
 * its document's deletion with `ON DELETE RESTRICT`: the record of what a
 * person did outlives the content it was about.
 *
 * Two predicates over the same matched set, so a matched row lands in exactly
 * one of them and neither can silently claim a row the other should have had.
 * Both are interpolated verbatim by `countItems` and by the executor.
 */
export const APPROVAL_REQUESTS_ERASED_PREDICATE = `${APPROVAL_REQUESTS_MATCHED}
  AND NOT EXISTS (SELECT 1 FROM signatures s
                   WHERE s.business_id = $1 AND s.approval_id = approval_requests.approval_id)`;

/** The matched rows a signature attests to: emptied, and kept. */
export const APPROVAL_REQUESTS_SCRUBBED_PREDICATE = `${APPROVAL_REQUESTS_MATCHED}
  AND EXISTS (SELECT 1 FROM signatures s
               WHERE s.business_id = $1 AND s.approval_id = approval_requests.approval_id)`;

/**
 * Every content column spec §5.1 names for this table, emptied in one place
 * so the executor's `SET` list cannot drift from what the preview counted.
 * `summary`, `detail`, `proposed_input`, `risk` and `artifacts` are NOT NULL,
 * so they take a neutral value rather than NULL.
 */
export const APPROVAL_REQUESTS_SCRUB_SET = `summary = 'נמחק בהוראת הבעלים',
        detail = 'נמחק בהוראת הבעלים',
        proposed_input = '{}'::jsonb,
        edited_input = NULL,
        decision_note = NULL,
        diff_vs_norm = NULL,
        artifacts = '[]'::jsonb,
        risk = '{}'::jsonb`;

/**
 * The five parameters `APPROVAL_REQUESTS_ERASED_PREDICATE` takes, derived
 * from the anchor the plan already carries.
 *
 * Exported so the executor derives them from `plan.anchor` with this same
 * function rather than rebuilding the pattern by hand — the `proposals` pair
 * agrees in text, parameters AND values, and this one has to agree the same
 * way or the fix reintroduces the defect it closes one layer up.
 */
export function approvalRequestParams(
  businessId: string,
  jobIds: readonly string[],
  anchor: ErasureAnchor,
): unknown[] {
  return [
    businessId,
    jobIds,
    anchor.kind === 'contact' ? `%${likeLiteral(anchor.identifier)}%` : null,
    anchor.kind === 'window' ? anchor.fromIso : null,
    anchor.kind === 'window' ? anchor.toIso : null,
  ];
}

/**
 * The `whatsapp_messages` rows an erasure destroys, as ONE predicate.
 *
 * Three arms, for the reason this module's header spells out: unlike
 * `boss_instructions` (`job_id NOT NULL UNIQUE` — every instruction belongs
 * to exactly one job), a WhatsApp message can exist with no job at all. The
 * job arm reaches everything the anchor already tied to a job, the same way
 * `boss_instructions` is reached; the other two arms reach a jobless message
 * directly, the same way `APPROVAL_REQUESTS_MATCHED`'s second arm reaches an
 * orphan approval card.
 *
 * **The content and window arms are gated on `job_id IS NULL`, and that is a
 * positive condition, not a leftover** — the same shape
 * `APPROVAL_REQUESTS_MATCHED` already uses for its own second arm (fix
 * round 1, Critical 1). A message that HAS a job is already reached through
 * that job: `jobIds` (and, downstream of it, `jobList`) is where a kept job
 * is removed before deletion runs, so a message reached only via `job_id =
 * ANY($2)` is correctly skipped when its job was kept. Without the gate, a
 * message belonging to a KEPT job would still be deleted directly by its own
 * `sender_number`/`body`/`transcript` or its own `created_at` — the preview
 * would report "job J kept" while destroying J's own opening message, which
 * is exactly the over-deletion the `agent_envelopes` `child_job_id` arm was
 * tried and reverted for (see that predicate's own docblock above: "in this
 * codebase over-deletion is exactly as serious as under-deletion"). It would
 * also widen the live-job window: the plan-time refusal and the executor's
 * `FOR UPDATE` re-check both only cover `jobList`, so a message naming the
 * contact only in its own WhatsApp text — with the job's `job_plans`,
 * `boss_instructions` and `jobs.title` all silent on it — belongs to a job
 * that is neither refused nor locked, and an ungated arm would delete that
 * job's message out from under it even while the job sits in `execute` right
 * now. `job_id IS NULL` closes both: there is no job to undermine and
 * nothing live to race.
 *
 * Content columns only: `sender_number`, `recipient_number`, `body` and `transcript` — never
 * `provider_message_id` (the provider's own id, not a person) and never
 * `direction`/`state`/`job_id` (structure, not content).
 *
 * **Migration 083 added `recipient_number`** — the contact an outbound
 * message went to (holding replies, approved and owner-ordered sends are
 * recorded with `job_id` NULL). It is a content column like `sender_number`:
 * matched by the contact LIKE pattern, and both numbers also by their digits
 * against the anchor's phone key (`$6`, `contactPhoneKey`), so a stored
 * `972541…@c.us` is reached by an anchor typed `+972 54-1…`.
 *
 * Parameters, in both places: `$1` businessId, `$2` jobIds, `$3` the contact
 * LIKE pattern or NULL, `$4`/`$5` the window bounds or NULL, `$6` the phone
 * key or NULL — the same
 * convention `approvalRequestParams` already established, reused via
 * `whatsappMessageParams` below so the preview and the destruction cannot
 * differ in values any more than in text.
 */
export const WHATSAPP_MESSAGES_ERASED_PREDICATE = `business_id = $1
  AND (job_id = ANY ($2)
    OR (job_id IS NULL
        AND (($3::text IS NOT NULL
              AND (coalesce(sender_number, '')    ILIKE $3 ${LIKE_ESCAPE}
                OR coalesce(recipient_number, '') ILIKE $3 ${LIKE_ESCAPE}
                OR coalesce(body, '')             ILIKE $3 ${LIKE_ESCAPE}
                OR coalesce(transcript, '')       ILIKE $3 ${LIKE_ESCAPE}))
          OR ($6::text IS NOT NULL
              AND (${digitsOf('sender_number')} = $6
                OR ${digitsOf('recipient_number')} = $6))
          OR ($4::timestamptz IS NOT NULL
              AND created_at >= $4::timestamptz
              AND created_at <  $5::timestamptz))))`;

/**
 * The six parameters `WHATSAPP_MESSAGES_ERASED_PREDICATE` takes, derived
 * from the anchor the plan already carries — the same shape as
 * `approvalRequestParams`, kept as its own function rather than reused
 * because the two tables' predicates are independent text that must not
 * drift together by sharing one parameter builder that happens to look
 * identical today.
 */
export function whatsappMessageParams(
  businessId: string,
  jobIds: readonly string[],
  anchor: ErasureAnchor,
): unknown[] {
  return [
    businessId,
    jobIds,
    anchor.kind === 'contact' ? `%${likeLiteral(anchor.identifier)}%` : null,
    anchor.kind === 'window' ? anchor.fromIso : null,
    anchor.kind === 'window' ? anchor.toIso : null,
    contactPhoneKey(anchor),
  ];
}

/**
 * The digits of a number column, the same normalisation `recentMessages`
 * (`whatsapp/contact-conversations.ts`) compares by — so a stored `+972 54…`,
 * `972541…@c.us` or `972541…` all reduce to one key. `column` is a
 * code-written identifier, never user input.
 */
function digitsOf(column: string): string {
  return `regexp_replace(coalesce(${column}, ''), '[^0-9]', '', 'g')`;
}

/**
 * A contact anchor's phone key: the identifier with the usual separators
 * (spaces, `-`, `(`, `)`, `.`, `/`) and a leading `+` removed, when what is
 * left is 10–15 digits (the same bounds `authorityNumberKey` uses). Any other
 * anchor — or an identifier that is not a number — has none, and every arm
 * that reads it is switched off (`$n::text IS NOT NULL`).
 *
 * `contact_conversations.contact_key` and `contact_documents.contact_key` are
 * digits only (`authorityNumberKey`, no `+`), so a typed address or name can
 * never reach them through a LIKE pattern; this key is how a phone anchor
 * does, by EQUALITY — never a substring, so `1234` does not sweep every
 * number that contains it. A national form (`054…`) yields a key that matches
 * no stored international number: a miss, not a guess at a country code.
 */
export function contactPhoneKey(anchor: ErasureAnchor): string | null {
  if (anchor.kind !== 'contact') return null;
  const stripped = anchor.identifier.trim().replace(/^\+/, '').replace(/[\s\-()./]/g, '');
  return /^[0-9]{10,15}$/.test(stripped) ? stripped : null;
}

/**
 * The `contact_conversations` rows an erasure destroys (migration 083), as
 * ONE predicate, shared verbatim by `countItems` and the executor.
 *
 * A conversation holds the contact's number (`contact_key`) and, when one was
 * resolved, the memory subject key of the person (`contact_subject_key`). It
 * is reached three ways — the same three-arm shape, and the same
 * `card_job_id IS NULL` gate, as `WHATSAPP_MESSAGES_ERASED_PREDICATE`:
 *
 * - **job arm** — `card_job_id = ANY($2)`. Discovery adds the card job of
 *   every conversation the contact or window anchor matched, so a carded
 *   conversation goes with its job — and stays with it when the owner KEPT
 *   that job (a kept job's own conversation is not deleted out from under
 *   it, nor raced while live; the plan-time refusal and the executor's lock
 *   both cover `jobList` only).
 * - **contact arm** (gated on `card_job_id IS NULL`) — `contact_key` EQUALS
 *   the anchor's phone key (`contactPhoneKey`), or `contact_subject_key`
 *   matches the contact LIKE pattern.
 * - **window arm** (same gate) — `opened_at` inside the window.
 *
 * The remaining columns are structure and timestamps, not content.
 *
 * Parameters, in both places: `$1` businessId, `$2` jobIds, `$3` phone key
 * or NULL, `$4` contact LIKE pattern or NULL, `$5`/`$6` window bounds or
 * NULL — built by `contactConversationParams` below.
 */
export const CONTACT_CONVERSATIONS_ERASED_PREDICATE = `business_id = $1
  AND (card_job_id = ANY ($2)
    OR (card_job_id IS NULL
        AND (($3::text IS NOT NULL AND contact_key = $3)
          OR ($4::text IS NOT NULL AND coalesce(contact_subject_key, '') ILIKE $4 ${LIKE_ESCAPE})
          OR ($5::timestamptz IS NOT NULL
              AND opened_at >= $5::timestamptz
              AND opened_at <  $6::timestamptz))))`;

export function contactConversationParams(
  businessId: string,
  jobIds: readonly string[],
  anchor: ErasureAnchor,
): unknown[] {
  return [
    businessId,
    jobIds,
    contactPhoneKey(anchor),
    anchor.kind === 'contact' ? `%${likeLiteral(anchor.identifier)}%` : null,
    anchor.kind === 'window' ? anchor.fromIso : null,
    anchor.kind === 'window' ? anchor.toIso : null,
  ];
}

/**
 * `contact_reply_decisions` (migration 083): the owner's verdict on a reply
 * the assistant proposed to a contact. Ids, a code-derived verdict and
 * reason (`agreementVerdict`) and source tiers — and, since migration 085,
 * `summary`: the classifier's one-line summary of what the sender asked,
 * free text that can name a person. The row goes with its card job, and its
 * `summary` is a discovery source of its own (a contact anchor's LIKE pattern
 * brings the row's `job_id` into `jobIds`), so a decision whose job nothing
 * else names is still reached.
 *
 * Parameters, in both places: `$1` businessId, `$2` jobIds.
 */
export const CONTACT_REPLY_DECISIONS_ERASED_PREDICATE = 'business_id = $1 AND job_id = ANY ($2)';

/**
 * `contact_card_context` (migration 085): what the classifier and the sources
 * said about one card job — kind, topic, a one-line `summary` of the sender's
 * message (free text that can name a person), the source names and internal
 * document ids. One row per job: deleted with its job, and `summary` is a
 * discovery source (it brings the job into `jobIds`).
 *
 * Parameters, in both places: `$1` businessId, `$2` jobIds.
 */
export const CONTACT_CARD_CONTEXT_ERASED_PREDICATE = 'business_id = $1 AND job_id = ANY ($2)';

/**
 * `contact_auto_clearances` (migration 085): the send-time clearance an auto
 * reply was given — ids and a payload hash only, no person — so it is not a
 * discovery source; it goes with its card job.
 *
 * Parameters, in both places: `$1` businessId, `$2` jobIds.
 */
export const CONTACT_AUTO_CLEARANCES_ERASED_PREDICATE = 'business_id = $1 AND job_id = ANY ($2)';

// `contact_topics` (migration 085) is deliberately NOT deleted: a topic's
// name and description are the owner's own text, like the business
// description. When the anchor appears in one, the preview says so
// (`topicMentionsContact`) and the owner edits it himself.

/**
 * `contact_documents` (migration 083): a document assigned to a contact's
 * number. A contact anchor's phone key reaches the row directly AND adds its
 * `document_id` to `documentIds` (discovery), so the document itself, its
 * artifacts, readings and file go through the existing document path; any
 * other anchor reaches the row through an erased document.
 *
 * Parameters, in both places: `$1` businessId, `$2` documentIds, `$3` phone
 * key or NULL (`contactPhoneKey`).
 */
export const CONTACT_DOCUMENTS_ERASED_PREDICATE = `business_id = $1
  AND (document_id = ANY ($2) OR ($3::text IS NOT NULL AND contact_key = $3))`;

/**
 * `contact_suggestions` (migration 086): what the assistant offered the owner,
 * learned from his decisions on contact reply cards. Erased by its own id; the
 * ids are gathered in discovery and closure:
 *
 * - a **new-topic** suggestion carries a name and description the clusterer
 *   wrote from senders' summaries — free text that can name a person — so its
 *   `payload` is a discovery source (`jsonbContentMatches`, contact anchor),
 *   a window anchor reaches it by its own `created_at`, and it also goes when
 *   any of its `decisionIds` is a `contact_reply_decisions` row of a job this
 *   erasure destroys (the final `jobIds`, after kept jobs are subtracted — a
 *   kept job keeps the suggestion it fed);
 * - a **public-document** suggestion goes with its document (`documentId` in
 *   the final `documentIds`);
 * - an **auto-reply** suggestion holds a topic id and two counts — no person —
 *   and stays.
 *
 * Erasing a rejected suggestion frees its shape hash, so the same shape could
 * be offered again. The decisions that fed it are erased with it ONLY when
 * this erasure also takes the jobs behind them — the `decisionIds` closure
 * above. A suggestion reached by its payload text or by the window anchor
 * goes alone: its feeding decisions stay unless their jobs are in `jobIds`
 * too, so the same shape can be clustered and offered again from them.
 *
 * Parameters, in both places: `$1` businessId, `$2` contactSuggestionIds.
 */
export const CONTACT_SUGGESTIONS_ERASED_PREDICATE = 'business_id = $1 AND suggestion_id = ANY ($2)';

// `contact_whatsapp_settings` (migration 083) is deliberately NOT wired: it
// is the owner's accounting-lookup configuration (a system id, an operation
// and two field names), one row per business, with no person in it. Migration
// 085's two columns change nothing: `auto_reply_enabled` is a flag, and
// `external_sources` holds system ids, operation names, a parameter name and
// a field name — configuration, never a person.

/**
 * The `proposals` rows an erasure destroys, as ONE predicate.
 *
 * Scoped by `reading_id` through the erased documents as well as by `job_id`
 * (fix round 2, N1/Residual 2): `document_readings` cascades onto
 * `proposals`, so ANY proposal on a reading of a document being erased is
 * about to be destroyed regardless of which job made it — including a job
 * outside `jobIds` (a second job proposing against a reading two documents
 * legitimately share) and a proposal whose `job_id` is NULL (migration 018
 * made the column nullable by design, and `ON DELETE SET NULL` still produces
 * one). `job_id = ANY($2)` alone undercounts both identically.
 *
 * **Exported as one constant rather than written out twice** (final review,
 * N6). `countItems` below and the executor's delete both interpolate this
 * exact text with the exact same parameters, so "the preview equals the
 * destruction" holds here by construction and not by two copies being kept
 * equal by hand. Two tests bite if the predicate is neutered; there is no
 * longer a side that can be neutered on its own.
 *
 * Parameters, in both places: `$1` businessId, `$2` jobIds, `$3` documentIds.
 */
export const PROPOSALS_ERASED_PREDICATE = `business_id = $1
  AND (job_id = ANY ($2)
    OR reading_id IN (
         SELECT reading_id FROM document_readings
          WHERE business_id = $1 AND document_id = ANY ($3)
       ))`;

/**
 * The `agent_envelopes` rows an erasure destroys, as ONE predicate.
 *
 * `parent_job_id` only, and that is a traced conclusion, not an
 * oversimplification (fix round 1, item 1). Of the columns this row carries,
 * only `payload` can name a counterparty at all: `context_refs` is a closed
 * union of four id-only pointers (`domain/envelope.ts`'s `ContextRef` — "no
 * branch carries free text"), `intent` is a registry key, and every other
 * column is a hash, a generated id or an enum. `payload` is exactly the
 * object `requestHelp` (`orchestrator/delegate.ts`) parses off the calling
 * PLAN STEP's own input, which is to say it already lives, byte for byte, in
 * the delegating job's `job_plans.plan` — and `buildErasurePlan` already
 * searches that column with `plan::text ILIKE` below. So whenever this
 * envelope's payload names the contact, its `parent_job_id` is already in
 * `jobIds` through that discovery, for a plan-issued delegation.
 *
 * The one gap that is real: a caller that invokes `requestHelp` directly, not
 * through a plan step (Task 10), can put a contact-naming payload into an
 * envelope with no plan text anywhere to discover it by. `parent_job_id` is
 * still the right column to search FOR that gap — see the `agent_envelopes`
 * discovery query below, which searches `payload` itself and adds the
 * matching `parent_job_id` to `jobIds`. Once that discovery exists, a single
 * `parent_job_id` arm is sufficient: nothing about a contact is ever findable
 * through `child_job_id` that discovery has not already put in `jobIds` via
 * `parent_job_id`.
 *
 * A `child_job_id` arm was tried here first and reverted: since an envelope
 * reached only through its child means the payload does NOT name the
 * contact, that arm produced pure over-deletion — destroying a delegation
 * record for a reason unrelated to the contact, including one whose PARENT
 * job the owner explicitly kept (`keptJobs`, below): a kept job's `jobIds`
 * membership is removed, but the envelope would still be reached through the
 * child and destroyed out from under it, defeating the keep. In this
 * codebase over-deletion is exactly as serious as under-deletion — the
 * preview is a contract in both directions.
 *
 * **One keep interaction remains, and it is not a gap the way the dropped arm
 * was.** If the owner keeps the CHILD job while the PARENT stays in `jobIds`,
 * this predicate still deletes the envelope: `parent_job_id` names the
 * parent, not the child, and the parent was never kept. That is correct — the
 * envelope is the PARENT's own content (its own delegation request), not the
 * child's, and destroying it is not the `keptJobs`-defeating shape above,
 * where keeping the very job named on the predicate failed to shield its own
 * envelope. It is still a second, distinct way "keep" and `agent_envelopes`
 * interact, worth a reader knowing about before finding it in production
 * rather than here.
 *
 * Parameters, in both places: `$1` businessId, `$2` jobIds.
 */
export const AGENT_ENVELOPES_ERASED_PREDICATE = `business_id = $1
  AND parent_job_id = ANY ($2)`;

/**
 * The `verification_verdicts` rows an erasure destroys.
 *
 * One row per job (migration 028: `PRIMARY KEY (business_id, job_id)`), so
 * `job_id = ANY ($2)` is the whole predicate — no second arm the way
 * `agent_envelopes` briefly had one, because this table carries no separate
 * parent/child distinction at all.
 *
 * **The writer runs in production, and so does the branch that writes.**
 * `conduct.ts`'s `beginVerification` opens `gov.verify`'s job with
 * `answer: null`, so its own call parks rather than judges — but the job now
 * carries a bound one-step plan, and when `know.reader` answers,
 * `assert.evaluate`'s handler (`orchestrator/local-tools.ts`) resolves that
 * answer and calls `verifyDraft` again with it. That is the call that reaches
 * `saveVerdict`. Rows in this table are real.
 *
 * **Discovery is needed from BOTH anchor sides, and for two different
 * reasons.** `Verdict.criteria[].detail` is free text the JUDGE MODEL writes,
 * instructed to quote from the draft or the answer when it helps — exactly
 * the kind of content `agent_envelopes.payload` also is, and it can name a
 * counterparty the rest of this job never mentions, so the CONTACT anchor
 * gets a `verdict::text ILIKE` query of its own below. The DOCUMENT anchor is
 * served one layer over: the same bound plan puts `documentId`, the draft and
 * the question into `job_plans.plan`, so the document branch's own
 * `job_plans` query is what places this job in `jobIds` — and once it is
 * there, `job_id = ANY ($2)` deletes the verdict with it. Neither query
 * changes this predicate; both change what `jobIds` contains when it runs.
 *
 * Parameters, in both places: `$1` businessId, `$2` jobIds.
 */
export const VERIFICATION_VERDICTS_ERASED_PREDICATE = `business_id = $1 AND job_id = ANY ($2)`;

/**
 * The `action_updates` rows an erasure destroys (migration 047).
 *
 * One row per performed step, telling the owner what the assistant did on
 * her own — `recipient`, `subject` and `body` name the person the step was
 * addressed to. Job-anchored exactly like `autonomy_marks`, and paired the
 * same way: a closure target by `job_id` membership here, AND a discovery
 * source of its own in `buildErasurePlan`. The second half was added when the
 * `job_plans` discovery matched only `plan::text`, JSONB's text form, which
 * escapes `"` and newlines — so `אלפא בע"מ` written plainly in `body` was
 * found here and nowhere else. `jsonbContentMatches` now matches the plan's
 * unescaped string values too; this arm stays, because `body` is rendered
 * text (label, recipient, subject) and need not be a substring of any single
 * plan value.
 *
 * Parameters, in both places: `$1` businessId, `$2` jobIds.
 */
export const ACTION_UPDATES_ERASED_PREDICATE = `business_id = $1 AND job_id = ANY ($2)`;

/**
 * The `instruction_confirmations` rows an erasure destroys (migration 048).
 *
 * One row per boss-command job: the confirmation question exactly as it was
 * presented (`presented_text`, never truncated — recipients, subject, body)
 * and every plan the owner could choose between (`options`). Content about a
 * person, so job-anchored like `action_updates` AND a discovery source of its
 * own in `buildErasurePlan` (`presented_text` ILIKE, `options` through
 * `jsonbContentMatches`): an option the owner did NOT choose is never bound to
 * `job_plans`, so a name that appears only in an unchosen option is found
 * here and nowhere else.
 *
 * Parameters, in both places: `$1` businessId, `$2` jobIds.
 */
export const INSTRUCTION_CONFIRMATIONS_ERASED_PREDICATE = `business_id = $1 AND job_id = ANY ($2)`;

/**
 * The `confirmed_step_claims` rows an erasure destroys (migration 048).
 *
 * Ids and a plan hash only — no content about anyone — so it is NOT a
 * discovery source; it is deleted by `job_id` together with the job it
 * belongs to, so no row is left pointing at a job that is gone.
 *
 * Parameters, in both places: `$1` businessId, `$2` jobIds.
 */
export const CONFIRMED_STEP_CLAIMS_ERASED_PREDICATE = `business_id = $1 AND job_id = ANY ($2)`;

/**
 * The `digests` rows an erasure destroys, as ONE predicate.
 *
 * `digest_id = ANY ($2)` alone, the same id-list shape as
 * `VERIFICATION_VERDICTS_ERASED_PREDICATE` — no second arm, because a
 * digest carries no job id and no document id to branch on at all.
 * Everything `digestIds` can ever hold comes from the discovery queries in
 * `buildErasurePlan` below (contact: `body ILIKE`; window: `created_at` —
 * see this module's header for why `created_at` and not
 * `window_start`/`window_end`).
 *
 * Parameters, in both places: `$1` businessId, `$2` digestIds.
 */
export const DIGESTS_ERASED_PREDICATE = `business_id = $1 AND digest_id = ANY ($2)`;

/**
 * The `charter_interview_drafts` rows an erasure destroys (migration 051), as
 * ONE predicate — the id-list shape of `DIGESTS_ERASED_PREDICATE`.
 *
 * A draft holds what the owner typed during the setup interview: names,
 * email domains and phone numbers of known parties and of do-not-contact
 * entries. It has no job and no document, so like `digests` it is discovered
 * by its own content alone (`answers`, through `jsonbContentMatches`). Only a
 * CONTACT anchor reaches it: a draft records no real-world event a window
 * could bracket (`updated_at` is when the owner last saved a step, not when
 * anything about a person happened), and it carries no document reference of
 * any kind — the same honesty `approval_requests` states for its orphan card.
 * The whole row goes, not just the matching entry: the draft is a working
 * copy the owner can answer again, and scrubbing one array element out of
 * JSON would be a second, hand-written notion of "the part about this person".
 *
 * Parameters, in both places: `$1` businessId, `$2` draftIds.
 */
export const CHARTER_INTERVIEW_DRAFTS_ERASED_PREDICATE = `business_id = $1 AND draft_id = ANY ($2)`;

/**
 * The `mail_messages` rows an erasure destroys: exactly the `mailIds` the
 * plan's discovery found, the same id-list shape as `DIGESTS_ERASED_PREDICATE`.
 * A mail has no job-membership arm — it is never reached BY a job (a job in
 * `jobIds` for some other reason does not drag in the mail it answered:
 * that would erase one sender's mail because a second contact's name
 * appeared in a reply draft). It is reached by its own content, its own
 * arrival time, and nothing else.
 *
 * **A kept job does not keep its mail.** Mails are not a keepable kind, so a
 * mail found by the anchor goes even when its triage or reply job is kept. A
 * kept reply job that is still live keeps its approval card (job-scoped, and
 * the job was kept), but loses what is keyed on the mail row: the dashboard's
 * reply layout (`isMailReplyJob`) and its WhatsApp presentation
 * (`openMailCards` joins on `mail_messages.reply_job_id`).
 *
 * Parameters, in both places: `$1` businessId, `$2` mailIds.
 */
export const MAIL_MESSAGES_ERASED_PREDICATE = `business_id = $1 AND mail_id = ANY ($2)`;

/**
 * The `mail_invoices` rows an erasure destroys: every invoice of an erased
 * mail, AND every invoice whose `document_id` is an erased document.
 *
 * **Deleted explicitly, before `mail_messages`, though the FK cascades.**
 * `mail_invoices.mail_id` is `ON DELETE CASCADE`, so deleting the mail first
 * would remove its invoices silently and this statement would report zero for
 * a table that really lost rows — the same "cascade beats the explicit
 * delete" defect `erasure.ts`'s header names for `proposals`.
 *
 * **The document arm is the document anchor's whole reach into the mailbox.**
 * An invoice row is a record ABOUT one document (its number, amount and file
 * name), so it goes with the document. The mail that delivered it does not: a
 * mail is a person's message, it may carry other attachments, and erasing one
 * file is not "forget this sender". A document-anchor erasure therefore
 * leaves the delivering mail standing, with its `attachments[].filename`
 * (chosen by the sender — the mail is the sender's message, and it is erased
 * by a contact or window anchor, not by a document one) and the now-dangling
 * `attachments[].documentId` (a system id, not content).
 *
 * The same arm also fires under a contact or window anchor, for every
 * document the plan erases — including the rare case of a second sender's
 * invoice whose PDF deduplicated (`documents` is unique on `sha256`) onto a
 * document this erasure takes. That is the precedent `PROPOSALS_ERASED_
 * PREDICATE` already set ("any proposal on a reading of a document being
 * erased is about to be destroyed regardless of which job made it"): an
 * invoice record whose document is gone describes nothing that exists.
 *
 * Parameters, in both places: `$1` businessId, `$2` mailIds, `$3` documentIds.
 */
export const MAIL_INVOICES_ERASED_PREDICATE = `business_id = $1
  AND (mail_id = ANY ($2) OR document_id = ANY ($3))`;

/**
 * The task ledger's predicates (migration 052). Each one is interpolated
 * verbatim by `countItems` and by the executor, with the same parameters, so
 * the preview and the destruction cannot differ in text or in values.
 *
 * `ledger_events` and `ledger_reminders` cascade from `ledger_items`, and are
 * deleted EXPLICITLY, before it — the `proposals`-before-`document_readings`
 * lesson: a cascade that beat the explicit statement to the row would leave
 * it reporting zero for a table that really lost rows.
 *
 * Parameters, in all three: `$1` businessId, `$2` ledgerItemIds.
 */
export const LEDGER_ITEMS_ERASED_PREDICATE = `business_id = $1 AND item_id = ANY ($2)`;
export const LEDGER_EVENTS_ERASED_PREDICATE = `business_id = $1 AND item_id = ANY ($2)`;
export const LEDGER_REMINDERS_ERASED_PREDICATE = `business_id = $1 AND item_id = ANY ($2)`;

/**
 * `ledger_whatsapp_batches` holds only item ids, in the order the owner saw
 * them numbered, and `handleLedgerWhatsApp` resolves "2 בוצע" as
 * `items[2 - 1]` of the latest delivered batch. So an erasure must keep
 * every POSITION: removing an id would renumber the list and "2 בוצע" would
 * close the item that used to be third; deleting an emptied batch would make
 * the next reply resolve against an older batch. Each erased id is therefore
 * replaced in place by '' — no item id is ever '' (they are `LI-<ulid>`), so
 * `loadLedgerItem('')` is null and the reply is the existing not-found — and
 * no batch row is ever deleted. A batch that lists no erased id is never
 * touched; one already scrubbed lists '' and so is not matched again.
 *
 * Parameters, in both: `$1` businessId, `$2` ledgerItemIds.
 */
export const LEDGER_WHATSAPP_BATCHES_SCRUBBED_PREDICATE = `business_id = $1
  AND items && $2::text[]`;

export const LEDGER_WHATSAPP_BATCHES_SCRUB_SET = `items = ARRAY(
    SELECT CASE WHEN u.x = ANY ($2::text[]) THEN '' ELSE u.x END
      FROM unnest(items) WITH ORDINALITY AS u(x, n)
     ORDER BY u.n)`;

/**
 * Document production's predicates (migrations 053–058). Each one is
 * interpolated verbatim by `countItems` and by the executor, with the same
 * parameters.
 *
 * `document_versions` cascades from `document_productions` and
 * `document_cards` from `document_versions`; both are deleted EXPLICITLY and
 * leaf first — cards, then versions, then productions — the
 * `proposals`-before-`document_readings` lesson: a cascade that beat the
 * explicit statement to the row would leave it reporting zero for a table
 * that really lost rows. `document_versions` and the card's version carry no
 * `business_id` of their own to trust alone (versions have none at all), so
 * both are scoped through the production, which does.
 *
 * Parameters, in all three: `$1` businessId, `$2` productionIds.
 */
export const DOCUMENT_PRODUCTIONS_ERASED_PREDICATE = `business_id = $1 AND production_id = ANY ($2)`;
export const DOCUMENT_VERSIONS_ERASED_PREDICATE = `production_id IN (
    SELECT production_id FROM document_productions WHERE ${DOCUMENT_PRODUCTIONS_ERASED_PREDICATE})`;
export const DOCUMENT_CARDS_ERASED_PREDICATE = `business_id = $1 AND version_id IN (
    SELECT version_id FROM document_versions WHERE ${DOCUMENT_VERSIONS_ERASED_PREDICATE})`;

/**
 * `document_deliveries` (migration 055): one row per delivery job a card's
 * approval created — ids, plus every path `doc.save` wrote (`saved_paths`, 057/058). Deleted by
 * `job_id`, like `confirmed_step_claims`: every delivery job of an erased
 * production is dragged into `jobIds` by `buildErasurePlan`, so this reaches
 * all of them, and a delivery job the owner KEPT keeps its row with it.
 *
 * Parameters: `$1` businessId, `$2` jobIds.
 */
export const DOCUMENT_DELIVERIES_ERASED_PREDICATE = `business_id = $1 AND job_id = ANY ($2)`;

/**
 * A production still being worked on: a stage the loop has not finished, or
 * a terminal stage whose side effects (closing the origin job, the card, the
 * owner's message) have not run yet — the same `work.finished` flag the loop
 * reads. Erasing one would let the loop write a file under a row that is gone
 * and leave its origin job parked with no one to close it. Interpolated by
 * the plan-time refusal and, under a row lock, by the executor's re-check.
 */
export const PRODUCTION_LIVE_CONDITION = `(stage NOT IN (${TERMINAL_STAGES.map((t) => `'${t}'`).join(', ')})
    OR NOT coalesce((work ->> 'finished')::boolean, false))`;

/**
 * Calendar scheduling's predicates (migration 061). `meetings` holds a
 * client's name, email, phone and the owner's note; it is job-anchored (the
 * meeting's own job, or the client-reminder job it opened — the reminder
 * job's title and plan carry the client's name too) AND a discovery source of
 * its own in `buildErasurePlan`. `meeting_holds` holds ids and times only —
 * deleted by `job_id`, never a discovery source. No foreign keys on either,
 * so no cascade to order against. The calendar events themselves are never
 * deleted (see `ErasurePlan.calendarEventsKept`).
 *
 * **Delete and count by the meeting's OWN job only.** The reminder job
 * reaches a meeting only through discovery (`MEETINGS_REACHED_BY_JOB`), which
 * puts BOTH jobs in `jobIds`; if the owner keeps the meeting's job, the
 * meeting row must survive even when the reminder job is erased — a delete
 * arm on `reminder_job_id` would silently override that keep.
 *
 * Parameters, in both: `$1` businessId, `$2` jobIds.
 */
export const MEETINGS_ERASED_PREDICATE = `business_id = $1 AND job_id = ANY ($2)`;
/** Discovery/closure only — never a delete predicate. Same parameters. */
const MEETINGS_REACHED_BY_JOB = `business_id = $1
  AND (job_id = ANY ($2) OR reminder_job_id = ANY ($2))`;
export const MEETING_HOLDS_ERASED_PREDICATE = `business_id = $1 AND job_id = ANY ($2)`;

/** A meeting's content columns against a contact pattern (`$2`). */
const MEETING_CONTENT_MATCHES = `(client_name ILIKE $2 ${LIKE_ESCAPE}
      OR coalesce(client_email, '')  ILIKE $2 ${LIKE_ESCAPE}
      OR coalesce(client_phone, '')  ILIKE $2 ${LIKE_ESCAPE}
      OR coalesce(internal_note, '') ILIKE $2 ${LIKE_ESCAPE})`;

/**
 * External systems (Stage D, migrations 077–079). What an external system
 * told us is content about a person:
 *
 * - `external_reads.fields` — the fields an `ext.*` read step returned, kept
 *   for the job that read them. A discovery source by its own `fields`
 *   (through `jsonbContentMatches`), and deleted by `job_id`: every read
 *   belongs to a job, so a matched read puts its job in `jobIds` and the job
 *   carries the row out — and a job the owner KEPT keeps its reads, the same
 *   rule every other job-anchored row here follows.
 * - `external_events.fields` — what a webhook or a scan delivered. A
 *   discovery source of its own (no job writes it), deleted by its own
 *   `event_id`. A matched event pulls its `curation_job_id` (the learning job
 *   that curated it) into `jobIds`, so that job's trail and the
 *   `ext:<systemId>` memory chunks it wrote (`written_by_job`) follow.
 * - `external_learning_jobs` — ids and a failure time only, never a discovery
 *   source; deleted with its job.
 *
 * `external_system_drafts`, `external_calls` and `external_system_state` hold
 * the technician's configuration, call outcomes and counters — no person —
 * and are not wired.
 *
 * A window anchor brackets both content tables by their own `created_at`. A
 * document anchor has no closure into either: neither references a document,
 * and a predicate pretending otherwise would be a lie (the same position
 * `approval_requests` takes).
 *
 * No foreign keys between these tables, or to `jobs`: no cascade to order
 * against. The records at the provider are NEVER deleted — this module has no
 * client for any external system — and the preview names each system they
 * stay in (`ErasurePlan.externalSystemsKept`).
 *
 * Parameters: reads and learning jobs `$1` businessId, `$2` jobIds; events
 * `$1` businessId, `$2` externalEventIds. The same text in `countItems` and
 * in the executor.
 */
export const EXTERNAL_READS_ERASED_PREDICATE = `business_id = $1 AND job_id = ANY ($2)`;
export const EXTERNAL_EVENTS_ERASED_PREDICATE = `business_id = $1 AND event_id = ANY ($2)`;
export const EXTERNAL_LEARNING_JOBS_ERASED_PREDICATE = `business_id = $1 AND job_id = ANY ($2)`;

/**
 * Web research (migration 087). A person can be in the question ("find Dana
 * Cohen's phone") or in what the sites said (`findings`), so:
 *
 * - `web_research_runs.question` (`ILIKE`) and `findings`
 *   (`jsonbContentMatches`) are contact-anchor discovery sources. A matched
 *   run pulls its `job_id` — and its `screenshot_job_id`, the job that sent a
 *   screenshot on — into `jobIds`, and the run is then erased WITH ITS JOB:
 *   `ErasurePlan.webRunIds` is every run whose `job_id` is in the final
 *   `jobIds`, so a job the owner kept keeps its run.
 * - `web_screenshots` (url, title, the file), `web_live_frames` and
 *   `web_live_commands` go with their run. The screenshot files go into
 *   `filePaths` only when `webShotFile` places them under
 *   `web/<businessId>/`; any other stored path is `filesNotDeleted`.
 *
 * A window anchor brackets runs by their own `created_at`. A document anchor
 * has no closure: a run never references a document, and a predicate
 * pretending otherwise would be a lie (the position `approval_requests`
 * takes). No foreign keys between the four tables or to `jobs`, so no cascade
 * to order against; the executor still deletes child before parent.
 *
 * What the sites and the search provider received (the pages fetched, the
 * queries sent) is NEVER deleted — this module has no client for either —
 * and the preview says so (`WEB_RESEARCH_KEPT_NOTE` in the dashboard views).
 *
 * Parameters, in `countItems` and in the executor: `$1` businessId, `$2`
 * webRunIds.
 */
export const WEB_RESEARCH_RUNS_ERASED_PREDICATE = `business_id = $1 AND run_id = ANY ($2)`;
export const WEB_SCREENSHOTS_ERASED_PREDICATE = `business_id = $1 AND run_id = ANY ($2)`;
export const WEB_LIVE_FRAMES_ERASED_PREDICATE = `business_id = $1 AND run_id = ANY ($2)`;
export const WEB_LIVE_COMMANDS_ERASED_PREDICATE = `business_id = $1 AND run_id = ANY ($2)`;

/**
 * A run the browser is still working on (or waiting on the owner for)
 * refuses the erasure, at plan time and again under the executor's row lock:
 * the runner would go on writing screenshots and findings under a row this
 * erasure deletes — the name coming back a moment after it was reported
 * gone. The same reasoning as `PRODUCTION_LIVE_CONDITION`.
 */
export const WEB_RUN_LIVE_CONDITION = `state IN ('queued', 'running', 'awaiting_human')`;

/**
 * A learning job that is still open counts as live, beside `LIVE_PHASES`.
 *
 * `learn.ts` moves a learning job `intake → understand → closed|failed`, and
 * the curator runs while it sits in `understand` — on a brief it has ALREADY
 * built from the events it claimed. Erasing those events under it would not
 * stop the chunks it is about to write: the name would come back into
 * `memories` a moment after the erasure reported it gone. So an open learning
 * job refuses, at plan time and again under the executor's row lock.
 *
 * Scoped to learning jobs (a row in `external_learning_jobs`) rather than
 * adding `understand` to `LIVE_PHASES`: other jobs pass through `understand`
 * in moments, and one stranded there by a crash is inert (nothing picks it
 * up) — making it unerasable forever would buy nothing.
 *
 * **And only while it is young** — created within `LEARNING_JOB_STALE_MINUTES`,
 * the same constant the stale sweep uses. Past that a pass has crashed: an
 * open job past the limit is not live here, so a crash can never block an
 * erasure, and the sweep at the start of every learning pass
 * (`releaseStaleClaims`, which also finds jobs that hold no claim) fails it.
 * A pass that really is still curating after 30 minutes is not protected;
 * the curator call's own deadline is far shorter.
 *
 * Interpolated into a `SELECT ... FROM jobs` (unaliased): it reads the outer
 * row as `jobs`.
 */
export const LEARNING_JOB_OPEN_CONDITION = `(jobs.phase IN ('intake', 'understand')
    AND jobs.created_at >= now() - make_interval(mins => ${LEARNING_JOB_STALE_MINUTES})
    AND EXISTS (SELECT 1 FROM external_learning_jobs l
                 WHERE l.business_id = jobs.business_id AND l.job_id = jobs.job_id))`;

/**
 * `ledger_critical_rules` of kind `counterparty`: the `match` is a person's
 * name, address or domain. Found by a contact anchor only (a rule is the
 * owner's configuration, not an event a window brackets). Parameters: `$1`
 * businessId, `$2` ledgerRuleIds.
 */
export const LEDGER_CRITICAL_RULES_ERASED_PREDICATE = `business_id = $1 AND rule_id = ANY ($2)`;

/**
 * Setup data (migration 073). Both are found by a contact anchor only, by
 * their own content — no job or document leads to either — and neither has a
 * closure for a window or document anchor: they record who the business
 * works with, not an event a window brackets.
 *
 * `business_colleagues`: a confirmed colleague whose `name` or `phone`
 * matches is deleted. Parameters, in both places: `$1` businessId, `$2`
 * colleagueIds.
 */
export const BUSINESS_COLLEAGUES_ERASED_PREDICATE = `business_id = $1 AND colleague_id = ANY ($2)`;

/**
 * `setup_packages`: the technician's pending package, deleted WHOLE when its
 * contacts, colleagues or boss number name the contact. It is
 * pre-confirmation data; scrubbing one entry out of a JSON array would buy
 * nothing the owner can see. Parameters, in both places: `$1` businessId,
 * `$2` the plan's `setupPackageMatched` boolean.
 */
export const SETUP_PACKAGES_ERASED_PREDICATE = `business_id = $1 AND $2::boolean`;

/** A colleague row's identifying columns against a contact pattern (`$2`). */
const COLLEAGUE_CONTENT_MATCHES = `(name ILIKE $2 ${LIKE_ESCAPE}
      OR phone ILIKE $2 ${LIKE_ESCAPE})`;

/**
 * A setup package's content against a contact pattern (`$2`). The JSONB
 * arrays go through `jsonbContentMatches`, so a name with `"` or a line
 * break — escaped in the JSONB text form — is still found.
 */
const SETUP_PACKAGE_CONTENT_MATCHES = `(${jsonbContentMatches('contacts', '$2')}
      OR ${jsonbContentMatches('colleagues', '$2')}
      OR coalesce(boss_whatsapp, '') ILIKE $2 ${LIKE_ESCAPE})`;

/**
 * A ledger item's own content, matched against a contact pattern (`$2`).
 * `stages`/`proposed_stages` go through `jsonbContentMatches`, so a name with
 * `"` or a line break — escaped in the JSONB text form — is still found.
 */
const LEDGER_ITEM_CONTENT_MATCHES = `(description ILIKE $2 ${LIKE_ESCAPE}
      OR coalesce(counterparty_name, '')   ILIKE $2 ${LIKE_ESCAPE}
      OR coalesce(counterparty_email, '')  ILIKE $2 ${LIKE_ESCAPE}
      OR coalesce(counterparty_domain, '') ILIKE $2 ${LIKE_ESCAPE}
      OR coalesce(reference, '')           ILIKE $2 ${LIKE_ESCAPE}
      OR ${jsonbContentMatches('stages', '$2')}
      OR ${jsonbContentMatches('proposed_stages', '$2')})`;

/**
 * A mail's content columns, matched against a contact pattern (`$2`). Every
 * column a person's identity or words can land in: sender, display name,
 * reply-to, recipients, subject, body, the model's summary, and the
 * attachment list (file names are chosen by the sender). Never the provider
 * ids, flags, categories or labels — structure and closed sets, not content.
 *
 * `attachments::text` also carries each attachment's `summary` (and
 * `docType`) that the triage reader wrote from a PDF's text (spec §9.3), so a
 * contact named only inside an attachment summary is matched too.
 *
 * **Known gap.** A contact anchor does not search `document_artifacts` — the
 * extracted text of the attached files themselves. A person named only
 * inside a PDF (and in neither the mail nor the reader's summary of it) is
 * not found by this pattern; that document is erased only when the mail that
 * delivered it is matched (its documents go with it) or by a document
 * anchor. Searching artefact text by contact would reach every document
 * that merely mentions the name, which is a different, broader erasure.
 */
const MAIL_CONTENT_MATCHES = `(from_address ILIKE $2 ${LIKE_ESCAPE}
      OR coalesce(from_name, '')  ILIKE $2 ${LIKE_ESCAPE}
      OR coalesce(reply_to, '')   ILIKE $2 ${LIKE_ESCAPE}
      OR array_to_string(to_addresses, chr(10)) ILIKE $2 ${LIKE_ESCAPE}
      OR subject ILIKE $2 ${LIKE_ESCAPE}
      OR coalesce(body_text, '')  ILIKE $2 ${LIKE_ESCAPE}
      OR coalesce(summary, '')    ILIKE $2 ${LIKE_ESCAPE}
      OR ${jsonbContentMatches('attachments', '$2')})`;

/**
 * A production's own content columns (alias `p`), matched against a contact
 * pattern (`$2`): the request as typed, the destination, the working record
 * (drafted spec, previous attempt, card notes) and the findings. The JSONB
 * ones go through `jsonbContentMatches`, so a name with `"` or a line break
 * is still found. Never `format`/`kind`/`stage`/`source_document_ids` —
 * closed sets and ids, not content.
 */
const PRODUCTION_CONTENT_MATCHES = `(p.instruction_text ILIKE $2 ${LIKE_ESCAPE}
      OR ${jsonbContentMatches('p.destination', '$2')}
      OR ${jsonbContentMatches('p.work', '$2')}
      OR ${jsonbContentMatches('p.findings', '$2')})`;

/** A version's content columns (alias `v`): the spec and both checks' results. */
const VERSION_CONTENT_MATCHES = `(${jsonbContentMatches('v.spec', '$2')}
      OR ${jsonbContentMatches('v.check1', '$2')}
      OR ${jsonbContentMatches('v.check2', '$2')})`;

/**
 * The `jobs` rows an erasure scrubs, and what gets emptied on them — as
 * shared constants for the same reason `APPROVAL_REQUESTS_SCRUB_SET` is one
 * (fix round 1, item 2). `awaiting_envelope_id` is migration 028's plain
 * `TEXT` column with no foreign key, pointing at the `agent_envelopes` row
 * that reports back to a PARKED parent (`jobs.phase = 'followup'`) once its
 * child finishes. `LIVE_PHASES` is `['execute', 'await_approval']`, so a
 * parked parent is not "live" by either the plan-time refusal or the
 * in-transaction re-check — nothing stops `agent_envelopes` from deleting
 * that very row out from under it. This is the same shape `LIVE_PHASES`'s own
 * docblock already names ("leaves a job pointing at a plan that no longer
 * exists"), one column over from `job_plans`.
 *
 * `title` and `awaiting_envelope_id` are cleared together, in one predicate
 * and one `SET`, because a job can need either half alone: a job with no
 * title left to scrub but a live envelope pointer, or vice versa, must still
 * be picked up and scrubbed.
 *
 * **Clearing the pointer alone is NOT the fix for a parked parent — it is
 * only content hygiene, and it used to be mistaken for the fix (fix round 1,
 * item 2; corrected in fix round 2, item 1).** A cleared `NULL` pointer on a
 * job still sitting in `phase = 'followup'` gives that job no way out:
 * `resumeDelegatedJobs`'s own docblock calls itself that job's ONLY possible
 * mover, and its query requires `awaiting_envelope_id IS NOT NULL` — a job
 * this `SET` just nulled no longer matches it. `wakeDueJobs` cannot pick it
 * up either (`wake_at` is NULL for a delegation park, not a retry). The job
 * is left in a phase with no reader — "parked" became "stranded" instead of
 * "killed", and a phase with no reader is not a resting place. What actually
 * resolves this is `STRANDED_PARENT_PREDICATE` below, which moves such a job
 * to `failed` as part of the same erasure. This `SET` still runs
 * unconditionally on every job in `jobIds`, stranded or not, because the
 * `title` half has nothing to do with parking at all.
 */
export const JOBS_SCRUBBED_PREDICATE = `business_id = $1 AND job_id = ANY ($2)
  AND (title IS NOT NULL OR awaiting_envelope_id IS NOT NULL)`;

export const JOBS_SCRUB_SET = `title = NULL, awaiting_envelope_id = NULL`;

/**
 * A job parked on a delegation whose OWN `agent_envelopes` row this erasure
 * is about to delete — the count the preview shows for `ErasureItem`'s
 * `'fail'` action (see that type's own docblock for the full failure chain).
 *
 * **One predicate, shared by text, not just by agreement (fix round 3, item
 * 2).** A first version of this had the executor re-express the same
 * condition as a JS filter over the locked rows — correct today, but exactly
 * the drift every OTHER disposition in this module avoids by sharing one
 * exported SQL constant (`PROPOSALS_ERASED_PREDICATE`,
 * `APPROVAL_REQUESTS_ERASED_PREDICATE`, `AGENT_ENVELOPES_ERASED_PREDICATE`,
 * `JOBS_SCRUBBED_PREDICATE` all do this; spec §5.1.1's whole point is that
 * the preview and the destruction cannot differ in text any more than in
 * values). The argument for not RE-QUERYING `jobs` after other statements
 * run is real (a table `agent_envelopes` is about to delete would be read a
 * second time with different results) — but that argues against a second
 * `SELECT`, not against reusing this constant's TEXT. The executor now
 * interpolates it as a computed column on the SAME locked `SELECT` the
 * liveness check already runs (`(${STRANDED_PARENT_PREDICATE}) AS
 * stranded`), so the condition is evaluated exactly once, before any delete,
 * and the preview and the executor read the identical SQL.
 *
 * Read-only here for the PREVIEW specifically: `buildErasurePlan` has no lock
 * and no transaction, so its own use of this constant is an estimate exactly
 * like the `LIVE_PHASES` refusal above is — re-verified at execution time
 * under the `FOR UPDATE` lock, not trusted as still true by the time the
 * owner confirms.
 *
 * **Only the meaningful half is shared (fix round 4, item 3).** The
 * job-scoping arm — `business_id = $1 AND job_id = ANY ($2)` — is still
 * restated by hand as the executor's own locked `SELECT`'s `WHERE`, not read
 * from this constant; only `phase = 'followup' AND awaiting_envelope_id IS
 * NOT NULL` is shared as the computed column. If the SCOPING arm here ever
 * changed, `countItems` would count under the new scope while the executor
 * kept applying its own, intersected with whatever changed — preview and
 * execution would diverge one clause over from where this fix round closed
 * the gap. Not restructured, because the direction of that failure is safe:
 * the executor can only fail FEWER jobs than the preview promised, never
 * more, and it would surface as a visible count mismatch rather than
 * silently. Worth a sentence, not worth the extra indirection today.
 *
 * Parameters: `$1` businessId, `$2` jobIds.
 */
export const STRANDED_PARENT_PREDICATE = `business_id = $1 AND job_id = ANY ($2)
  AND phase = 'followup' AND awaiting_envelope_id IS NOT NULL`;

/**
 * True only for a relative path that, normalised, starts with `prefix`
 * (`produced/<businessId>/<productionId>/`) — so `..` segments, an absolute
 * path or another production's folder never reach the unlink list.
 */
function isProducedPath(relative: string, prefix: string): boolean {
  if (isAbsolute(relative)) return false;
  const normalised = normalize(relative);
  return normalised.startsWith(prefix) && !normalised.split(sep).includes('..');
}

async function idsFrom(
  db: Queryable,
  sql: string,
  params: unknown[],
  column: string,
): Promise<string[]> {
  const { rows } = await db.query<Record<string, string>>(sql, params);
  return rows.map((row) => row[column] as string);
}

export async function buildErasurePlan(
  db: BusinessDb,
  anchor: ErasureAnchor,
  options: { documentRoot?: string } = {},
): Promise<ErasurePlan> {
  const businessId = db.businessId;
  const documentRoot = options.documentRoot ?? config.documentRoot;

  const jobIds = new Set<string>();
  const documentIds = new Set<string>();
  const digestIds = new Set<string>();
  const draftIds = new Set<string>();
  const mailIds = new Set<string>();
  const ledgerItemIds = new Set<string>();
  const ledgerRuleIds = new Set<string>();
  const productionIds = new Set<string>();
  const colleagueIds = new Set<string>();
  const externalEventIds = new Set<string>();
  const contactSuggestionIds = new Set<string>();
  let setupPackageMatched = false;

  if (anchor.kind === 'contact') {
    const pattern = `%${likeLiteral(anchor.identifier)}%`;
    const exact = anchor.identifier;
    const phoneKey = contactPhoneKey(anchor);

    for (const jobId of await idsFrom(
      db,
      `SELECT DISTINCT job_id FROM job_authorizations
        WHERE business_id = $1 AND $2 = ANY (recipients)`,
      [businessId, exact],
      'job_id',
    )) jobIds.add(jobId);

    for (const jobId of await idsFrom(
      db,
      `SELECT DISTINCT job_id FROM job_plans
        WHERE business_id = $1 AND ${jsonbContentMatches('plan', '$2')}`,
      [businessId, pattern],
      'job_id',
    )) jobIds.add(jobId);

    for (const jobId of await idsFrom(
      db,
      `SELECT DISTINCT job_id FROM boss_instructions
        WHERE business_id = $1
          AND (text ILIKE $2 ${LIKE_ESCAPE} OR coalesce(answer, '') ILIKE $2 ${LIKE_ESCAPE})`,
      [businessId, pattern],
      'job_id',
    )) jobIds.add(jobId);

    // `autonomy_marks.note` is owner-typed free text and is not restricted to
    // naming only the counterparty the corrected step was addressed to — a
    // note about who was wrongly cc'd, or who should have been contacted
    // instead, can name someone the job's plan/title/instructions/
    // authorizations never mention at all. Without this query such a job is
    // never placed in `jobIds`, the `job_id = ANY($2)` deletion below never
    // reaches it, and the name survives an erasure permanently — the same
    // defect class already fixed twice in this module (`job_plans`, the
    // orphan `approval_requests` card). `boss_instructions` just above is the
    // template: a table reached BOTH as a discovery source (by its own
    // content) and as a closure target (by `job_id` membership), and
    // `autonomy_marks` needs the same pairing, not just the second half.
    for (const jobId of await idsFrom(
      db,
      `SELECT DISTINCT job_id FROM autonomy_marks
        WHERE business_id = $1 AND note ILIKE $2 ${LIKE_ESCAPE}`,
      [businessId, pattern],
      'job_id',
    )) jobIds.add(jobId);

    // `action_updates` (migration 047) is a discovery source of its own, not
    // only a closure target: its `recipient`/`subject`/`body` hold the step's
    // values as plain text, while the `job_plans` query above matches the
    // plan's JSONB TEXT FORM, which escapes `"` and newlines. An identifier
    // like `אלפא בע"מ` therefore matches here and NOT in `job_plans` — without
    // this query the job never enters `jobIds` and the update row (and the
    // plan beside it) survive the erasure.
    for (const jobId of await idsFrom(
      db,
      `SELECT DISTINCT job_id FROM action_updates
        WHERE business_id = $1
          AND (coalesce(recipient, '') ILIKE $2 ${LIKE_ESCAPE}
               OR coalesce(subject, '') ILIKE $2 ${LIKE_ESCAPE}
               OR body ILIKE $2 ${LIKE_ESCAPE})`,
      [businessId, pattern],
      'job_id',
    )) jobIds.add(jobId);

    // `instruction_confirmations` (migration 048) is a discovery source of its
    // own: the question holds the full step content as the owner saw it, and
    // an option he did not choose is never bound to `job_plans` at all — a
    // name only in that option, or only in the rendered `presented_text`, is
    // found here and nowhere else. `options` goes through
    // `jsonbContentMatches` so a name with `"` or a newline (escaped in the
    // JSONB text form) is still matched.
    for (const jobId of await idsFrom(
      db,
      `SELECT DISTINCT job_id FROM instruction_confirmations
        WHERE business_id = $1
          AND (presented_text ILIKE $2 ${LIKE_ESCAPE}
               OR ${jsonbContentMatches('options', '$2')})`,
      [businessId, pattern],
      'job_id',
    )) jobIds.add(jobId);

    // `agent_envelopes.payload` is a plan-issued delegation's own step input,
    // and is therefore normally already found through `job_plans.plan` above
    // — but `requestHelp` can also be invoked directly, with no plan step
    // behind it (Task 10), and that delegation's contact-naming payload would
    // otherwise have no text anywhere for this search to find it by. Keyed on
    // `parent_job_id`, the same column `AGENT_ENVELOPES_ERASED_PREDICATE`
    // deletes by, for the same reason `boss_instructions`/`autonomy_marks`
    // above are both a discovery source and a closure target: see that
    // predicate's own docblock for the full trace of why no `child_job_id`
    // side is needed here.
    for (const jobId of await idsFrom(
      db,
      `SELECT DISTINCT parent_job_id AS job_id FROM agent_envelopes
        WHERE business_id = $1 AND ${jsonbContentMatches('payload', '$2')}`,
      [businessId, pattern],
      'job_id',
    )) jobIds.add(jobId);

    // `verification_verdicts.verdict`. A criterion's `detail` is free text the
    // JUDGE MODEL writes, quoting the draft or the answer when it helps —
    // exactly the `agent_envelopes.payload` shape above. The `job_plans.plan`
    // query above does reach `gov.verify`'s job for a contact named in the
    // DRAFT, because `beginVerification` binds the draft into that job's plan
    // — but the judge writes its own prose, and a name it puts in `detail`
    // need not appear in the draft at all. So this query is not redundant
    // with that one: without it, a verdict that is the ONLY surviving place a
    // counterparty's name appears for this job is invisible to a
    // contact-anchored erasure, even though
    // `VERIFICATION_VERDICTS_ERASED_PREDICATE` would delete the row once the
    // job is found some other way.
    for (const jobId of await idsFrom(
      db,
      `SELECT DISTINCT job_id FROM verification_verdicts
        WHERE business_id = $1 AND ${jsonbContentMatches('verdict', '$2')}`,
      [businessId, pattern],
      'job_id',
    )) jobIds.add(jobId);

    // `job_id IS NOT NULL` because this query derives JOB ids and a NULL is
    // not one. The orphan card it skips is not lost: it is matched directly,
    // by its own content, in `APPROVAL_REQUESTS_ERASED_PREDICATE` below.
    for (const jobId of await idsFrom(
      db,
      `SELECT DISTINCT job_id FROM approval_requests
        WHERE business_id = $1 AND job_id IS NOT NULL
          AND (${jsonbContentMatches('proposed_input', '$2')}
            OR ${jsonbContentMatches('edited_input', '$2')}
            OR summary ILIKE $2 ${LIKE_ESCAPE}
            OR detail  ILIKE $2 ${LIKE_ESCAPE})`,
      [businessId, pattern],
      'job_id',
    )) jobIds.add(jobId);

    // `whatsapp_messages` is reached as a closure target by `job_id`
    // membership (`WHATSAPP_MESSAGES_ERASED_PREDICATE`'s job arm), so a name
    // that appears ONLY here — a non-opening message on an existing job
    // (only the message that OPENED a job is mirrored into
    // `boss_instructions.text`, which has `job_id NOT NULL UNIQUE`; every
    // later message on that same job has its text nowhere else), or an
    // assistant-authored `recordOutbound` body, which is stored in no other
    // table at all — must be able to put its job into `jobIds` first. The
    // same pairing `boss_instructions`, `autonomy_marks`, `agent_envelopes`
    // and `verification_verdicts` above all have: fix round 3's HIGH finding
    // was exactly this table having the closure half (the content arm inside
    // `job_id IS NULL`) without this discovery half, so a contact named only
    // in a job-tied message's own `sender_number`/`body`/`transcript` was
    // reached by neither the job arm (nothing else discovered that job) nor
    // the content arm (switched off by the gate the job arm needs to stay
    // safe) — `countItems` reported zero, the owner was told the row was
    // gone, and it survived permanently. `job_id IS NOT NULL` because this
    // query derives JOB ids; the orphan row it skips is matched directly, by
    // its own content, in `WHATSAPP_MESSAGES_ERASED_PREDICATE`'s own
    // `job_id IS NULL` arm.
    for (const jobId of await idsFrom(
      db,
      `SELECT DISTINCT job_id FROM whatsapp_messages
        WHERE business_id = $1 AND job_id IS NOT NULL
          AND (coalesce(sender_number, '')    ILIKE $2 ${LIKE_ESCAPE}
            OR coalesce(recipient_number, '') ILIKE $2 ${LIKE_ESCAPE}
            OR coalesce(body, '')             ILIKE $2 ${LIKE_ESCAPE}
            OR coalesce(transcript, '')       ILIKE $2 ${LIKE_ESCAPE}
            OR ($3::text IS NOT NULL
                AND (${digitsOf('sender_number')} = $3 OR ${digitsOf('recipient_number')} = $3)))`,
      [businessId, pattern, phoneKey],
      'job_id',
    )) jobIds.add(jobId);

    // WhatsApp conversations with contacts (migration 083): the card job of
    // every conversation the contact names — by its number (EQUALITY with the
    // phone key) or its memory subject key — joins `jobIds`, and through it
    // the conversation itself, its card, its plan and its decisions (see
    // `CONTACT_CONVERSATIONS_ERASED_PREDICATE`). A conversation with no card
    // job is matched directly by that predicate's contact arm.
    for (const jobId of await idsFrom(
      db,
      `SELECT DISTINCT card_job_id AS job_id FROM contact_conversations
        WHERE business_id = $1 AND card_job_id IS NOT NULL
          AND (($2::text IS NOT NULL AND contact_key = $2)
            OR coalesce(contact_subject_key, '') ILIKE $3 ${LIKE_ESCAPE})`,
      [businessId, phoneKey, pattern],
      'job_id',
    )) jobIds.add(jobId);

    // WhatsApp contacts phase 2 (migration 085): the classifier's one-line
    // summaries — on the card context of a job, and on the owner's decision
    // row — are free text about what the sender asked. Each brings its job
    // in, and through it the context, the clearance and the decision.
    for (const jobId of await idsFrom(
      db,
      `SELECT DISTINCT job_id FROM contact_card_context
        WHERE business_id = $1 AND summary ILIKE $2 ${LIKE_ESCAPE}`,
      [businessId, pattern],
      'job_id',
    )) jobIds.add(jobId);
    for (const jobId of await idsFrom(
      db,
      `SELECT DISTINCT job_id FROM contact_reply_decisions
        WHERE business_id = $1 AND coalesce(summary, '') ILIKE $2 ${LIKE_ESCAPE}`,
      [businessId, pattern],
      'job_id',
    )) jobIds.add(jobId);

    // Package 2 (migration 086): a suggestion's own payload text — see
    // `CONTACT_SUGGESTIONS_ERASED_PREDICATE`.
    for (const suggestionId of await idsFrom(
      db,
      `SELECT suggestion_id FROM contact_suggestions
        WHERE business_id = $1 AND ${jsonbContentMatches('payload', '$2')}`,
      [businessId, pattern],
      'suggestion_id',
    )) contactSuggestionIds.add(suggestionId);

    // The documents assigned to the contact's number (invoices uploaded by the
    // owner, found in sent mail or in accounting) go through the existing
    // document path — rows, artifacts, readings and file.
    if (phoneKey !== null) {
      for (const documentId of await idsFrom(
        db,
        `SELECT DISTINCT document_id FROM contact_documents WHERE business_id = $1 AND contact_key = $2`,
        [businessId, phoneKey],
        'document_id',
      )) documentIds.add(documentId);
    }

    for (const jobId of await idsFrom(
      db,
      `SELECT job_id FROM jobs WHERE business_id = $1 AND coalesce(title, '') ILIKE $2 ${LIKE_ESCAPE}`,
      [businessId, pattern],
      'job_id',
    )) jobIds.add(jobId);

    // `digests` carries no job id at all — see this module's header for why
    // it is discovered by its own `body` alone, with no job-membership half
    // the way `boss_instructions`/`autonomy_marks`/`agent_envelopes`/
    // `verification_verdicts` above also have. Without this query a contact
    // named only in a digest's rendered summary — a failed job's title, a
    // rejected document's name, an expired approval's recipient — is never
    // placed anywhere this erasure looks, and the name survives permanently.
    for (const digestId of await idsFrom(
      db,
      `SELECT digest_id FROM digests WHERE business_id = $1 AND body ILIKE $2 ${LIKE_ESCAPE}`,
      [businessId, pattern],
      'digest_id',
    )) digestIds.add(digestId);

    // The interview draft, by its own `answers` — no job or document leads to
    // it. See `CHARTER_INTERVIEW_DRAFTS_ERASED_PREDICATE` for why only this
    // anchor reaches it.
    for (const draftId of await idsFrom(
      db,
      `SELECT draft_id FROM charter_interview_drafts
        WHERE business_id = $1 AND ${jsonbContentMatches('answers', '$2')}`,
      [businessId, pattern],
      'draft_id',
    )) draftIds.add(draftId);

    // The mailbox, by its own content — see this module's header. Two
    // sources: the mail row's own columns, and its invoice rows (the
    // supplier's name and the invoice's number and file name are written
    // from the mail, but a reader of this query should not have to know
    // that to trust it covers them).
    for (const mailId of await idsFrom(
      db,
      `SELECT mail_id FROM mail_messages WHERE business_id = $1 AND ${MAIL_CONTENT_MATCHES}`,
      [businessId, pattern],
      'mail_id',
    )) mailIds.add(mailId);

    for (const mailId of await idsFrom(
      db,
      `SELECT DISTINCT mail_id FROM mail_invoices
        WHERE business_id = $1
          AND (supplier_address ILIKE $2 ${LIKE_ESCAPE}
            OR coalesce(supplier_name, '')  ILIKE $2 ${LIKE_ESCAPE}
            OR coalesce(invoice_number, '') ILIKE $2 ${LIKE_ESCAPE}
            OR coalesce(file_name, '')      ILIKE $2 ${LIKE_ESCAPE})`,
      [businessId, pattern],
      'mail_id',
    )) mailIds.add(mailId);

    // The task ledger, by its own content: the item's columns, any event's
    // note, any reminder's body. See this module's header (migration 052).
    for (const itemId of await idsFrom(
      db,
      `SELECT item_id FROM ledger_items li
        WHERE li.business_id = $1
          AND (${LEDGER_ITEM_CONTENT_MATCHES}
            OR EXISTS (SELECT 1 FROM ledger_events e
                        WHERE e.business_id = $1 AND e.item_id = li.item_id
                          AND coalesce(e.note, '') ILIKE $2 ${LIKE_ESCAPE})
            OR EXISTS (SELECT 1 FROM ledger_reminders r
                        WHERE r.business_id = $1 AND r.item_id = li.item_id
                          AND r.body ILIKE $2 ${LIKE_ESCAPE}))`,
      [businessId, pattern],
      'item_id',
    )) ledgerItemIds.add(itemId);

    for (const ruleId of await idsFrom(
      db,
      `SELECT rule_id FROM ledger_critical_rules
        WHERE business_id = $1 AND kind = 'counterparty' AND match ILIKE $2 ${LIKE_ESCAPE}`,
      [businessId, pattern],
      'rule_id',
    )) ledgerRuleIds.add(ruleId);

    // Meetings (migration 061), by their own content: client name/email/phone
    // and the owner's note. A name only in an `internal_note` reaches no
    // other table. Both the meeting's job and its reminder job are added.
    const meetingsByContent = await db.query<{ job_id: string; reminder_job_id: string | null }>(
      `SELECT job_id, reminder_job_id FROM meetings
        WHERE business_id = $1 AND ${MEETING_CONTENT_MATCHES}`,
      [businessId, pattern],
    );
    for (const row of meetingsByContent.rows) {
      jobIds.add(row.job_id);
      if (row.reminder_job_id !== null) jobIds.add(row.reminder_job_id);
    }

    // Document production, by its own content — every column of all four
    // tables that can name a person, onto the production that owns it. See
    // this module's header (migrations 053–058).
    for (const productionId of await idsFrom(
      db,
      `SELECT production_id FROM document_productions p
        WHERE p.business_id = $1
          AND (${PRODUCTION_CONTENT_MATCHES}
            OR EXISTS (SELECT 1 FROM document_versions v
                        WHERE v.production_id = p.production_id
                          AND (${VERSION_CONTENT_MATCHES}
                            OR EXISTS (SELECT 1 FROM document_cards c
                                        WHERE c.business_id = $1 AND c.version_id = v.version_id
                                          AND ${jsonbContentMatches('c.delivery_plans', '$2')})
                            OR EXISTS (SELECT 1 FROM document_deliveries d
                                        WHERE d.business_id = $1 AND d.version_id = v.version_id
                                          AND array_to_string(d.saved_paths, chr(10)) ILIKE $2 ${LIKE_ESCAPE}))))`,
      [businessId, pattern],
      'production_id',
    )) productionIds.add(productionId);

    // Setup data (migration 073), by its own content: a confirmed colleague
    // by name or phone, and the technician's pending package by any of its
    // three fields. See `BUSINESS_COLLEAGUES_ERASED_PREDICATE`.
    for (const colleagueId of await idsFrom(
      db,
      `SELECT colleague_id FROM business_colleagues
        WHERE business_id = $1 AND ${COLLEAGUE_CONTENT_MATCHES}`,
      [businessId, pattern],
      'colleague_id',
    )) colleagueIds.add(colleagueId);

    // External systems (migrations 077–079), by their own `fields`. A read
    // brings its job (which deletes it); an event is erased by its own id.
    for (const jobId of await idsFrom(
      db,
      `SELECT DISTINCT job_id FROM external_reads
        WHERE business_id = $1 AND ${jsonbContentMatches('fields', '$2')}`,
      [businessId, pattern],
      'job_id',
    )) jobIds.add(jobId);

    for (const eventId of await idsFrom(
      db,
      `SELECT event_id FROM external_events
        WHERE business_id = $1 AND ${jsonbContentMatches('fields', '$2')}`,
      [businessId, pattern],
      'event_id',
    )) externalEventIds.add(eventId);

    // Web research (migration 087), by the question, the constraints and the
    // findings. A run brings its job and its screenshot job; the run goes with
    // its job. `send_screenshot_to` is a phone number and is not searched
    // here: it is reached through the run's job, whose bound plan
    // (`job_plans`, matched above) carries it as `sendScreenshotTo`.
    const webRuns = await db.query<{ job_id: string; screenshot_job_id: string | null }>(
      `SELECT job_id, screenshot_job_id FROM web_research_runs
        WHERE business_id = $1
          AND (question ILIKE $2 ${LIKE_ESCAPE}
            OR coalesce(constraints, '') ILIKE $2 ${LIKE_ESCAPE}
            OR ${jsonbContentMatches('findings', '$2')})`,
      [businessId, pattern],
    );
    for (const row of webRuns.rows) {
      jobIds.add(row.job_id);
      if (row.screenshot_job_id !== null) jobIds.add(row.screenshot_job_id);
    }

    const setupHit = await db.query<{ hit: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM setup_packages
          WHERE business_id = $1 AND ${SETUP_PACKAGE_CONTENT_MATCHES}
       ) AS hit`,
      [businessId, pattern],
    );
    setupPackageMatched = setupHit.rows[0]?.hit === true;
  }

  if (anchor.kind === 'window') {
    // `received_at`, not `created_at` — see this module's header.
    for (const mailId of await idsFrom(
      db,
      `SELECT mail_id FROM mail_messages WHERE business_id = $1 AND received_at >= $2 AND received_at < $3`,
      [businessId, anchor.fromIso, anchor.toIso],
      'mail_id',
    )) mailIds.add(mailId);

    for (const jobId of await idsFrom(
      db,
      `SELECT job_id FROM jobs WHERE business_id = $1 AND created_at >= $2 AND created_at < $3`,
      [businessId, anchor.fromIso, anchor.toIso],
      'job_id',
    )) jobIds.add(jobId);

    // `created_at`, not `window_start`/`window_end` — see this module's
    // header for the full reasoning and the case against.
    for (const digestId of await idsFrom(
      db,
      `SELECT digest_id FROM digests WHERE business_id = $1 AND created_at >= $2 AND created_at < $3`,
      [businessId, anchor.fromIso, anchor.toIso],
      'digest_id',
    )) digestIds.add(digestId);

    // A new-topic suggestion by its own `created_at` (the auto-reply and
    // public-document kinds hold no person — see the predicate's docblock).
    for (const suggestionId of await idsFrom(
      db,
      `SELECT suggestion_id FROM contact_suggestions
        WHERE business_id = $1 AND kind = 'new_topic' AND created_at >= $2 AND created_at < $3`,
      [businessId, anchor.fromIso, anchor.toIso],
      'suggestion_id',
    )) contactSuggestionIds.add(suggestionId);

    // `created_at`: when the owner said it — the row's own instant, the
    // convention every other window predicate here keeps.
    for (const itemId of await idsFrom(
      db,
      `SELECT item_id FROM ledger_items WHERE business_id = $1 AND created_at >= $2 AND created_at < $3`,
      [businessId, anchor.fromIso, anchor.toIso],
      'item_id',
    )) ledgerItemIds.add(itemId);

    // A meeting's own `created_at`. (No document anchor reaches meetings: a
    // meeting never references a document.)
    const meetingsInWindow = await db.query<{ job_id: string; reminder_job_id: string | null }>(
      `SELECT job_id, reminder_job_id FROM meetings
        WHERE business_id = $1 AND created_at >= $2 AND created_at < $3`,
      [businessId, anchor.fromIso, anchor.toIso],
    );
    for (const row of meetingsInWindow.rows) {
      jobIds.add(row.job_id);
      if (row.reminder_job_id !== null) jobIds.add(row.reminder_job_id);
    }

    // External reads and events by their own `created_at`. (No document
    // anchor reaches either: neither references a document.)
    for (const jobId of await idsFrom(
      db,
      `SELECT DISTINCT job_id FROM external_reads
        WHERE business_id = $1 AND created_at >= $2 AND created_at < $3`,
      [businessId, anchor.fromIso, anchor.toIso],
      'job_id',
    )) jobIds.add(jobId);

    for (const eventId of await idsFrom(
      db,
      `SELECT event_id FROM external_events
        WHERE business_id = $1 AND created_at >= $2 AND created_at < $3`,
      [businessId, anchor.fromIso, anchor.toIso],
      'event_id',
    )) externalEventIds.add(eventId);

    // A contact conversation opened in the window brings its card job, the
    // same way a window erases a meeting's job by the meeting's own instant.
    for (const jobId of await idsFrom(
      db,
      `SELECT DISTINCT card_job_id AS job_id FROM contact_conversations
        WHERE business_id = $1 AND card_job_id IS NOT NULL
          AND opened_at >= $2 AND opened_at < $3`,
      [businessId, anchor.fromIso, anchor.toIso],
      'job_id',
    )) jobIds.add(jobId);

    // A production's own `created_at` — when the owner asked for it.
    for (const productionId of await idsFrom(
      db,
      `SELECT production_id FROM document_productions
        WHERE business_id = $1 AND created_at >= $2 AND created_at < $3`,
      [businessId, anchor.fromIso, anchor.toIso],
      'production_id',
    )) productionIds.add(productionId);

    // A web research run's own `created_at` brings its job (and screenshot
    // job). No document anchor reaches a run: it never references a document.
    const webRunsInWindow = await db.query<{ job_id: string; screenshot_job_id: string | null }>(
      `SELECT job_id, screenshot_job_id FROM web_research_runs
        WHERE business_id = $1 AND created_at >= $2 AND created_at < $3`,
      [businessId, anchor.fromIso, anchor.toIso],
    );
    for (const row of webRunsInWindow.rows) {
      jobIds.add(row.job_id);
      if (row.screenshot_job_id !== null) jobIds.add(row.screenshot_job_id);
    }
  }

  if (anchor.kind === 'document') {
    documentIds.add(anchor.documentId);

    // Every production BUILT FROM this document: the produced file and its
    // spec are derived from it — the same reach the `gov.verify` closure
    // below has for a draft derived from a document.
    for (const productionId of await idsFrom(
      db,
      `SELECT production_id FROM document_productions
        WHERE business_id = $1 AND $2 = ANY (source_document_ids)`,
      [businessId, anchor.documentId],
      'production_id',
    )) productionIds.add(productionId);
  }

  // The learning job of every matched event. Before the job→document and
  // memory closures below: the `ext:<systemId>` chunks it curated are
  // `written_by_job` = that job.
  if (externalEventIds.size > 0) {
    for (const jobId of await idsFrom(
      db,
      `SELECT DISTINCT curation_job_id AS job_id FROM external_events
        WHERE business_id = $1 AND event_id = ANY ($2) AND curation_job_id IS NOT NULL`,
      [businessId, [...externalEventIds]],
      'job_id',
    )) jobIds.add(jobId);
  }

  // What every mail found above produced. Runs BEFORE the job→document and
  // memory closures below, because the jobs it adds are exactly what those
  // closures read (a mail's curated memory is `written_by_job` = its triage
  // job; see this module's header for the whole chain).
  if (mailIds.size > 0) {
    const mailList = [...mailIds];
    for (const jobId of await idsFrom(
      db,
      `SELECT job_id FROM mail_messages
        WHERE business_id = $1 AND mail_id = ANY ($2) AND job_id IS NOT NULL
       UNION
       SELECT reply_job_id AS job_id FROM mail_messages
        WHERE business_id = $1 AND mail_id = ANY ($2) AND reply_job_id IS NOT NULL`,
      [businessId, mailList],
      'job_id',
    )) jobIds.add(jobId);

    // Every reply job ever raised for these mails, including a predecessor a
    // re-raise took off `reply_job_id` (`claimFailedReply`). Matched by JSON
    // containment on the bound plan — a `mail.send` step whose input names
    // this mail's `providerMessageId` — never by `ILIKE` on an id: the
    // provider's id is exact, and containment needs no escaping.
    for (const jobId of await idsFrom(
      db,
      `SELECT DISTINCT p.job_id FROM job_plans p
         JOIN mail_messages m ON m.business_id = p.business_id
        WHERE p.business_id = $1 AND m.mail_id = ANY ($2)
          AND p.plan -> 'steps' @> jsonb_build_array(jsonb_build_object(
                'toolName', 'mail.send',
                'input', jsonb_build_object('providerMessageId', m.provider_message_id)))`,
      [businessId, mailList],
      'job_id',
    )) jobIds.add(jobId);

    // The documents its attachments were ingested as. Both places the link
    // lives: `attachments[].documentId` (Task 12, R14) and the invoice row.
    for (const documentId of await idsFrom(
      db,
      `SELECT e ->> 'documentId' AS document_id
         FROM mail_messages m,
              jsonb_array_elements(CASE WHEN jsonb_typeof(m.attachments) = 'array'
                                        THEN m.attachments ELSE '[]'::jsonb END) AS e
        WHERE m.business_id = $1 AND m.mail_id = ANY ($2)
          AND e ->> 'documentId' IS NOT NULL
       UNION
       SELECT document_id FROM mail_invoices
        WHERE business_id = $1 AND mail_id = ANY ($2) AND document_id IS NOT NULL`,
      [businessId, mailList],
      'document_id',
    )) documentIds.add(documentId);
  }

  // Meetings reached by job membership (a job found for any other reason —
  // its title, its plan): the meeting's own job and its reminder job both
  // join, so the predicate and the preview agree. Runs twice: here, before
  // the ledger, production and document closures (which read the jobs added
  // here), and once more after them (see the final pass below), for a
  // meeting whose own job only those closures reach.
  const closeMeetings = async (): Promise<void> => {
    if (jobIds.size === 0) return;
    const { rows } = await db.query<{ job_id: string; reminder_job_id: string | null }>(
      `SELECT job_id, reminder_job_id FROM meetings WHERE ${MEETINGS_REACHED_BY_JOB}`,
      [businessId, [...jobIds]],
    );
    for (const row of rows) {
      jobIds.add(row.job_id);
      if (row.reminder_job_id !== null) jobIds.add(row.reminder_job_id);
    }
  };
  await closeMeetings();

  // Web research runs reached by job membership (a job found for any other
  // reason — its title, its plan) bring their screenshot job, which carries
  // the recipient's phone in its plan. A run erases WITH ITS JOB, so a run
  // whose job the owner kept is not erased and does not drag its screenshot
  // job in — the same kept-jobs rule `webRunList` applies below. Runs here,
  // before the job-dependent closures that read the jobs it adds, and once
  // more in the final pass.
  const keptJobsForRuns = await keptIds(db, 'job');
  const closeWebRuns = async (): Promise<void> => {
    const live = [...jobIds].filter((id) => !keptJobsForRuns.has(id));
    if (live.length === 0) return;
    for (const jobId of await idsFrom(
      db,
      `SELECT screenshot_job_id AS job_id FROM web_research_runs
        WHERE business_id = $1 AND job_id = ANY ($2) AND screenshot_job_id IS NOT NULL`,
      [businessId, live],
      'job_id',
    )) jobIds.add(jobId);
  };
  await closeWebRuns();

  // The task ledger, by job membership, then what every erased item
  // produced. Runs after the mail closure (its jobs can be an item's origin)
  // and BEFORE the job→document and memory closures below, because the
  // nudge and event jobs it adds are exactly what those read. One pass, not
  // a fixpoint: an item reached here drags its own jobs, and those jobs do
  // not in turn reach further items — the same one-step reach every other
  // closure in this function has.
  if (jobIds.size > 0) {
    for (const itemId of await idsFrom(
      db,
      `SELECT item_id FROM ledger_items WHERE business_id = $1 AND origin_job_id = ANY ($2)`,
      [businessId, [...jobIds]],
      'item_id',
    )) ledgerItemIds.add(itemId);
  }
  if (ledgerItemIds.size > 0) {
    for (const jobId of await idsFrom(
      db,
      `SELECT origin_job_id AS job_id FROM ledger_items
        WHERE business_id = $1 AND item_id = ANY ($2)
       UNION
       SELECT nudge_job_id AS job_id FROM ledger_items
        WHERE business_id = $1 AND item_id = ANY ($2) AND nudge_job_id IS NOT NULL
       UNION
       SELECT job_id FROM ledger_events
        WHERE business_id = $1 AND item_id = ANY ($2) AND job_id IS NOT NULL`,
      [businessId, [...ledgerItemIds]],
      'job_id',
    )) jobIds.add(jobId);
  }

  // Document production, by job membership, then every job an erased
  // production made or delivered through. After the ledger closure (its jobs
  // can be a production's origin) and BEFORE the job→document and memory
  // closures below, which read the jobs added here. One pass, like the
  // ledger's.
  if (jobIds.size > 0) {
    for (const productionId of await idsFrom(
      db,
      `SELECT production_id FROM document_productions
        WHERE business_id = $1 AND origin_job_id = ANY ($2)
       UNION
       SELECT v.production_id FROM document_deliveries d
         JOIN document_versions v ON v.version_id = d.version_id
        WHERE d.business_id = $1 AND d.job_id = ANY ($2)`,
      [businessId, [...jobIds]],
      'production_id',
    )) productionIds.add(productionId);
  }
  if (productionIds.size > 0) {
    for (const jobId of await idsFrom(
      db,
      `SELECT origin_job_id AS job_id FROM document_productions
        WHERE business_id = $1 AND production_id = ANY ($2)
       UNION
       SELECT d.job_id FROM document_deliveries d
         JOIN document_versions v ON v.version_id = d.version_id
        WHERE d.business_id = $1 AND v.production_id = ANY ($2)
       UNION
       SELECT c.delivery_job_id AS job_id FROM document_cards c
         JOIN document_versions v ON v.version_id = c.version_id
        WHERE c.business_id = $1 AND v.production_id = ANY ($2) AND c.delivery_job_id IS NOT NULL`,
      [businessId, [...productionIds]],
      'job_id',
    )) jobIds.add(jobId);
  }

  // Documents reached through the jobs that read them.
  //
  // **Discovered from the PRE-exclusion `jobIds`, and the kept jobs are
  // subtracted afterwards** (final review, N5). So "keep job J" preserves J's
  // plans, authorizations, instructions and title, while J's document and J's
  // memories are still destroyed. That is deliberate — a keep is a keep on
  // the item named, not a transitive shield over everything that item touched
  // — and the preview is honest about it: both are counted and listed before
  // the owner confirms. It is written down because a reader of the keep
  // button will not assume it, and spec §6 is a promise about not being
  // surprised. The same note applies to the memory query below.
  if (jobIds.size > 0) {
    for (const documentId of await idsFrom(
      db,
      `SELECT DISTINCT d.document_id FROM documents d
         JOIN document_readings r ON r.document_id = d.document_id AND r.business_id = $1
         JOIN proposals p ON p.reading_id = r.reading_id AND p.business_id = $1
        WHERE d.business_id = $1 AND p.job_id = ANY ($2)`,
      [businessId, [...jobIds]],
      'document_id',
    )) documentIds.add(documentId);
  }

  // The reverse direction, for a `document` anchor specifically: `documents
  // .document_id` cascades onto `document_readings`, which cascades onto
  // `proposals`, so deleting the document row is going to destroy every
  // proposal on every reading of it regardless of which job made that
  // proposal. Without this, `jobIds` stays empty (a document anchor names no
  // contact and no window), `countItems` reports zero proposals, and the
  // owner approves a preview that undercounts exactly what the cascade is
  // about to do — the defect C1 named. Scoped to `document` anchors only:
  // a `contact` anchor already found its jobs directly, and pulling in every
  // other job that happens to share a reading with a document it touched
  // would sweep in jobs the owner never named.
  if (anchor.kind === 'document' && documentIds.size > 0) {
    for (const jobId of await idsFrom(
      db,
      `SELECT DISTINCT p.job_id FROM proposals p
         JOIN document_readings r ON r.reading_id = p.reading_id AND r.business_id = $1
        WHERE r.business_id = $1 AND r.document_id = ANY ($2)
          AND p.business_id = $1 AND p.job_id IS NOT NULL`,
      [businessId, [...documentIds]],
      'job_id',
    )) jobIds.add(jobId);

    // A job whose BOUND PLAN names this document, which the `proposals` query
    // above structurally cannot reach.
    //
    // `conduct.ts`'s `beginVerification` opens a `gov.verify` job beside the
    // approval card and binds a one-step plan whose input carries
    // `documentId`, the question, and `draftText` — the draft DERIVED FROM
    // THIS DOCUMENT, verbatim. That job has no `proposals` row of its own (the
    // proposal belongs to the subject job), no reading, and a title that names
    // only the subject job id. So before this query a document-anchored
    // erasure destroyed the document, its readings and the subject job's
    // plan — and left the draft sitting in the `gov.verify` job's
    // `job_plans.plan`, which is exactly the "content survives because nothing
    // discovers it" shape this module exists to prevent. A CONTACT anchor
    // already found it, through the `job_plans.plan ILIKE` query above; only
    // the document side was blind.
    //
    // Written the same positive way that query is: search the column that
    // holds the text, add the owning `job_id`, and let the unchanged
    // `job_id = ANY ($2)` deletions close over it — no delete predicate
    // changes here. `anchor.documentId` rather than the `documentIds` set,
    // because on a `document` anchor the set is exactly that one id (the
    // jobs→documents query above ran with `jobIds` still empty), and an
    // `ILIKE ANY (array)` form cannot carry the `ESCAPE` clause that
    // `likeLiteral` only works as a pair with.
    //
    // Over-deletion is not the risk it would be for a hand-written contact
    // string: a `documentId` is `DOC-<ulid>`, system-generated, so a plan
    // whose text contains it named THIS document deliberately.
    for (const jobId of await idsFrom(
      db,
      `SELECT DISTINCT job_id FROM job_plans
        WHERE business_id = $1 AND plan::text ILIKE $2 ${LIKE_ESCAPE}`,
      [businessId, `%${likeLiteral(anchor.documentId)}%`],
      'job_id',
    )) jobIds.add(jobId);
  }

  // A final small pass of the meetings closure. The ledger, production and
  // document closures above can add a job that is some meeting's own job
  // (e.g. an item's origin job); that meeting's reminder job would otherwise
  // never join `jobIds`, and its title and plan carry the client's name.
  await closeMeetings();
  await closeWebRuns();

  // Memories: by subject, by body, by source — and by the jobs above.
  // `jobIds` here is still the pre-exclusion set; see the note at the
  // document discovery above for why keeping a job does not keep its
  // memories.
  const memoryRows =
    anchor.kind === 'contact'
      ? await db.query<{ memory_id: string }>(
          `SELECT memory_id FROM memories
            WHERE business_id = $1
              AND (subject_key = $2
                OR ${jsonbContentMatches('body', '$3')}
                OR coalesce(source_ref, '') ILIKE $3 ${LIKE_ESCAPE}
                OR written_by_job = ANY ($4))`,
          [businessId, anchor.identifier, `%${likeLiteral(anchor.identifier)}%`, [...jobIds]],
        )
      : await db.query<{ memory_id: string }>(
          'SELECT memory_id FROM memories WHERE business_id = $1 AND written_by_job = ANY ($2)',
          [businessId, [...jobIds]],
        );

  // Kept items drop out of the plan and into the exclusions, never silently.
  const keptDocuments = await keptIds(db, 'document');
  const keptMemories = await keptIds(db, 'memory');
  const keptJobs = await keptIds(db, 'job');

  const excluded: KeptExclusion[] = [];
  const { rows: keptRows } = await db.query<{
    item_kind: string;
    item_id: string;
    kept_at: Date;
    note: string | null;
  }>('SELECT item_kind, item_id, kept_at, note FROM kept_items WHERE business_id = $1', [
    businessId,
  ]);

  const keepInfo = new Map(keptRows.map((row) => [`${row.item_kind}:${row.item_id}`, row]));
  const noteFor = (kind: KeptItemKind, id: string): void => {
    const row = keepInfo.get(`${kind}:${id}`);
    if (row === undefined) return;
    excluded.push({
      itemKind: kind,
      itemId: id,
      keptAt: row.kept_at.toISOString(),
      note: row.note,
    });
  };

  const memoryIds: string[] = [];
  for (const row of memoryRows.rows) {
    if (keptMemories.has(row.memory_id)) noteFor('memory', row.memory_id);
    else memoryIds.push(row.memory_id);
  }

  const keptDocumentList = [...documentIds].filter((id) => keptDocuments.has(id));
  for (const id of keptDocumentList) noteFor('document', id);
  const documentList = [...documentIds].filter((id) => !keptDocuments.has(id));

  const keptJobList = [...jobIds].filter((id) => keptJobs.has(id));
  for (const id of keptJobList) noteFor('job', id);
  const jobList = [...jobIds].filter((id) => !keptJobs.has(id));

  // Web research runs go with their job, from the FINAL list (a kept job
  // keeps its run). See `WEB_RESEARCH_RUNS_ERASED_PREDICATE`.
  const webRunList =
    jobList.length === 0
      ? []
      : (await idsFrom(
          db,
          `SELECT run_id FROM web_research_runs WHERE business_id = $1 AND job_id = ANY ($2)`,
          [businessId, jobList],
          'run_id',
        )).sort();

  // Suggestions that go with what this erasure destroys, from the FINAL lists
  // (kept jobs and documents already subtracted): a new-topic suggestion fed
  // by a decision of an erased job, and a public-document suggestion on an
  // erased document. See `CONTACT_SUGGESTIONS_ERASED_PREDICATE`.
  if (jobList.length > 0) {
    for (const suggestionId of await idsFrom(
      db,
      `SELECT s.suggestion_id FROM contact_suggestions s
        WHERE s.business_id = $1 AND s.kind = 'new_topic'
          AND jsonb_typeof(s.payload -> 'decisionIds') = 'array'
          AND EXISTS (
            SELECT 1 FROM contact_reply_decisions d
             WHERE d.business_id = $1 AND d.job_id = ANY ($2)
               AND (s.payload -> 'decisionIds') ? d.decision_id)`,
      [businessId, jobList],
      'suggestion_id',
    )) contactSuggestionIds.add(suggestionId);
  }
  if (documentList.length > 0) {
    for (const suggestionId of await idsFrom(
      db,
      `SELECT suggestion_id FROM contact_suggestions
        WHERE business_id = $1 AND kind = 'public_document' AND payload ->> 'documentId' = ANY ($2)`,
      [businessId, documentList],
      'suggestion_id',
    )) contactSuggestionIds.add(suggestionId);
  }
  const contactSuggestionList = [...contactSuggestionIds].sort();

  // Refusals.
  const refusals: ErasureRefusal[] = [];

  if (jobList.length > 0) {
    const { rows } = await db.query<{ job_id: string; phase: string }>(
      `SELECT job_id, phase FROM jobs
        WHERE business_id = $1 AND job_id = ANY ($2)
          AND (phase = ANY ($3) OR ${LEARNING_JOB_OPEN_CONDITION})`,
      [businessId, jobList, LIVE_PHASES],
    );
    for (const row of rows) {
      refusals.push({
        kind: 'live_job',
        detail: `משימה ${row.job_id} נמצאת ב-${row.phase} ותלויה בפריטים האלה. בטל אותה קודם, או הוצא אותם מהמחיקה.`,
      });
    }
  }

  const productionList = [...productionIds];
  if (productionList.length > 0) {
    const { rows } = await db.query<{ production_id: string; stage: string }>(
      `SELECT production_id, stage FROM document_productions
        WHERE business_id = $1 AND production_id = ANY ($2) AND ${PRODUCTION_LIVE_CONDITION}`,
      [businessId, productionList],
    );
    for (const row of rows) {
      refusals.push({
        kind: 'live_job',
        detail: `הפקת המסמך ${row.production_id} עדיין בעבודה. חכה שתסתיים ואז מחק.`,
      });
    }
  }

  if (webRunList.length > 0) {
    const { rows } = await db.query<{ run_id: string }>(
      `SELECT run_id FROM web_research_runs
        WHERE ${WEB_RESEARCH_RUNS_ERASED_PREDICATE} AND ${WEB_RUN_LIVE_CONDITION}`,
      [businessId, webRunList],
    );
    for (const row of rows) {
      refusals.push({
        kind: 'live_job',
        detail: `החיפוש באינטרנט ${row.run_id} עדיין בעבודה. חכה שיסתיים ואז מחק.`,
      });
    }
  }

  const filePaths: string[] = [];
  if (documentList.length > 0) {
    const { rows } = await db.query<{ document_id: string; stored_path: string }>(
      'SELECT document_id, stored_path FROM documents WHERE business_id = $1 AND document_id = ANY ($2)',
      [businessId, documentList],
    );
    // Absolute, always. `documents.stored_path` is relative by design —
    // `ingest.ts` writes `<businessId>/<documentId>/original.<ext>` and joins
    // `config.documentRoot` separately — and the executor `unlink`s exactly
    // what this list holds while resolving nothing of its own (spec §8). A
    // relative path arriving there resolves against whatever the process's
    // working directory happens to be, misses, and is tolerated as "already
    // gone": every row destroyed, every byte kept, and the screen reporting
    // a clean run. The join belongs to whoever owns the plan, and
    // `verify.ts` is the house convention for this exact column.
    //
    // It also matters for what the owner reads: the done screen lists the
    // paths that failed so they can be cleaned by hand, and a relative path
    // is not something anyone can act on.
    for (const row of rows) filePaths.push(join(documentRoot, row.stored_path));

    const signed = await db.query<{ document_id: string; signed_by: string }>(
      'SELECT document_id, signed_by FROM signatures WHERE business_id = $1 AND document_id = ANY ($2)',
      [businessId, documentList],
    );
    for (const row of signed.rows) {
      refusals.push({
        kind: 'signed_document',
        detail: `חתמת על המסמך ${row.document_id}. מחיקתו תמחק את הראיה שחתמת.`,
      });
    }
  }

  // The produced files go with their rows: the version's file and the card's
  // preview image, absolute, like `documents` above. Each is queued only when
  // its relative form, normalised, sits under `produced/<businessId>/
  // <productionId>/` — the one shape the loop writes — so a malformed
  // `stored_path` or `check2.previewPath` can never point the unlink anywhere
  // else; such a path goes to `filesNotDeleted`, shown, never unlinked.
  //
  // The copies `doc.save` wrote into the owner's base folder are listed,
  // never deleted (spec C7): every delivery of an erased production, plus any
  // delivery job already in `jobIds`.
  const savedCopies: string[] = [];
  const filesNotDeleted: string[] = [];
  if (productionList.length > 0) {
    const { rows } = await db.query<{ production_id: string; stored_path: string; preview_path: string | null }>(
      `SELECT p.production_id, v.stored_path, v.check2 ->> 'previewPath' AS preview_path
         FROM document_versions v
         JOIN document_productions p ON p.production_id = v.production_id
        WHERE p.business_id = $1 AND p.production_id = ANY ($2)`,
      [businessId, productionList],
    );
    for (const row of rows) {
      const prefix = join('produced', businessId, row.production_id) + sep;
      for (const relative of row.preview_path === null ? [row.stored_path] : [row.stored_path, row.preview_path]) {
        (isProducedPath(relative, prefix) ? filePaths : filesNotDeleted).push(join(documentRoot, relative));
      }
    }
  }
  // The screenshots of an erased run, absolute — only when `webShotFile`
  // places the stored path under `web/<businessId>/`; any other path is
  // corrupt or tampered and goes to `filesNotDeleted`, shown, never unlinked.
  if (webRunList.length > 0) {
    const { rows } = await db.query<{ stored_path: string }>(
      `SELECT stored_path FROM web_screenshots WHERE ${WEB_SCREENSHOTS_ERASED_PREDICATE}`,
      [businessId, webRunList],
    );
    for (const row of rows) {
      const file = webShotFile(documentRoot, businessId, row.stored_path);
      if (file === null) filesNotDeleted.push(join(documentRoot, row.stored_path));
      else filePaths.push(file);
    }
  }
  if (productionList.length > 0 || jobIds.size > 0) {
    const { rows } = await db.query<{ saved_path: string }>(
      `SELECT DISTINCT u.saved_path FROM document_deliveries d, unnest(d.saved_paths) AS u(saved_path)
        WHERE d.business_id = $1
          AND (d.job_id = ANY ($2)
            OR d.version_id IN (SELECT v.version_id FROM document_versions v
                                  JOIN document_productions p ON p.production_id = v.production_id
                                 WHERE p.business_id = $1 AND p.production_id = ANY ($3)))`,
      [businessId, [...jobIds], productionList],
    );
    for (const row of rows) savedCopies.push(row.saved_path);
    savedCopies.sort();
  }

  // Calendar events that outlive the erasure (never deleted): the event of
  // every erased meeting, and of every erased hold still holding its slot.
  // Taken from the final `jobList`, so a kept job's meeting is not listed.
  const calendarEventsKept: CalendarEventKept[] = [];
  if (jobList.length > 0) {
    const { rows } = await db.query<{
      calendar_id: string;
      event_id: string;
      start_at: Date | null;
      kind: 'meeting' | 'hold';
    }>(
      `SELECT calendar_id, event_id, start_at, 'meeting' AS kind FROM meetings
        WHERE ${MEETINGS_ERASED_PREDICATE} AND event_id IS NOT NULL
       UNION ALL
       SELECT calendar_id, event_id, start_at, 'hold' AS kind FROM meeting_holds
        WHERE ${MEETING_HOLDS_ERASED_PREDICATE} AND state IN ('held', 'converted')`,
      [businessId, jobList],
    );
    // A converted hold's event is usually the meeting's own: one entry, and
    // the meeting wins over the hold.
    const byEvent = new Map<string, CalendarEventKept>();
    for (const row of rows) {
      const key = JSON.stringify([row.calendar_id, row.event_id]);
      const existing = byEvent.get(key);
      if (existing !== undefined && (existing.kind === 'meeting' || row.kind === 'hold')) continue;
      byEvent.set(key, {
        calendarId: row.calendar_id,
        eventId: row.event_id,
        start: row.start_at === null ? null : row.start_at.toISOString(),
        kind: row.kind,
      });
    }
    // Plain code-unit order, the same as the fingerprint's sort.
    const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
    calendarEventsKept.push(...byEvent.values());
    calendarEventsKept.sort((a, b) => cmp(a.calendarId, b.calendarId) || cmp(a.eventId, b.eventId));
  }

  // External systems whose records outlive the erasure (never deleted): every
  // system that held an erased read (from the final `jobList`, so a kept
  // job's reads are not counted) or an erased event. Shown by signed label;
  // an id no longer signed stands in for it. Both are cleaned to one line —
  // the label is free text the technician typed.
  const externalEventList = [...externalEventIds].sort();
  const externalSystemsKept: string[] = [];
  if (jobList.length > 0 || externalEventList.length > 0) {
    const { rows } = await db.query<{ system_id: string }>(
      `SELECT system_id FROM external_reads WHERE ${EXTERNAL_READS_ERASED_PREDICATE}
       UNION
       SELECT system_id FROM external_events WHERE business_id = $1 AND event_id = ANY ($3)`,
      [businessId, jobList, externalEventList],
    );
    if (rows.length > 0) {
      const names = await signedSystemNames(db);
      // Keyed by system id: two systems are two lines even when their labels
      // agree, and then each carries its id so the owner can tell them apart.
      // A label that cleans to nothing falls back to the id.
      const labelById = new Map<string, string>();
      for (const row of rows) {
        const id = toOneLine(row.system_id);
        const signed = toOneLine(names.get(row.system_id)?.label ?? '');
        labelById.set(row.system_id, signed === '' ? id : signed);
      }
      const uses = new Map<string, number>();
      for (const label of labelById.values()) uses.set(label, (uses.get(label) ?? 0) + 1);
      const lines = [...labelById.entries()].map(([id, label]) =>
        (uses.get(label) ?? 0) > 1 && label !== toOneLine(id) ? `${label} (${toOneLine(id)})` : label,
      );
      // Plain code-unit order, the same as the fingerprint's sort.
      externalSystemsKept.push(...[...new Set(lines)].sort());
    }
  }

  // The business description survives erasure by name; the owner is told when
  // the contact appears in ANY version of it. Versions are append-only, so an
  // older one that still names the contact persists even after the owner
  // edited the name out of the latest — checking only the latest would tell
  // him the name is gone while a stored copy keeps it.
  let descriptionMentionsContact = false;
  if (anchor.kind === 'contact') {
    const { rows } = await db.query<{ hit: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM business_descriptions
          WHERE business_id = $1
            AND text ILIKE $2 ${LIKE_ESCAPE}
       ) AS hit`,
      [businessId, `%${likeLiteral(anchor.identifier)}%`],
    );
    descriptionMentionsContact = rows[0]?.hit === true;
  }

  // The owner's WhatsApp reply topics survive erasure by name, like the
  // description; the owner is told when the contact appears in any of them.
  let topicMentionsContact = false;
  if (anchor.kind === 'contact') {
    const { rows } = await db.query<{ hit: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM contact_topics
          WHERE business_id = $1
            AND (name ILIKE $2 ${LIKE_ESCAPE} OR description ILIKE $2 ${LIKE_ESCAPE})
       ) AS hit`,
      [businessId, `%${likeLiteral(anchor.identifier)}%`],
    );
    topicMentionsContact = rows[0]?.hit === true;
  }

  const digestList = [...digestIds];
  const draftList = [...draftIds];
  const mailList = [...mailIds];
  const ledgerItemList = [...ledgerItemIds];
  const ledgerRuleList = [...ledgerRuleIds];
  const colleagueList = [...colleagueIds].sort();
  const items = await countItems(
    db, anchor, jobList, documentList, memoryIds, digestList, draftList, mailList,
    ledgerItemList, ledgerRuleList, productionList, colleagueList, setupPackageMatched, externalEventList,
    contactSuggestionList, webRunList,
  );

  return {
    anchor,
    jobIds: jobList,
    documentIds: documentList,
    memoryIds,
    digestIds: digestList,
    draftIds: draftList,
    mailIds: mailList,
    ledgerItemIds: ledgerItemList,
    ledgerRuleIds: ledgerRuleList,
    productionIds: productionList,
    colleagueIds: colleagueList,
    setupPackageMatched,
    filePaths,
    savedCopies,
    filesNotDeleted,
    calendarEventsKept,
    externalEventIds: externalEventList,
    webRunIds: webRunList,
    contactSuggestionIds: contactSuggestionList,
    externalSystemsKept,
    descriptionMentionsContact,
    topicMentionsContact,
    items,
    excluded,
    refusals,
  };
}

/**
 * The preview's numbers, and the executor's work list.
 *
 * `delete` versus `scrub` follows the rule in spec §5.1.1: a row whose whole
 * existence is the content goes; a row that merely carries a content field
 * stays and is emptied, so audit rows keep pointing at jobs that exist.
 */
async function countItems(
  db: BusinessDb,
  anchor: ErasureAnchor,
  jobIds: string[],
  documentIds: string[],
  memoryIds: string[],
  digestIds: string[],
  draftIds: string[],
  mailIds: string[],
  ledgerItemIds: string[],
  ledgerRuleIds: string[],
  productionIds: string[],
  colleagueIds: string[],
  setupPackageMatched: boolean,
  externalEventIds: string[],
  contactSuggestionIds: string[],
  webRunIds: string[],
): Promise<ErasureItem[]> {
  const businessId = db.businessId;
  const one = async (
    table: string,
    action: 'delete' | 'scrub' | 'fail',
    sql: string,
    params: unknown[],
  ): Promise<ErasureItem> => {
    const { rows } = await db.query<{ n: string }>(sql, params);
    return { table, action, count: Number(rows[0]?.n ?? '0') };
  };

  return [
    await one(
      'memories',
      'delete',
      `SELECT count(*)::text AS n FROM memories
        WHERE business_id = $1 AND memory_id = ANY ($2)`,
      [businessId, memoryIds],
    ),
    // See this module's header for why `digests` is discovered by its own
    // content alone, with no job to carry it in by. Placed beside `memories`
    // rather than in the job-scoped group below it: like memories, nothing
    // about its deletion depends on the document cascade order, and its ids
    // come from `digestIds` directly, never from `jobIds`.
    await one(
      'digests',
      'delete',
      `SELECT count(*)::text AS n FROM digests WHERE ${DIGESTS_ERASED_PREDICATE}`,
      [businessId, digestIds],
    ),
    // Like `digests`: ids from discovery directly, no job or document order.
    await one(
      'charter_interview_drafts',
      'delete',
      `SELECT count(*)::text AS n FROM charter_interview_drafts WHERE ${CHARTER_INTERVIEW_DRAFTS_ERASED_PREDICATE}`,
      [businessId, draftIds],
    ),
    // WhatsApp contacts (migration 083), in the executor's order: decisions,
    // documents, conversations — before the documents and jobs they point at.
    // No foreign keys, so no cascade can run ahead of them.
    await one(
      'contact_reply_decisions',
      'delete',
      `SELECT count(*)::text AS n FROM contact_reply_decisions WHERE ${CONTACT_REPLY_DECISIONS_ERASED_PREDICATE}`,
      [businessId, jobIds],
    ),
    await one(
      'contact_card_context',
      'delete',
      `SELECT count(*)::text AS n FROM contact_card_context WHERE ${CONTACT_CARD_CONTEXT_ERASED_PREDICATE}`,
      [businessId, jobIds],
    ),
    await one(
      'contact_auto_clearances',
      'delete',
      `SELECT count(*)::text AS n FROM contact_auto_clearances WHERE ${CONTACT_AUTO_CLEARANCES_ERASED_PREDICATE}`,
      [businessId, jobIds],
    ),
    await one(
      'contact_documents',
      'delete',
      `SELECT count(*)::text AS n FROM contact_documents WHERE ${CONTACT_DOCUMENTS_ERASED_PREDICATE}`,
      [businessId, documentIds, contactPhoneKey(anchor)],
    ),
    await one(
      'contact_suggestions',
      'delete',
      `SELECT count(*)::text AS n FROM contact_suggestions WHERE ${CONTACT_SUGGESTIONS_ERASED_PREDICATE}`,
      [businessId, contactSuggestionIds],
    ),
    await one(
      'contact_conversations',
      'delete',
      `SELECT count(*)::text AS n FROM contact_conversations WHERE ${CONTACT_CONVERSATIONS_ERASED_PREDICATE}`,
      contactConversationParams(businessId, jobIds, anchor),
    ),
    await one(
      'documents',
      'delete',
      `SELECT count(*)::text AS n FROM documents
        WHERE business_id = $1 AND document_id = ANY ($2)`,
      [businessId, documentIds],
    ),
    await one(
      'document_artifacts',
      'delete',
      `SELECT count(*)::text AS n FROM document_artifacts
        WHERE business_id = $1 AND document_id = ANY ($2)`,
      [businessId, documentIds],
    ),
    await one(
      'document_readings',
      'delete',
      `SELECT count(*)::text AS n FROM document_readings
        WHERE business_id = $1 AND document_id = ANY ($2)`,
      [businessId, documentIds],
    ),
    await one(
      'proposals',
      'delete',
      `SELECT count(*)::text AS n FROM proposals WHERE ${PROPOSALS_ERASED_PREDICATE}`,
      [businessId, jobIds, documentIds],
    ),
    await one(
      'approval_requests',
      'delete',
      `SELECT count(*)::text AS n FROM approval_requests WHERE ${APPROVAL_REQUESTS_ERASED_PREDICATE}`,
      approvalRequestParams(businessId, jobIds, anchor),
    ),
    await one(
      'approval_requests',
      'scrub',
      `SELECT count(*)::text AS n FROM approval_requests WHERE ${APPROVAL_REQUESTS_SCRUBBED_PREDICATE}`,
      approvalRequestParams(businessId, jobIds, anchor),
    ),
    // The mailbox. `mail_invoices` before `mail_messages`, matching the
    // executor's order — see `MAIL_INVOICES_ERASED_PREDICATE` for why the
    // cascade must not be what removes an invoice.
    await one(
      'mail_invoices',
      'delete',
      `SELECT count(*)::text AS n FROM mail_invoices WHERE ${MAIL_INVOICES_ERASED_PREDICATE}`,
      [businessId, mailIds, documentIds],
    ),
    await one(
      'mail_messages',
      'delete',
      `SELECT count(*)::text AS n FROM mail_messages WHERE ${MAIL_MESSAGES_ERASED_PREDICATE}`,
      [businessId, mailIds],
    ),
    await one(
      'boss_instructions',
      'delete',
      `SELECT count(*)::text AS n FROM boss_instructions
        WHERE business_id = $1 AND job_id = ANY ($2)`,
      [businessId, jobIds],
    ),
    // See `WHATSAPP_MESSAGES_ERASED_PREDICATE` above for why this is three
    // arms rather than `job_id = ANY($2)` alone.
    await one(
      'whatsapp_messages',
      'delete',
      `SELECT count(*)::text AS n FROM whatsapp_messages WHERE ${WHATSAPP_MESSAGES_ERASED_PREDICATE}`,
      whatsappMessageParams(businessId, jobIds, anchor),
    ),
    // See this module's header for why `autonomy_marks` and not its two
    // migration-026 siblings. Deleted by `job_id` membership exactly like
    // `boss_instructions` above — and, like it, `jobIds` for a contact anchor
    // already includes every job whose OWN note names the contact, via the
    // discovery query beside `boss_instructions`'s above.
    await one(
      'autonomy_marks',
      'delete',
      `SELECT count(*)::text AS n FROM autonomy_marks
        WHERE business_id = $1 AND job_id = ANY ($2)`,
      [businessId, jobIds],
    ),
    // See `ACTION_UPDATES_ERASED_PREDICATE` above: job-anchored, like
    // `autonomy_marks`.
    await one(
      'action_updates',
      'delete',
      `SELECT count(*)::text AS n FROM action_updates WHERE ${ACTION_UPDATES_ERASED_PREDICATE}`,
      [businessId, jobIds],
    ),
    // See `INSTRUCTION_CONFIRMATIONS_ERASED_PREDICATE` and
    // `CONFIRMED_STEP_CLAIMS_ERASED_PREDICATE` above: both job-anchored; only
    // the first is also a discovery source.
    await one(
      'instruction_confirmations',
      'delete',
      `SELECT count(*)::text AS n FROM instruction_confirmations WHERE ${INSTRUCTION_CONFIRMATIONS_ERASED_PREDICATE}`,
      [businessId, jobIds],
    ),
    await one(
      'confirmed_step_claims',
      'delete',
      `SELECT count(*)::text AS n FROM confirmed_step_claims WHERE ${CONFIRMED_STEP_CLAIMS_ERASED_PREDICATE}`,
      [businessId, jobIds],
    ),
    // The task ledger (migration 052): events and reminders before items,
    // matching the executor's order — see `LEDGER_ITEMS_ERASED_PREDICATE`.
    await one(
      'ledger_events',
      'delete',
      `SELECT count(*)::text AS n FROM ledger_events WHERE ${LEDGER_EVENTS_ERASED_PREDICATE}`,
      [businessId, ledgerItemIds],
    ),
    await one(
      'ledger_reminders',
      'delete',
      `SELECT count(*)::text AS n FROM ledger_reminders WHERE ${LEDGER_REMINDERS_ERASED_PREDICATE}`,
      [businessId, ledgerItemIds],
    ),
    await one(
      'ledger_whatsapp_batches',
      'scrub',
      `SELECT count(*)::text AS n FROM ledger_whatsapp_batches WHERE ${LEDGER_WHATSAPP_BATCHES_SCRUBBED_PREDICATE}`,
      [businessId, ledgerItemIds],
    ),
    await one(
      'ledger_items',
      'delete',
      `SELECT count(*)::text AS n FROM ledger_items WHERE ${LEDGER_ITEMS_ERASED_PREDICATE}`,
      [businessId, ledgerItemIds],
    ),
    await one(
      'ledger_critical_rules',
      'delete',
      `SELECT count(*)::text AS n FROM ledger_critical_rules WHERE ${LEDGER_CRITICAL_RULES_ERASED_PREDICATE}`,
      [businessId, ledgerRuleIds],
    ),
    // Setup data (migration 073): no job or document, no ordering constraint.
    await one(
      'business_colleagues',
      'delete',
      `SELECT count(*)::text AS n FROM business_colleagues WHERE ${BUSINESS_COLLEAGUES_ERASED_PREDICATE}`,
      [businessId, colleagueIds],
    ),
    await one(
      'setup_packages',
      'delete',
      `SELECT count(*)::text AS n FROM setup_packages WHERE ${SETUP_PACKAGES_ERASED_PREDICATE}`,
      [businessId, setupPackageMatched],
    ),
    // Document production (migrations 053–058): cards, then versions, then
    // productions, matching the executor's order — see
    // `DOCUMENT_PRODUCTIONS_ERASED_PREDICATE`. Deliveries by job.
    await one(
      'document_deliveries',
      'delete',
      `SELECT count(*)::text AS n FROM document_deliveries WHERE ${DOCUMENT_DELIVERIES_ERASED_PREDICATE}`,
      [businessId, jobIds],
    ),
    await one(
      'document_cards',
      'delete',
      `SELECT count(*)::text AS n FROM document_cards WHERE ${DOCUMENT_CARDS_ERASED_PREDICATE}`,
      [businessId, productionIds],
    ),
    await one(
      'document_versions',
      'delete',
      `SELECT count(*)::text AS n FROM document_versions WHERE ${DOCUMENT_VERSIONS_ERASED_PREDICATE}`,
      [businessId, productionIds],
    ),
    await one(
      'document_productions',
      'delete',
      `SELECT count(*)::text AS n FROM document_productions WHERE ${DOCUMENT_PRODUCTIONS_ERASED_PREDICATE}`,
      [businessId, productionIds],
    ),
    // Calendar scheduling (migration 061): no foreign keys, so no order.
    await one(
      'meeting_holds',
      'delete',
      `SELECT count(*)::text AS n FROM meeting_holds WHERE ${MEETING_HOLDS_ERASED_PREDICATE}`,
      [businessId, jobIds],
    ),
    await one(
      'meetings',
      'delete',
      `SELECT count(*)::text AS n FROM meetings WHERE ${MEETINGS_ERASED_PREDICATE}`,
      [businessId, jobIds],
    ),
    // External systems (migrations 077–079): no foreign keys, so no order.
    // See `EXTERNAL_READS_ERASED_PREDICATE`.
    await one(
      'external_reads',
      'delete',
      `SELECT count(*)::text AS n FROM external_reads WHERE ${EXTERNAL_READS_ERASED_PREDICATE}`,
      [businessId, jobIds],
    ),
    await one(
      'external_events',
      'delete',
      `SELECT count(*)::text AS n FROM external_events WHERE ${EXTERNAL_EVENTS_ERASED_PREDICATE}`,
      [businessId, externalEventIds],
    ),
    await one(
      'external_learning_jobs',
      'delete',
      `SELECT count(*)::text AS n FROM external_learning_jobs WHERE ${EXTERNAL_LEARNING_JOBS_ERASED_PREDICATE}`,
      [businessId, jobIds],
    ),
    // Web research (migration 087): child rows before the run, the order the
    // executor deletes in. See `WEB_RESEARCH_RUNS_ERASED_PREDICATE`.
    await one(
      'web_live_commands',
      'delete',
      `SELECT count(*)::text AS n FROM web_live_commands WHERE ${WEB_LIVE_COMMANDS_ERASED_PREDICATE}`,
      [businessId, webRunIds],
    ),
    await one(
      'web_live_frames',
      'delete',
      `SELECT count(*)::text AS n FROM web_live_frames WHERE ${WEB_LIVE_FRAMES_ERASED_PREDICATE}`,
      [businessId, webRunIds],
    ),
    await one(
      'web_screenshots',
      'delete',
      `SELECT count(*)::text AS n FROM web_screenshots WHERE ${WEB_SCREENSHOTS_ERASED_PREDICATE}`,
      [businessId, webRunIds],
    ),
    await one(
      'web_research_runs',
      'delete',
      `SELECT count(*)::text AS n FROM web_research_runs WHERE ${WEB_RESEARCH_RUNS_ERASED_PREDICATE}`,
      [businessId, webRunIds],
    ),
    await one(
      'job_plans',
      'delete',
      `SELECT count(*)::text AS n FROM job_plans
        WHERE business_id = $1 AND job_id = ANY ($2)`,
      [businessId, jobIds],
    ),
    await one(
      'job_authorizations',
      'delete',
      `SELECT count(*)::text AS n FROM job_authorizations
        WHERE business_id = $1 AND job_id = ANY ($2)`,
      [businessId, jobIds],
    ),
    // See `AGENT_ENVELOPES_ERASED_PREDICATE` above for why `parent_job_id`
    // alone is sufficient once the discovery query above it exists.
    await one(
      'agent_envelopes',
      'delete',
      `SELECT count(*)::text AS n FROM agent_envelopes WHERE ${AGENT_ENVELOPES_ERASED_PREDICATE}`,
      [businessId, jobIds],
    ),
    await one(
      'verification_verdicts',
      'delete',
      `SELECT count(*)::text AS n FROM verification_verdicts WHERE ${VERIFICATION_VERDICTS_ERASED_PREDICATE}`,
      [businessId, jobIds],
    ),
    await one(
      'jobs',
      'scrub',
      `SELECT count(*)::text AS n FROM jobs WHERE ${JOBS_SCRUBBED_PREDICATE}`,
      [businessId, jobIds],
    ),
    // See `ErasureItem.action`'s and `STRANDED_PARENT_PREDICATE`'s own
    // docblocks (fix round 2, item 1) for why this is counted separately from
    // the `scrub` above rather than folded into it.
    await one(
      'jobs',
      'fail',
      `SELECT count(*)::text AS n FROM jobs WHERE ${STRANDED_PARENT_PREDICATE}`,
      [businessId, jobIds],
    ),
    await one(
      'job_steps',
      'scrub',
      `SELECT count(*)::text AS n FROM job_steps
        WHERE job_id = ANY ($1)`,
      [jobIds],
    ),
    await one(
      'job_step_results',
      'scrub',
      `SELECT count(*)::text AS n FROM job_step_results
        WHERE business_id = $1 AND job_id = ANY ($2) AND external_id IS NOT NULL`,
      [businessId, jobIds],
    ),
  ];
}
