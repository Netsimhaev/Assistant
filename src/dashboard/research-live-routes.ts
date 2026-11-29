/**
 * The CAPTCHA live view — the dashboard half (spec §6.7, Ruling B6).
 *
 *   GET  /research/:runId/live         the page: the frame, refreshed every second
 *   GET  /research/:runId/live/frame   the latest frame (image/jpeg, no-store)
 *   POST /research/:runId/live/click   x, y — integers inside the stored frame
 *   POST /research/:runId/live/scroll  dy — integer, −2000..2000
 *   POST /research/:runId/live/done    "סיימתי"
 *   POST /research/:runId/live/skip    "דלגי על האתר"
 *
 * Behind the owner session and second factor like every page (the server's
 * route guard). Every POST verifies CSRF before anything else. Then every
 * route — GET or POST — asks ONE question first (`liveRunIsOpen`): the run is
 * this business's (RLS and the explicit filter), `awaiting_human`, and still
 * inside `human_until`. Anything else is 404 with the same body, so another
 * business's owner cannot tell a run that exists from one that does not.
 *
 * The routes only WRITE rows; the scheduler process (`web/live.ts`) applies
 * them. There is no keyboard relay: the page sends clicks and scrolls only.
 */
import { randomBytes } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import type { BusinessDb } from '../db/pool.js';
import { insertLiveCommand, liveRunIsOpen, loadLiveFrame, LIVE_SCROLL_MAX, type LiveCommand } from '../web/live.js';
import { issueCsrfToken, verifyCsrfToken } from './csrf.js';
import { escapeHtml as esc, page, renderForbidden, renderNotFound } from './views.js';

export interface LiveSession {
  sessionId: string;
}

export type LiveAction = 'page' | 'frame' | 'click' | 'scroll' | 'done' | 'skip';

/** `/research/<runId>/live` and its sub-routes. */
export const RESEARCH_LIVE_PATH = /^\/research\/([^/]+)\/live(?:\/(frame|click|scroll|done|skip))?$/;

const SECURITY_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
} as const;

const BAD_VALUES = 'הערכים שנשלחו אינם תקינים.';

function send(res: ServerResponse, status: number, body: string, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', ...SECURITY_HEADERS, ...headers });
  res.end(body);
}

function notFound(res: ServerResponse): void {
  send(res, 404, renderNotFound());
}

/** A canonical non-negative/negative integer string, nothing else (no `1.5`, no `1e3`, no spaces). */
function intField(raw: string | null): number | null {
  if (raw === null || !/^-?(0|[1-9]\d{0,6})$/.test(raw)) return null;
  return Number(raw);
}

