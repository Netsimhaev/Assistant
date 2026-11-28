# דפדפן מבודד — חלק 1 (מחקר, צילום מסך, צפייה חיה) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The assistant runs a boss-ordered web research task in a fresh, network-fenced Chromium, returns a verified sorted summary with links and screenshots to WhatsApp and the dashboard, lets the boss solve a CAPTCHA through a live view, and can send a screenshot to a WhatsApp recipient on a confirmed boss command.

**Architecture:** `web.research` is a local read-only tool (pattern of `doc.produce`) that opens a `web_research_runs` row. A server-wide background runner inside the scheduler process picks queued runs (concurrency 2), launches Chromium through an egress proxy that only reaches public addresses, and drives `ops.web` as an Agent SDK agent whose tools are in-process MCP tools gated by `createGateHook`. The agent returns JSON findings that code validates (grounding against page text it actually captured) before anything reaches the boss.

**Tech Stack:** TypeScript (NodeNext ESM), `playwright-core` (existing), `@anthropic-ai/claude-agent-sdk` (`createSdkMcpServer`/`tool`), Postgres with RLS, vitest on a real DB, zod.

**Spec:** `docs/superpowers/specs/2026-11-28-isolated-browser-design.md` (rulings B1–B9, §10.1–10.6). Read it before each task.

## Global Constraints

- `src/policy/engine.ts` is not changed. No new exemption. `CURRENT_SCHEMA_VERSION` stays `'1.4'`; no new `ActionClass`.
- `web.research`, `web.search`, `browser.nav_click`, `browser.request_human` go in `READ_ONLY_TOOLS`, never in `TOOL_ACTION_CLASS`, and are added to `KNOWN_TOOL_NAMES` (`src/domain/charter.ts`).
- `browser.navigate`, `browser.snapshot`, `browser.screenshot` leave `OUTBOUND_TOOLS`; none of the four new tools enter it (B9).
- `ops.web` keeps no comms tools and an empty `COLLABORATION_GRAPH`. `browser.fill` and `browser.submit_order` leave its allowlist. `browser.click` stays classified and unimplemented.
- Every value from a web page shown to the owner passes `stripBidiControls` + `toOneLine`; in the dashboard via `escLabel`.
- Chromium never inherits the process env (allowlist like `src/production/chromium.ts`); every Chromium request goes through the egress proxy; no downloads; permissions denied.
- Every DB call through `withBusiness`/`withBusinessTransaction`; no connection held across a run; every new table has `business_id` and RLS FORCE in its own migration.
- Constants (exact): `WEB_RESEARCH_TIMEOUT_MS` 600000, `WEB_RESEARCH_MAX_PAGES` 30, `WEB_HUMAN_WAIT_MS` 300000, `WEB_RESEARCH_CONCURRENCY` 2, lease heartbeat 30000 ms (stale after 90000), `WEB_RESEARCH_PER_DAY` default 10, `WEB_SEARCHES_PER_DAY` default 100, max 3 screenshots attached to WhatsApp, screenshot retention 90 days, findings item `details` ≤ 10 lines.
- Model for the browsing agent: one constant `WEB_RESEARCH_MODEL = 'sonnet'`. Agent and every live script refuse under test (`refuseUnderTest`).
- Hebrew to the owner, English in code. `.js` on relative imports.
- Every built-but-not-run-live check goes into `docs/11-pre-launch-checks.md`.

## Review Focus

1. **A page link that points to a private address after a redirect** (302 to `http://169.254.169.254/` or `http://localhost:5432`) — expect the proxy to refuse the redirected connection, not just the first URL. Pinned in Task 4.
2. **The model reports a price that is not on the page, or a URL it never visited** — expect the item shown without price / dropped. Pinned in Task 7.
3. **The scheduler restarts mid-run** — expect the run marked `interrupted`, verified findings kept, boss told "המחקר נקטע", never resumed. Pinned in Task 9.
4. **The owner revokes the browser signature while a run waits for a CAPTCHA** — expect the run to end with what it has at the next check. Pinned in Task 9.
5. **A live-view click from another business's owner or after the run left `awaiting_human`** — expect 404, no click relayed. Pinned in Task 10.

---

### Task 1: Classification, capabilities and tool names

**Files:**
- Modify: `src/policy/classify.ts` (`READ_ONLY_TOOLS`, `ingestsExternalContent`, `OUTBOUND_TOOLS`)
- Modify: `src/domain/charter.ts` (`KNOWN_TOOL_NAMES`)
- Modify: `src/charter/capabilities.ts` (`ops.web` allowlist)
- Modify: `src/memory/curation-trigger.ts` (`NOT_CURATED_TOOLS`)
- Modify: `src/orchestrator/adapters/browser.ts` (`serves` stays derived; doc comment)
- Test: `src/policy/positive-controls.test.ts`, `src/charter/capabilities.test.ts`, `src/memory/curation-trigger.test.ts`

