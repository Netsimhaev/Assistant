import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHmac } from 'node:crypto';
import { config as loadDotenv } from 'dotenv';

loadDotenv();

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(
      `missing required environment variable ${name} — copy .env.example to .env`,
    );
  }
  return value;
}

/**
 * Absent means off, never a permissive default.
 *
 * `DOCUMENT_INBOX_ROOT` unset is how a server says "do not watch a folder".
 * The scheduler reports it once and carries on, exactly as `buildRuntime`
 * treats absent SMTP settings — a missing setting is a switch, not a fault.
 */
function optional(name: string): string | null {
  const value = process.env[name];
  return value === undefined || value === '' ? null : value;
}

/** `optional`, resolved to an absolute path once (see `documentRoot` below). */
function optionalPath(name: string): string | null {
  const value = optional(name);
  return value === null ? null : resolve(value);
}

export function positiveInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`${name} must be a non-negative integer (got: ${raw})`);
  }
  return parsed;
}

/** `positiveInt`, refusing zero too — for a size where zero means "nothing works". */
function atLeastOne(name: string, fallback: number): number {
  const value = positiveInt(name, fallback);
  if (value < 1) throw new Error(`${name} must be at least 1 (got: ${value})`);
  return value;
}

/**
 * Vitest sets NODE_ENV=test via vitest.config.ts. A CLI run cannot rely on
 * that: `NODE_ENV=test <cmd>` is not portable to Windows shells, and pulling
 * in cross-env for one script is a dependency for nothing. `--test-db` selects
 * the same branch.
 *
 * Read from argv rather than written into env, because ESM hoists imports — a
 * module that sets process.env in its body runs *after* this file has already
 * been evaluated, so the assignment would come too late to matter.
 */
const isTest =
  process.env['NODE_ENV'] === 'test' || process.argv.includes('--test-db');

/**
 * The test-only logins, used ONLY when `isTest`. They exist so the suite runs
 * as the real application role (a member of `assistant_app`, NOBYPASSRLS,
 * owning nothing) instead of as the superuser in `TEST_DATABASE_URL`.
 *
 * Postgres roles are cluster-wide, and `assistant_app` holds DML on every
 * database of the cluster where migration 062 ran — the dev database
 * included. So the passwords are NOT constants in git: each is
 * HMAC-SHA256(key = the password in TEST_DATABASE_URL, message = a fixed
 * label), hex. As secret as the superuser's own password, and every process
 * derives the same value. Never printed.
 */
export const TEST_APP_USER = 'assistant_app_test';
export const TEST_PLATFORM_USER = 'assistant_platform_test';

export interface TestLogins {
  app: { user: string; password: string };
  platform: { user: string; password: string };
}

function deriveTestLogins(url: string): TestLogins {
  const key = decodeURIComponent(new URL(url).password);
  if (key === '') {
    throw new Error(
      'TEST_DATABASE_URL carries no password — the test logins derive theirs from it, and an empty key would make them guessable',
    );
  }
  const derive = (label: string): string => createHmac('sha256', key).update(label).digest('hex');
  return {
    app: { user: TEST_APP_USER, password: derive('assistant-app-test') },
    platform: { user: TEST_PLATFORM_USER, password: derive('assistant-platform-test') },
  };
}

/** `TEST_DATABASE_URL` with another login, keeping host, port, database and params. */
function withLogin(url: string, login: { user: string; password: string }): string {
  const parsed = new URL(url);
  parsed.username = login.user;
  parsed.password = login.password;
  return parsed.toString();
}

const testDatabaseUrl = isTest ? required('TEST_DATABASE_URL') : null;
const testLogins = testDatabaseUrl !== null ? deriveTestLogins(testDatabaseUrl) : null;

