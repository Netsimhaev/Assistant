/** Route tests for signing and revoking the isolated browser connection. */
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { queryAudit } from '../audit/log.js';
import { WEB_SYSTEM } from '../charter/amend-web.js';
import { installCharter, loadActiveCharter } from '../charter/store.js';
import { closePool, withBusiness } from '../db/pool.js';
import { KEY_BYTES, writeKeyState } from '../governance/master-key.js';
import { loadBindings } from '../orchestrator/bindings.js';
import { buildCharter } from '../test/fixtures.js';
import { resetDatabase, testDb } from '../test/db.js';
import { createTestOwner, TEST_MASTER_KEY, loginWithSecondFactor } from '../test/owner.js';
import { webSigned } from '../web/signature.js';
import { issueCsrfToken } from './csrf.js';
import { WEB_AUTHORISATION_TEXT } from './web-connect.js';
import { createServer } from './server.js';

const BUSINESS = 'test-business';
const USERNAME = 'owner';
const PASSWORD = 'correct horse battery staple';

let server: Server | null = null;
let keyDir: string;
let keyPath: string;

beforeEach(async () => {
  await resetDatabase();
  keyDir = await mkdtemp(join(tmpdir(), 'web-connect-'));
  keyPath = join(keyDir, 'master.key');
  const key = randomBytes(KEY_BYTES);
  await writeFile(keyPath, key, { mode: 0o600 });
  await writeKeyState(key, 'KEY-test', testDb());
  await createTestOwner(BUSINESS, { username: USERNAME, password: PASSWORD });
  await withBusiness(BUSINESS, (bdb) => installCharter(bdb, buildCharter()));
});

afterEach(async () => {
  if (server) {
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    server = null;
  }
  await rm(keyDir, { recursive: true, force: true });
});
afterAll(async () => {
  await closePool();
});