**Interfaces:**
- Produces: tool names `web.research`, `web.search`, `browser.nav_click`, `browser.request_human`.

- [ ] **Step 1: Write failing tests**
  - `positive-controls.test.ts` › `research tools are read-only, unclassified, known, and owned by ops.web only`: for each of the four names: `READ_ONLY_TOOLS` has it, `TOOL_ACTION_CLASS` lacks it, `KNOWN_TOOL_NAMES` has it, and the only agent whose `AGENT_ALLOWLISTS` covers it is `ops.web`.
  - same file › `web reading tools are not outbound (B9)`: `isOutbound` false for `browser.navigate`, `browser.snapshot`, `browser.screenshot`, `web.search`, `browser.nav_click`; `ingestsExternalContent` true for those five and for `web.research`; `browser.request_human` false.
  - `capabilities.test.ts` › `ops.web has no fill or submit_order in part 1`: allowlist lacks `browser.fill`, `browser.submit_order`; still no `mail.`/`wa.` tool; graph entry `[]`.
  - `curation-trigger.test.ts` › `a research plan is not curated`: `jobQualifiesForCuration({ steps: [ web.research step ] })` is `false`.
- [ ] **Step 2: Run** `npx vitest run src/policy/positive-controls.test.ts src/charter/capabilities.test.ts src/memory/curation-trigger.test.ts` — expect FAIL on the new tests.
- [ ] **Step 3: Implement** the table edits. `web.research` owner is `ops.web`. Update the `browserAdapter` doc comment: the derived `serves` now excludes the read-only research tools only if the structural test requires it — keep the test in `adapters.test.ts` green by deriving from `browser.`-prefixed names as it does today (`browser.nav_click`/`browser.request_human` are served by the research runtime, not the plan adapter; add them to `serves` so the placeholder answers `browser_not_implemented` if a plan ever names them).
- [ ] **Step 4: Run** the three files plus `src/orchestrator/adapters/adapters.test.ts` — PASS; then `npm run typecheck`.
- [ ] **Step 5: Commit** `feat(browser): research tool names and classification`.

### Task 2: Migration 087 and config

**Files:**
- Create: `src/db/migrations/087_web_research.sql`
- Modify: `src/config.ts`, `.env.example`, `src/orchestrator/runtime.ts` (per-business caps), `src/cli/business-settings.ts` (`--cap webResearchPerDay=…`, `webSearchesPerDay=…`)
- Create: `src/web/store.ts` (row types + `toX` mappers, CRUD below)
- Test: `src/web/store.test.ts`, `src/tenancy/rls.test.ts` (must stay green — it finds the new tables)

**Interfaces:**
- Produces (in `src/web/store.ts`):
  - `type ResearchState = 'queued' | 'running' | 'awaiting_human' | 'done' | 'interrupted' | 'failed'`
  - `createRun(db, { jobId, question, constraints: string | null, maxSites: number, sendScreenshotTo: string | null }): Promise<ResearchRun>`
  - `claimRun(db, runId, leaseOwner): Promise<ResearchRun | null>` (conditional `queued → running`, sets `lease_until = now()+90s`)
  - `heartbeat(db, runId, leaseOwner): Promise<boolean>`
  - `setState(db, runId, from: ResearchState[], to: ResearchState, patch?): Promise<boolean>` (conditional)
  - `saveFindings(db, runId, findings: VerifiedFindings, state: 'done' | 'interrupted' | 'failed', reason: string | null)`
  - `insertScreenshot(db, { runId, url, title, storedPath, sha256 }): Promise<string>` (returns `shotId`)
  - `runsToday(db, timeZone): Promise<number>`, `searchesToday(db, timeZone): Promise<number>`, `incrementSearches(db, runId)`
  - `staleRuns(db): Promise<ResearchRun[]>` (`running`/`awaiting_human` with `lease_until < now()`)
