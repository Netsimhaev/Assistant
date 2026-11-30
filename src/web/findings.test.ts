import { describe, expect, it } from 'vitest';
import { verifyFindings, type VerifiedFindings } from './findings.js';

const U = 'https://shop.example/a';
const mk = (items: unknown[], blocked: unknown[] = []): string => JSON.stringify({ items, blocked });
const item = (o: Record<string, unknown> = {}) => ({
  site: 'שופ', url: U, title: 'מנעול', price: { text: '1,890', currency: 'ILS' }, details: [], screenshotRef: null, ...o,
});
const ctx = (text = '₪1890 מנעול', shots: string[] = []) => ({
  visited: new Map([[U, text]]), shots: new Set(shots),
});
const ok = (r: ReturnType<typeof verifyFindings>): VerifiedFindings => {
  if ('error' in r) throw new Error('unparseable');
  return r;
};

describe('verifyFindings', () => {
  it('drops an item whose url was never visited', () => {
    expect(ok(verifyFindings(mk([item({ url: 'https://other.example/x' })]), ctx())).items).toHaveLength(0);
  });
  it('keeps an item whose url differs only by fragment', () => {
    expect(ok(verifyFindings(mk([item({ url: U + '#top' })]), ctx())).items).toHaveLength(1);
  });
  it('price not on the page becomes unverified', () => {
    const r = ok(verifyFindings(mk([item({ price: { text: '999', currency: 'ILS' } })]), ctx()));
    expect(r.items[0]?.price).toBeNull();
    expect(r.items[0]?.priceUnverified).toBe(true);
  });
  it('price 1,890 matches page text "₪1890" and "1890 ₪"', () => {
    for (const t of ['₪1890', '1890 ₪']) {
      const r = ok(verifyFindings(mk([item()]), ctx(t)));
      expect(r.items[0]?.price?.amount).toBe(1890);
      expect(r.items[0]?.priceUnverified).toBe(false);
    }
  });
  it('detail with an ungrounded number is dropped', () => {
    const r = ok(verifyFindings(mk([item({ details: ['אחריות 24 חודשים', 'משלוח חינם'] })]), ctx('₪1890 אחריות 12 חודשים')));
    expect(r.items[0]?.details).toEqual(['משלוח חינם']);
  });
  it('shotId only when the shot exists', () => {
    expect(ok(verifyFindings(mk([item({ screenshotRef: 's1' })]), ctx(undefined, ['s1']))).items[0]?.shotId).toBe('s1');
    expect(ok(verifyFindings(mk([item({ screenshotRef: 's9' })]), ctx(undefined, ['s1']))).items[0]?.shotId).toBeNull();
  });
  it('sorts by amount within one currency', () => {
    const c = { visited: new Map([[U, '1890'], ['https://b.example/', '1200']]), shots: new Set<string>() };
    const r = ok(verifyFindings(mk([item(), item({ url: 'https://b.example/', price: { text: '1200', currency: 'ILS' } })]), c));
    expect(r.items.map((i) => i.price?.amount)).toEqual([1200, 1890]);
    expect(r.sortedByPrice).toBe(true);
  });
  it('mixed currencies are not sorted', () => {
    const c = { visited: new Map([[U, '1890'], ['https://b.example/', '300']]), shots: new Set<string>() };
    const r = ok(verifyFindings(mk([item(), item({ url: 'https://b.example/', price: { text: '300', currency: 'USD' } })]), c));
    expect(r.items.map((i) => i.price?.amount)).toEqual([1890, 300]);
    expect(r.sortedByPrice).toBe(false);
  });
  it('unparseable JSON returns error', () => {
    expect(verifyFindings('לא json', ctx())).toEqual({ error: 'unparseable' });
    expect(verifyFindings('{"items":"x"}', ctx())).toEqual({ error: 'unparseable' });
  });
  it('bidi controls are stripped from site names', () => {
    const r = ok(verifyFindings(mk([item({ site: 'ש‮ופ\n' })]), ctx()));
    expect(r.items[0]?.site).toBe('שופ');
  });
  it('more than 20 items are cut and flagged', () => {
    const r = ok(verifyFindings(mk(Array.from({ length: 25 }, () => item())), ctx()));
    expect(r.items).toHaveLength(20);
    expect(r.truncated).toBe(true);
  });
  it('more than 20 blocked sites are cut and flagged, not an unparseable answer', () => {
    const blocked = Array.from({ length: 30 }, (_, i) => ({ site: `אתר${i}`, reason: 'captcha' }));
    const r = ok(verifyFindings(mk([item()], blocked), ctx()));
    expect(r.blocked).toHaveLength(20);
    expect(r.truncated).toBe(true);
    expect(r.items).toHaveLength(1);
  });
});
