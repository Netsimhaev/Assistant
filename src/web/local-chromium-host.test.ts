import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { PageCapError, SchemeRefusedError, UnknownRefError, BrowserMemoryError, type BrowserSession } from './browser-host.js';
import {
  createLocalChromiumHost,
  defaultResearchLauncher,
  isCaptchaFrameUrl,
  parseRefs,
  routeAllows,
  PAGE_TEXT_MAX_CHARS,
  PAGE_TREE_MAX_CHARS,
  PAGE_TITLE_MAX_CHARS,
  capTree,
  type HostContext,
  type HostPage,
  type HostRoute,
  type LaunchSpec,
  type LaunchedBrowser,
  type ContextSpec,
} from './local-chromium-host.js';
import { startEgressProxy } from './egress-proxy.js';

// ---------------------------------------------------------------------------
// A fake browser: a tiny in-memory "web" of pages, so URL/scheme refusal,
// page counting, ref checking and the env allowlist are tested without a
// real Chromium.
// ---------------------------------------------------------------------------

interface FakeSite {
  title: string;
  text: string;
  tree: string;
  frames?: string[];
  /** ref → url a click on it lands on. */
  links?: Record<string, string>;
}

interface FakeWorld {
  sites: Record<string, FakeSite>;
  gotoCalls: string[];
  clicks: string[];
  routes: Array<(r: HostRoute) => Promise<void>>;
  specs: LaunchSpec[];
  contextSpecs: ContextSpec[];
  closed: number;
  killed: number;
  /** The URL the fake page is on — a test may move it (the page navigating itself). */
  current: string;
}

function fakeLauncher(world: FakeWorld, pid: number | undefined = 4242) {
  return async (spec: LaunchSpec): Promise<LaunchedBrowser> => {
    world.specs.push(spec);
    return {
      pid,
      version: () => '131.0.6778.85',
      close: async () => {
        world.closed += 1;
      },
      kill: () => {
        world.killed += 1;
      },
      newContext: async (cs: ContextSpec): Promise<HostContext> => {
        world.contextSpecs.push(cs);
        const page: HostPage = {
          goto: async (url) => {
            world.gotoCalls.push(url);
            world.current = url;
          },
          url: () => world.current,
          title: async () => world.sites[world.current]?.title ?? '',
          bodyText: async () => world.sites[world.current]?.text ?? '',
          ariaTree: async () => world.sites[world.current]?.tree ?? '',
          frameUrls: async () => world.sites[world.current]?.frames ?? [],
          clickRef: async (ref) => {
            world.clicks.push(ref);
            const to = world.sites[world.current]?.links?.[ref];
            if (to !== undefined) world.current = to;
          },
          settle: async () => undefined,
          screenshotPng: async () => Buffer.from('png'),
          screenshotJpeg: async () => Buffer.from('jpeg'),
          mouseClick: async () => undefined,
          wheel: async () => undefined,
        };
        return {
          route: async (handler) => {
            world.routes.push(handler);
          },
          newPage: async () => page,
        };
      },
    };
  };
}

function newWorld(sites: Record<string, FakeSite> = {}): FakeWorld {
  return { sites, gotoCalls: [], clicks: [], routes: [], specs: [], contextSpecs: [], closed: 0, killed: 0, current: 'about:blank' };
}

const sessions: BrowserSession[] = [];
afterEach(async () => {
  while (sessions.length > 0) await sessions.pop()?.close();
});

async function openFake(world: FakeWorld, maxPages = 30, extra: Parameters<typeof createLocalChromiumHost>[0] = {}) {
  const host = createLocalChromiumHost({ executablePath: '/fake/chrome', launch: fakeLauncher(world), sampleTreeRss: null, ...extra });
  const s = await host.open({ proxyPort: 31337, maxPages });
  sessions.push(s);
  return s;
}

