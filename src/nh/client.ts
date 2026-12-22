import type { Logger } from '../util/logger.js';

export const NH_URL = 'https://api.data.nationalhighways.co.uk/';

/** 10 calls a minute per key (NH FAQ); every page is a call. 6.5 s apart stays under. */
export const REQUEST_SPACING_MS = 6_500;
const TIMEOUT_MS = 30_000;
/** A runaway stop for x-next paging. */
export const MAX_PAGES = 60;

/**
 * Why a National Highways call failed. `auth`: the subscription key was refused (401/403).
 * `rate_limited`: 429. `upstream`: unreachable, 5xx, 400/422 or an answer we can't read.
 * Messages are ours, never NH's.
 */
export class NhError extends Error {
  constructor(
    readonly kind: 'auth' | 'rate_limited' | 'upstream',
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'NhError';
  }
}

export interface NhClientOptions {
  /** Secret: sent as Ocp-Apim-Subscription-Key, never logged. */
  subscriptionKey: string;
  fetch?: typeof fetch;
  logger: Logger;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  spacingMs?: number;
}

interface Page {
  body: unknown;
  next?: URL;
  /** There was a next-page link, but not one `nextUrl` will follow. */
  refused: boolean;
}

/**
 * National Highways' Developer Portal APIs (Closures v2, DVMS, Speed Managed Areas) as DATEX II
 * JSON. One queue for every feed: requests are serial and spaced so the key stays under 10
 * calls a minute. Paging follows the x-next header, on NH's own host only.
 */
export class NhClient {
  readonly #key: string;
  readonly #fetch: typeof fetch;
  readonly #logger: Logger;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #spacingMs: number;
  #lastRequestAt = Number.NEGATIVE_INFINITY;
  #queue: Promise<unknown> = Promise.resolve();
  /** Requests sent since start. */
  requests = 0;

  constructor(options: NhClientOptions) {
    this.#key = options.subscriptionKey;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#logger = options.logger;
    this.#now = options.now ?? Date.now;
    this.#sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.#spacingMs = options.spacingMs ?? REQUEST_SPACING_MS;
  }

  /**
   * Every page of `path` with `params`, in order. `truncated` is true when there was more to come
   * that we didn't get (paging stopped at MAX_PAGES, or the next-page link was one we won't
   * follow), so the pages are not the whole feed.
   */
  async fetchAll(
    path: string,
    params: Record<string, string>,
  ): Promise<{ pages: unknown[]; truncated: boolean }> {
    const first = new URL(path, NH_URL);
    for (const [k, v] of Object.entries(params)) first.searchParams.set(k, v);
    const pages: unknown[] = [];
    let url: URL | undefined = first;
    let truncated = false;
    while (url !== undefined) {
      if (pages.length >= MAX_PAGES) {
        this.#logger.warn('nh paging stopped at the page limit', { path, pages: pages.length });
        truncated = true;
        break;
      }
      const { body, next, refused } = await this.#enqueue(url);
      pages.push(body);
      if (refused) {
        // Not the link itself: it's NH's text, and could hold anything.
        this.#logger.warn('nh next page link refused', { path, pages: pages.length });
        truncated = true;
      }
      url = next;
    }
    return { pages, truncated };
  }

  #enqueue(url: URL): Promise<Page> {
    const run = this.#queue.then(() => this.#get(url));
    this.#queue = run.catch(() => undefined);
    return run;
  }

  async #get(url: URL): Promise<Page> {
    const wait = this.#lastRequestAt + this.#spacingMs - this.#now();
    if (wait > 0) await this.#sleep(wait);
    this.#lastRequestAt = this.#now();
    this.requests++;
    let res: Response;
    try {
      res = await this.#fetch(url, {
        headers: {
          'Ocp-Apim-Subscription-Key': this.#key,
          'X-Response-MediaType': 'application/json',
          Accept: 'application/json',
        },
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      this.#logger.warn('nh unreachable', { path: url.pathname, error: errorName(error) });
      throw new NhError('upstream', 'Could not reach National Highways');
    }
    // Path and status only: the query holds a page cursor and our box, nothing secret, but keep
    // the log small.
    this.#logger.debug('nh call', { path: url.pathname, status: res.status });
    if (res.status === 401 || res.status === 403) {
      throw new NhError('auth', 'National Highways refused the subscription key');
    }
    if (res.status === 429) {
      const retryAfter = Number(res.headers.get('retry-after'));
      throw new NhError(
        'rate_limited',
        'National Highways is rate limiting us',
        Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 60_000,
      );
    }
    if (!res.ok) throw new NhError('upstream', `National Highways answered ${res.status}`);
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      throw new NhError('upstream', 'National Highways sent an answer we could not read');
    }
    const link = res.headers.get('x-next');
    const next = nextUrl(link, url);
    return { body, next, refused: next === undefined && (link ?? '').trim() !== '' };
  }

  toJSON(): string {
    return '[NhClient]';
  }
}

/** The x-next URL, only if it stays on NH's API host over https. */
export function nextUrl(header: string | null, current: URL): URL | undefined {
  if (header === null || header.trim() === '') return undefined;
  const value = header.trim();
  let next: URL;
  try {
    if (/^[\w.~%=+-]+$/.test(value)) {
      // A bare cursor rather than a URL: send it back as pageCursor.
      next = new URL(current);
      next.searchParams.set('pageCursor', value);
    } else {
      next = new URL(value, current);
    }
  } catch {
    return undefined;
  }
  if (next.protocol !== 'https:' || next.host !== new URL(NH_URL).host) return undefined;
  if (next.href === current.href) return undefined;
  return next;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown';
}
