/**
 * The local research browser (isolated browser part 1, spec §6.2, §6.4): a
 * FRESH headless Chromium for every run, on the server itself.
 *
 * What holds it in, stated positively:
 *
 *  - **Every request through our egress proxy.** Chromium is started with
 *    `--proxy-server=http://127.0.0.1:<port>` and
 *    `--proxy-bypass-list=<-loopback>`. Chromium bypasses the proxy for
 *    loopback by default; `<-loopback>` removes that implicit bypass, so a
 *    page asking for `localhost` reaches the proxy and the proxy refuses it.
 *    There is no other bypass entry. The flags are passed as raw args and NOT
 *    through Playwright's `proxy` option, because that path consults a Node
 *    env var (`PLAYWRIGHT_DISABLE_FORCED_CHROMIUM_PROXIED_LOOPBACK`) that would
 *    silently re-open loopback. WebRTC is held to proxied UDP only (none), and
 *    QUIC is off, so nothing leaves on a path the proxy does not see.
 *  - **Env allowlist** (`chromiumChildEnv`, shared with the PDF printer):
 *    Chromium never sees `ANTHROPIC_API_KEY`, `DATABASE_URL` or any secret.
 *  - **A fresh, empty profile.** `launchServer` runs on a temporary user-data
 *    directory Playwright deletes when the browser goes; the context is a new
 *    incognito-like context: no cookies, storage, saved passwords or
 *    extensions. `acceptDownloads: false`, `permissions: []`, service workers
 *    blocked, viewport 1280×900, locale `he-IL`, a regular Chrome User-Agent.
 *  - **A route on the context** aborts every request that is not
 *    `http(s):`/`data:`/`blob:` (backstop, not the boundary), and `navigate`
 *    refuses anything but `http(s):` before Playwright sees it.
 *  - **A page cap.** Each `navigate`/`navClick` that lands on a URL not yet
 *    counted counts one page; one past `maxPages` is `PageCapError` (refused
 *    before loading when the URL is known in advance, i.e. for `navigate`).
 *  - **`navClick` takes only a ref from the last snapshot** — never a selector
 *    or coordinates from the model.
 *  - **Memory.** The RSS tree watchdog of `chromium.ts` (Linux only) kills the
 *    whole tree over the cap; the session then fails every call with
 *    `BrowserMemoryError`. `close()` always kills the tree, also after a
 *    graceful close (bounded by `closeTimeoutMs`).
 *
 * JavaScript is ON — real sites do not work without it. That is the
 * difference from PDF printing, and why isolation rests on the network and
 * the environment, not on turning script off.
 *
 * Popups (`target=_blank`, `window.open`) are closed as they open: the run
 * has one page, the one the agent sees.
 *
 * Structure for testability: the host is built by `createLocalChromiumHost`
 * over an injectable launcher. The real one (`defaultResearchLauncher`) wraps
 * Playwright objects into the narrow `HostPage`/`HostContext` shapes below,
 * so everything above them is tested with a fake.
 */
import { chromium, type Page } from 'playwright-core';
import { config } from '../config.js';
import {
  CLOSE_TIMEOUT_MS,
  RSS_SAMPLE_INTERVAL_MS,
  chromiumChildEnv,
  defaultTreeSampler,
  killTree,
  startTreeWatchdog,
} from '../production/chromium.js';
import {
  BrowserMemoryError,
  PageCapError,
  SchemeRefusedError,
  UnknownRefError,
  type BrowserHost,
  type BrowserSession,
  type PageSnapshot,
} from './browser-host.js';
import { PAGE_TEXT_MAX_CHARS, REF_SHAPE, isCaptchaFrameUrl, navigateAllows, pageKey, parseRefs, routeAllows } from './page-snapshot.js';

export { PAGE_TEXT_MAX_CHARS, isCaptchaFrameUrl, parseRefs, routeAllows } from './page-snapshot.js';

export const VIEWPORT = { width: 1280, height: 900 } as const;
export const NAV_TIMEOUT_MS = 30_000;
export const CLICK_TIMEOUT_MS = 10_000;
export const LAUNCH_TIMEOUT_MS = 30_000;
export const SCREENSHOT_TIMEOUT_MS = 15_000;
const MAX_SCROLL = 10_000;
const FRAME_JPEG_QUALITY = 60;

