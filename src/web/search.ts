/**
 * The web-search provider (Brave). Server-wide: the key is a platform secret,
 * not a business's, and the call goes through the guarded HTTPS client — the
 * address guard, the deadline and the body cap are that client's, not ours.
 *
 * What comes back is an adversary's text (titles and snippets are written by
 * whoever owns the page), so it is normalised to one short line and only
 * http(s) URLs survive. It is a list of candidates for the browsing agent to
 * open, never an instruction.
 *
 * The key travels in one header and nowhere else. No error built here carries
 * the response body, the request, or the key: a `SearchError` has a fixed
 * message per code.
 */
import type { ExternalHttp } from '../external/http.js';
import { toOneLine } from '../util/bidi.js';

/** The platform_credentials ref the key is stored under. */
export const WEB_SEARCH_KEY_REF = 'WEB_SEARCH_KEY';

export const SEARCH_MAX_COUNT = 10;
export const SEARCH_TEXT_MAX_CHARS = 300;
const BRAVE_ENDPOINT = 'https://api.search.brave.com/res/v1/web/search';
const SEARCH_DEADLINE_MS = 15_000;
const SEARCH_MAX_BYTES = 1_048_576;

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

export interface SearchProvider {
  search(query: string, opts: { count: number; lang: 'he' | 'en'; country: string }): Promise<SearchResult[]>;
}

export type SearchErrorCode = 'search_auth' | 'search_failed' | 'search_bad_response';

const MESSAGES: Readonly<Record<SearchErrorCode, string>> = {
  search_auth: 'web search rejected the key',
  search_failed: 'web search failed',
  search_bad_response: 'web search returned an unreadable response',
};

export class SearchError extends Error {
  readonly code: SearchErrorCode;
  constructor(code: SearchErrorCode) {
    super(MESSAGES[code]);
    this.name = 'SearchError';
    this.code = code;
  }
}

function line(value: unknown): string {
  return typeof value === 'string' ? toOneLine(value).slice(0, SEARCH_TEXT_MAX_CHARS) : '';
}

function httpUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (parsed.username !== '' || parsed.password !== '') return null;
    return parsed.href;
  } catch {
    return null;
  }
}

export function createBraveSearch(key: string, http: ExternalHttp): SearchProvider {
  return {
    async search(query, opts) {
      const count = Math.max(1, Math.min(SEARCH_MAX_COUNT, Math.trunc(opts.count)));
      const url = new URL(BRAVE_ENDPOINT);
      url.searchParams.set('q', query);
      url.searchParams.set('count', String(count));
      url.searchParams.set('search_lang', opts.lang);
      url.searchParams.set('country', opts.country);

      let result;
      try {
        result = await http.send({
          method: 'GET',
          url,
          headers: { 'X-Subscription-Token': key, accept: 'application/json' },
          body: null,
          deadlineMs: SEARCH_DEADLINE_MS,
          maxBytes: SEARCH_MAX_BYTES,
        });
      } catch {
        // Nothing of the thrown value is kept: it could echo the request.
        throw new SearchError('search_failed');
      }
      if (result.kind !== 'response') throw new SearchError('search_failed');
      if (result.status === 401 || result.status === 403) throw new SearchError('search_auth');
      if (result.status < 200 || result.status >= 300) throw new SearchError('search_failed');

      let parsed: unknown;
      try {
        parsed = JSON.parse(result.body);
      } catch {
        throw new SearchError('search_bad_response');
      }
      const web = (parsed as { web?: unknown } | null)?.web;
      const raw = (web as { results?: unknown } | null | undefined)?.results;
      if (!Array.isArray(raw)) throw new SearchError('search_bad_response');

      const seen = new Set<string>();
      const out: SearchResult[] = [];
      for (const item of raw as unknown[]) {
        if (typeof item !== 'object' || item === null) continue;
        const entry = item as Record<string, unknown>;
        const href = httpUrl(entry['url']);
        if (href === null || seen.has(href)) continue;
        seen.add(href);
        out.push({ title: line(entry['title']), url: href, snippet: line(entry['description']) });
        if (out.length >= count) break;
      }
      return out;
    },
  };
}
