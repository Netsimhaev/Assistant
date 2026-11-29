/**
 * The CAPTCHA live view's dashboard half: `/research/:runId/live` and its
 * frame/click/scroll/done/skip routes. Real HTTP server and Postgres. Every
 * route answers 404 — the same body — unless the run is this business's,
 * `awaiting_human`, and inside `human_until` (Review Focus 5).
 */
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installCharter } from '../charter/store.js';
import { closePool, withBusiness } from '../db/pool.js';
import { resetDatabase, testDb } from '../test/db.js';
import { buildCharter } from '../test/fixtures.js';
import { createTestOwner, loginWithSecondFactor, TEST_MASTER_KEY } from '../test/owner.js';
import { writeLiveFrame } from '../web/live.js';
import { claimRun, createRun } from '../web/store.js';
import { createServer } from './server.js';

const BUSINESS = 'test-business';
const OTHER = 'other-business';
const PASSWORD = 'correct horse battery staple';
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);

let server: Server | null = null;
let runId: string;

async function awaitingRun(businessId: string): Promise<string> {
  return withBusiness(businessId, async (db) => {
    const run = await createRun(db, { jobId: 'job-1', question: 'מחיר', constraints: null, maxSites: 3, sendScreenshotTo: null });
    await claimRun(db, run.runId, 'worker');
    await db.query(
      `UPDATE web_research_runs SET state = 'awaiting_human', human_until = now() + interval '5 minutes' WHERE business_id = $1 AND run_id = $2`,
      [businessId, run.runId],
    );
    await writeLiveFrame(db, run.runId, { jpeg: JPEG, width: 800, height: 600 });
    return run.runId;
  });
}

beforeEach(async () => {
  await resetDatabase();
  for (const b of [BUSINESS, OTHER]) {
    await createTestOwner(b, { username: 'owner', password: PASSWORD });
    await withBusiness(b, (db) => installCharter(db, buildCharter({ version: `charter-${b}` })));
  }
  runId = await awaitingRun(BUSINESS);
});
afterEach(async () => {
  if (server) {
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    server = null;
  }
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

async function post(base: string, cookie: string, path: string, fields: Record<string, string>): Promise<Response> {
  return fetch(`${base}${path}`, { method: 'POST', headers: { cookie }, body: new URLSearchParams(fields), redirect: 'manual' });
}

async function csrfFrom(base: string, cookie: string, path: string): Promise<string> {
  const html = await (await get(base, cookie, path)).text();
  const m = /name="csrf" value="([^"]+)"/.exec(html);
  if (!m?.[1]) throw new Error(`no csrf on ${path}`);
  return m[1];
}

async function commands(id: string): Promise<Array<{ kind: string; x: number | null; y: number | null; dy: number | null }>> {
  const { rows } = await testDb().query(`SELECT kind, x, y, dy FROM web_live_commands WHERE run_id = $1 ORDER BY created_at, command_id`, [id]);
  return rows;
}