// ---------------------------------------------------------------------------
// The narrow browser shapes the session needs. The real launcher adapts
// Playwright to these; tests supply fakes.
// ---------------------------------------------------------------------------

export interface HostRoute {
  url(): string;
  abort(): Promise<void>;
  continue(): Promise<void>;
}

export interface HostPage {
  goto(url: string): Promise<void>;
  url(): string;
  title(): Promise<string>;
  bodyText(): Promise<string>;
  /** `ariaSnapshot({ mode: 'ai' })`. */
  ariaTree(): Promise<string>;
  /** URL of every frame plus the `src` of every `<iframe>` element. */
  frameSources(): Promise<string[]>;
  clickRef(ref: string): Promise<void>;
  /** Wait for whatever the last action started to reach DOMContentLoaded (bounded, never throws). */
  settle(): Promise<void>;
  screenshotPng(): Promise<Buffer>;
  screenshotJpeg(): Promise<Buffer>;
  mouseClick(x: number, y: number): Promise<void>;
  wheel(dy: number): Promise<void>;
}

export interface HostContext {
  /** Installs a `**` route; the handler decides continue/abort. */
  route(handler: (route: HostRoute) => Promise<void>): Promise<void>;
  newPage(): Promise<HostPage>;
}

export interface ContextSpec {
  acceptDownloads: false;
  permissions: string[];
  viewport: { width: number; height: number };
  locale: string;
  serviceWorkers: 'block';
  userAgent: string;
}

export interface LaunchSpec {
  executablePath: string;
  args: string[];
  env: Record<string, string>;
  timeoutMs: number;
}

export interface LaunchedBrowser {
  pid: number | undefined;
  /** Chromium version, e.g. `131.0.6778.85`. */
  version(): string;
  newContext(spec: ContextSpec): Promise<HostContext>;
  close(): Promise<void>;
  /** SIGKILL the whole tree. Must not throw. */
  kill(): void;
}

export type ResearchBrowserLauncher = (spec: LaunchSpec) => Promise<LaunchedBrowser>;

// ---------------------------------------------------------------------------
// The real launcher.
// ---------------------------------------------------------------------------

function wrapPage(page: Page): HostPage {
  return {
    goto: async (url) => {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
    },
    url: () => page.url(),
    title: () => page.title(),
    bodyText: async () => {
      const text: unknown = await page.evaluate('document.body ? document.body.innerText : ""');
      return typeof text === 'string' ? text : '';
    },
    ariaTree: () => page.ariaSnapshot({ mode: 'ai' }),
    frameSources: async () => {
      const fromFrames = page.frames().map((f) => f.url());
      const fromTags: unknown = await page.evaluate("Array.from(document.querySelectorAll('iframe')).map((f) => f.src)");
      const tags = Array.isArray(fromTags) ? fromTags.filter((x): x is string => typeof x === 'string') : [];
      return [...fromFrames, ...tags];
    },
    clickRef: async (ref) => {
      await page.getByRef(ref).click({ timeout: CLICK_TIMEOUT_MS });
    },
    settle: async () => {
      await page.waitForLoadState('domcontentloaded', { timeout: NAV_TIMEOUT_MS }).catch(() => undefined);
    },
    screenshotPng: () => page.screenshot({ type: 'png', timeout: SCREENSHOT_TIMEOUT_MS }),
    screenshotJpeg: () => page.screenshot({ type: 'jpeg', quality: FRAME_JPEG_QUALITY, timeout: SCREENSHOT_TIMEOUT_MS }),
    mouseClick: (x, y) => page.mouse.click(x, y),
    wheel: (dy) => page.mouse.wheel(0, dy),
  };
}