- Tables: `web_research_runs` (run_id, business_id, job_id, question, constraints, max_sites, send_screenshot_to, state, findings jsonb, reason, searches int, pages int, lease_owner, lease_until, human_until, screenshot_job_id, created_at, finished_at, delivered_at); `web_screenshots` (shot_id, business_id, run_id, url, title, stored_path, sha256, created_at); `web_live_frames` (business_id, run_id PK, frame bytea, width, height, updated_at); `web_live_commands` (command_id, business_id, run_id, kind check in ('click','scroll','done','skip'), x, y, dy, created_at, consumed_at). All RLS FORCE with the standard `app_business_id()` policy; grants to `assistant_app` like migration 086. `business_runtime_settings` gains nullable `web_research_per_day int`, `web_searches_per_day int`.
- `config.webResearchPerDay` (env `WEB_RESEARCH_PER_DAY`, 10), `config.webSearchesPerDay` (env `WEB_SEARCHES_PER_DAY`, 100), via `positiveInt` like the other caps.

- [ ] **Step 1: Write failing tests** in `store.test.ts`: `claimRun claims once` (second call `null`); `setState refuses an unexpected from-state`; `staleRuns returns a running row whose lease passed`; `runsToday counts by charter-day` (row at 23:30 UTC on a `Asia/Jerusalem` next-day counts as today); `rows are invisible to another business` (via `withBusiness(OTHER)`).
- [ ] **Step 2: Run** `TEST_DATABASE_URL="$SDD" npm run migrate:test` then the file — FAIL.
- [ ] **Step 3: Implement** migration, store, config, runtime cap resolution (`NULL` = server default, 0 = off), CLI flags.
- [ ] **Step 4: Run** store tests + `src/tenancy/rls.test.ts` + `src/orchestrator/runtime.test.ts` — PASS.
- [ ] **Step 5: Commit** `feat(browser): web research storage (migration 087)`.

### Task 3: Search provider

**Files:**
- Create: `src/web/search.ts`
- Modify: `src/orchestrator/runtime.ts` (`ServerRuntime.webSearch: SearchProvider | null`, resolved once from `platform_credentials` ref `WEB_SEARCH_KEY`, §10.3)
- Test: `src/web/search.test.ts`

**Interfaces:**
- Produces:
  - `interface SearchResult { title: string; url: string; snippet: string }`
  - `interface SearchProvider { search(query: string, opts: { count: number; lang: 'he' | 'en'; country: string }): Promise<SearchResult[]> }`
  - `createBraveSearch(key: string, http: ExternalHttp): SearchProvider` — `GET https://api.search.brave.com/res/v1/web/search?q=…&count=…&search_lang=…&country=…`, header `X-Subscription-Token`. Throws `SearchError(code: 'search_auth' | 'search_failed' | 'search_bad_response')`.
- Results: only `https:`/`http:` URLs, `count` ≤ 10, title/snippet one line ≤ 300 chars, de-duplicated by URL.

- [ ] **Step 1: Failing tests** with a fake `ExternalHttp`: `maps results and drops non-http urls`; `401 is search_auth`; `non-JSON is search_bad_response`; `the key never appears in a thrown message`; `buildServerRuntime gives webSearch null and a warning when WEB_SEARCH_KEY is not stored`.
- [ ] **Step 2: Run** — FAIL. **Step 3: Implement** using `createGuardedHttps`. **Step 4: Run** — PASS.
- [ ] **Step 5: Commit** `feat(browser): Brave search provider`.

### Task 4: Egress proxy

**Files:**
- Create: `src/web/egress-proxy.ts`
- Test: `src/web/egress-proxy.test.ts`

**Interfaces:**
- Produces: `startEgressProxy(opts?: { lookup?: LookupFn; __testOnly?: … }): Promise<{ port: number; refused: () => number; close(): Promise<void> }>` — listens on `127.0.0.1:0`. Handles `CONNECT host:443|80` and absolute-form `GET/POST… http://` requests. Resolves DNS itself and connects only when every resolved address passes `!isForbiddenAddress(ip)` (same check on the socket actually opened, as `src/external/http.ts`). Any other port, scheme, or forbidden address → `403` and `refused()` increments. No logging of hosts or URLs beyond counts.

- [ ] **Step 1: Failing tests** (real sockets, injected `lookup`): `CONNECT to a public address tunnels`; `CONNECT to a name resolving to 127.0.0.1 is 403`; `CONNECT to port 22 is 403`; `plain http to 10.0.0.5 is 403`; `a name resolving to [public, private] is 403` (all addresses must pass); **Review Focus 1:** `a redirect target on a private address is refused` — origin returns 302 to `http://127.0.0.1:<port>/`, the follow-up request through the proxy is 403.
- [ ] **Step 2–4:** run FAIL, implement with `node:net`/`node:http`, run PASS.
- [ ] **Step 5: Commit** `feat(browser): egress proxy fenced to public addresses`.

### Task 5: BrowserHost and the local Chromium host

