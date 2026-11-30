import { stripBidiControls, toOneLine } from '../util/bidi.js';
import { WHATSAPP_MESSAGE_MAX_CHARS } from '../orchestrator/command-confirm.js';
import type { BlockedReason, VerifiedFindings } from './findings.js';

export const BLOCKED_REASON_HE: Record<BlockedReason, string> = {
  captcha: 'ביקש אימות שאני לא רובוט',
  blocked: 'חסם גישה',
  needs_form: 'דורש מילוי טופס',
  timeout: 'לא נטען בזמן',
  error: 'שגיאה בטעינה',
};

export const PRICE_UNVERIFIED_HE = 'המחיר לא אומת בדף';
/** The model returned no price at all — a different thing from a price the page did not bear out. */
export const NO_PRICE_HE = 'ללא מחיר';
export const MIXED_CURRENCIES_HE = 'המחירים במטבעות שונים — לא מוינו';

const clean = (s: string): string => toOneLine(stripBidiControls(s));

/**
 * How an item's site is named to the owner: the host of its (visited,
 * verified) URL first, the model's label after it in brackets. The label is
 * text a page could have planted — "Amazon" on evil.example — so it is never
 * shown alone when a host is known. A label equal to the host is not repeated.
 */
export function siteLabel(site: string, url: string): string {
  const label = clean(site);
  let host: string | null = null;
  try {
    host = new URL(url).hostname;
  } catch {
    host = null;
  }
  if (host === null || host === '') return label;
  const h = clean(host);
  return label === '' || label.toLowerCase() === h.toLowerCase() ? h : `${h} (${label})`;
}

/** The price cell: the verified text, "not verified" when the page did not bear it out, "no price" when none was given. */
export function priceLabel(price: string | null, priceUnverified: boolean): string {
  if (price !== null && !priceUnverified) return price;
  return priceUnverified ? PRICE_UNVERIFIED_HE : NO_PRICE_HE;
}

/** Shot ids of the first `n` items that have one. */
export function topShots(f: VerifiedFindings, n: number): string[] {
  return f.items.flatMap((i) => (i.shotId !== null ? [i.shotId] : [])).slice(0, n);
}

export function renderResearchWhatsApp(f: VerifiedFindings, question: string, link: string): string {
  const head = [`תוצאות החיפוש: ${clean(question)}`];
  if (!f.sortedByPrice) head.push(MIXED_CURRENCIES_HE);
  const itemLines = f.items.map((i, k) => {
    const price = priceLabel(i.price ? i.price.text : null, i.priceUnverified);
    const first = i.details[0];
    return `${k + 1}. ${siteLabel(i.site, i.url)} — ${price}${first !== undefined ? ` — ${first}` : ''}`;
  });
  const tail: string[] = [];
  if (f.blocked.length > 0) {
    tail.push(`לא נבדקו: ${f.blocked.map((b) => `${clean(b.site)} (${BLOCKED_REASON_HE[b.reason]})`).join(', ')}`);
  }
  tail.push(clean(link));
  const join = (items: string[]): string => [...head, ...items, ...tail].join('\n');
  let kept = itemLines.length;
  let text = join(itemLines);
  while (text.length > WHATSAPP_MESSAGE_MAX_CHARS && kept > 0) {
    kept -= 1;
    text = join([...itemLines.slice(0, kept), `… ועוד ${itemLines.length - kept}`]);
  }
  // A final hard clamp: a long question or blocked line can still overflow
  // with no item left to drop. Cut on a line boundary, keeping the link last.
  if (text.length > WHATSAPP_MESSAGE_MAX_CHARS) {
    const tailLink = clean(link);
    const room = WHATSAPP_MESSAGE_MAX_CHARS - tailLink.length - 3;
    const body = text.slice(0, Math.max(0, room));
    const cut = body.lastIndexOf('\n');
    text = `${cut > 0 ? body.slice(0, cut) : body}\n…\n${tailLink}`.slice(0, WHATSAPP_MESSAGE_MAX_CHARS);
  }
  return text;
}