async function startServer(): Promise<string> {
  server = createServer({ masterKey: TEST_MASTER_KEY, port: 0, credentialKeyPath: keyPath, dashboardBaseUrl: 'http://127.0.0.1:4173' });
  await once(server, 'listening');
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const login = (b: string) => loginWithSecondFactor(b, BUSINESS, { username: USERNAME, password: PASSWORD });
function csrfFor(cookie: string): string {
  const id = cookie.split('=')[1];
  if (id === undefined) throw new Error('bad cookie');
  return issueCsrfToken(id);
}
const post = (b: string, cookie: string, path: string, f: Record<string, string>) =>
  fetch(`${b}${path}`, { method: 'POST', headers: { cookie }, body: new URLSearchParams(f), redirect: 'manual' });
const active = () => withBusiness(BUSINESS, (bdb) => loadActiveCharter(bdb));
const activeVersion = async () => (await active())?.charter.charterVersion ?? '';
const signed = () => withBusiness(BUSINESS, (bdb) => webSigned(bdb));

describe('web connection', () => {
  it('page shows the authorisation text and a sign form', async () => {
    const b = await startServer();
    const cookie = await login(b);
    const html = await (await fetch(`${b}/connections/web`, { headers: { cookie } })).text();
    expect(WEB_AUTHORISATION_TEXT).toBe(
      'העוזרת תחפש ותקרא אתרים בשבילך, תצלם מסך ותשלח לך. היא לא נכנסת לחשבונות, לא ממלאת טפסים ולא משלמת. השאילתות עוברות דרך Brave Search.',
    );
    expect(html).toContain(WEB_AUTHORISATION_TEXT);
    expect(html).toContain('action="/connections/web/sign"');
    expect(html).toContain('brave-search');
  });

  it('the connections page links to it', async () => {
    const b = await startServer();
    const cookie = await login(b);
    const html = await (await fetch(`${b}/connections`, { headers: { cookie } })).text();
    expect(html).toContain('href="/connections/web"');
  });

  it('sign writes charter, audit and binding together; webSigned flips true, revert flips it false', async () => {
    const b = await startServer();
    const cookie = await login(b);
    expect(await signed()).toBe(false);
    const res = await post(b, cookie, '/connections/web/sign', { csrf: csrfFor(cookie), base: await activeVersion() });
    expect(res.status).toBe(303);
    const after = await active();
    expect(after?.charter.connections.find((c) => c.system === WEB_SYSTEM)).toMatchObject({ channel: 'browser' });
    expect(after?.charter.data.subprocessorsAllowed).toContain('brave-search');
    expect((await withBusiness(BUSINESS, (bdb) => loadBindings(bdb))).find((x) => x.system === WEB_SYSTEM)?.status).toBe('live');
    expect((await withBusiness(BUSINESS, (bdb) => queryAudit(bdb))).some((r) => r.kind === 'charter_change')).toBe(true);
    expect(await signed()).toBe(true);

    const rev = await post(b, cookie, '/connections/web/revert', { csrf: csrfFor(cookie), base: await activeVersion() });
    expect(rev.status).toBe(303);
    expect((await active())?.charter.connections.map((c) => c.system)).not.toContain(WEB_SYSTEM);
    expect((await withBusiness(BUSINESS, (bdb) => loadBindings(bdb))).find((x) => x.system === WEB_SYSTEM)?.status).toBe('disconnected');
    expect(await signed()).toBe(false);
  });

  it('a failure after the charter install rolls the charter, audit and binding all back', async () => {
    const b = await startServer();
    const cookie = await login(b);
    // Force the binding write (the last statement of the transaction) to fail.
    await testDb().query(
      `CREATE OR REPLACE FUNCTION t11_fail() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'forced'; END $$ LANGUAGE plpgsql`,
    );
    await testDb().query(`CREATE TRIGGER t11_fail BEFORE INSERT OR UPDATE ON connection_bindings FOR EACH ROW EXECUTE FUNCTION t11_fail()`);
    try {
      const before = await activeVersion();
      const res = await post(b, cookie, '/connections/web/sign', { csrf: csrfFor(cookie), base: before });
      expect(res.status).toBeGreaterThanOrEqual(500);
      expect(await activeVersion()).toBe(before);
      expect((await withBusiness(BUSINESS, (bdb) => queryAudit(bdb))).some((r) => r.kind === 'charter_change')).toBe(false);
      expect(await withBusiness(BUSINESS, (bdb) => loadBindings(bdb))).toEqual([]);
    } finally {
      await testDb().query(`DROP TRIGGER IF EXISTS t11_fail ON connection_bindings`);
    }
  });

  it('a stale base installs nothing', async () => {
    const b = await startServer();
    const cookie = await login(b);
    const res = await post(b, cookie, '/connections/web/sign', { csrf: csrfFor(cookie), base: 'old' });
    expect(res.status).toBe(409);
    expect(await signed()).toBe(false);
    expect(await withBusiness(BUSINESS, (bdb) => loadBindings(bdb))).toEqual([]);
  });

  it('refuses a bad CSRF token', async () => {
    const b = await startServer();
    const cookie = await login(b);
    expect((await post(b, cookie, '/connections/web/sign', { csrf: 'nope', base: await activeVersion() })).status).toBe(403);
    expect(await signed()).toBe(false);
  });

  it('offers no signing when no charter is active', async () => {
    await resetDatabase();
    await createTestOwner(BUSINESS, { username: USERNAME, password: PASSWORD });
    await writeKeyState(randomBytes(KEY_BYTES), 'KEY-test', testDb());
    const b = await startServer();
    const cookie = await login(b);
    const res = await fetch(`${b}/connections/web`, { headers: { cookie }, redirect: 'manual' });
    // The no-charter gate sends every page but /setup* to the interview.
    const html = res.status === 303 ? '' : await res.text();
    expect(html).not.toContain('action="/connections/web/sign"');
  });
});
