/**
 * The dashboard pages for signing and revoking the isolated browser:
 * `GET /connections/web` (status + sign page), `POST …/sign` and `POST …/revert`.
 *
 * Same ceremony as `whatsapp-contacts-connect.ts`: the amendment is REBUILT here
 * from the then-active charter, the form's `base` is only a handle compared
 * under `FOR UPDATE` in `installSigned`, and the live `connection_bindings` row
 * (system `web`) is written in the SAME transaction — there is no OAuth. Revert
 * only reduces authority, so it is allowed at any time and sets the binding to
 * `disconnected`. `webSigned` (src/web/signature.ts) reads exactly these two
 * halves.
 */
import type { ServerResponse } from 'node:http';
import {
  WEB_SUBPROCESSOR,
  WEB_SYSTEM,
  buildWebAmendment,
  buildWebRevert,
  declaresWeb,
  webSubprocessorAdded,
} from '../charter/amend-web.js';
import { probeActiveCharter } from '../charter/store.js';
import type { BusinessCharter } from '../domain/charter.js';
import { transaction, type BusinessDb } from '../db/pool.js';
import { loadBindings, upsertBinding } from '../orchestrator/bindings.js';
import { verifyCsrfToken } from './csrf.js';
import { STALE_MESSAGE, errorPage, installSigned, page, seeOther, sendHtml, type MailboxSession } from './mailbox-connect.js';
import { escapeHtml as esc } from './views.js';

export type WebSession = MailboxSession;

/** What signing authorises, verbatim. */
export const WEB_AUTHORISATION_TEXT =
  'העוזרת תחפש ותקרא אתרים בשבילך, תצלם מסך ותשלח לך. היא לא נכנסת לחשבונות, לא ממלאת טפסים ולא משלמת. השאילתות עוברות דרך Brave Search.';

const CHARTER_UNREADABLE = 'לא ניתן לקרוא את התקנון הפעיל של העסק — יש לפנות למי שמחזיק את ההתקנה. לא בוצעה כל פעולה.';
const CHARTER_MISSING = 'לא הותקן עדיין תקנון פעיל לעסק הזה, ולכן אין לאן להוסיף את הדפדפן.';
const CSRF_REFUSAL = 'הטופס פג תוקף. רענן/י ונסה/י שוב. לא בוצעה כל פעולה.';
const ALREADY = 'התקנון כבר מגדיר חיבור גלישה באינטרנט. לא בוצעה כל פעולה.';
const TITLE = 'גלישה באינטרנט';

class Refusal extends Error {
  constructor(
    readonly status: number,
    readonly html: string,
  ) {
    super('refusal');
  }
}

type CharterRead = { ok: true; charter: BusinessCharter } | { ok: false; message: string };

async function readCharter(db: BusinessDb): Promise<CharterRead> {
  const probe = await probeActiveCharter(db);
  if (!probe.ok) {
    console.error('web connect: could not read the active charter:', probe.reason);
    return { ok: false, message: CHARTER_UNREADABLE };
  }
  if (probe.active === null) return { ok: false, message: CHARTER_MISSING };
  return { ok: true, charter: probe.active.charter };
}

export async function handleWebStatus(res: ServerResponse, db: BusinessDb, csrf: string): Promise<void> {
  const read = await readCharter(db);
  if (!read.ok) return sendHtml(res, 200, errorPage(TITLE, read.message));
  const charter = read.charter;

  if (!declaresWeb(charter)) {
    const subprocessor = webSubprocessorAdded(charter)
      ? `<li>ספק החיפוש (<code>${esc(WEB_SUBPROCESSOR)}</code>) יתווסף לרשימת הגורמים שמותר להם לעבד את המידע של העסק — השאילתות עוברות דרכו.</li>`
      : `<li>ספק החיפוש (<code>${esc(WEB_SUBPROCESSOR)}</code>) כבר מותר בתקנון לעבד את המידע של העסק.</li>`;
    return sendHtml(
      res,
      200,
      page(
        TITLE,
        `<h1>${esc(TITLE)}</h1>
<p>מצב: <b>לא מחובר</b>.</p>
<div class="card">
<h2>מה החתימה מתירה</h2>
<p>${esc(WEB_AUTHORISATION_TEXT)}</p>
</div>
<div class="card">
<h2>מה משתנה בתקנון</h2>
<ul>
<li>נוסף חיבור חדש: „${esc(TITLE)}”, בערוץ הדפדפן — פתיחת דפים, צילום מבנה הדף וצילום מסך.</li>
${subprocessor}
</ul>
<p>שאר התקנון נשאר בדיוק כפי שנחתם.</p>
</div>
<form method="post" action="/connections/web/sign">
  <input type="hidden" name="csrf" value="${esc(csrf)}">
  <input type="hidden" name="base" value="${esc(charter.charterVersion)}">
  <button type="submit">חתימה על התוספת לתקנון</button>
</form>`,
      ),
    );
  }

  const live = (await loadBindings(db)).find((b) => b.system === WEB_SYSTEM)?.status === 'live';
  sendHtml(
    res,
    200,
    page(
      TITLE,
      `<h1>${esc(TITLE)}</h1>
<p>מצב: <b>${live ? 'פעיל' : 'נחתם בתקנון — החיבור אינו פעיל'}</b>.</p>
<div class="card"><p>${esc(WEB_AUTHORISATION_TEXT)}</p></div>
<div class="card">
<h2>בטל את החיבור</h2>
<p>ביטול מסיר את החיבור מהתקנון. גם הביטול נחתם בשמך.</p>
<form method="post" action="/connections/web/revert">
  <input type="hidden" name="csrf" value="${esc(csrf)}">
  <input type="hidden" name="base" value="${esc(charter.charterVersion)}">
  <button type="submit">בטל את החיבור</button>
</form>
</div>`,
    ),
  );
}