**Files:**
- Create: `src/web/browser-host.ts` (interface), `src/web/local-chromium-host.ts`
- Modify: `src/production/chromium.ts` (export the env allowlist and the RSS tree watchdog for reuse; no behaviour change)
- Create: `src/web/fixtures/` (static HTML pages for tests)
- Test: `src/web/local-chromium-host.test.ts` (skips with a visible `it.skip` reason when `DOCUMENT_CHROMIUM_PATH` is unset — and the file prints why; real run listed in docs/11)

**Interfaces:**
- Produces:
  - `interface PageSnapshot { url: string; title: string; text: string; tree: string; refs: ReadonlyMap<string, true>; captcha: boolean }` — `tree` is Playwright `ariaSnapshot({ ref: true })` text, `text` is `innerText` of `body` capped at 60000 chars.
  - `interface BrowserSession { readonly research: true; navigate(url): Promise<PageSnapshot>; snapshot(): Promise<PageSnapshot>; navClick(ref): Promise<PageSnapshot>; screenshot(): Promise<{ png: Buffer; url: string; title: string }>; frame(): Promise<{ jpeg: Buffer; width: number; height: number }>; clickAt(x, y): Promise<void>; scroll(dy): Promise<void>; visited(): ReadonlyMap<string, string> /* url → text */; pages(): number; close(): Promise<void> }`
  - `interface BrowserHost { open(opts: { proxyPort: number; maxPages: number }): Promise<BrowserSession> }`
  - `localChromiumHost: BrowserHost`
  - `class PageCapError extends Error`, `class SchemeRefusedError extends Error`
- Behaviour: fresh `launchPersistentContext` on a temp dir deleted on close (or `launch` + `newContext`), `--proxy-server=http://127.0.0.1:<port>`, no bypass list, `acceptDownloads: false`, `permissions: []`, viewport 1280×900, locale `he-IL`, env allowlist; `context.route('**')` aborts non-`http(s)`/`data:`/`blob:` URLs; `navigate` refuses non-`http(s)` before Playwright; each `navigate`/`navClick` that lands on a new URL counts a page, over `maxPages` throws `PageCapError`; `navClick(ref)` only accepts a ref present in the last snapshot's `refs`; `captcha` true when the page has an iframe whose `src` host is `www.google.com/recaptcha`, `hcaptcha.com` or `challenges.cloudflare.com`; RSS watchdog kills the tree; `close` always kills.

- [ ] **Step 1: Failing tests:** `navigate returns text and refs` (fixture via local http server reachable through a test-only proxy mode `__testOnly.allowLoopback`); `navClick refuses an unknown ref`; `file: url is refused`; `the 31st page throws PageCapError` with `maxPages: 30`; `captcha iframe sets captcha`; `chromium env lacks ANTHROPIC_API_KEY` (launch spy).
- [ ] **Step 2–4:** FAIL, implement, PASS.
- [ ] **Step 5: Commit** `feat(browser): local Chromium host`.

### Task 6: The browsing agent (SDK tools through the gate)

**Files:**
- Create: `src/sdk/web-researcher.ts`
- Modify: `src/sdk/tool-names.ts` (`SDK_TO_INTERNAL` gains `mcp__web__search → web.search`, `mcp__web__navigate → browser.navigate`, `mcp__web__snapshot → browser.snapshot`, `mcp__web__nav_click → browser.nav_click`, `mcp__web__screenshot → browser.screenshot`, `mcp__web__request_human → browser.request_human`)
- Create: `src/sdk/run-web-research.ts` (live script `npm run sdk:web-research -- "<שאלה>" --business <id>`), `package.json` script
- Test: `src/sdk/web-researcher.test.ts`, `src/sdk/tool-names.test.ts`

**Interfaces:**
- Consumes: `BrowserSession` (Task 5), `SearchProvider` (Task 3), `createGateHook`.
- Produces:
  - `interface ResearchTools { search(q): Promise<SearchResult[]>; navigate(url); snapshot(); navClick(ref); screenshot(): Promise<{ shotId: string }>; requestHuman(reason: string): Promise<'solved' | 'skipped' | 'timeout'> }`
  - `buildResearchMcpServer(tools: ResearchTools)` — `createSdkMcpServer({ name: 'web', tools: [...] })`, each tool with a `.strict()` zod schema; `nav_click` takes `{ ref: string }` only; results to the model are the snapshot `tree` + first 8000 chars of `text`, fenced with a per-call nonce (`src/util/fence.ts`).
  - `runWebResearcher(input: { question: string; constraints: string | null; maxSites: number; tools: ResearchTools; binding: GateHookBinding; signal: AbortSignal }): Promise<{ raw: string; costUsd: number | null }>` — model `WEB_RESEARCH_MODEL`, `allowedTools` = the six `mcp__web__*` only, `ALWAYS_DISALLOWED_SDK_TOOLS` disallowed, `env: { PATH }`, `maxTurns` 60, system prompt in Hebrew: research only, never fill or buy, report `blocked` reasons from the closed set, return JSON per `ResearchFindings` (Task 7) as the final message. Calls `refuseUnderTest()` first.
