import { afterEach, describe, expect, it } from 'vitest';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { connect, createServer as createNetServer, type Server as NetServer, type Socket } from 'node:net';
import type { LookupAddress } from 'node:dns';
import { config } from '../config.js';
import { startEgressProxy, type EgressProxy } from './egress-proxy.js';

/** A documentation-free public address; tests never actually dial it (remap). */
const PUBLIC_IP = '93.184.216.34';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

function closeServer(server: HttpServer | NetServer): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    (server as HttpServer).closeAllConnections?.();
  });
}

async function startOrigin(handler: Parameters<typeof createHttpServer>[1]): Promise<{ port: number; hits: string[] }> {
  const hits: string[] = [];
  const server = createHttpServer((req, res) => {
    hits.push(`${req.method ?? ''} ${req.url ?? ''} host=${req.headers.host ?? ''}`);
    handler?.(req, res);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  cleanups.push(() => closeServer(server));
  const addr = server.address();
  if (addr === null || typeof addr === 'string') throw new Error('no port');
  return { port: addr.port, hits };
}

async function startEcho(): Promise<{ port: number; connections: () => number }> {
  let connections = 0;
  const sockets = new Set<Socket>();
  const server = createNetServer((s) => {
    connections += 1;
    sockets.add(s);
    s.on('data', (d) => s.write(`echo:${d.toString('utf8')}`));
    s.on('error', () => undefined);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  cleanups.push(async () => {
    for (const s of sockets) s.destroy();
    await closeServer(server);
  });
  const addr = server.address();
  if (addr === null || typeof addr === 'string') throw new Error('no port');
  return { port: addr.port, connections: () => connections };
}

/** A resolver from a fixed table; records every name it was asked about. */
function table(entries: Record<string, string[]>, asked: string[] = []): (host: string) => Promise<LookupAddress[]> {
  return async (host) => {
    asked.push(host);
    const ips = Object.hasOwn(entries, host) ? entries[host] ?? [] : [];
    return ips.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
  };
}

interface Dialled {
  ip: string;
  port: number;
}

/** Every dial the proxy makes after its guard approved goes to the local origin. */
async function proxyWith(
  lookup: (host: string) => Promise<LookupAddress[]>,
  originPort: number,
  dialled: Dialled[] = [],
): Promise<EgressProxy> {
  const proxy = await startEgressProxy({
    __testOnly: {
      lookup,
      remap: (ip, port) => {
        dialled.push({ ip, port });
        return { host: '127.0.0.1', port: originPort };
      },
    },
  });
  cleanups.push(() => proxy.close());
  return proxy;
}

/** Sends raw bytes to the proxy and returns the socket plus the response head. */
function rawRequest(port: number, text: string): Promise<{ socket: Socket; head: string; rest: string }> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    let buf = '';
    socket.on('error', reject);
    socket.on('data', function onData(d: Buffer) {
      buf += d.toString('latin1');
      const end = buf.indexOf('\r\n\r\n');
      if (end !== -1) {
        socket.off('data', onData);
        resolve({ socket, head: buf.slice(0, end), rest: buf.slice(end + 4) });
      }
    });
    socket.on('close', () => {
      if (!buf.includes('\r\n\r\n')) resolve({ socket, head: buf, rest: '' });
    });
    socket.write(text);
  });
}

function statusOf(head: string): number {
  return Number(/^HTTP\/1\.[01] (\d{3})/.exec(head)?.[1] ?? 0);
}

async function readUntil(socket: Socket, needle: string, initial = ''): Promise<string> {
  let buf = initial;
  if (buf.includes(needle)) return buf;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${needle}; got ${buf}`)), 3000);
    socket.on('data', (d: Buffer) => {
      buf += d.toString('utf8');
      if (buf.includes(needle)) {
        clearTimeout(timer);
        resolve(buf);
      }
    });
  });
}

async function request(port: number, text: string): Promise<{ status: number; head: string; rest: string }> {
  const { socket, head, rest } = await rawRequest(port, text);
  socket.destroy();
  return { status: statusOf(head), head, rest };
}

describe('startEgressProxy — CONNECT', () => {
  it('CONNECT to a public address tunnels', async () => {
    const echo = await startEcho();
    const dialled: Dialled[] = [];
    const proxy = await proxyWith(table({ 'public.example': [PUBLIC_IP] }), echo.port, dialled);
    const { socket, head, rest } = await rawRequest(
      proxy.port,
      'CONNECT public.example:443 HTTP/1.1\r\nHost: public.example:443\r\n\r\n',
    );
    expect(statusOf(head)).toBe(200);
    socket.write('hello');
    const got = await readUntil(socket, 'echo:hello', rest);
    socket.destroy();
    expect(got).toContain('echo:hello');
    // The address the proxy dialled is the one its guard checked.
    expect(dialled).toEqual([{ ip: PUBLIC_IP, port: 443 }]);
    expect(proxy.refused()).toBe(0);
  });

  it('CONNECT to port 80 is allowed as well', async () => {
    const echo = await startEcho();
    const dialled: Dialled[] = [];
    const proxy = await proxyWith(table({ 'public.example': [PUBLIC_IP] }), echo.port, dialled);
    const res = await request(proxy.port, 'CONNECT public.example:80 HTTP/1.1\r\n\r\n');
    expect(res.status).toBe(200);
    expect(dialled).toEqual([{ ip: PUBLIC_IP, port: 80 }]);
  });

  it('CONNECT to a name resolving to 127.0.0.1 is 403', async () => {
    const echo = await startEcho();
    const asked: string[] = [];
    const dialled: Dialled[] = [];
    const proxy = await proxyWith(table({ 'evil.example': ['127.0.0.1'] }, asked), echo.port, dialled);
    const res = await request(proxy.port, 'CONNECT evil.example:443 HTTP/1.1\r\n\r\n');
    expect(res.status).toBe(403);
    expect(asked).toEqual(['evil.example']); // the resolver ran: the guard refused, not a parse error
    expect(dialled).toEqual([]);
    expect(echo.connections()).toBe(0);
    expect(proxy.refused()).toBe(1);
  });

  it('CONNECT to port 22 is 403', async () => {
    const echo = await startEcho();
    const asked: string[] = [];
    const dialled: Dialled[] = [];
    const proxy = await proxyWith(table({ 'public.example': [PUBLIC_IP] }, asked), echo.port, dialled);
    const res = await request(proxy.port, 'CONNECT public.example:22 HTTP/1.1\r\n\r\n');
    expect(res.status).toBe(403);
    expect(asked).toEqual([]); // refused on the port, before any resolution
    expect(dialled).toEqual([]);
    expect(proxy.refused()).toBe(1);
  });

  it('a name resolving to [public, private] is 403 (every address must pass)', async () => {
    const echo = await startEcho();
    const asked: string[] = [];
    const dialled: Dialled[] = [];
    const proxy = await proxyWith(table({ 'mixed.example': [PUBLIC_IP, '10.1.2.3'] }, asked), echo.port, dialled);
    const res = await request(proxy.port, 'CONNECT mixed.example:443 HTTP/1.1\r\n\r\n');
    expect(res.status).toBe(403);
    expect(asked).toEqual(['mixed.example']);
    expect(dialled).toEqual([]);
    expect(proxy.refused()).toBe(1);
  });

  it('a name with no addresses is 403', async () => {
    const echo = await startEcho();
    const dialled: Dialled[] = [];
    const proxy = await proxyWith(table({}), echo.port, dialled);
    const res = await request(proxy.port, 'CONNECT nowhere.example:443 HTTP/1.1\r\n\r\n');
    expect(res.status).toBe(403);
    expect(dialled).toEqual([]);
    expect(proxy.refused()).toBe(1);
  });

  it.each(['169.254.169.254:443', '[::1]:443', '[::ffff:127.0.0.1]:443', '127.0.0.1:443'])(
    'CONNECT to the forbidden literal %s is 403 without resolving',
    async (target) => {
      const echo = await startEcho();
      const asked: string[] = [];
      const dialled: Dialled[] = [];
      const proxy = await proxyWith(table({}, asked), echo.port, dialled);
      const res = await request(proxy.port, `CONNECT ${target} HTTP/1.1\r\n\r\n`);
      expect(res.status).toBe(403);
      expect(asked).toEqual([]);
      expect(dialled).toEqual([]);
      expect(proxy.refused()).toBe(1);
    },
  );

  it.each(['public.example', 'public.example:443:1', 'pub lic.example:443', 'a@public.example:443', ':443'])(
    'CONNECT with a malformed target (%s) is 403',
    async (target) => {
      const echo = await startEcho();
      const dialled: Dialled[] = [];
      const proxy = await proxyWith(table({ 'public.example': [PUBLIC_IP] }), echo.port, dialled);
      const res = await request(proxy.port, `CONNECT ${target} HTTP/1.1\r\n\r\n`);
      // Node may reject a request line it cannot parse with 400 before we see it.
      expect([400, 403]).toContain(res.status);
      expect(dialled).toEqual([]);
    },
  );
});

describe('startEgressProxy — plain http', () => {
  it('forwards an absolute-form GET to a public address and strips proxy headers', async () => {
    let seenHeaders: Record<string, unknown> = {};
    const origin = await startOrigin((req, res) => {
      seenHeaders = req.headers;
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('page body');
    });
    const dialled: Dialled[] = [];
    const proxy = await proxyWith(table({ 'public.example': [PUBLIC_IP] }), origin.port, dialled);
    const res = await request(
      proxy.port,
      'GET http://public.example/path?q=1 HTTP/1.1\r\nHost: public.example\r\nProxy-Authorization: Basic eDp5\r\nProxy-Connection: keep-alive\r\nConnection: close\r\n\r\n',
    );
    expect(res.status).toBe(200);
    expect(res.rest).toContain('page body');
    expect(origin.hits).toEqual(['GET /path?q=1 host=public.example']);
    expect(Object.keys(seenHeaders).filter((h) => h.startsWith('proxy-'))).toEqual([]);
    expect(dialled).toEqual([{ ip: PUBLIC_IP, port: 80 }]);
    expect(proxy.refused()).toBe(0);
  });

  it('forwards a POST body', async () => {
    let body = '';
    const origin = await startOrigin((req, res) => {
      req.on('data', (d: Buffer) => (body += d.toString('utf8')));
      req.on('end', () => res.end('ok'));
    });
    const proxy = await proxyWith(table({ 'public.example': [PUBLIC_IP] }), origin.port);
    const res = await request(
      proxy.port,
      'POST http://public.example/submit HTTP/1.1\r\nHost: public.example\r\nContent-Length: 5\r\nConnection: close\r\n\r\nabcde',
    );
    expect(res.status).toBe(200);
    expect(body).toBe('abcde');
  });

  it('plain http to 10.0.0.5 is 403', async () => {
    const origin = await startOrigin((_q, res) => res.end('no'));
    const asked: string[] = [];
    const dialled: Dialled[] = [];
    const proxy = await proxyWith(table({}, asked), origin.port, dialled);
    const res = await request(proxy.port, 'GET http://10.0.0.5/ HTTP/1.1\r\nHost: 10.0.0.5\r\n\r\n');
    expect(res.status).toBe(403);
    expect(asked).toEqual([]);
    expect(dialled).toEqual([]);
    expect(origin.hits).toEqual([]);
    expect(proxy.refused()).toBe(1);
  });

  it('plain http to a name resolving privately is 403', async () => {
    const origin = await startOrigin((_q, res) => res.end('no'));
    const asked: string[] = [];
    const dialled: Dialled[] = [];
    const proxy = await proxyWith(table({ 'intranet.example': ['192.168.1.10'] }, asked), origin.port, dialled);
    const res = await request(proxy.port, 'GET http://intranet.example/ HTTP/1.1\r\nHost: intranet.example\r\n\r\n');
    expect(res.status).toBe(403);
    expect(asked).toEqual(['intranet.example']);
    expect(dialled).toEqual([]);
    expect(proxy.refused()).toBe(1);
  });

  it.each([
    ['a port other than 80', 'GET http://public.example:8080/ HTTP/1.1\r\nHost: public.example:8080\r\n\r\n'],
    ['origin-form (not a proxy request)', 'GET / HTTP/1.1\r\nHost: public.example\r\n\r\n'],
    ['an ftp URL', 'GET ftp://public.example/ HTTP/1.1\r\nHost: public.example\r\n\r\n'],
    ['an https URL without CONNECT', 'GET https://public.example/ HTTP/1.1\r\nHost: public.example\r\n\r\n'],
    ['userinfo in the URL', 'GET http://u:p@public.example/ HTTP/1.1\r\nHost: public.example\r\n\r\n'],
  ])('refuses %s with 403', async (_label, text) => {
    const origin = await startOrigin((_q, res) => res.end('no'));
    const asked: string[] = [];
    const dialled: Dialled[] = [];
    const proxy = await proxyWith(table({ 'public.example': [PUBLIC_IP] }, asked), origin.port, dialled);
    const res = await request(proxy.port, text);
    expect(res.status).toBe(403);
    expect(asked).toEqual([]);
    expect(dialled).toEqual([]);
    expect(origin.hits).toEqual([]);
    expect(proxy.refused()).toBe(1);
  });

  it('accepts an explicit :80', async () => {
    const origin = await startOrigin((_q, res) => res.end('ok'));
    const dialled: Dialled[] = [];
    const proxy = await proxyWith(table({ 'public.example': [PUBLIC_IP] }), origin.port, dialled);
    const res = await request(proxy.port, 'GET http://public.example:80/ HTTP/1.1\r\nHost: public.example\r\nConnection: close\r\n\r\n');
    expect(res.status).toBe(200);
    expect(dialled).toEqual([{ ip: PUBLIC_IP, port: 80 }]);
  });

  // Review Focus 1: the proxy never follows redirects; the browser does, and
  // the follow-up request comes back through the proxy and is judged again.
  it('a redirect target on a private address is refused', async () => {
    const origin = await startOrigin((_q, res) => {
      res.writeHead(302, { location: 'http://127.0.0.1/' });
      res.end();
    });
    const dialled: Dialled[] = [];
    const proxy = await proxyWith(table({ 'public.example': [PUBLIC_IP] }), origin.port, dialled);

    const first = await request(proxy.port, 'GET http://public.example/ HTTP/1.1\r\nHost: public.example\r\nConnection: close\r\n\r\n');
    expect(first.status).toBe(302); // passed through, not followed
    expect(/location: (\S+)/i.exec(first.head)?.[1]).toBe('http://127.0.0.1/');
    expect(origin.hits).toHaveLength(1);

    // The follow-up: port 80, so only the address guard can refuse it.
    const location = /location: (\S+)/i.exec(first.head)?.[1] ?? '';
    const second = await request(proxy.port, `GET ${location} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`);
    expect(second.status).toBe(403);
    expect(dialled).toEqual([{ ip: PUBLIC_IP, port: 80 }]); // the redirect target was never dialled
    expect(origin.hits).toHaveLength(1);
    expect(proxy.refused()).toBe(1);
  });
});

describe('startEgressProxy — hardening', () => {
  it('listens on loopback only', async () => {
    const proxy = await startEgressProxy({ __testOnly: { lookup: table({}) } });
    cleanups.push(() => proxy.close());
    expect(proxy.port).toBeGreaterThan(0);
    const res = await request(proxy.port, 'CONNECT 127.0.0.1:443 HTTP/1.1\r\n\r\n');
    expect(res.status).toBe(403);
  });

  it('ignores __testOnly outside NODE_ENV=test (no remap in production)', async () => {
    const echo = await startEcho();
    const dialled: Dialled[] = [];
    const mutable = config as { isTest: boolean };
    const original = mutable.isTest;
    let proxy: EgressProxy;
    try {
      mutable.isTest = false;
      proxy = await startEgressProxy({
        __testOnly: {
          remap: (ip, port) => {
            dialled.push({ ip, port });
            return { host: '127.0.0.1', port: echo.port };
          },
        },
      });
    } finally {
      mutable.isTest = original;
    }
    cleanups.push(() => proxy.close());
    // A literal, so no real DNS is consulted when the injected resolver is ignored.
    const res = await request(proxy.port, 'CONNECT 127.0.0.1:443 HTTP/1.1\r\n\r\n');
    expect(res.status).toBe(403); // the real guard refused 127.0.0.1; remap ignored
    expect(dialled).toEqual([]);
    expect(echo.connections()).toBe(0);
  });

  it('close() ends open tunnels', async () => {
    const echo = await startEcho();
    const proxy = await startEgressProxy({
      __testOnly: { lookup: table({ 'public.example': [PUBLIC_IP] }), remap: () => ({ host: '127.0.0.1', port: echo.port }) },
    });
    const { socket, head } = await rawRequest(proxy.port, 'CONNECT public.example:443 HTTP/1.1\r\n\r\n');
    expect(statusOf(head)).toBe(200);
    const closed = new Promise<void>((r) => socket.on('close', () => r()));
    await proxy.close();
    await closed;
  });

  it('refuses a CONNECT whose lookup never settles, within the deadline', async () => {
    const asked: string[] = [];
    const proxy = await startEgressProxy({
      __testOnly: {
        lookup: (host) => {
          asked.push(host);
          return new Promise<LookupAddress[]>(() => undefined);
        },
        lookupDeadlineMs: 100,
        remap: () => ({ host: '127.0.0.1', port: 1 }),
      },
    });
    cleanups.push(() => proxy.close());
    const started = Date.now();
    const res = await request(proxy.port, 'CONNECT stuck.example:443 HTTP/1.1\r\n\r\n');
    expect(res.status).toBe(403);
    expect(asked).toEqual(['stuck.example']);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(proxy.refused()).toBe(1);
  });

  it('refuses a plain-http request whose lookup never settles', async () => {
    const proxy = await startEgressProxy({
      __testOnly: { lookup: () => new Promise<LookupAddress[]>(() => undefined), lookupDeadlineMs: 100 },
    });
    cleanups.push(() => proxy.close());
    const res = await request(proxy.port, 'GET http://stuck.example/ HTTP/1.1\r\nHost: stuck.example\r\n\r\n');
    expect(res.status).toBe(403);
    expect(proxy.refused()).toBe(1);
  });

  it('refuses with 503 once the pending-lookup cap is reached, without calling the resolver', async () => {
    let calls = 0;
    const proxy = await startEgressProxy({
      __testOnly: {
        lookup: () => {
          calls += 1;
          return new Promise<LookupAddress[]>(() => undefined);
        },
        lookupDeadlineMs: 50,
        maxPendingLookups: 2,
      },
    });
    cleanups.push(() => proxy.close());
    // Two lookups time out (403) but never settle, so they keep their slots.
    expect((await request(proxy.port, 'CONNECT a.example:443 HTTP/1.1\r\n\r\n')).status).toBe(403);
    expect((await request(proxy.port, 'CONNECT b.example:443 HTTP/1.1\r\n\r\n')).status).toBe(403);
    expect(calls).toBe(2);
    expect((await request(proxy.port, 'CONNECT c.example:443 HTTP/1.1\r\n\r\n')).status).toBe(503);
    expect((await request(proxy.port, 'GET http://d.example/ HTTP/1.1\r\nHost: d.example\r\n\r\n')).status).toBe(503);
    expect(calls).toBe(2);
    expect(proxy.refused()).toBe(4);
  });

  it('frees a lookup slot when the lookup settles', async () => {
    const echo = await startEcho();
    const proxy = await startEgressProxy({
      __testOnly: {
        lookup: table({ 'public.example': [PUBLIC_IP] }),
        maxPendingLookups: 1,
        remap: () => ({ host: '127.0.0.1', port: echo.port }),
      },
    });
    cleanups.push(() => proxy.close());
    for (let i = 0; i < 3; i += 1) {
      expect((await request(proxy.port, 'CONNECT public.example:443 HTTP/1.1\r\n\r\n')).status).toBe(200);
    }
  });
});
