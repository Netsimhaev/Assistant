/**
 * The egress proxy for the research browser (isolated browser part 1, §6.2).
 *
 * Chromium is started with `--proxy-server` pointing here and no bypass list,
 * so every request a hostile page makes arrives at this proxy first. It is
 * the network boundary: a page must not reach localhost, the private network,
 * cloud metadata, the database, or a port other than web ports.
 *
 * What is allowed, stated positively — everything else is `403` and
 * `refused()` counts it:
 *
 * - `CONNECT host:443` and `CONNECT host:80` (TLS and plain tunnels).
 * - An absolute-form plain-HTTP request (`GET http://host/…`, any method) to
 *   port 80. Origin-form, `https://` without CONNECT, any other scheme, any
 *   other port, and a URL carrying userinfo are refused.
 * - In both, the host must resolve, and EVERY address it resolves to must
 *   pass `isForbiddenAddress` (the same guard the external-systems client
 *   uses). An empty answer is refused. An IP-literal host is judged directly.
 *
 * The address checked is the address dialled: the proxy resolves the name
 * itself, checks every answer, and then connects to the checked IP literal —
 * there is no second resolution between check and connect for DNS rebinding
 * to happen in (the same property `src/external/http.ts` gets from its
 * `lookup` hook).
 *
 * Redirects are never followed here. A 3xx is passed back to the browser,
 * which follows it with a new request through this proxy, judged again.
 *
 * Nothing about a request is logged — no host, no URL. Only the refusal
 * counter leaves this module.
 *
 * Resource bounds: each lookup races EGRESS_LOOKUP_DEADLINE_MS (expiry is a
 * counted refusal), at most EGRESS_MAX_PENDING_LOOKUPS are outstanding (503
 * above that, also counted), the server accepts EGRESS_MAX_CONNECTIONS, and
 * every client socket has an idle timeout from the moment it is handled.
 *
 * Test seams live under `__testOnly` and are inert unless `config.isTest`
 * (the pattern of `src/external/http.ts`). `remap` lets a test send an
 * approved dial to a local server (`lookup` and the two bounds are the other
 * seams; production always uses the system resolver); it is applied only AFTER the guard has
 * approved the real address, so it cannot loosen the guard.
 */
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse, type IncomingHttpHeaders, type OutgoingHttpHeaders } from 'node:http';
import { connect as netConnect, isIP, type Socket } from 'node:net';
import { lookup as dnsLookup, type LookupAddress } from 'node:dns';
import type { Duplex } from 'node:stream';
import { isForbiddenAddress } from '../external/address-guard.js';
import { config } from '../config.js';

/** Resolves a hostname to every address it has. */
export type LookupFn = (host: string) => Promise<LookupAddress[]>;

/** TEST ONLY — ignored outside NODE_ENV=test. */
export interface EgressProxyTestOnly {
  /** Replaces the system resolver. */
  lookup?: LookupFn;
  /** Replaces EGRESS_LOOKUP_DEADLINE_MS. */
  lookupDeadlineMs?: number;
  /** Replaces EGRESS_MAX_PENDING_LOOKUPS. */
  maxPendingLookups?: number;
  /** Where an approved dial to `ip:port` actually goes. Called only after the guard approved `ip`. */
  remap?: (ip: string, port: number) => { host: string; port: number };
}

export interface EgressProxyOptions {
  __testOnly?: EgressProxyTestOnly;
}

export interface EgressProxy {
  port: number;
  refused: () => number;
  close(): Promise<void>;
}

export const EGRESS_IDLE_TIMEOUT_MS = 60_000;
/** A lookup that has not answered by then is refused (the page waits no longer). */
export const EGRESS_LOOKUP_DEADLINE_MS = 5_000;
/**
 * Lookups still outstanding (including ones whose deadline passed but which
 * have not settled — `dns.lookup` holds a libuv threadpool slot until then).
 * Above this, a new request is refused with 503.
 */
export const EGRESS_MAX_PENDING_LOOKUPS = 16;
export const EGRESS_MAX_CONNECTIONS = 64;
const CONNECT_PORTS: ReadonlySet<number> = new Set([443, 80]);
const HTTP_PORT = 80;
const HOSTNAME_SHAPE = /^[a-z0-9_.-]{1,253}$/;