export const config = {
  isTest,
  /** The derived test logins (see `deriveTestLogins`); `null` outside tests. */
  testLogins,
  /**
   * The APPLICATION login — a member of `assistant_app`, never the table
   * owner, never BYPASSRLS. Tests run against a separate database because
   * they truncate between files; pointing them at the dev database would
   * silently destroy dev state. In tests the login is derived from
   * `TEST_DATABASE_URL` (same host, port and database), so overriding that
   * one variable moves all three pools together.
   */
  databaseUrl:
    testDatabaseUrl !== null && testLogins !== null
      ? withLogin(testDatabaseUrl, testLogins.app)
      : required('DATABASE_URL'),
  /**
   * Connections in the APPLICATION pool (`getPool`/`withBusiness`). Each
   * authenticated dashboard request holds one for its whole life, so this is
   * the bound on concurrent requests plus the scheduler's work (see `pool.ts`).
   * Zero is refused: a pool of none serves nothing.
   */
  databasePoolMax: atLeastOne('DATABASE_POOL_MAX', 20),
  /**
   * The BYPASSRLS login, for the named cross-business operations only
   * (`src/db/platform-pool.ts`). Required outside tests: a deploy that forgot
   * it must not quietly reuse the app login for cross-business work.
   */
  databasePlatformUrl:
    testDatabaseUrl !== null && testLogins !== null
      ? withLogin(testDatabaseUrl, testLogins.platform)
      : required('DATABASE_PLATFORM_URL'),
  /**
   * The migrator — owns every table, runs migrations and `db:roles`. Never
   * used at run time. In tests it is `TEST_DATABASE_URL` itself, as before.
   */
  databaseMigrateUrl: testDatabaseUrl ?? required('DATABASE_MIGRATE_URL'),
  // There is no `businessId` here, on purpose (spec §5.2): one server runs
  // every business, and each data path takes its business explicitly —
  // `withBusiness(businessId, …)` — from the business registry, a session or a
  // CLI's `--business`. A configured default would be the business every
  // forgotten argument silently fell back to.
  //
  // Required, not defaulted: a deploy that falls back to a default is a deploy
  // writing somewhere nobody chose. This is
  // the one directory the reading agent (`know.reader`, gate-hook.ts's path
  // check) is scoped to, and it is where ingestDocument stores every
  // document's bytes (spec §3.5: "same root, not a second root"). A deploy
  // that forgot this and fell back to some default would write documents
  // into a directory the reader was never told about — ingested and
  // unreadable.
  //
  // Resolved against `process.cwd()` here, once, rather than left relative:
  // a relative DOCUMENT_ROOT (the .env.example default, `./documents`) is
  // otherwise interpreted independently by every consumer that reads
  // `config.documentRoot` — `ingest.ts`'s `join(documentRoot, ...)`,
  // `gate-hook.ts`'s `isPathWithin` comparison, and `know-reader.ts`'s own
  // subprocess `cwd` — and none of them share a guarantee about the
  // process's current working directory at the time they run. Resolving
  // once here means every consumer agrees on the same absolute path
  // regardless of where the process was launched from; `resolve()` is a
  // no-op for a path that is already absolute (every test in this codebase
  // passes one via `documentRoot` overrides), so this changes nothing for
  // them.
  documentRoot: resolve(required('DOCUMENT_ROOT')),
  // The server-wide inbox root (spec §5.8). A business's inbox is
  // `<DOCUMENT_INBOX_ROOT>/<businessId>` (`src/tenancy/paths.ts`), scanned only
  // when the business turned `inbox_enabled` on. Renames `DOCUMENT_INBOX`, which
  // named ONE folder for the one business an installation had. Unset = no
  // business's inbox runs. The scheduler's runtime reads the same variable from
  // its own env (`buildServerRuntime`), so this field mirrors it for readers that
  // hold `config` only.
  documentInboxRoot: optional('DOCUMENT_INBOX_ROOT'),
  // The server-wide root every business's `doc.save` base folder must sit under:
  // `saveDocumentSettings` refuses a folder outside `<DOCUMENT_SAVE_ROOT>/<businessId>`
  // and `doc.save` re-checks it at write time (spec §5.8). Unset = no base folder
  // is acceptable, so no save runs — never "anywhere on the disk". Resolved once,
  // for the same reason `documentRoot` is.
  documentSaveRoot: optionalPath('DOCUMENT_SAVE_ROOT'),
  documentReadsPerDay: positiveInt('DOCUMENT_READS_PER_DAY', 20),
  // Document productions per local day (charter zone), counting each draft
  // call: a new production and every fix attempt (src/production/loop.ts).
  // Over it a production fails before any model call. 0 refuses every one.
  documentsPerDay: positiveInt('DOCUMENTS_PER_DAY', 20),
  // Whole-process-tree resident-set cap for the headless Chromium that prints
  // PDFs (`src/production/chromium.ts`). Enforced on Linux only, by sampling
  // /proc, like `run-extractor.ts`.
  chromiumRssCapMb: positiveInt('DOCUMENT_CHROMIUM_RSS_MB', 768),
  // The Hebrew Regular face embedded in every produced PDF. Its three
  // companions (Hebrew Bold, Noto Sans Regular/Bold for Latin and digits) are
  // fixed file names in the SAME directory — see `PDF_FONT_FILES` in
  // `src/production/render-pdf.ts`. Default resolves from the repo root (this
  // file sits in `src/` or `dist/`, one level below it), never from the cwd.
  productionFontPath: resolve(
    optional('DOCUMENT_FONT_PATH') ??
      resolve(dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'fonts', 'NotoSansHebrew-Regular.ttf'),
  ),
  // The two binaries document production needs on the server
  // (`src/production/page-images.ts`, `chromium.ts`): LibreOffice converts
  // docx/xlsx/pptx to a TEMPORARY PDF for the page images of check 2 only,
  // and headless Chromium prints PDFs and rasterises pages. Either absent =>
  // `buildRuntime` warns and productions fail, never a throw at startup.
  sofficePath: optional('DOCUMENT_SOFFICE_PATH'),
  chromiumPath: optional('DOCUMENT_CHROMIUM_PATH'),
  // Model reads (triage calls) of incoming mail per day. A mail pulled after
  // the ceiling is recorded and shown as "not read — daily ceiling reached",
  // and is read on a later pass once the count resets (spec §5.4).
  mailReadsPerDay: positiveInt('MAIL_READS_PER_DAY', 200),
  // A billed model call per finished job. A feature that spends money with no
  // switch starts charging an existing installation on the day it upgrades —
  // which is exactly what `DOCUMENT_INBOX` did before it became a switch.
  curationRunsPerDay: positiveInt('CURATION_RUNS_PER_DAY', 20),
  // Clusterer calls per day for new-topic suggestions (0 = off).
  contactClusterRunsPerDay: positiveInt('CONTACT_CLUSTER_RUNS_PER_DAY', 2),
  // Curation of invoice/question mail, counted apart from document curation so
  // a busy mailbox cannot starve the document ceiling (or the reverse).
  mailCurationPerDay: positiveInt('MAIL_CURATION_PER_DAY', 100),
  // A delegation costs at least one model call in the child. Same shape as
  // `curationRunsPerDay` and for the same reason: this project caps model cost
  // with a daily count off `audit_log`, not with a token budget — and a second,
  // unproven cost mechanism beside the one that works is how two readers drift.
  delegationsPerDay: positiveInt('DELEGATIONS_PER_DAY', 50),
  // Ledger follow-ups (nudges) opened per day, counted in the charter zone. Each
  // is a drafter call and an outbound job, so it is capped like the others. 0 stops them.
  ledgerNudgesPerDay: positiveInt('LEDGER_NUDGES_PER_DAY', 20),
  // External-system calls (Stage D) per system per day, counted in the charter
  // zone off `external_calls` — every attempt that reached the network. 0 stops them.
  externalCallsPerDay: positiveInt('EXTERNAL_CALLS_PER_DAY', 200),
  // Curation runs over external-system events (webhook and scan) per day —
  // one model call per group of up to 20 events of one system. Counted off
  // `audit_log` like the other curation caps, apart from them so a busy
  // system cannot starve document or mail curation. 0 stops it.
  externalCurationPerDay: positiveInt('EXTERNAL_CURATION_PER_DAY', 20),
  // Two budgets, not one — docs/superpowers/specs/2026-10-01-whatsapp-boss-channel-design.md
  // §6.2. Shared, a customer sending fifty voice notes exhausts the budget and
  // then the OWNER'S OWN recording goes untranscribed: a stranger degrading
  // the owner's channel. Both are counted off `audit_log`, same reasoning as
  // `curationRunsPerDay` above — see `whatsappTranscriptionsToday` in
  // `src/whatsapp/transcribe.ts`.
  whatsappTranscribeBossPerDay: positiveInt('WHATSAPP_TRANSCRIBE_BOSS_PER_DAY', 40),
  whatsappTranscribeOtherPerDay: positiveInt('WHATSAPP_TRANSCRIBE_OTHER_PER_DAY', 20),
  // A single recording longer than this is never sent to the provider at all
  // — see transcribe.ts, checked before either daily budget.
  whatsappMaxAudioSeconds: positiveInt('WHATSAPP_MAX_AUDIO_SECONDS', 180),
  // Model reads of clients' and suppliers' WhatsApp messages, per business per
  // day. 0 stops them.
  contactWaReadsPerDay: positiveInt('CONTACT_WA_READS_PER_DAY', 100),
  // Web research runs and individual web searches, per business per day (by
  // the charter's time zone). 0 stops them.
  webResearchPerDay: positiveInt('WEB_RESEARCH_PER_DAY', 10),
  webSearchesPerDay: positiveInt('WEB_SEARCHES_PER_DAY', 100),
  // Every instruction spends a planner call, same shape as curationRunsPerDay/
  // delegationsPerDay above. Read by the triage task that wires instructions
  // to the planner, not by transcribe.ts. MUST be counted off its own
  // AuditKind (not 'whatsapp_transcription') — see that kind's docblock in
  // src/domain/audit.ts for why a shared kind would double-count against
  // the wrong budget.
  whatsappInstructionsPerDay: positiveInt('WHATSAPP_INSTRUCTIONS_PER_DAY', 50),
  // How long a clarifying question stays answerable over WhatsApp — spec
  // §5.4 and §10.3's own table, which declared this setting before anything
  // read it. Past the window, the owner's next message is a NEW instruction
  // rather than an answer to a question he may have forgotten he was asked.
  //
  // `positiveInt`, the same shape as the four caps above, for the reason
  // §10.3 states as the project's own rule: a value that cannot be read is
  // never a permissive value. A malformed `WHATSAPP_QUESTION_WINDOW_MINUTES`
  // throws at startup instead of quietly becoming `NaN` — and a `NaN`
  // window would make `elapsed <= window` false for every message, which
  // fails CLOSED here (everything routes as a new instruction, swallowing
  // no answers) but would still be a setting silently not doing its job.
  //
  // `0` is a legal value and means something real: no message is ever read
  // as an answer, so the channel keeps today's behaviour. That is a switch,
  // not a broken setting.
  whatsappQuestionWindowMinutes: positiveInt('WHATSAPP_QUESTION_WINDOW_MINUTES', 30),
} as const;