export async function handleWebSignPost(
  res: ServerResponse,
  db: BusinessDb,
  session: WebSession,
  form: URLSearchParams,
): Promise<void> {
  if (!verifyCsrfToken(session.sessionId, form.get('csrf'))) {
    return sendHtml(res, 403, errorPage('הבקשה נדחתה', CSRF_REFUSAL));
  }
  const read = await readCharter(db);
  if (!read.ok) return sendHtml(res, 409, errorPage('לא ניתן לחתום', read.message));
  const active = read.charter;
  if (declaresWeb(active)) return sendHtml(res, 409, errorPage('כבר נחתם', ALREADY));
  const base = form.get('base');
  if (base !== active.charterVersion) return sendHtml(res, 409, errorPage('התקנון השתנה', STALE_MESSAGE));

  try {
    await transaction(db, async (tx) => {
      const unsigned = buildWebAmendment(active, new Date());
      const outcome = await installSigned(
        tx,
        session.username,
        base,
        unsigned,
        `charter amendment signed in the dashboard by ${session.username}: added the "${WEB_SYSTEM}" ` +
          `connection, superseding ${active.charterVersion}`,
      );
      if (outcome === 'stale') throw new Refusal(409, errorPage('התקנון השתנה', STALE_MESSAGE));
      await upsertBinding(
        tx,
        { system: WEB_SYSTEM, status: 'live', endpoint: null, credentialRef: null, provider: null, lastOkAt: null, lastError: null },
        { charterVersion: unsigned.charterVersion, by: session.username },
      );
    });
  } catch (error) {
    if (error instanceof Refusal) return sendHtml(res, error.status, error.html);
    throw error;
  }
  seeOther(res, '/connections/web');
}

export async function handleWebRevertPost(
  res: ServerResponse,
  db: BusinessDb,
  session: WebSession,
  form: URLSearchParams,
): Promise<void> {
  if (!verifyCsrfToken(session.sessionId, form.get('csrf'))) {
    return sendHtml(res, 403, errorPage('הבקשה נדחתה', CSRF_REFUSAL));
  }
  const read = await readCharter(db);
  if (!read.ok) return sendHtml(res, 409, errorPage('לא ניתן לבטל', read.message));
  const active = read.charter;
  if (!declaresWeb(active)) {
    return sendHtml(res, 409, errorPage('אין מה לבטל', 'התקנון הפעיל אינו מגדיר חיבור גלישה באינטרנט. לא בוצעה כל פעולה.'));
  }
  const base = form.get('base');
  if (base !== active.charterVersion) return sendHtml(res, 409, errorPage('התקנון השתנה', STALE_MESSAGE));

  try {
    await transaction(db, async (tx) => {
      const unsigned = buildWebRevert(active, new Date());
      const outcome = await installSigned(
        tx,
        session.username,
        base,
        unsigned,
        `charter amendment signed in the dashboard by ${session.username}: removed the "${WEB_SYSTEM}" ` +
          `connection; superseding ${active.charterVersion}`,
      );
      if (outcome === 'stale') throw new Refusal(409, errorPage('התקנון השתנה', STALE_MESSAGE));
      await upsertBinding(
        tx,
        { system: WEB_SYSTEM, status: 'disconnected', endpoint: null, credentialRef: null, provider: null, lastOkAt: null, lastError: null },
        { charterVersion: unsigned.charterVersion, by: session.username },
      );
    });
  } catch (error) {
    if (error instanceof Refusal) return sendHtml(res, error.status, error.html);
    throw error;
  }
  seeOther(res, '/connections/web');
}
