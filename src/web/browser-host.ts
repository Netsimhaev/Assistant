/**
 * Where the research browser runs (isolated browser part 1, spec §6.2).
 *
 * One interface, one implementation in part 1 (`localChromiumHost`,
 * `local-chromium-host.ts`), so a container or a cloud browser provider can
 * plug in later without touching the agent, the tools or the findings code.
 *
 * Every session is a FRESH browser: no cookies, no storage, no saved
 * passwords, no extensions, no downloads, permissions denied, and every
 * request through the egress proxy whose port the caller passes in. A session
 * is always a research browser (`research: true`): `browser.nav_click` refuses
 * any session that is not one (§6.4), and the type carries the literal so a
 * future action browser cannot satisfy this interface by accident.
 */

export interface PageSnapshot {
  /** The URL the page is on now (after redirects). */
  url: string;
  title: string;
  /** `innerText` of `body`, capped at `PAGE_TEXT_MAX_CHARS`. */
  text: string;
  /** Playwright `ariaSnapshot({ mode: 'ai' })` text — elements carry `[ref=e<n>]`. */
  tree: string;
  /** Every ref present in `tree`. `navClick` accepts only these. */
  refs: ReadonlyMap<string, true>;
  /** The page holds a CAPTCHA iframe (reCAPTCHA, hCaptcha, Cloudflare Turnstile). */
  captcha: boolean;
}

export interface BrowserSession {
  readonly research: true;
  /** `http:`/`https:` only — anything else is `SchemeRefusedError` before the browser sees it. */
  navigate(url: string): Promise<PageSnapshot>;
  snapshot(): Promise<PageSnapshot>;
  /** Click an element by a ref from the LAST snapshot — never a selector or coordinates from the model. */
  navClick(ref: string): Promise<PageSnapshot>;
  screenshot(): Promise<{ png: Buffer; url: string; title: string }>;
  /** One viewport frame for the live view. */
  frame(): Promise<{ jpeg: Buffer; width: number; height: number }>;
  /** A click by the OWNER in the live view — viewport coordinates. */
  clickAt(x: number, y: number): Promise<void>;
  scroll(dy: number): Promise<void>;
  /** url → page text, for every page a snapshot was taken of in this run. */
  visited(): ReadonlyMap<string, string>;
  /** Distinct pages landed on so far (counted against `maxPages`). */
  pages(): number;
  /** Always kills the process tree, whatever state the session is in. */
  close(): Promise<void>;
}

export interface BrowserHost {
  open(opts: { proxyPort: number; maxPages: number }): Promise<BrowserSession>;
}

/** The run tried to land on one page more than `maxPages`. */
export class PageCapError extends Error {
  constructor(readonly maxPages: number) {
    super(`page cap reached (${maxPages})`);
    this.name = 'PageCapError';
  }
}

/** A URL whose scheme is not `http:`/`https:` (or that does not parse). */
export class SchemeRefusedError extends Error {
  constructor(readonly url: string) {
    super('only http and https URLs may be opened');
    this.name = 'SchemeRefusedError';
  }
}

/** `navClick` got a ref that the last snapshot did not contain. */
export class UnknownRefError extends Error {
  constructor(readonly ref: string) {
    super('ref is not in the last snapshot');
    this.name = 'UnknownRefError';
  }
}

/** The watchdog killed the browser for exceeding its memory cap. */
export class BrowserMemoryError extends Error {
  constructor(readonly capMb: number) {
    super(`browser tree over ${capMb}MB — killed`);
    this.name = 'BrowserMemoryError';
  }
}