- Gate binding: agent `ops.web`, provenance from the caller (Task 9 switches to `open_web` after the first read, §10.1), `rampLevel` from `loadRampLevel` is irrelevant for read-only tools — pass `'draft_only'`, `jobId` = the research job.

- [ ] **Step 1: Failing tests:** `tool-names maps the six web tools and nothing else new`; `sdkToolsFor('ops.web') includes the six and no Bash/WebFetch`; `nav_click schema rejects amountMinor`; `tool results are fenced` (nonce lines around page text); `runWebResearcher refuses under test`.
- [ ] **Step 2–4:** FAIL, implement, PASS. The live script is not run in tests.
- [ ] **Step 5: Commit** `feat(browser): ops.web research agent over in-process tools`.

### Task 7: Findings — parse, verify, render (pure)

**Files:**
- Create: `src/web/findings.ts`, `src/web/render.ts`
- Test: `src/web/findings.test.ts`, `src/web/render.test.ts`

**Interfaces:**
- Produces:
  - `ResearchFindings` zod `.strict()`: `{ items: { site: string; url: string; title: string; price: { text: string; currency: 'ILS'|'USD'|'EUR'|'GBP'|'CNY'|'other' } | null; details: string[] /* ≤10 */; screenshotRef: string | null }[] /* ≤20 */; blocked: { site: string; reason: 'captcha'|'blocked'|'needs_form'|'timeout'|'error' }[] }`
  - `interface VerifiedItem { site; url; title; price: { text; currency; amount: number } | null; priceUnverified: boolean; details: string[]; shotId: string | null }`
  - `interface VerifiedFindings { items: VerifiedItem[]; blocked: …; sortedByPrice: boolean; truncated: boolean }`
  - `verifyFindings(raw: string, ctx: { visited: ReadonlyMap<string, string>; shots: ReadonlySet<string> }): VerifiedFindings | { error: 'unparseable' }` — JSON extracted with `extractJsonObjects`; item dropped when `url` ∉ `visited`; price kept only when its digit run (normalisation of `src/whatsapp/exit-checks.ts`) appears in that URL's text, else `price: null, priceUnverified: true`; detail line dropped when it carries a digit run not in that URL's text; `shotId` kept only if in `shots`; sort by `amount` when all kept prices share one currency, else model order and `sortedByPrice: false`; all text through `stripBidiControls` + `toOneLine`.
  - `renderResearchWhatsApp(f: VerifiedFindings, question: string, link: string): string` — header, one line per item `n. <site> — <price or "המחיר לא אומת בדף"> — <first detail>`, `לא נבדקו: <site (reason in Hebrew)>`, dashboard link; within `WHATSAPP_MESSAGE_MAX_CHARS`, cutting whole lines with `… ועוד N`. When `!sortedByPrice`: line `המחירים במטבעות שונים — לא מוינו`.
  - `topShots(f, 3): string[]` — shot ids of the first three items that have one.

- [ ] **Step 1: Failing tests** (Review Focus 2): `drops an item whose url was never visited`; `price not on the page becomes unverified`; `price 1,890 matches page text "₪1890"`; `detail with an ungrounded number is dropped`; `mixed currencies are not sorted`; `unparseable JSON returns error`; `render cuts whole lines and says ועוד`; `bidi controls are stripped from site names`.
- [ ] **Step 2–4:** FAIL, implement, PASS. **Step 5: Commit** `feat(browser): verified research findings`.

### Task 8: `web.research` local tool and the planner

**Files:**
- Modify: `src/orchestrator/local-tools.ts` (`assertResearchWriter`, handler, `LOCAL_TOOL_CONTRACTS` entry)
- Modify: `src/orchestrator/instruct.ts` (`planAndCheck`: `web.research` only as the single step, signed connection check, `sendScreenshotTo` checked with `waStepProblem`)
- Create: `src/web/signature.ts`
- Test: `src/orchestrator/local-tools.test.ts`, `src/orchestrator/instruct.test.ts`, `src/web/signature.test.ts`

