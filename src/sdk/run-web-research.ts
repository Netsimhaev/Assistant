/**
 * Live end-to-end run of the research agent (`ops.web`): a real research
 * browser (`localChromiumHost`) behind the egress proxy, Brave search from the
 * server runtime, and the Agent SDK with every tool call through the gate.
 *
 * A script, not a test: it costs money, needs `ANTHROPIC_API_KEY`, the
 * `WEB_SEARCH_KEY` platform secret and a Chromium path. It refuses to run
 * under NODE_ENV=test, and `runWebResearcher` refuses again.
 *
 *   npm run sdk:web-research -- "<שאלה>" --business <id>
 *
 * No job stands behind this run (`jobId: null`), so no `content_ingested`
 * mark is written; screenshots go to a temporary folder printed at the end.
 * The findings are printed raw — verification is the runner's (Task 7/9).
 */
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ulid } from 'ulid';
import { config } from '../config.js';
import { loadActiveCharter } from '../charter/store.js';
import type { BusinessDb } from '../db/pool.js';
import { closeCliPools, runForBusiness } from '../cli/business-arg.js';
import { buildServerRuntime } from '../orchestrator/runtime.js';
import { startEgressProxy } from '../web/egress-proxy.js';
import { localChromiumHost } from '../web/local-chromium-host.js';
import type { GateHookBinding } from './gate-hook.js';
import { ResearchToolRefusal, WEB_RESEARCH_MAX_PAGES, runWebResearcher, type ResearchTools } from './web-researcher.js';

/** The overall bound of a run (spec §6.2). */
const WEB_RESEARCH_TIMEOUT_MS = 600_000;

async function main(db: BusinessDb, args: string[]): Promise<number> {
  const question = args.join(' ').trim();
  if (question.length === 0) {
    console.error('חסרה שאלה: npm run sdk:web-research -- "<שאלה>" --business <id>');
    return 1;
  }
  if (process.env['ANTHROPIC_API_KEY'] === undefined && process.env['ANTHROPIC_AUTH_TOKEN'] === undefined) {
    console.error('אין ANTHROPIC_API_KEY בסביבה. ההרצה החיה דורשת מפתח; הלוגיקה עצמה מכוסה במבחנים.');
    return 1;
  }

  const active = await loadActiveCharter(db);
  if (active === null) {
    console.error('לעסק אין תקנון פעיל — אין מה לשפוט מולו.');
    return 1;
  }
  const server = await buildServerRuntime();
  for (const warning of server.warnings) console.error(`אזהרה: ${warning}`);
  const search = server.webSearch;

  const shotDir = await mkdtemp(join(tmpdir(), 'web-research-'));
  const shots: string[] = [];
  const proxy = await startEgressProxy();
  const session = await localChromiumHost.open({ proxyPort: proxy.port, maxPages: WEB_RESEARCH_MAX_PAGES });

  const binding: GateHookBinding = {
    agent: 'ops.web',
    bundle: active.bundle,
    provenance: 'boss',
    counterpartyTags: [],
    rampLevel: 'draft_only',
    jobId: null,
    db,
    documentRoot: null,
    onDecision: (event) => {
      if (event.decision === 'deny') console.error(`השער דחה ${event.tool}: ${event.code}`);
    },
  };
  /** After the first page everything the agent reads is the open web (spec §10.1). */
  const read = <T>(snapshot: T): T => {
    binding.provenance = 'open_web';
    return snapshot;
  };

  const tools: ResearchTools = {
    search: async (q) => {
      if (search === null) throw new ResearchToolRefusal('search is not configured — open sites directly');
      return search.search(q, { count: 8, lang: 'he', country: 'IL' });
    },
    navigate: async (url) => read(await session.navigate(url)),
    snapshot: async () => read(await session.snapshot()),
    navClick: async (ref) => read(await session.navClick(ref)),
    screenshot: async () => {
      const shotId = ulid();
      const { png } = await session.screenshot();
      await writeFile(join(shotDir, `${shotId}.png`), png);
      shots.push(shotId);
      return { shotId };
    },
    // No live view in a script — a CAPTCHA site is skipped.
    requestHuman: async () => 'skipped',
  };

  const deadline = AbortSignal.timeout(WEB_RESEARCH_TIMEOUT_MS);
  try {
    const { raw, costUsd } = await runWebResearcher({
      question,
      constraints: null,
      maxSites: 6,
      tools,
      binding,
      signal: deadline,
    });
    console.log('--- הממצאים כפי שהמודל החזיר ---');
    console.log(raw);
    console.log(`\nעלות: ${costUsd === null ? 'לא דווחה' : `$${costUsd.toFixed(4)}`}`);
  } finally {
    console.log(`דפים שנקראו: ${session.pages()}`);
    for (const url of session.visited().keys()) console.log(`  ${url}`);
    console.log(`בקשות שהפרוקסי סירב להן: ${proxy.refused()}`);
    if (shots.length > 0) console.log(`צילומים (${shots.length}) בתיקייה: ${shotDir}`);
    await session.close();
    await proxy.close();
  }
  return 0;
}

if (config.isTest) {
  throw new Error('run-web-research: refusing to run under NODE_ENV=test — this is a live, billed run.');
}

try {
  const code = await runForBusiness(process.argv.slice(2), (line) => console.error(line), main);
  if (code !== 0) process.exitCode = code;
} finally {
  await closeCliPools();
}
