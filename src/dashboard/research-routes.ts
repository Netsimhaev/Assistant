/**
 * The `/research` screen (spec §6.6): what the assistant looked up on the
 * open web, and the screenshots it kept.
 *
 *   GET /research                 runs newest first (at most 100), each with
 *                                 its question, state, items, links,
 *                                 screenshots and what was blocked
 *   GET /research/shot/:shotId    one screenshot, image/png
 *
 * Behind the owner session and second factor like every page (the server's
 * route guard). Everything shown came from a web page someone else wrote, so:
 * every string goes through `escLabel` (HTML-escaped, bidi controls removed —
 * the findings parser already folded them to one line); a link is an `href`
 * only when it parses as `http:`/`https:`, and then opens in a new tab with
 * `rel="noopener noreferrer"`; and the page carries a CSP with no script at
 * all, so nothing a site wrote can run here.
 *
 * The shot route reads the row under RLS and the explicit business filter,
 * resolves its path only through `webShotFile` (under `web/<businessId>/`),
 * and re-hashes the bytes from disk against the stored `sha256` — a file
 * changed since it was taken is not served. Every refusal is the same 404.
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { loadActiveCharter } from '../charter/store.js';
import { config } from '../config.js';
import type { BusinessDb } from '../db/pool.js';
import { webShotFile } from '../tenancy/paths.js';
import { BLOCKED_REASON_HE, PRICE_UNVERIFIED_HE } from '../web/render.js';
import type { BlockedReason } from '../web/findings.js';
import type { ResearchState } from '../web/store.js';
import { escapeHtml as esc, escLabel, page, renderNotFound } from './views.js';

export const RESEARCH_PATH = '/research';
export const RESEARCH_SHOT_PATH = /^\/research\/shot\/([^/]+)$/;
export const RESEARCH_LIST_LIMIT = 100;

const STATE_HE: Record<ResearchState, string> = {
  queued: 'ממתין להתחלה',
  running: 'בעבודה',
  awaiting_human: 'ממתין לך — האתר ביקש לוודא שאני לא רובוט',
  done: 'הסתיים',
  interrupted: 'נקטע',
  failed: 'נכשל',
};

const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
} as const;

const PAGE_CSP =
  "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";

interface RunRow {
  run_id: string;
  question: string;
  state: ResearchState;
  findings: unknown;
  reason: string | null;
  created_at: Date;
}

interface ShotRow {
  shot_id: string;
  run_id: string;
  url: string;
  title: string;
}

interface ShownItem {
  site: string;
  url: string;
  title: string;
  price: string | null;
  priceUnverified: boolean;
  details: string[];
  shotId: string | null;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/**
 * The stored findings, read defensively: the column is opaque JSON, so a
 * field of the wrong type is dropped rather than trusted.
 */
function readFindings(raw: unknown): { items: ShownItem[]; blocked: { site: string; reason: string }[] } {
  if (raw === null || typeof raw !== 'object') return { items: [], blocked: [] };
  const f = raw as { items?: unknown; blocked?: unknown };
  const items: ShownItem[] = [];
  for (const it of Array.isArray(f.items) ? f.items : []) {
    if (it === null || typeof it !== 'object') continue;
    const i = it as Record<string, unknown>;
    const price = i['price'];
    items.push({
      site: str(i['site']),
      url: str(i['url']),
      title: str(i['title']),
      price: price !== null && typeof price === 'object' ? str((price as { text?: unknown }).text) || null : null,
      priceUnverified: i['priceUnverified'] === true,
      details: Array.isArray(i['details']) ? i['details'].filter((d): d is string => typeof d === 'string') : [],
      shotId: typeof i['shotId'] === 'string' ? i['shotId'] : null,
    });
  }
  const blocked: { site: string; reason: string }[] = [];
  for (const b of Array.isArray(f.blocked) ? f.blocked : []) {
    if (b === null || typeof b !== 'object') continue;
    const r = b as Record<string, unknown>;
    const reason = str(r['reason']);
    blocked.push({
      site: str(r['site']),
      reason: Object.hasOwn(BLOCKED_REASON_HE, reason) ? BLOCKED_REASON_HE[reason as BlockedReason] : '',
    });
  }
  return { items, blocked };
}

/** An `http:`/`https:` URL, else `null` — a `javascript:` or malformed link is never an href. */
function safeHref(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : null;
  } catch {
    return null;
  }
}

function link(url: string, text: string): string {
  const href = safeHref(url);
  return href === null ? escLabel(text) : `<a href="${escLabel(href)}" rel="noopener noreferrer" target="_blank">${escLabel(text)}</a>`;
}

function shotImage(shot: ShotRow): string {
  return `<figure><img src="/research/shot/${esc(encodeURIComponent(shot.shot_id))}" alt="${escLabel(shot.title)}" style="max-width:100%;border:1px solid #8884">
<figcaption class="muted">${escLabel(shot.title)} — ${link(shot.url, shot.url)}</figcaption></figure>`;
}