**Interfaces:**
- Produces:
  - `WebResearchInput` zod `.strict()`: `{ question: string(1..1000); constraints?: string(..1000); maxSites?: int 1..10 (default 6); sendScreenshotTo?: string }`
  - `assertResearchWriter(db, jobId): Promise<void>` — same query as `assertProductionWriter` (`provenance='boss'` and a `boss_instructions` row), throws `StepChannelError('research_not_boss_instruction')`.
  - `webSigned(db): Promise<boolean>` in `src/web/signature.ts` — active charter has connection `web` (channel `browser`) and a live binding `web`.
  - Handler order: `assertResearchWriter` → parse → `webSigned` else `StepChannelError('web_not_connected')` → cap (`runsToday ≥ cap` → `StepChannelError('web_research_cap')`, 0 → `web_research_disabled`) → `createRun` → `{ performed: true, runId }`.
- Planner refusals in Hebrew: more than one step with `web.research` → "מחקר באינטרנט חייב להיות הצעד היחיד"; not signed → "הדפדפן לא מחובר — אפשר לחבר בעמוד החיבורים"; `sendScreenshotTo` rejected by `waStepProblem` → its sentence.

- [ ] **Step 1: Failing tests:** `refuses a job without boss_instructions before parsing`; `refuses when web is not signed`; `refuses over the daily cap`; `cap 0 is disabled`; `opens a queued run`; `planAndCheck refuses web.research beside another step`; `planAndCheck refuses a sendScreenshotTo number that was not typed or saved`.
- [ ] **Step 2–4:** FAIL, implement, PASS. **Step 5: Commit** `feat(browser): web.research tool and planner checks`.

### Task 9: The research runner

**Files:**
- Create: `src/web/runner.ts`, `src/web/deliver.ts`
- Modify: `src/orchestrator/run-scheduler.ts` (create one `ResearchRunner` per process; pass to every `schedulerPass`), `src/orchestrator/scheduler.ts` (`options.researchRunner?.startQueued(businessId)` and `sweepStale(businessId)`; result field `webResearch`), `src/orchestrator/action-updates.ts` only if reuse of channel selection needs export
- Test: `src/web/runner.test.ts`, `src/web/deliver.test.ts`

**Interfaces:**
- Consumes: Tasks 2–8.
- Produces:
  - `createResearchRunner(deps: { host: BrowserHost; search: SearchProvider | null; researcher: typeof runWebResearcher; proxy: () => Promise<EgressProxy>; now?: () => Date; concurrency?: number }): ResearchRunner`
  - `interface ResearchRunner { startQueued(businessId: string): Promise<number /* started */>; sweepStale(businessId: string): Promise<number>; active(): number; drain(): Promise<void> }`
  - `deliverResearch(db, run: ResearchRun, findings: VerifiedFindings, deps: { messenger: BossMessenger | null; notify; dashboardBaseUrl }): Promise<void>` — WhatsApp text + up to 3 screenshots via `sendFile`, email/screen per `action_update_settings`; sets `delivered_at`; failures recorded, never thrown.
- Run algorithm (each DB touch its own `withBusiness`): claim → `webSigned` else end `failed` "הדפדפן נותק" → open proxy+session → heartbeat every 30 s (lost lease ⇒ abort) → before every tool call re-check `webSigned` and kill switch (`checkKillSwitch(db,'ops.web',true)`); either fails ⇒ abort with what was gathered (Review Focus 4) → first `navigate`/`snapshot` calls `markContentIngested` and switches binding provenance to `open_web` → search calls count against `searchesToday` cap → overall `WEB_RESEARCH_TIMEOUT_MS` (paused while `awaiting_human`) → `verifyFindings` → screenshots saved under `<DOCUMENT_ROOT>/web/<businessId>/<runId>/<shotId>.png` → `saveFindings` → `deliverResearch` → session closed in `finally`. Abort/timeout ⇒ state `interrupted`, verified-so-far saved, message "המחקר נקטע — אלה הממצאים עד עכשיו". `sweepStale` marks rows with an expired lease `interrupted` and delivers once (Review Focus 3). Research job: `execute → verify → remember → closed` happens through the normal plan path (the tool step completed); the runner does not move job phases.
- `sendScreenshotTo` set and at least one shot ⇒ after delivery call `buildScreenshotQuestion` (Task 12).

- [ ] **Step 1: Failing tests** with fake host/researcher/search: `runs a queued run to done and delivers once`; `never more than 2 at once`; `kill switch mid-run interrupts and keeps findings`; `revoked signature mid-run interrupts` (RF 4); `stale lease becomes interrupted and is delivered once` (RF 3); `search over the daily cap returns an error to the agent, not a crash`; `provenance passed to the gate is open_web after the first page`; `screenshot paths are under DOCUMENT_ROOT/web/<business>`.
- [ ] **Step 2–4:** FAIL, implement, PASS; `npx vitest run src/orchestrator/scheduler*.test.ts` stays green.
- [ ] **Step 5: Commit** `feat(browser): background research runner`.