/** Starts Chromium with `launchServer` (so the watchdog knows its PID) and connects. */
export const defaultResearchLauncher: ResearchBrowserLauncher = async (spec) => {
  const server = await chromium.launchServer({
    executablePath: spec.executablePath,
    args: process.env['CHROMIUM_NO_SANDBOX'] === '1' ? [...spec.args, '--no-sandbox'] : spec.args,
    env: spec.env,
    timeout: spec.timeoutMs,
  });
  const pid = server.process().pid;
  const kill = () => {
    void killTree(pid, () => server.kill()).catch(() => undefined);
  };
  let browser: Awaited<ReturnType<typeof chromium.connect>>;
  try {
    browser = await chromium.connect(server.wsEndpoint(), { timeout: spec.timeoutMs });
  } catch (err) {
    kill();
    throw err;
  }
  const connected = browser;
  return {
    pid,
    kill,
    version: () => connected.version(),
    close: async () => {
      await connected.close().catch(() => undefined);
      await server.close();
    },
    newContext: async (cs) => {
      const ctx = await connected.newContext({ ...cs });
      let main: Page | undefined;
      ctx.on('page', (p) => {
        if (main !== undefined && p !== main) void p.close().catch(() => undefined);
      });
      return {
        route: async (handler) => {
          await ctx.route('**', (route) =>
            handler({
              url: () => route.request().url(),
              abort: () => route.abort(),
              continue: () => route.continue(),
            }),
          );
        },
        newPage: async () => {
          const page = await ctx.newPage();
          main = page;
          return wrapPage(page);
        },
      };
    },
  };
};

// ---------------------------------------------------------------------------
// The host.
// ---------------------------------------------------------------------------

export interface LocalChromiumHostOptions {
  /** Defaults to `config.chromiumPath` (`DOCUMENT_CHROMIUM_PATH`). */
  executablePath?: string;
  launch?: ResearchBrowserLauncher;
  /** Tree RSS in bytes; `null` = no memory cap. Default: `/proc` on Linux, none elsewhere. */
  sampleTreeRss?: ((pid: number) => Promise<number | null>) | null;
  /** Defaults to `config.chromiumRssCapMb`. */
  rssCapMb?: number;
  sampleIntervalMs?: number;
  closeTimeoutMs?: number;
}

/** The Chromium flags of a research browser. Exported for the tests. */
export function researchBrowserArgs(proxyPort: number): string[] {
  return [
    `--proxy-server=http://127.0.0.1:${proxyPort}`,
    '--proxy-bypass-list=<-loopback>',
    '--disable-quic',
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--disable-extensions',
    '--disable-sync',
    '--disable-component-update',
    '--disable-background-networking',
    '--no-first-run',
    '--no-default-browser-check',
  ];
}

