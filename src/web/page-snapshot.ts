/**
 * Pure helpers for the research browser's page snapshot (spec §6.2, §6.4):
 * which requests the context route lets through, which refs a snapshot holds,
 * and which iframe is a CAPTCHA. No browser here — `local-chromium-host.ts`
 * calls these, and they are unit-tested on their own.
 */

/** `innerText` of `body` is cut to this many characters. */
export const PAGE_TEXT_MAX_CHARS = 60_000;
/** The aria tree is cut at a line boundary at or below this many characters. */
export const PAGE_TREE_MAX_CHARS = 40_000;
export const PAGE_TITLE_MAX_CHARS = 500;

export function capText(text: string): string {
  return text.length > PAGE_TEXT_MAX_CHARS ? text.slice(0, PAGE_TEXT_MAX_CHARS) : text;
}

export function capTitle(title: string): string {
  return title.length > PAGE_TITLE_MAX_CHARS ? title.slice(0, PAGE_TITLE_MAX_CHARS) : title;
}

/**
 * Whole lines only: a tree longer than the cap keeps the lines that fit
 * entirely, so a line (and the ref on it) is either fully kept or gone — a
 * ref that was cut off is not clickable, because refs are parsed from the
 * kept part only.
 */
export function capTree(tree: string): string {
  if (tree.length <= PAGE_TREE_MAX_CHARS) return tree;
  const cut = tree.lastIndexOf('\n', PAGE_TREE_MAX_CHARS);
  return cut === -1 ? '' : tree.slice(0, cut);
}

/** The schemes the context route lets through. Everything else is aborted (backstop, not the boundary). */
const ROUTE_SCHEMES: ReadonlySet<string> = new Set(['http:', 'https:', 'data:', 'blob:']);

/** Schemes `navigate` accepts — positively, before Playwright sees the URL. */
const NAVIGATE_SCHEMES: ReadonlySet<string> = new Set(['http:', 'https:']);

function protocolOf(url: string): string | null {
  try {
    return new URL(url).protocol;
  } catch {
    return null;
  }
}

export function routeAllows(url: string): boolean {
  const p = protocolOf(url);
  return p !== null && ROUTE_SCHEMES.has(p);
}

export function navigateAllows(url: string): boolean {
  const p = protocolOf(url);
  return p !== null && NAVIGATE_SCHEMES.has(p);
}

/** Playwright `ai`-mode refs: `e<n>` in the main frame, `f<n>e<n>` inside an iframe. */
const REF_MARKER = /\[ref=((?:f\d+)?e\d+)\]/g;
export const REF_SHAPE = /^(?:f\d+)?e\d+$/;

export function parseRefs(tree: string): ReadonlyMap<string, true> {
  const refs = new Map<string, true>();
  for (const m of tree.matchAll(REF_MARKER)) {
    const ref = m[1];
    if (ref !== undefined) refs.set(ref, true);
  }
  return refs;
}

/**
 * A CAPTCHA iframe, judged on its URL: reCAPTCHA (`www.google.com/recaptcha`,
 * `www.recaptcha.net`), hCaptcha (`hcaptcha.com` and its subdomains) and
 * Cloudflare Turnstile (`challenges.cloudflare.com`). Matched on the parsed
 * host, never as a substring — `hcaptcha.com.evil.example` is not hCaptcha.
 */
export function isCaptchaFrameUrl(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
  const host = u.hostname.toLowerCase();
  if (host === 'www.google.com') return u.pathname === '/recaptcha' || u.pathname.startsWith('/recaptcha/');
  if (host === 'www.recaptcha.net') return true;
  if (host === 'hcaptcha.com' || host.endsWith('.hcaptcha.com')) return true;
  return host === 'challenges.cloudflare.com';
}

/** The page URL without its fragment — `#section` is not a new page. */
export function pageKey(url: string): string {
  const i = url.indexOf('#');
  return i === -1 ? url : url.slice(0, i);
}
