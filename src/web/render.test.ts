import { describe, expect, it } from 'vitest';
import { renderResearchWhatsApp, topShots } from './render.js';
import type { VerifiedFindings, VerifiedItem } from './findings.js';

const vi = (o: Partial<VerifiedItem> = {}): VerifiedItem => ({
  site: 'שופ', url: 'https://x.example/', title: 't', price: { text: '₪100', currency: 'ILS', amount: 100 },
  priceUnverified: false, details: ['משלוח חינם'], shotId: null, ...o,
});
const f = (o: Partial<VerifiedFindings> = {}): VerifiedFindings => ({
  items: [vi()], blocked: [], sortedByPrice: true, truncated: false, ...o,
});

describe('renderResearchWhatsApp', () => {
  it('renders item lines, blocked sites and the link', () => {
    const t = renderResearchWhatsApp(f({ blocked: [{ site: 'אתר', reason: 'captcha' }] }), 'מנעול', 'https://d/x');
    expect(t).toContain('1. שופ — ₪100 — משלוח חינם');
    expect(t).toContain('לא נבדקו: אתר (ביקש אימות שאני לא רובוט)');
    expect(t).toContain('https://d/x');
  });
  it('says unverified price and mixed currencies', () => {
    const t = renderResearchWhatsApp(f({ items: [vi({ price: null, priceUnverified: true })], sortedByPrice: false }), 'q', 'l');
    expect(t).toContain('המחיר לא אומת בדף');
    expect(t).toContain('המחירים במטבעות שונים — לא מוינו');
  });
  it('render cuts whole lines and says ועוד', () => {
    const items = Array.from({ length: 200 }, (_, i) => vi({ site: 'אתר' + i, details: ['ת'.repeat(100)] }));
    const t = renderResearchWhatsApp(f({ items }), 'q', 'https://d/x');
    expect(t.length).toBeLessThanOrEqual(4000);
    expect(t).toMatch(/… ועוד \d+/);
    expect(t).toContain('https://d/x');
    const lines = t.split('\n').filter((l) => /^\d+\. /.test(l));
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(line.endsWith('ת'.repeat(100))).toBe(true);
  });
  it('bidi controls are stripped from site names', () => {
    const t = renderResearchWhatsApp(f({ blocked: [{ site: 'א‮ב', reason: 'error' }] }), 'q', 'l');
    expect(t).not.toMatch(/‮/);
  });
});

describe('topShots', () => {
  it('takes the first three shot ids', () => {
    const items = ['a', null, 'b', 'c', 'd'].map((s) => vi({ shotId: s }));
    expect(topShots(f({ items }), 3)).toEqual(['a', 'b', 'c']);
  });
});