/** Hop-by-hop headers (RFC 9110 §7.6.1) plus every Proxy-* header. */
const HOP_BY_HOP: ReadonlySet<string> = new Set([
  'connection',
  'keep-alive',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

function systemLookup(host: string): Promise<LookupAddress[]> {
  return new Promise((resolve, reject) => {
    dnsLookup(host, { all: true }, (err, addresses) => {
      if (err) reject(err);
      else resolve(addresses);
    });
  });
}

function cleanHeaders(headers: IncomingHttpHeaders): OutgoingHttpHeaders {
  const listed = new Set<string>();
  const connection = headers.connection;
  for (const value of Array.isArray(connection) ? connection : connection !== undefined ? [connection] : []) {
    for (const token of value.split(',')) listed.add(token.trim().toLowerCase());
  }
  const out: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (value === undefined) continue;
    if (HOP_BY_HOP.has(lower) || lower.startsWith('proxy-') || listed.has(lower)) continue;
    out[lower] = value;
  }
  return out;
}

/** Parses a CONNECT target `host:port` / `[v6]:port`. Null when malformed. */
function parseConnectTarget(target: string): { host: string; port: number } | null {
  const m = /^(?:\[([0-9a-fA-F:.]+)\]|([^:[\]]+)):(\d{1,5})$/.exec(target);
  if (m === null) return null;
  const port = Number(m[3]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (m[1] !== undefined) {
    return isIP(m[1]) === 6 ? { host: m[1], port } : null;
  }
  const host = (m[2] ?? '').toLowerCase();
  if (isIP(host) === 4 || HOSTNAME_SHAPE.test(host)) return { host, port };
  return null;
}

type Verdict = { kind: 'ok'; ip: string } | { kind: 'refused' } | { kind: 'unresolved' } | { kind: 'busy' };

export async function startEgressProxy(options: EgressProxyOptions = {}): Promise<EgressProxy> {
  const seams: EgressProxyTestOnly = config.isTest ? (options.__testOnly ?? {}) : {};
  const lookup = seams.lookup ?? systemLookup;
  const lookupDeadlineMs = seams.lookupDeadlineMs ?? EGRESS_LOOKUP_DEADLINE_MS;
  const maxPending = seams.maxPendingLookups ?? EGRESS_MAX_PENDING_LOOKUPS;
  let pendingLookups = 0;
  let refusedCount = 0;
  const sockets = new Set<Socket | Duplex>();

  const track = <T extends Socket | Duplex>(s: T): T => {
    sockets.add(s);
    s.once('close', () => sockets.delete(s));
    return s;
  };

  /** Every resolved address must pass; the dialled IP is one of those checked. */
  const judge = async (host: string): Promise<Verdict> => {
    if (isIP(host) !== 0) return isForbiddenAddress(host) ? { kind: 'refused' } : { kind: 'ok', ip: host };
    if (pendingLookups >= maxPending) return { kind: 'busy' };
    pendingLookups += 1;
    // The slot is released when the lookup itself settles, not when we stop
    // waiting: a timed-out lookup still occupies the resolver.
    const underlying = Promise.resolve()
      .then(() => lookup(host))
      .finally(() => {
        pendingLookups -= 1;
      });
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), lookupDeadlineMs);
    });
    let addresses: LookupAddress[];
    try {
      const answer = await Promise.race([underlying, deadline]);
      if (answer === 'timeout') {
        underlying.catch(() => undefined);
        return { kind: 'refused' };
      }
      addresses = answer;
    } catch {
      return { kind: 'unresolved' };
    } finally {
      clearTimeout(timer);
    }
    if (addresses.length === 0 || addresses.some((a) => isForbiddenAddress(a.address))) return { kind: 'refused' };
    const first = addresses[0];
    return first === undefined ? { kind: 'refused' } : { kind: 'ok', ip: first.address };
  };

  const dialTarget = (ip: string, port: number): { host: string; port: number } =>
    seams.remap !== undefined ? seams.remap(ip, port) : { host: ip, port };

  const refuseRaw = (socket: Duplex): void => {
    refusedCount += 1;
    socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
  };

  const refuseResponse = (res: ServerResponse): void => {
    refusedCount += 1;
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.writeHead(403, { 'content-length': '0', connection: 'close' });
    res.end();
  };

  const badGateway = (res: ServerResponse): void => {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.writeHead(502, { 'content-length': '0', connection: 'close' });
    res.end();
  };

  const busyRaw = (socket: Duplex): void => {
    refusedCount += 1;
    socket.end('HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
  };

  const busyResponse = (res: ServerResponse): void => {
    refusedCount += 1;
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.writeHead(503, { 'content-length': '0', connection: 'close' });
    res.end();
  };

  const server = createServer({ maxHeaderSize: 16_384 });
  server.setTimeout(EGRESS_IDLE_TIMEOUT_MS);
  server.maxConnections = EGRESS_MAX_CONNECTIONS;
  server.on('connection', (s: Socket) => {
    track(s);
    s.on('error', () => s.destroy());
  });
  server.on('clientError', (_err, socket: Duplex) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
    else socket.destroy();
  });

  server.on('connect', (req: IncomingMessage, clientSocket: Duplex, head: Buffer) => {
    clientSocket.on('error', () => clientSocket.destroy());
    // Bounded from the first moment, including while the lookup is pending.
    (clientSocket as Socket).setTimeout?.(EGRESS_IDLE_TIMEOUT_MS, () => clientSocket.destroy());
    const target = parseConnectTarget(req.url ?? '');
    if (target === null || !CONNECT_PORTS.has(target.port)) {
      refuseRaw(clientSocket);
      return;
    }
    void judge(target.host).then((verdict) => {
      if (clientSocket.destroyed) return;
      if (verdict.kind === 'refused') {
        refuseRaw(clientSocket);
        return;
      }
      if (verdict.kind === 'busy') {
        busyRaw(clientSocket);
        return;
      }
      if (verdict.kind === 'unresolved') {
        clientSocket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
        return;
      }
      const dial = dialTarget(verdict.ip, target.port);
      const upstream = track(netConnect({ host: dial.host, port: dial.port }));
      upstream.setTimeout(EGRESS_IDLE_TIMEOUT_MS, () => upstream.destroy());
      let established = false;
      upstream.once('connect', () => {
        established = true;
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on('error', () => {
        if (!established && !clientSocket.destroyed) {
          clientSocket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
        } else clientSocket.destroy();
        upstream.destroy();
      });
      upstream.on('close', () => clientSocket.destroy());
      clientSocket.on('close', () => upstream.destroy());
    }).catch(() => clientSocket.destroy());
  });

  server.on('request', (req: IncomingMessage, res: ServerResponse) => {
    req.socket.setTimeout(EGRESS_IDLE_TIMEOUT_MS, () => req.socket.destroy());
    let url: URL;
    try {
      url = new URL(req.url ?? '');
    } catch {
      refuseResponse(res); // origin-form or garbage: not a proxy request
      return;
    }
    if (url.protocol !== 'http:' || url.username !== '' || url.password !== '') {
      refuseResponse(res);
      return;
    }
    const port = url.port === '' ? HTTP_PORT : Number(url.port);
    if (port !== HTTP_PORT) {
      refuseResponse(res);
      return;
    }
    const raw = url.hostname;
    const host = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
    void judge(host).then((verdict) => {
      if (verdict.kind === 'refused') {
        refuseResponse(res);
        return;
      }
      if (verdict.kind === 'busy') {
        busyResponse(res);
        return;
      }
      if (verdict.kind === 'unresolved') {
        badGateway(res);
        return;
      }
      const dial = dialTarget(verdict.ip, port);
      const headers = cleanHeaders(req.headers);
      headers.host = url.host;
      const upstream = httpRequest(
        {
          host: dial.host,
          port: dial.port,
          method: req.method ?? 'GET',
          path: `${url.pathname}${url.search}`,
          headers,
          agent: false,
          setHost: false,
        },
        (upRes) => {
          res.writeHead(upRes.statusCode ?? 502, cleanHeaders(upRes.headers));
          upRes.pipe(res);
          upRes.on('error', () => res.destroy());
        },
      );
      upstream.setTimeout(EGRESS_IDLE_TIMEOUT_MS, () => upstream.destroy());
      upstream.on('error', () => badGateway(res));
      res.on('close', () => upstream.destroy());
      req.pipe(upstream);
    }).catch(() => res.destroy());
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('egress proxy: no listening port');

  return {
    port: address.port,
    refused: () => refusedCount,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}