describe('research live view routes', () => {
  it('serves the page and the frame to the owner of the business', async () => {
    const base = await start();
    const cookie = await login(base);
    const page = await get(base, cookie, `/research/${runId}/live`);
    expect(page.status).toBe(200);
    expect(page.headers.get('cache-control')).toBe('no-store');
    expect(page.headers.get('x-frame-options')).toBe('DENY');
    const csp = page.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("default-src 'none'");
    const nonce = /script-src 'nonce-([^']+)'/.exec(csp)?.[1];
    const html = await page.text();
    expect(nonce).toBeDefined();
    expect(html).toContain(`<script nonce="${nonce}">`);
    expect(html).toContain(`/research/${runId}/live/frame`);
    expect(html).not.toMatch(/keydown|keypress|keyup/);

    const frame = await get(base, cookie, `/research/${runId}/live/frame`);
    expect(frame.status).toBe(200);
    expect(frame.headers.get('content-type')).toBe('image/jpeg');
    expect(frame.headers.get('cache-control')).toBe('no-store');
    expect(frame.headers.get('x-content-type-options')).toBe('nosniff');
    expect(Buffer.from(await frame.arrayBuffer()).equals(JPEG)).toBe(true);
  });

  it('click, scroll, done and skip are queued as commands', async () => {
    const base = await start();
    const cookie = await login(base);
    const csrf = await csrfFrom(base, cookie, `/research/${runId}/live`);
    expect((await post(base, cookie, `/research/${runId}/live/click`, { csrf, x: '799', y: '0' })).status).toBe(204);
    expect((await post(base, cookie, `/research/${runId}/live/scroll`, { csrf, dy: '-2000' })).status).toBe(204);
    expect((await post(base, cookie, `/research/${runId}/live/done`, { csrf })).status).toBe(303);
    expect((await post(base, cookie, `/research/${runId}/live/skip`, { csrf })).status).toBe(303);
    expect(await commands(runId)).toEqual([
      { kind: 'click', x: 799, y: 0, dy: null },
      { kind: 'scroll', x: null, y: null, dy: -2000 },
      { kind: 'done', x: null, y: null, dy: null },
      { kind: 'skip', x: null, y: null, dy: null },
    ]);
  });

  it('x outside the frame is 400, and so are a non-integer y and a scroll past the bound', async () => {
    const base = await start();
    const cookie = await login(base);
    const csrf = await csrfFrom(base, cookie, `/research/${runId}/live`);
    expect((await post(base, cookie, `/research/${runId}/live/click`, { csrf, x: '800', y: '10' })).status).toBe(400);
    expect((await post(base, cookie, `/research/${runId}/live/click`, { csrf, x: '-1', y: '10' })).status).toBe(400);
    expect((await post(base, cookie, `/research/${runId}/live/click`, { csrf, x: '10', y: '1.5' })).status).toBe(400);
    expect((await post(base, cookie, `/research/${runId}/live/click`, { csrf, x: '10', y: '600' })).status).toBe(400);
    expect((await post(base, cookie, `/research/${runId}/live/scroll`, { csrf, dy: '2001' })).status).toBe(400);
    expect((await post(base, cookie, `/research/${runId}/live/scroll`, { csrf, dy: 'abc' })).status).toBe(400);
    // The control: a valid click from the same session IS queued — the 400s were the bounds.
    expect((await post(base, cookie, `/research/${runId}/live/click`, { csrf, x: '10', y: '10' })).status).toBe(204);
    expect(await commands(runId)).toHaveLength(1);
  });

  it('POST without CSRF is refused', async () => {
    const base = await start();
    const cookie = await login(base);
    for (const action of ['click', 'scroll', 'done', 'skip']) {
      const res = await post(base, cookie, `/research/${runId}/live/${action}`, { x: '1', y: '1', dy: '1' });
      expect(res.status).toBe(403);
    }
    expect(await commands(runId)).toEqual([]);
  });

  it("live routes are 404 for another business's owner (Review Focus 5)", async () => {
    const base = await start();
    const cookie = await login(base, OTHER);
    const notFound = await (await get(base, cookie, `/research/no-such-run/live`)).text();
    const page = await get(base, cookie, `/research/${runId}/live`);
    expect(page.status).toBe(404);
    expect(await page.text()).toBe(notFound);
    expect((await get(base, cookie, `/research/${runId}/live/frame`)).status).toBe(404);
    // A valid CSRF of HIS session: the refusal is the run, not the token.
    const csrf = await csrfFrom(base, cookie, '/ledger/settings');
    for (const action of ['click', 'scroll', 'done', 'skip']) {
      const res = await post(base, cookie, `/research/${runId}/live/${action}`, { csrf, x: '1', y: '1', dy: '1' });
      expect(res.status).toBe(404);
      expect(await res.text()).toBe(notFound);
    }
    expect(await commands(runId)).toEqual([]);
    // And his own awaiting run is served to him — the 404 was the business, not the route.
    const own = await awaitingRun(OTHER);
    expect((await get(base, cookie, `/research/${own}/live`)).status).toBe(200);
  });

  it('404 after the run left awaiting_human (Review Focus 5)', async () => {
    const base = await start();
    const cookie = await login(base);
    const csrf = await csrfFrom(base, cookie, `/research/${runId}/live`);
    const notFound = await (await get(base, cookie, `/research/no-such-run/live`)).text();
    await testDb().query(`UPDATE web_research_runs SET state = 'running', human_until = NULL WHERE run_id = $1`, [runId]);
    for (const path of ['', '/frame']) {
      const res = await get(base, cookie, `/research/${runId}/live${path}`);
      expect(res.status).toBe(404);
      if (path === '') expect(await res.text()).toBe(notFound);
    }
    expect((await post(base, cookie, `/research/${runId}/live/click`, { csrf, x: '1', y: '1' })).status).toBe(404);
    expect((await post(base, cookie, `/research/${runId}/live/done`, { csrf })).status).toBe(404);
    expect(await commands(runId)).toEqual([]);
  });

  it('404 once human_until has passed, though the state is still awaiting_human', async () => {
    const base = await start();
    const cookie = await login(base);
    const csrf = await csrfFrom(base, cookie, `/research/${runId}/live`);
    await testDb().query(`UPDATE web_research_runs SET human_until = now() - interval '1 second' WHERE run_id = $1`, [runId]);
    expect((await get(base, cookie, `/research/${runId}/live`)).status).toBe(404);
    expect((await post(base, cookie, `/research/${runId}/live/click`, { csrf, x: '1', y: '1' })).status).toBe(404);
  });

  it('is behind the session: no cookie, no page', async () => {
    const base = await start();
    const res = await fetch(`${base}/research/${runId}/live`, { redirect: 'manual' });
    expect(res.status).not.toBe(200);
  });
});
