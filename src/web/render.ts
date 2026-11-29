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
export const MIXED_CURRENCIES_HE = 'המחירים במטבעות שונים — לא מוינו';

const clean = (s: string): string => toOneLine(stripBidiControls(s));

/** Shot ids of the first `n` items that have one. */
export function topShots(f: VerifiedFindings, n: number): string[] {
  return f.items.flatMap((i) => (i.shotId !== null ? [i.shotId] : [])).slice(0, n);
}

export function renderResearchWhatsApp(f: VerifiedFindings, question: string, link: string): string {
  const head = [`תוצאות החיפוש: ${clean(question)}`];
  if (!f.sortedByPrice) head.push(MIXED_CURRENCIES_HE);
  const itemLines = f.items.map((i, k) => {
    const price = i.price ? i.price.text : PRICE_UNVERIFIED_HE;
    const first = i.details[0];
    return `${k + 1}. ${i.site} — ${price}${first !== undefined ? ` — ${first}` : ''}`;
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
  return text;
}
