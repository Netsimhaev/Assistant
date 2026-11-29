/**
 * The `/research` screen (spec §6.6) and its screenshot route. Real HTTP
 * server and Postgres, behind the owner session and second factor.
 */
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installCharter } from '../charter/store.js';
import { config } from '../config.js';
import { closePool, withBusiness } from '../db/pool.js';
import { resetDatabase, testDb } from '../test/db.js';
import { buildCharter } from '../test/fixtures.js';
import { createTestOwner, loginWithSecondFactor, TEST_MASTER_KEY } from '../test/owner.js';
import { webShotDir } from '../tenancy/paths.js';
import { createRun, insertScreenshot, saveFindings } from '../web/store.js';
import { RESEARCH_LIST_LIMIT } from './research-routes.js';
import { createServer } from './server.js';

const BUSINESS = 'test-business';
const OTHER = 'other-business';
const PASSWORD = 'correct horse battery staple';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

let server: Server | null = null;

async function finishedRun(businessId: string, question: string, findings: Record<string, unknown>): Promise<string> {
  return withBusiness(businessId, async (db) => {
    const run = await createRun(db, { jobId: 'J-1', question, constraints: null, maxSites: 3, sendScreenshotTo: null });
    await saveFindings(db, run.runId, findings, 'done', null);
    return run.runId;
  });
}

