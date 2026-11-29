import { z } from 'zod';
import { extractJsonObjects } from '../util/json-extract.js';
import { stripBidiControls, toOneLine } from '../util/bidi.js';
import { digitRuns, normalise } from '../whatsapp/exit-checks.js';
import { pageKey } from './page-snapshot.js';

export const MAX_ITEMS = 20;
export const MAX_DETAILS = 10;
export const MAX_BLOCKED = 20;

export const Currency = z.enum(['ILS', 'USD', 'EUR', 'GBP', 'CNY', 'other']);
export type Currency = z.infer<typeof Currency>;
export const BlockedReason = z.enum(['captcha', 'blocked', 'needs_form', 'timeout', 'error']);
export type BlockedReason = z.infer<typeof BlockedReason>;

export const ResearchFindings = z
  .object({
    items: z
      .array(
        z
          .object({
            site: z.string(),
            url: z.string(),
            title: z.string(),
            price: z.object({ text: z.string(), currency: Currency }).strict().nullable(),
            details: z.array(z.string()).max(MAX_DETAILS),
            screenshotRef: z.string().nullable(),
          })
          .strict(),
      )
      .max(MAX_ITEMS),
    blocked: z.array(z.object({ site: z.string(), reason: BlockedReason }).strict()).max(MAX_BLOCKED),
  })
  .strict();
export type ResearchFindings = z.infer<typeof ResearchFindings>;

export interface VerifiedItem {
  site: string;
  url: string;
  title: string;
  price: { text: string; currency: Currency; amount: number } | null;
  priceUnverified: boolean;
  details: string[];
  shotId: string | null;
}
export interface VerifiedFindings {
  items: VerifiedItem[];
  blocked: { site: string; reason: BlockedReason }[];
  sortedByPrice: boolean;
  truncated: boolean;
}

const clean = (s: string): string => toOneLine(stripBidiControls(s));

/**
 * Numeric value of a price string. Thousands separators are removed with the
 * exit-checks rule (a comma before exactly three digits); a trailing ",d" or
 * ",dd" is a European decimal comma (dots before it are thousands). Otherwise
 * a "." decimal point is kept. NaN when there are no digits.
 */
export function priceAmount(text: string): number {
  let t = normalise(text).replace(/[^\d.,]/g, '');
  if (/,\d{1,2}$/.test(t)) t = t.replace(/\./g, '').replace(',', '.');
  else t = t.replace(/,/g, '');
  const m = /\d+(?:\.\d+)?/.exec(t);
  return m ? Number(m[0]) : NaN;
}

/** Every digit run of `text` appears in the page (and there is at least one). */
const grounded = (text: string, page: Set<string>): boolean => {
  const runs = digitRuns(normalise(text));
  return runs.length > 0 && runs.every((r) => page.has(r));
};

export function verifyFindings(
  raw: string,
  ctx: { visited: ReadonlyMap<string, string>; shots: ReadonlySet<string> },
): VerifiedFindings | { error: 'unparseable' } {
  let parsed: ResearchFindings | undefined;
  let truncated = false;
  for (const obj of extractJsonObjects(raw).reverse()) {
    let candidate = obj;
    let cut = false;
    if (candidate !== null && typeof candidate === 'object' && Array.isArray((candidate as { items?: unknown }).items)) {
      const c = candidate as { items: unknown[] };
      if (c.items.length > MAX_ITEMS) {
        candidate = { ...c, items: c.items.slice(0, MAX_ITEMS) };
        cut = true;
      }
    }
    // The same cut for `blocked`: a long list is shortened and flagged, never an unreadable answer.
    if (candidate !== null && typeof candidate === 'object' && Array.isArray((candidate as { blocked?: unknown }).blocked)) {
      const c = candidate as { blocked: unknown[] };
      if (c.blocked.length > MAX_BLOCKED) {
        candidate = { ...c, blocked: c.blocked.slice(0, MAX_BLOCKED) };
        cut = true;
      }
    }
    const r = ResearchFindings.safeParse(candidate);
    if (r.success) {
      parsed = r.data;
      truncated = cut;
      break;
    }
  }
  if (!parsed) return { error: 'unparseable' };

  const items: VerifiedItem[] = [];
  for (const it of parsed.items) {
    const text = ctx.visited.get(pageKey(it.url));
    if (text === undefined) continue;
    const page = new Set(digitRuns(normalise(text)));
    let price: VerifiedItem['price'] = null;
    let priceUnverified = false;
    if (it.price) {
      const amount = priceAmount(it.price.text);
      if (grounded(it.price.text, page) && Number.isFinite(amount)) {
        price = { text: clean(it.price.text), currency: it.price.currency, amount };
      } else priceUnverified = true;
    }
    const details = it.details
      .filter((d) => digitRuns(normalise(d)).every((r) => page.has(r)))
      .map(clean)
      .filter((d) => d !== '');
    items.push({
      site: clean(it.site),
      url: it.url,
      title: clean(it.title),
      price,
      priceUnverified,
      details,
      shotId: it.screenshotRef !== null && ctx.shots.has(it.screenshotRef) ? it.screenshotRef : null,
    });
  }

  const currencies = new Set(items.flatMap((i) => (i.price ? [i.price.currency] : [])));
  const sortedByPrice = currencies.size <= 1;
  if (sortedByPrice) {
    const rank = (i: VerifiedItem): number => (i.price ? i.price.amount : Infinity);
    items.sort((a, b) => (rank(a) === rank(b) ? 0 : rank(a) < rank(b) ? -1 : 1));
  }
  return {
    items,
    blocked: parsed.blocked.map((b) => ({ site: clean(b.site), reason: b.reason })),
    sortedByPrice,
    truncated,
  };
}
