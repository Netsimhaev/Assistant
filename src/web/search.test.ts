import { randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closePool } from '../db/pool.js';
import { closePlatformPool } from '../db/platform-pool.js';
import type { ExternalHttp, ExternalRequest, ExternalResult } from '../external/http.js';
import { KEY_BYTES, writeKeyState } from '../governance/master-key.js';
import { buildServerRuntime } from '../orchestrator/runtime.js';
import { putPlatformSecret } from '../tenancy/platform-credentials.js';
import { resetDatabase, testDb } from '../test/db.js';
import { SearchError, WEB_SEARCH_KEY_REF, createBraveSearch } from './search.js';

const KEY_VALUE = 'BSA-super-secret-key-123';
const OPTS = { count: 5, lang: 'he' as const, country: 'IL' };

function fakeHttp(result: ExternalResult): { http: ExternalHttp; seen: ExternalRequest[] } {
  const seen: ExternalRequest[] = [];
  return {
    seen,
    http: {
      async send(req) {
        seen.push(req);
        return result;
      },
    },
  };
}

function json(status: number, value: unknown): ExternalResult {
  return { kind: 'response', status, body: JSON.stringify(value) };
}

describe('createBraveSearch', () => {
  it('maps results and drops non-http urls', async () => {
    const { http, seen } = fakeHttp(
      json(200, {
        web: {
          results: [
            { title: 'A\nline  two', url: 'https://a.example/x', description: 'snippet\r\nhere' },
            { title: 'bad', url: 'javascript:alert(1)', description: 'x' },
            { title: 'file', url: 'file:///etc/passwd', description: 'x' },
            { title: 'dup', url: 'https://a.example/x', description: 'dup' },
            { title: 'B', url: 'http://b.example/', description: 'y'.repeat(500) },
            { title: 'no url', description: 'z' },
          ],
        },
      }),
    );
    const out = await createBraveSearch(KEY_VALUE, http).search('שלום עולם', OPTS);
    expect(out.map((r) => r.url)).toEqual(['https://a.example/x', 'http://b.example/']);
    expect(out[0]).toEqual({ title: 'A line two', url: 'https://a.example/x', snippet: 'snippet here' });
    expect(out[1]?.snippet.length).toBe(300);
    const req = seen[0]!;
    expect(req.method).toBe('GET');
    expect(req.url.origin + req.url.pathname).toBe('https://api.search.brave.com/res/v1/web/search');
    expect(req.url.searchParams.get('q')).toBe('שלום עולם');
    expect(req.url.searchParams.get('count')).toBe('5');
    expect(req.url.searchParams.get('search_lang')).toBe('he');
    expect(req.url.searchParams.get('country')).toBe('IL');
    expect(req.headers['X-Subscription-Token']).toBe(KEY_VALUE);
  });

  it('caps count at 10', async () => {
    const results = Array.from({ length: 15 }, (_, i) => ({ title: `t${i}`, url: `https://e.example/${i}`, description: '' }));
    const { http, seen } = fakeHttp(json(200, { web: { results } }));
    const out = await createBraveSearch(KEY_VALUE, http).search('q', { ...OPTS, count: 50 });
    expect(out).toHaveLength(10);
    expect(seen[0]!.url.searchParams.get('count')).toBe('10');
  });

  it('401 is search_auth', async () => {
    const { http } = fakeHttp(json(401, {}));
    await expect(createBraveSearch(KEY_VALUE, http).search('q', OPTS)).rejects.toMatchObject({ code: 'search_auth' });
  });

  it('other failures are search_failed', async () => {
    const failures: ExternalResult[] = [
      json(500, {}),
      json(429, {}),
      { kind: 'timeout', sent: true },
      { kind: 'network', sent: true },
      { kind: 'too_large' },
      { kind: 'refused_address' },
    ];
    for (const result of failures) {
      const { http } = fakeHttp(result);
      await expect(createBraveSearch(KEY_VALUE, http).search('q', OPTS)).rejects.toMatchObject({ code: 'search_failed' });
    }
  });

  it('non-JSON is search_bad_response', async () => {
    const { http } = fakeHttp({ kind: 'response', status: 200, body: '<html>nope</html>' });
    await expect(createBraveSearch(KEY_VALUE, http).search('q', OPTS)).rejects.toMatchObject({ code: 'search_bad_response' });
    const { http: http2 } = fakeHttp(json(200, { web: { results: 'x' } }));
    await expect(createBraveSearch(KEY_VALUE, http2).search('q', OPTS)).rejects.toMatchObject({ code: 'search_bad_response' });
  });

  it('the key never appears in a thrown message', async () => {
    const echoing: ExternalResult[] = [
      { kind: 'response', status: 401, body: `bad token ${KEY_VALUE}` },
      { kind: 'response', status: 500, body: `oops ${KEY_VALUE}` },
      { kind: 'response', status: 200, body: `not json ${KEY_VALUE}` },
    ];
    for (const result of echoing) {
      const { http } = fakeHttp(result);
      const error = await createBraveSearch(KEY_VALUE, http).search('q', OPTS).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(SearchError);
      expect(String((error as Error).message)).not.toContain(KEY_VALUE);
      expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain(KEY_VALUE);
    }
    const throwing: ExternalHttp = { send: () => Promise.reject(new Error(`boom ${KEY_VALUE}`)) };
    const error = await createBraveSearch(KEY_VALUE, throwing).search('q', OPTS).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'search_failed' });
    expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain(KEY_VALUE);
  });
});

describe('buildServerRuntime webSearch', () => {
  let dir: string;
  let key: Buffer;
  let env: Record<string, string>;

  beforeEach(async () => {
    await resetDatabase();
    dir = await mkdtemp(join(tmpdir(), 'web-search-key-'));
    key = randomBytes(KEY_BYTES);
    const keyPath = join(dir, 'master.key');
    await writeFile(keyPath, key, { mode: 0o600 });
    await writeKeyState(key, 'key-1', testDb());
    env = { CREDENTIAL_KEY_PATH: keyPath, ANTHROPIC_API_KEY: 'x', DOCUMENT_SOFFICE_PATH: '/s', DOCUMENT_CHROMIUM_PATH: '/c' };
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  afterAll(async () => {
    await closePlatformPool();
    await closePool();
  });

  it('buildServerRuntime gives webSearch null and a warning when WEB_SEARCH_KEY is not stored', async () => {
    const server = await buildServerRuntime(env);
    expect(server.webSearch).toBeNull();
    expect(server.warnings.some((w) => w.includes('no web search') && w.includes(WEB_SEARCH_KEY_REF))).toBe(true);
  });

  it('gives a provider when the key is stored, and never puts it in a warning', async () => {
    await putPlatformSecret(WEB_SEARCH_KEY_REF, KEY_VALUE, key, 'test');
    const server = await buildServerRuntime(env);
    expect(server.webSearch).not.toBeNull();
    expect(server.warnings.join('\n')).not.toContain(KEY_VALUE);
  });
});