describe('local Chromium host — unit (fake browser)', () => {
  it('navigate returns text and refs', async () => {
    const world = newWorld({
      'https://example.com/': { title: 'Example', text: 'שלום עולם 120 ₪', tree: '- link "טיסות" [ref=e2]\n- button "עוד" [ref=e7]\n- iframe [ref=f1e3]' },
    });
    const s = await openFake(world);
    const snap = await s.navigate('https://example.com/');
    expect(world.gotoCalls).toEqual(['https://example.com/']);
    expect(snap.url).toBe('https://example.com/');
    expect(snap.title).toBe('Example');
    expect(snap.text).toBe('שלום עולם 120 ₪');
    expect([...snap.refs.keys()]).toEqual(['e2', 'e7', 'f1e3']);
    expect(snap.captcha).toBe(false);
    expect(s.research).toBe(true);
    expect(s.pages()).toBe(1);
    expect(s.visited().get('https://example.com/')).toBe('שלום עולם 120 ₪');
  });

  it('caps the page text at 60000 chars', async () => {
    const world = newWorld({ 'https://big.example/': { title: 'b', text: 'א'.repeat(70_000), tree: '' } });
    const s = await openFake(world);
    const snap = await s.navigate('https://big.example/');
    expect(PAGE_TEXT_MAX_CHARS).toBe(60_000);
    expect(snap.text.length).toBe(60_000);
  });

  it('navClick refuses an unknown ref', async () => {
    const world = newWorld({
      'https://a.example/': { title: 'a', text: 'a', tree: '- link "b" [ref=e2]', links: { e2: 'https://b.example/' } },
      'https://b.example/': { title: 'b', text: 'b', tree: '' },
    });
    const s = await openFake(world);
    await s.navigate('https://a.example/');
    await expect(s.navClick('e9')).rejects.toBeInstanceOf(UnknownRefError);
    await expect(s.navClick('button.buy')).rejects.toBeInstanceOf(UnknownRefError);
    expect(world.clicks).toEqual([]);
    // The control: a ref that IS in the last snapshot goes through.
    const snap = await s.navClick('e2');
    expect(world.clicks).toEqual(['e2']);
    expect(snap.url).toBe('https://b.example/');
    expect(s.pages()).toBe(2);
    // Refs from an older snapshot are gone: b's tree has none.
    await expect(s.navClick('e2')).rejects.toBeInstanceOf(UnknownRefError);
  });

  it('navClick before any snapshot is refused', async () => {
    const s = await openFake(newWorld());
    await expect(s.navClick('e1')).rejects.toBeInstanceOf(UnknownRefError);
  });

  it('file: url is refused before the browser sees it', async () => {
    const world = newWorld();
    const s = await openFake(world);
    for (const url of ['file:///etc/passwd', 'chrome://settings', 'view-source:https://a.example/', 'javascript:alert(1)', 'data:text/html,hi', 'not a url', 'ftp://a.example/']) {
      await expect(s.navigate(url)).rejects.toBeInstanceOf(SchemeRefusedError);
    }
    expect(world.gotoCalls).toEqual([]);
    expect(s.pages()).toBe(0);
  });

  it('the 31st page throws PageCapError', async () => {
    const sites: Record<string, FakeSite> = {};
    for (let i = 1; i <= 31; i += 1) sites[`https://p${i}.example/`] = { title: `p${i}`, text: `page ${i}`, tree: '' };
    const world = newWorld(sites);
    const s = await openFake(world, 30);
    for (let i = 1; i <= 30; i += 1) await s.navigate(`https://p${i}.example/`);
    expect(s.pages()).toBe(30);
    // Re-visiting a page already counted is not a new page.
    await s.navigate('https://p1.example/');
    expect(s.pages()).toBe(30);
    await expect(s.navigate('https://p31.example/')).rejects.toBeInstanceOf(PageCapError);
    // Refused before the browser loads it.
    expect(world.gotoCalls).not.toContain('https://p31.example/');
    expect(s.visited().has('https://p31.example/')).toBe(false);
    expect(s.pages()).toBe(30);
  });

  it('a navClick that lands on the 31st page throws PageCapError', async () => {
    const sites: Record<string, FakeSite> = {};
    for (let i = 1; i <= 2; i += 1) sites[`https://p${i}.example/`] = { title: '', text: `page ${i}`, tree: '- link [ref=e1]', links: { e1: 'https://over.example/' } };
    sites['https://over.example/'] = { title: '', text: 'over', tree: '' };
    const s = await openFake(newWorld(sites), 2);
    await s.navigate('https://p1.example/');
    await s.navigate('https://p2.example/');
    await expect(s.navClick('e1')).rejects.toBeInstanceOf(PageCapError);
    expect(s.visited().has('https://over.example/')).toBe(false);
  });

  it('snapshot counts a page the page navigated to by itself', async () => {
    const world = newWorld({
      'https://a.example/': { title: 'a', text: 'a', tree: '' },
      'https://b.example/': { title: 'b', text: 'b', tree: '' },
      'https://c.example/': { title: 'c', text: 'secret c', tree: '- link [ref=e1]' },
    });
    const s = await openFake(world, 2);
    await s.navigate('https://a.example/');
    world.current = 'https://b.example/'; // JS on a navigated away
    const b = await s.snapshot();
    expect(b.url).toBe('https://b.example/');
    expect(s.pages()).toBe(2);
    world.current = 'https://c.example/#top'; // and again — the 3rd page
    await expect(s.snapshot()).rejects.toBeInstanceOf(PageCapError);
    expect(world.current).toBe('about:blank');
    expect([...s.visited().keys()]).toEqual(['https://a.example/', 'https://b.example/']);
    expect(s.pages()).toBe(2);
    // Exhausted: nothing is read again, and no ref is clickable.
    await expect(s.snapshot()).rejects.toBeInstanceOf(PageCapError);
    await expect(s.navigate('https://a.example/')).rejects.toBeInstanceOf(PageCapError);
    await expect(s.navClick('e1')).rejects.toBeInstanceOf(PageCapError);
    expect(world.clicks).toEqual([]);
  });

  it('snapshot() after a navClick PageCapError throws and returns nothing', async () => {
    const world = newWorld({
      'https://p1.example/': { title: '', text: 'one', tree: '- link [ref=e1]', links: { e1: 'https://over.example/' } },
      'https://over.example/': { title: '', text: 'over-cap secret', tree: '- link [ref=e5]' },
    });
    const s = await openFake(world, 1);
    await s.navigate('https://p1.example/');
    await expect(s.navClick('e1')).rejects.toBeInstanceOf(PageCapError);
    expect(world.current).toBe('about:blank');
    const after = s.snapshot();
    await expect(after).rejects.toBeInstanceOf(PageCapError);
    expect([...s.visited().values()]).toEqual(['one']);
  });

  it('visited is keyed without the fragment', async () => {
    const world = newWorld({ 'https://a.example/x#one': { title: '', text: 'a', tree: '' }, 'https://a.example/x#two': { title: '', text: 'a2', tree: '' } });
    const s = await openFake(world);
    await s.navigate('https://a.example/x#one');
    await s.navigate('https://a.example/x#two');
    expect([...s.visited().keys()]).toEqual(['https://a.example/x']);
    expect(s.pages()).toBe(1);
  });

  it('caps the tree at a line boundary and parses refs from the kept part only', async () => {
    expect(PAGE_TREE_MAX_CHARS).toBe(40_000);
    const line = `- link "${'x'.repeat(80)}" [ref=e`;
    const lines: string[] = [];
    for (let i = 1; lines.join('\n').length < 45_000; i += 1) lines.push(`${line}${i}]`);
    const tree = lines.join('\n');
    const kept = capTree(tree);
    expect(kept.length).toBeLessThanOrEqual(40_000);
    expect(tree.startsWith(kept)).toBe(true);
    expect(tree[kept.length]).toBe('\n');
    const world = newWorld({ 'https://big.example/': { title: 't'.repeat(900), text: '', tree } });
    const s = await openFake(world);
    const snap = await s.navigate('https://big.example/');
    expect(snap.tree).toBe(kept);
    expect(snap.title.length).toBe(PAGE_TITLE_MAX_CHARS);
    expect(PAGE_TITLE_MAX_CHARS).toBe(500);
    const last = lines.length;
    expect(snap.refs.has('e1')).toBe(true);
    expect(snap.refs.has(`e${last}`)).toBe(false);
    await expect(s.navClick(`e${last}`)).rejects.toBeInstanceOf(UnknownRefError);
    expect(capTree('short')).toBe('short');
    expect(capTree('y'.repeat(40_001))).toBe('');
  });

  it('a failed navigation leaves no stale refs from the previous page', async () => {
    const world = newWorld({ 'https://a.example/': { title: '', text: '', tree: '- link [ref=e1]' } });
    const s = await openFake(world);
    await s.navigate('https://a.example/');
    await expect(s.navigate('ftp://x/')).rejects.toBeInstanceOf(SchemeRefusedError);
    // A scheme refusal happens before anything moves; refs survive it.
    expect((await s.snapshot()).refs.has('e1')).toBe(true);
    const failing = s as unknown as { navigate(u: string): Promise<unknown> };
    world.sites['https://boom.example/'] = { title: '', text: '', tree: '' };
    const origGoto = world.gotoCalls.push.bind(world.gotoCalls);
    world.gotoCalls.push = (u: string) => {
      origGoto(u);
      if (u === 'https://boom.example/') throw new Error('net::ERR');
      return world.gotoCalls.length;
    };
    await expect(failing.navigate('https://boom.example/')).rejects.toThrow('net::ERR');
    await expect(s.navClick('e1')).rejects.toBeInstanceOf(UnknownRefError);
  });

  it('captcha iframe sets captcha', async () => {
    const world = newWorld({
      'https://shop.example/': { title: 's', text: 's', tree: '', frames: ['https://www.google.com/recaptcha/api2/anchor?k=1'] },
      'https://plain.example/': { title: 'p', text: 'p', tree: '', frames: ['https://www.youtube.com/embed/x', 'https://www.google.com/maps/embed'] },
    });
    const s = await openFake(world);
    expect((await s.navigate('https://shop.example/')).captcha).toBe(true);
    expect((await s.navigate('https://plain.example/')).captcha).toBe(false);
  });

  it('isCaptchaFrameUrl recognises the listed hosts only', () => {
    for (const yes of [
      'https://www.google.com/recaptcha/api2/anchor',
      'https://www.recaptcha.net/recaptcha/api2/anchor',
      'https://hcaptcha.com/checkbox',
      'https://newassets.hcaptcha.com/captcha/v1/x',
      'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/x',
    ]) expect(isCaptchaFrameUrl(yes)).toBe(true);
    for (const no of [
      'https://www.google.com/maps/embed',
      'https://evilhcaptcha.com/x',
      'https://hcaptcha.com.evil.example/x',
      'https://cloudflare.com/x',
      'about:blank',
      'not a url',
    ]) expect(isCaptchaFrameUrl(no)).toBe(false);
  });

  it('parseRefs reads [ref=...] markers only', () => {
    expect([...parseRefs('- a [ref=e1]\n- b [ref=f2e10]\n- c ref=e3\n- d [ref=x1]').keys()]).toEqual(['e1', 'f2e10']);
  });

  it('the route lets only http(s), data: and blob: through', () => {
    for (const ok of ['http://a.example/', 'https://a.example/x', 'data:image/png;base64,AA', 'blob:https://a.example/uuid']) expect(routeAllows(ok)).toBe(true);
    for (const no of ['file:///etc/passwd', 'chrome://settings', 'devtools://devtools', 'view-source:https://a/', 'ftp://a/', 'chrome-extension://x/y', 'ws://a.example/']) expect(routeAllows(no)).toBe(false);
  });

  it('installs the route on the context and aborts what it refuses', async () => {
    const world = newWorld();
    await openFake(world);
    expect(world.routes).toHaveLength(1);
    const outcomes: string[] = [];
    const fakeRoute = (url: string): HostRoute => ({
      url: () => url,
      abort: async () => {
        outcomes.push(`abort ${url}`);
      },
      continue: async () => {
        outcomes.push(`continue ${url}`);
      },
    });
    await world.routes[0]?.(fakeRoute('file:///etc/passwd'));
    await world.routes[0]?.(fakeRoute('https://a.example/'));
    expect(outcomes).toEqual(['abort file:///etc/passwd', 'continue https://a.example/']);
  });

  it('chromium env lacks ANTHROPIC_API_KEY (launch spy)', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-secret');
    vi.stubEnv('DATABASE_URL', 'postgres://secret');
    try {
      const world = newWorld();
      await openFake(world);
      const spec = world.specs[0];
      expect(spec).toBeDefined();
      expect(spec?.env).not.toHaveProperty('ANTHROPIC_API_KEY');
      expect(spec?.env).not.toHaveProperty('DATABASE_URL');
      expect(Object.values(spec?.env ?? {})).not.toContain('sk-secret');
      expect(spec?.args).toContain('--proxy-server=http://127.0.0.1:31337');
      expect(spec?.args).toContain('--proxy-bypass-list=<-loopback>');
      expect(spec?.executablePath).toBe('/fake/chrome');
      const cs = world.contextSpecs[0];
      expect(cs).toMatchObject({ acceptDownloads: false, permissions: [], viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1, locale: 'he-IL', serviceWorkers: 'block' });
      expect(cs?.userAgent).toMatch(/Chrome\/131\.0\.0\.0/);
      expect(cs?.userAgent).not.toMatch(/Headless/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('the real launcher hands Playwright exactly the allowlisted env and proxy args', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-secret');
    const spy = vi.spyOn(chromium, 'launchServer').mockRejectedValue(new Error('spy stop'));
    try {
      await expect(
        defaultResearchLauncher({ executablePath: '/x/chrome', args: ['--proxy-server=http://127.0.0.1:1', '--proxy-bypass-list=<-loopback>'], env: { PATH: '/bin' }, timeoutMs: 1000 }),
      ).rejects.toThrow('spy stop');
      const opts = spy.mock.calls[0]?.[0];
      expect(opts?.env).toEqual({ PATH: '/bin' });
      expect(opts?.args).toEqual(expect.arrayContaining(['--proxy-server=http://127.0.0.1:1', '--proxy-bypass-list=<-loopback>']));
      expect(opts?.executablePath).toBe('/x/chrome');
      // No Playwright `proxy` option — that path is steered by a Node env var.
      expect(opts).not.toHaveProperty('proxy');
    } finally {
      spy.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('open refuses without an executable path or with a bad port', async () => {
    const world = newWorld();
    const noPath = createLocalChromiumHost({ launch: fakeLauncher(world), sampleTreeRss: null, executablePath: '' });
    await expect(noPath.open({ proxyPort: 1, maxPages: 1 })).rejects.toThrow(/DOCUMENT_CHROMIUM_PATH/);
    const host = createLocalChromiumHost({ executablePath: '/x', launch: fakeLauncher(world), sampleTreeRss: null });
    await expect(host.open({ proxyPort: 0, maxPages: 1 })).rejects.toThrow();
    await expect(host.open({ proxyPort: 70000, maxPages: 1 })).rejects.toThrow();
    await expect(host.open({ proxyPort: 1, maxPages: 0 })).rejects.toThrow();
    expect(world.specs).toEqual([]);
  });

  it('close always kills, and twice is harmless', async () => {
    const world = newWorld();
    const s = await openFake(world);
    await s.close();
    await s.close();
    expect(world.killed).toBeGreaterThanOrEqual(1);
    await expect(s.navigate('https://a.example/')).rejects.toThrow(/closed/);
  });

  it('close kills even when graceful close hangs', async () => {
    const world = newWorld();
    const launch = fakeLauncher(world);
    const hanging = async (spec: LaunchSpec) => ({ ...(await launch(spec)), close: () => new Promise<void>(() => undefined) });
    const host = createLocalChromiumHost({ executablePath: '/x', launch: hanging, sampleTreeRss: null, closeTimeoutMs: 20 });
    const s = await host.open({ proxyPort: 1, maxPages: 1 });
    await s.close();
    expect(world.killed).toBe(1);
  });

  it('the RSS watchdog kills the tree over the cap and the session fails after', async () => {
    const world = newWorld({ 'https://a.example/': { title: '', text: '', tree: '' } });
    const sampled: number[] = [];
    const s = await openFake(world, 30, {
      rssCapMb: 1,
      sampleIntervalMs: 5,
      sampleTreeRss: async (pid) => {
        sampled.push(pid);
        return 2 * 1024 * 1024;
      },
    });
    await vi.waitFor(() => expect(world.killed).toBeGreaterThanOrEqual(1));
    expect(sampled[0]).toBe(4242);
    await expect(s.navigate('https://a.example/')).rejects.toBeInstanceOf(BrowserMemoryError);
  });

  it('under the cap the watchdog does not kill', async () => {
    const world = newWorld();
    let samples = 0;
    await openFake(world, 30, {
      rssCapMb: 10,
      sampleIntervalMs: 5,
      sampleTreeRss: async () => {
        samples += 1;
        return 1024;
      },
    });
    await vi.waitFor(() => expect(samples).toBeGreaterThan(2));
    expect(world.killed).toBe(0);
  });

  it('clickAt and scroll refuse non-finite or out-of-viewport values', async () => {
    const s = await openFake(newWorld());
    await expect(s.clickAt(Number.NaN, 1)).rejects.toThrow();
    await expect(s.clickAt(-1, 1)).rejects.toThrow();
    await expect(s.clickAt(1, 901)).rejects.toThrow();
    await expect(s.scroll(Number.POSITIVE_INFINITY)).rejects.toThrow();
    await s.clickAt(10, 10);
    await s.scroll(300);
  });
});

// ---------------------------------------------------------------------------
// Real browser. Runs only with DOCUMENT_CHROMIUM_PATH set (a Chromium/Chrome).
// ---------------------------------------------------------------------------

const CHROMIUM = process.env['DOCUMENT_CHROMIUM_PATH'];
const realReason = 'DOCUMENT_CHROMIUM_PATH is not set — real-browser checks skipped (listed in docs/11-pre-launch-checks.md)';
if (CHROMIUM === undefined || CHROMIUM === '') console.warn(`[local-chromium-host.test] ${realReason}`);

const FIXTURES = join(fileURLToPath(new URL('.', import.meta.url)), 'fixtures');
const PUBLIC_IP = '93.184.216.34';

describe.skipIf(CHROMIUM === undefined || CHROMIUM === '')('local Chromium host — real browser', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.();
  });

  async function fixtureServer(): Promise<{ port: number; hits: string[] }> {
    const hits: string[] = [];
    const server: Server = createServer((req, res) => {
      hits.push(req.url ?? '');
      const name = (req.url ?? '/').split('?')[0]?.replace(/^\//, '') || 'index.html';
      if (!/^[a-z0-9-]+\.html$/.test(name)) {
        res.writeHead(404).end();
        return;
      }
      readFile(join(FIXTURES, name)).then(
        (body) => res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(body),
        () => res.writeHead(404).end(),
      );
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    cleanups.push(() => new Promise<void>((r) => {
      server.closeAllConnections();
      server.close(() => r());
    }));
    const addr = server.address();
    if (addr === null || typeof addr === 'string') throw new Error('no port');
    return { port: addr.port, hits };
  }

  async function openReal(maxPages = 30) {
    const origin = await fixtureServer();
    const proxy = await startEgressProxy({
      __testOnly: {
        lookup: async (host) => (host === 'fixture.test' ? [{ address: PUBLIC_IP, family: 4 }] : []),
        remap: (ip, port) => (ip === PUBLIC_IP && port === 80 ? { host: '127.0.0.1', port: origin.port } : { host: ip, port }),
      },
    });
    cleanups.push(() => proxy.close());
    const host = createLocalChromiumHost({ executablePath: CHROMIUM as string });
    const session = await host.open({ proxyPort: proxy.port, maxPages });
    cleanups.push(() => session.close());
    return { session, proxy, origin };
  }

  it('navigate returns text and refs through the proxy', async () => {
    const { session } = await openReal();
    const snap = await session.navigate('http://fixture.test/index.html');
    expect(snap.title).toBe('דף בדיקה');
    expect(snap.text).toContain('מחיר: 120 ₪');
    expect(snap.refs.size).toBeGreaterThan(0);
    expect(snap.tree).toMatch(/\[ref=e\d+\]/);
    expect(snap.captcha).toBe(false);
    // navClick on the "next" link lands on the second fixture page.
    const ref = /link "לעמוד הבא" \[ref=(e\d+)\]/.exec(snap.tree)?.[1];
    expect(ref).toBeDefined();
    const next = await session.navClick(ref as string);
    expect(next.url).toBe('http://fixture.test/next.html');
    expect(next.text).toContain('העמוד השני');
    expect(session.pages()).toBe(2);
    const shot = await session.screenshot();
    expect(shot.png.subarray(1, 4).toString('latin1')).toBe('PNG');
    const frame = await session.frame();
    expect(frame.jpeg[0]).toBe(0xff);
    expect(frame.width).toBe(1280);
  }, 60_000);

  it('loopback goes through the proxy and is refused there', async () => {
    const { session, proxy, origin } = await openReal();
    const before = proxy.refused();
    await session.navigate(`http://127.0.0.1:${origin.port}/index.html`).catch(() => undefined);
    expect(proxy.refused()).toBeGreaterThan(before);
    expect(origin.hits).not.toContain('/index.html');
  }, 60_000);

  it('captcha iframe sets captcha', async () => {
    const { session } = await openReal();
    const snap = await session.navigate('http://fixture.test/captcha.html');
    expect(snap.captcha).toBe(true);
  }, 60_000);

  it('the env Chromium is launched with lacks ANTHROPIC_API_KEY', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-secret');
    const seen: LaunchSpec[] = [];
    try {
      const host = createLocalChromiumHost({
        executablePath: CHROMIUM as string,
        launch: (spec) => {
          seen.push(spec);
          return defaultResearchLauncher(spec);
        },
      });
      const proxy = await startEgressProxy();
      cleanups.push(() => proxy.close());
      const s = await host.open({ proxyPort: proxy.port, maxPages: 1 });
      cleanups.push(() => s.close());
      expect(seen[0]?.env).not.toHaveProperty('ANTHROPIC_API_KEY');
    } finally {
      vi.unstubAllEnvs();
    }
  }, 60_000);
});

if (CHROMIUM === undefined || CHROMIUM === '') {
  describe('local Chromium host — real browser (skipped)', () => {
    it.skip(realReason, () => undefined);
  });
}