function regularUserAgent(version: string): string {
  const major = /^(\d+)\./.exec(version)?.[1] ?? '131';
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

function finiteIn(n: number, lo: number, hi: number): boolean {
  return Number.isFinite(n) && n >= lo && n <= hi;
}

async function closeBounded(close: () => Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<void>((r) => {
    timer = setTimeout(r, ms);
  });
  await Promise.race([close().catch(() => undefined), timedOut]);
  if (timer !== undefined) clearTimeout(timer);
}

export function createLocalChromiumHost(options: LocalChromiumHostOptions = {}): BrowserHost {
  const launch = options.launch ?? defaultResearchLauncher;
  return {
    async open({ proxyPort, maxPages }): Promise<BrowserSession> {
      const executablePath = options.executablePath ?? config.chromiumPath ?? '';
      if (executablePath === '') throw new Error('DOCUMENT_CHROMIUM_PATH is not set — no browser to research with');
      if (!Number.isInteger(proxyPort) || proxyPort < 1 || proxyPort > 65_535) throw new Error('proxyPort must be a TCP port');
      if (!Number.isInteger(maxPages) || maxPages < 1) throw new Error('maxPages must be a positive integer');

      const engine = await launch({
        executablePath,
        args: researchBrowserArgs(proxyPort),
        env: chromiumChildEnv(),
        timeoutMs: LAUNCH_TIMEOUT_MS,
      });

      let closed = false;
      let killed = false;
      let memoryKilled = false;
      const capMb = options.rssCapMb ?? config.chromiumRssCapMb;
      const killOnce = () => {
        if (killed) return;
        killed = true;
        try {
          engine.kill();
        } catch {
          // kill must not throw
        }
      };

      let watchdog: ReturnType<typeof setInterval> | undefined;
      const sample = options.sampleTreeRss !== undefined ? options.sampleTreeRss : defaultTreeSampler();
      if (sample !== null && engine.pid !== undefined) {
        watchdog = startTreeWatchdog(engine.pid, sample, capMb * 1024 * 1024, options.sampleIntervalMs ?? RSS_SAMPLE_INTERVAL_MS, () => {
          if (closed || memoryKilled) return;
          memoryKilled = true;
          killOnce();
        });
      }

      let page: HostPage;
      try {
        const context = await engine.newContext({
          acceptDownloads: false,
          permissions: [],
          viewport: { ...VIEWPORT },
          locale: 'he-IL',
          serviceWorkers: 'block',
          userAgent: regularUserAgent(engine.version()),
        });
        await context.route(async (route) => {
          if (routeAllows(route.url())) await route.continue();
          else await route.abort();
        });
        page = await context.newPage();
      } catch (err) {
        if (watchdog !== undefined) clearInterval(watchdog);
        closed = true;
        killOnce();
        throw err;
      }

      const counted = new Set<string>();
      const visited = new Map<string, string>();
      let lastRefs: ReadonlyMap<string, true> = new Map();

      const usable = () => {
        if (memoryKilled) throw new BrowserMemoryError(capMb);
        if (closed) throw new Error('browser session is closed');
      };

      /** Counts the page the browser is on now; one past the cap throws. */
      const countLanded = () => {
        const key = pageKey(page.url());
        if (counted.has(key)) return;
        if (counted.size >= maxPages) throw new PageCapError(maxPages);
        counted.add(key);
      };

      const snapshot = async (): Promise<PageSnapshot> => {
        usable();
        const url = page.url();
        const [title, rawText, tree, frames] = await Promise.all([page.title(), page.bodyText(), page.ariaTree(), page.frameSources()]);
        usable();
        const text = rawText.length > PAGE_TEXT_MAX_CHARS ? rawText.slice(0, PAGE_TEXT_MAX_CHARS) : rawText;
        const refs = parseRefs(tree);
        lastRefs = refs;
        visited.set(url, text);
        return { url, title, text, tree, refs, captcha: frames.some(isCaptchaFrameUrl) };
      };

      return {
        research: true,
        async navigate(url) {
          usable();
          if (!navigateAllows(url)) throw new SchemeRefusedError(url);
          const key = pageKey(new URL(url).href);
          if (!counted.has(key) && counted.size >= maxPages) throw new PageCapError(maxPages);
          await page.goto(url);
          usable();
          countLanded();
          return snapshot();
        },
        snapshot,
        async navClick(ref) {
          usable();
          if (!REF_SHAPE.test(ref) || !lastRefs.has(ref)) throw new UnknownRefError(ref);
          await page.clickRef(ref);
          await page.settle();
          usable();
          countLanded();
          return snapshot();
        },
        async screenshot() {
          usable();
          const png = await page.screenshotPng();
          return { png, url: page.url(), title: await page.title() };
        },
        async frame() {
          usable();
          return { jpeg: await page.screenshotJpeg(), width: VIEWPORT.width, height: VIEWPORT.height };
        },
        async clickAt(x, y) {
          usable();
          if (!finiteIn(x, 0, VIEWPORT.width) || !finiteIn(y, 0, VIEWPORT.height)) throw new Error('click outside the viewport');
          await page.mouseClick(x, y);
        },
        async scroll(dy) {
          usable();
          if (!finiteIn(dy, -MAX_SCROLL, MAX_SCROLL)) throw new Error('scroll out of range');
          await page.wheel(dy);
        },
        visited: () => new Map(visited),
        pages: () => counted.size,
        async close() {
          if (watchdog !== undefined) clearInterval(watchdog);
          if (closed) {
            killOnce();
            return;
          }
          closed = true;
          if (!killed) await closeBounded(() => engine.close(), options.closeTimeoutMs ?? CLOSE_TIMEOUT_MS);
          killOnce();
        },
      };
    },
  };
}

/** The production host: `DOCUMENT_CHROMIUM_PATH`, the real launcher, the Linux RSS cap. */
export const localChromiumHost: BrowserHost = createLocalChromiumHost();