function renderRun(run: RunRow, shots: ShotRow[], timeZone: string): string {
  const { items, blocked } = readFindings(run.findings);
  const when = run.created_at.toLocaleString('he-IL', { timeZone });
  const itemList =
    items.length === 0
      ? '<p class="muted">לא נמצאו פריטים.</p>'
      : `<ol>${items
          .map((i) => {
            const price = i.price !== null && !i.priceUnverified ? escLabel(i.price) : escLabel(PRICE_UNVERIFIED_HE);
            const details = i.details.length === 0 ? '' : `<ul>${i.details.map((d) => `<li>${escLabel(d)}</li>`).join('')}</ul>`;
            return `<li><strong>${escLabel(i.site)}</strong> — ${link(i.url, i.title || i.url)} — ${price}${details}</li>`;
          })
          .join('')}</ol>`;
  const blockedList =
    blocked.length === 0
      ? ''
      : `<p>לא נבדקו:</p><ul>${blocked
          .map((b) => `<li>${escLabel(b.site)}${b.reason === '' ? '' : ` (${escLabel(b.reason)})`}</li>`)
          .join('')}</ul>`;
  const live =
    run.state === 'awaiting_human'
      ? `<p><a href="/research/${esc(encodeURIComponent(run.run_id))}/live">לצפייה החיה</a></p>`
      : '';
  const reason = run.reason === null || run.reason === '' ? '' : `<p class="muted">${escLabel(run.reason)}</p>`;
  const shotList = shots.length === 0 ? '' : `<h3>צילומי מסך</h3>${shots.map(shotImage).join('')}`;
  return `<div class="card">
<h2>${escLabel(run.question)}</h2>
<p class="muted">${esc(when)} · ${esc(STATE_HE[run.state] ?? run.state)}</p>
${reason}${live}${itemList}${blockedList}${shotList}
</div>`;
}

/** The charter's own zone; `UTC` only when no readable charter exists (a stated stand-in). */
async function charterTimeZone(db: BusinessDb): Promise<string> {
  try {
    const active = await loadActiveCharter(db);
    return active?.charter.identity.timezone ?? 'UTC';
  } catch {
    return 'UTC';
  }
}

export async function handleResearchList(res: ServerResponse, db: BusinessDb): Promise<void> {
  const { rows: runs } = await db.query<RunRow>(
    `SELECT run_id, question, state, findings, reason, created_at FROM web_research_runs
      WHERE business_id = $1
      ORDER BY created_at DESC, run_id DESC
      LIMIT $2`,
    [db.businessId, RESEARCH_LIST_LIMIT],
  );
  const { rows: shots } =
    runs.length === 0
      ? { rows: [] as ShotRow[] }
      : await db.query<ShotRow>(
          `SELECT shot_id, run_id, url, title FROM web_screenshots
            WHERE business_id = $1 AND run_id = ANY ($2::text[])
            ORDER BY created_at, shot_id`,
          [db.businessId, runs.map((r) => r.run_id)],
        );
  const byRun = new Map<string, ShotRow[]>();
  for (const s of shots) byRun.set(s.run_id, [...(byRun.get(s.run_id) ?? []), s]);
  const timeZone = await charterTimeZone(db);
  const body = `<h1>חיפושים באינטרנט</h1>
<p class="muted">כל מה שמוצג כאן נלקח מאתרים — לא אומת מעבר למה שכתוב בדף. הקישורים נפתחים בחלון חדש.</p>
${runs.length === 0 ? '<p class="muted">עוד לא היו חיפושים.</p>' : runs.map((r) => renderRun(r, byRun.get(r.run_id) ?? [], timeZone)).join('\n')}
<p><a href="/">לכרטיסי האישור</a></p>`;
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    ...SECURITY_HEADERS,
    'Content-Security-Policy': PAGE_CSP,
  });
  res.end(page('חיפושים באינטרנט', body));
}

function notFound(res: ServerResponse): void {
  res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8', ...SECURITY_HEADERS });
  res.end(renderNotFound());
}

export async function handleResearchShot(
  res: ServerResponse,
  db: BusinessDb,
  shotId: string,
  documentRoot: string = config.documentRoot,
): Promise<void> {
  const { rows } = await db.query<{ stored_path: string; sha256: string }>(
    'SELECT stored_path, sha256 FROM web_screenshots WHERE business_id = $1 AND shot_id = $2',
    [db.businessId, shotId],
  );
  const row = rows[0];
  if (row === undefined) return notFound(res);
  const file = webShotFile(documentRoot, db.businessId, row.stored_path);
  if (file === null) return notFound(res);
  let bytes: Buffer;
  try {
    bytes = await readFile(file);
  } catch {
    return notFound(res);
  }
  if (createHash('sha256').update(bytes).digest('hex') !== row.sha256) return notFound(res);
  res.writeHead(200, { 'Content-Type': 'image/png', ...SECURITY_HEADERS, 'Content-Length': String(bytes.length) });
  res.end(bytes);
}