function renderLivePage(runId: string, csrf: string, nonce: string): string {
  const base = `/research/${encodeURIComponent(runId)}/live`;
  const body = `<h1>האתר מבקש לוודא שאני לא רובוט</h1>
<p>זה הדפדפן של העוזרת, בזמן אמת. לחץ על התמונה כדי ללחוץ באתר, וגלול בכפתורים. אין כאן הקלדה.</p>
<p id="status"></p>
<div><img id="live" src="${esc(base)}/frame" alt="הדפדפן של העוזרת" style="max-width:100%;border:1px solid #888;cursor:crosshair"></div>
<p>
  <button type="button" id="up">גלילה למעלה</button>
  <button type="button" id="down">גלילה למטה</button>
</p>
<form method="post" action="${esc(base)}/done" style="display:inline">
  <input type="hidden" name="csrf" value="${esc(csrf)}">
  <button type="submit">סיימתי</button>
</form>
<form method="post" action="${esc(base)}/skip" style="display:inline">
  <input type="hidden" name="csrf" value="${esc(csrf)}">
  <button type="submit">דלגי על האתר</button>
</form>
<script nonce="${esc(nonce)}">
(function () {
  var base = ${JSON.stringify(base)};
  var csrf = ${JSON.stringify(csrf)};
  var img = document.getElementById('live');
  var status = document.getElementById('status');
  function post(action, fields) {
    var body = new URLSearchParams(fields);
    body.set('csrf', csrf);
    return fetch(base + '/' + action, { method: 'POST', body: body, credentials: 'same-origin' }).then(function (r) {
      if (r.status === 404) status.textContent = 'הצפייה הסתיימה.';
    });
  }
  setInterval(function () { img.src = base + '/frame?t=' + Date.now(); }, 1000);
  img.addEventListener('error', function () { status.textContent = 'ממתין לתמונה…'; });
  img.addEventListener('load', function () { status.textContent = ''; });
  img.addEventListener('click', function (e) {
    var rect = img.getBoundingClientRect();
    if (!img.naturalWidth || !rect.width) return;
    var x = Math.floor((e.clientX - rect.left) * img.naturalWidth / rect.width);
    var y = Math.floor((e.clientY - rect.top) * img.naturalHeight / rect.height);
    post('click', { x: String(x), y: String(y) });
  });
  document.getElementById('up').addEventListener('click', function () { post('scroll', { dy: '-400' }); });
  document.getElementById('down').addEventListener('click', function () { post('scroll', { dy: '400' }); });
})();
</script>`;
  return page('צפייה חיה', body);
}

/**
 * One handler for every live route. `form` is the parsed body for a POST,
 * `null` for a GET.
 */
export async function handleResearchLive(
  res: ServerResponse,
  db: BusinessDb,
  session: LiveSession,
  runId: string,
  action: LiveAction,
  form: URLSearchParams | null,
): Promise<void> {
  if (form !== null && !verifyCsrfToken(session.sessionId, form.get('csrf'))) {
    return send(res, 403, renderForbidden());
  }
  if (!(await liveRunIsOpen(db, runId))) return notFound(res);

  if (action === 'page') {
    const nonce = randomBytes(16).toString('base64');
    return send(res, 200, renderLivePage(runId, issueCsrfToken(session.sessionId), nonce), {
      'Content-Security-Policy':
        `default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; ` +
        `connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
    });
  }

  if (action === 'frame') {
    const frame = await loadLiveFrame(db, runId);
    if (frame === null) return notFound(res);
    res.writeHead(200, { 'Content-Type': 'image/jpeg', ...SECURITY_HEADERS, 'Content-Length': String(frame.jpeg.length) });
    res.end(frame.jpeg);
    return;
  }

  let command: LiveCommand;
  if (action === 'click') {
    const frame = await loadLiveFrame(db, runId);
    if (frame === null) return notFound(res);
    const x = intField(form?.get('x') ?? null);
    const y = intField(form?.get('y') ?? null);
    if (x === null || y === null || x < 0 || y < 0 || x >= frame.width || y >= frame.height) {
      return send(res, 400, page('שגיאה', `<p>${esc(BAD_VALUES)}</p>`));
    }
    command = { kind: 'click', x, y };
  } else if (action === 'scroll') {
    const dy = intField(form?.get('dy') ?? null);
    if (dy === null || dy < -LIVE_SCROLL_MAX || dy > LIVE_SCROLL_MAX) {
      return send(res, 400, page('שגיאה', `<p>${esc(BAD_VALUES)}</p>`));
    }
    command = { kind: 'scroll', dy };
  } else {
    command = { kind: action };
  }
  // The insert itself is conditional on the run still being open: a wait that
  // ended between the check above and here inserts nothing and is a 404.
  if (!(await insertLiveCommand(db, runId, command))) return notFound(res);
  if (command.kind === 'done' || command.kind === 'skip') {
    // A real form submit: back to the pending list; the run goes on by itself.
    res.writeHead(303, { Location: '/', ...SECURITY_HEADERS });
    res.end();
    return;
  }
  res.writeHead(204, SECURITY_HEADERS);
  res.end();
}