async function storeShot(businessId: string, runId: string, bytes = PNG): Promise<string> {
  const shotId = `SHOT${Math.random().toString(36).slice(2, 10)}`;
  const dir = join(webShotDir(businessId), runId);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${shotId}.png`), bytes);
  await withBusiness(businessId, (db) =>
    insertScreenshot(db, {
      shotId,
      runId,
      url: 'https://shop.example/a',
      title: 'דף המוצר',
      storedPath: join('web', businessId, runId, `${shotId}.png`),
      sha256: createHash('sha256').update(bytes).digest('hex'),
    }),
  );
  return shotId;
}

function item(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    site: 'חנות א',
    url: 'https://shop.example/a',
    title: 'מקרר לבן',
    price: { text: '2,990 ₪', currency: 'ILS', amount: 2990 },
    priceUnverified: false,
    details: ['נפח 400 ליטר'],
    shotId: null,
    ...overrides,
  };
}

beforeEach(async () => {
  await resetDatabase();
  for (const b of [BUSINESS, OTHER]) {
    await createTestOwner(b, { username: 'owner', password: PASSWORD });
    await withBusiness(b, (db) => installCharter(db, buildCharter({ version: `charter-${b}` })));
  }
});
afterEach(async () => {
  if (server) {
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    server = null;
  }
  await rm(webShotDir(BUSINESS), { recursive: true, force: true });
  await rm(webShotDir(OTHER), { recursive: true, force: true });
  await rm(join(config.documentRoot, BUSINESS, 'stray.png'), { force: true });
});
afterAll(async () => {
  await closePool();
});

async function start(): Promise<string> {
  server = createServer({ masterKey: TEST_MASTER_KEY, port: 0 });
  await once(server, 'listening');
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const login = (base: string, businessId = BUSINESS) => loginWithSecondFactor(base, businessId, { password: PASSWORD });
const get = (base: string, cookie: string, path: string) => fetch(`${base}${path}`, { headers: { cookie }, redirect: 'manual' });

describe('/research', () => {
  it('research list shows only this business', async () => {
    await finishedRun(BUSINESS, 'מחיר מקרר אצלי', { items: [item()], blocked: [], sortedByPrice: true, truncated: false });
    await finishedRun(OTHER, 'שאלה של עסק אחר', { items: [item({ site: 'חנות זרה' })], blocked: [], sortedByPrice: true, truncated: false });
    const base = await start();
    const res = await get(base, await login(base), '/research');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
    const html = await res.text();
    expect(html).toContain('מחיר מקרר אצלי');
    expect(html).not.toContain('שאלה של עסק אחר');
    expect(html).not.toContain('חנות זרה');
  });

  it('renders each item, its link, the state in Hebrew and what was blocked — all through escLabel', async () => {
    await finishedRun(BUSINESS, 'מחיר‮ מקרר', {
      items: [
        item({ title: 'מקרר <b>זול</b>‮' }),
        item({ site: 'חנות ב', url: 'javascript:alert(1)', price: null, priceUnverified: true, details: [] }),
      ],
      blocked: [{ site: 'חנות ג', reason: 'captcha' }],
      sortedByPrice: true,
      truncated: false,
    });
    const base = await start();
    const html = await (await get(base, await login(base), '/research')).text();
    expect(html).toContain('<a href="https://shop.example/a" rel="noopener noreferrer" target="_blank">');
    expect(html).toContain('2,990 ₪');
    expect(html).toContain('נפח 400 ליטר');
    expect(html).toContain('הסתיים');
    expect(html).toContain('המחיר לא אומת בדף');
    // The verified host comes first, the model's label after it.
    expect(html).toContain('<strong>shop.example (חנות א)</strong>');
    expect(html).toContain('חנות ג');
    expect(html).toContain('ביקש אימות שאני לא רובוט');
    expect(html).toContain('מקרר &lt;b&gt;זול&lt;/b&gt;');
    expect(html).not.toContain('‮');
    // A link that is not http(s) is never an href.
    expect(html).not.toContain('href="javascript:');
  });

  it('an item with no price says "ללא מחיר", not that the price was not verified', async () => {
    await finishedRun(BUSINESS, 'בלי מחיר', {
      items: [item({ price: null, priceUnverified: false })],
      blocked: [],
      sortedByPrice: true,
      truncated: false,
    });
    const base = await start();
    const html = await (await get(base, await login(base), '/research')).text();
    expect(html).toContain('ללא מחיר');
    expect(html).not.toContain('המחיר לא אומת בדף');
  });

  it('lists runs newest first, at most RESEARCH_LIST_LIMIT', async () => {
    expect(RESEARCH_LIST_LIMIT).toBe(100);
    const first = await finishedRun(BUSINESS, 'שאלה ראשונה', { items: [], blocked: [] });
    const second = await finishedRun(BUSINESS, 'שאלה שנייה', { items: [], blocked: [] });
    await testDb().query(`UPDATE web_research_runs SET created_at = now() - interval '1 hour' WHERE run_id = $1`, [first]);
    await testDb().query(`UPDATE web_research_runs SET created_at = now() WHERE run_id = $1`, [second]);
    const base = await start();
    const html = await (await get(base, await login(base), '/research')).text();
    expect(html.indexOf('שאלה שנייה')).toBeLessThan(html.indexOf('שאלה ראשונה'));
    expect(html.indexOf('שאלה ראשונה')).toBeGreaterThan(-1);
  });

  it('shows the run screenshots by the shot route', async () => {
    const runId = await finishedRun(BUSINESS, 'צילום', { items: [], blocked: [] });
    const shotId = await storeShot(BUSINESS, runId);
    const base = await start();
    const html = await (await get(base, await login(base), '/research')).text();
    expect(html).toContain(`src="/research/shot/${shotId}"`);
  });

  it('is linked from the pending list', async () => {
    const base = await start();
    const html = await (await get(base, await login(base), '/')).text();
    expect(html).toContain('href="/research"');
  });
});

describe('GET /research/shot/:shotId', () => {
  it('serves this business\'s screenshot, re-hashed, as image/png with nosniff and no-store', async () => {
    const runId = await finishedRun(BUSINESS, 'צילום', { items: [], blocked: [] });
    const shotId = await storeShot(BUSINESS, runId);
    const base = await start();
    const res = await get(base, await login(base), `/research/shot/${shotId}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(Buffer.from(await res.arrayBuffer()).equals(PNG)).toBe(true);
  });

  it('shot route refuses a changed file', async () => {
    const runId = await finishedRun(BUSINESS, 'צילום', { items: [], blocked: [] });
    const shotId = await storeShot(BUSINESS, runId);
    await writeFile(join(webShotDir(BUSINESS), runId, `${shotId}.png`), 'tampered');
    const base = await start();
    expect((await get(base, await login(base), `/research/shot/${shotId}`)).status).toBe(404);
  });

  it("is 404 for another business's screenshot, an unknown id, and a row pointing outside the web folder", async () => {
    const otherRun = await finishedRun(OTHER, 'זר', { items: [], blocked: [] });
    const otherShot = await storeShot(OTHER, otherRun);
    const runId = await finishedRun(BUSINESS, 'צילום', { items: [], blocked: [] });
    const outside = join(config.documentRoot, BUSINESS, 'stray.png');
    await mkdir(join(outside, '..'), { recursive: true });
    await writeFile(outside, PNG);
    await withBusiness(BUSINESS, (db) =>
      insertScreenshot(db, {
        shotId: 'SHOT-out',
        runId,
        url: 'https://x.example/',
        title: 't',
        storedPath: join(BUSINESS, 'stray.png'),
        sha256: createHash('sha256').update(PNG).digest('hex'),
      }),
    );
    const base = await start();
    const cookie = await login(base);
    expect((await get(base, cookie, `/research/shot/${otherShot}`)).status).toBe(404);
    expect((await get(base, cookie, '/research/shot/NOPE')).status).toBe(404);
    expect((await get(base, cookie, '/research/shot/SHOT-out')).status).toBe(404);
  });
});