### Task 10: CAPTCHA live view

**Files:**
- Create: `src/web/live.ts`, `src/dashboard/research-live-routes.ts`
- Modify: `src/web/runner.ts` (`requestHuman` implementation), `src/dashboard/server.ts` (route registration)
- Test: `src/web/live.test.ts`, `src/dashboard/research-live-routes.test.ts`

**Interfaces:**
- Produces:
  - `enterAwaitingHuman(db, runId, siteLabel): Promise<void>` — `running → awaiting_human`, `human_until = now()+300s`; WhatsApp to the boss: `האתר <site> ביקש לוודא שאני לא רובוט — לחץ כאן: <base>/research/<runId>/live`.
  - Runner loop while awaiting: every 1 s write `frame()` to `web_live_frames`, consume `web_live_commands` (`click` → `clickAt`, `scroll` → `scroll`, `done` → resolve `'solved'`, `skip` → `'skipped'`), timeout → `'timeout'`; on exit back to `running` and delete the run's frame/command rows.
  - Routes (owner session + second factor, CSRF on POST): `GET /research/:runId/live` (page polling the frame every 1 s), `GET /research/:runId/live/frame` (`image/jpeg`, `no-store`), `POST /research/:runId/live/click` (`x`,`y` ints within frame size), `POST …/scroll` (`dy` −2000..2000), `POST …/done`, `POST …/skip`. Every route 404 unless the run is in this business and `awaiting_human` and `human_until > now()`. No keyboard relay.

- [ ] **Step 1: Failing tests:** `entering awaiting_human sends one WhatsApp link`; `click command reaches the session`; `timeout resolves 'timeout' and the site is blocked: captcha`; **RF 5:** `live routes are 404 for another business's owner`, `404 after the run left awaiting_human`; `POST without CSRF is refused`; `x outside the frame is 400`.
- [ ] **Step 2–4:** FAIL, implement, PASS. **Step 5: Commit** `feat(browser): CAPTCHA live view`.

### Task 11: Signature amendment and `/connections/web`

**Files:**
- Create: `src/charter/amend-web.ts`, `src/dashboard/web-connect.ts`
- Modify: `src/dashboard/server.ts` (routes), connections page link
- Test: `src/charter/amend-web.test.ts`, `src/dashboard/web-connect.test.ts`

**Interfaces:**
- Produces: `buildWebAmendment(active, now): UnsignedCharter` — adds connection `{ name: 'web', channel: 'browser', target: 'web', serves: ['browser.navigate','browser.snapshot','browser.screenshot'] }` (only classified-or-known browser tools; `web.search`/`nav_click` are read-only and need no channel) and `'brave-search'` to `subprocessorsAllowed`; everything else copied byte-for-byte. `buildWebRevert(active, now)` removes the connection (subprocessor stays). `WEB_AUTHORISATION_TEXT`: "העוזרת תחפש ותקרא אתרים בשבילך, תצלם מסך ותשלח לך. היא לא נכנסת לחשבונות, לא ממלאת טפסים ולא משלמת. השאילתות עוברות דרך Brave Search." Sign POST installs + `charter_change` audit + live binding `web` in one transaction (pattern of `calendar-connect.ts`); revert sets the binding `disconnected`.

- [ ] **Step 1: Failing tests:** `amendment adds web and brave-search and copies the rest`; `the signed charter parses under 1.4`; `sign writes charter, audit and binding together` (forced failure rolls all back); `revert disconnects`; `page shows the authorisation text`.
- [ ] **Step 2–4:** FAIL, implement, PASS. **Step 5: Commit** `feat(browser): sign and revoke the browser connection`.

### Task 12: Screenshot to a WhatsApp recipient

**Files:**
- Modify: `src/domain/wa-attachment.ts` (`attachScreenshotId`), `src/orchestrator/whatsapp-recipient.ts` (`waStepProblem` accepts `attachScreenshotId` only with the research binding), `src/orchestrator/run-plan.ts` (pre-send check), `src/orchestrator/adapters/whatsapp-contacts.ts` (send the PNG re-hashed from disk), `src/orchestrator/command-echo.ts` (echo line `יישלח צילום: <title>`)
- Create: `src/web/screenshot-question.ts`
- Test: `src/web/screenshot-question.test.ts`, `src/orchestrator/run-plan.test.ts`, `src/orchestrator/adapters/whatsapp-contacts.test.ts`, `src/orchestrator/whatsapp-recipient.test.ts`

**Interfaces:**
- Produces: `buildScreenshotQuestion(db, run: ResearchRun, shotId: string, channel: 'whatsapp'): Promise<{ jobId: string } | { refused: string }>` — new job (`provenance: 'boss'` literal), `boss_instructions` with the run's instruction text and origin, plan `wa.send_message { to, body: "<title> — <url>", attachScreenshotId }`, `waStepProblem` at build time (refusal ⇒ no question, the summary says why), `instruction_confirmations` row in channel, and sets `web_research_runs.screenshot_job_id` (column from Task 2).
  - `screenshotOfJob(db, jobId, shotId): Promise<{ path; sha256; title } | null>` — non-null only when the job is the run's `screenshot_job_id` and the shot belongs to that run.
- Rules: `attachScreenshotId` without that binding ⇒ `wa_screenshot_not_bound` in `runPlan` before any byte is read; the adapter re-hashes the file against `web_screenshots.sha256` (`attachment_hash_mismatch` on mismatch); `attachDocumentId` rules unchanged.

- [ ] **Step 1: Failing tests:** `question is built only for a valid recipient`; `runPlan refuses attachScreenshotId on an unrelated job`; `adapter refuses a changed file`; `echo shows the screenshot title`; `the yes-window counts from the confirmation`.
- [ ] **Step 2–4:** FAIL, implement, PASS. **Step 5: Commit** `feat(browser): send a research screenshot on a confirmed command`.

### Task 13: Dashboard `/research`, retention, erasure, business deletion

**Files:**
- Create: `src/dashboard/research-routes.ts`, `src/web/retention.ts`
- Modify: `src/dashboard/server.ts`, `src/orchestrator/scheduler.ts` (retention stage), `src/governance/erasure-plan.ts`, `src/governance/erasure.ts`, `src/governance/erasure-invariants.test.ts`, `src/db/pool.ts` (`RESERVED_BUSINESS_IDS` + `'web'`), `src/tenancy/paths.ts` (`BusinessFolders.web`), `src/tenancy/business-deletion.ts` (delete `<DOCUMENT_ROOT>/web/<id>`; free-id check), `src/tenancy/businesses.ts` (free-id check)
- Test: the corresponding test files

**Interfaces:**
- `/research`: runs newest first (≤100), each with question, state in Hebrew, items with links (`rel="noopener noreferrer"`, `target="_blank"`), screenshots served by `GET /research/shot/:shotId` (re-hashed, `image/png`, `nosniff`, `no-store`, this business only), blocked list. All text via `escLabel`.
- `scrubOldScreenshots(db, now)` — deletes shot files and rows older than 90 days; one count-only audit row per pass that deleted something.
- Erasure: `web_research_runs.question`/`findings` are contact-anchor discovery sources (`ILIKE` / `jsonbContentMatches`) pulling `job_id` and `screenshot_job_id` into `jobIds`; rows deleted by `job_id`; screenshots deleted with their run (files into `filePaths`, only under `<DOCUMENT_ROOT>/web/<businessId>/`); window anchor by `created_at`; `web_live_*` deleted by run. Preview line: "מה שנמצא באתרים ואצל ספק החיפוש — לא נמחק". `erasure-invariants.test.ts` seeds `PROBE` in `question` and in `findings`.

- [ ] **Step 1: Failing tests:** `research list shows only this business`; `shot route refuses a changed file`; `retention deletes 91-day-old shots only`; erasure probe tests; `business deletion removes DOCUMENT_ROOT/web/<id>`; `'web' is a reserved business id`.
- [ ] **Step 2–4:** FAIL, implement, PASS; full `npm test` on a dedicated DB.
- [ ] **Step 5: Commit** `feat(browser): research screen, retention and erasure`.

### Task 14: Documentation

**Files:**
- Modify: `CLAUDE.md` (new section "דפדפן מבודד — חלק 1", commands list `npm run sdk:web-research`, test count, the 45-table count updated, `READ_ONLY_TOOLS` side-effect list, gate-bypass list unchanged — no bypass), `docs/10-user-settings.md` (browser connection, caps), `docs/11-pre-launch-checks.md` (live Chromium host on Linux, proxy against real DNS, Brave API, live agent run on real sites incl. a flight engine, live view from a phone, screenshot to a real WhatsApp recipient), `docs/08-risks.md` (controls 1–6 status for part 1), `docs/09-roadmap.md`, `.env.example`.

- [ ] **Step 1:** write the docs. **Step 2:** `npm run typecheck && npm test` on a dedicated DB — PASS. **Step 3: Commit** `docs: isolated browser part 1`.
