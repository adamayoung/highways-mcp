import type { BBox, Point } from '../geo/geo.js';
import { utcSeconds } from '../geo/time.js';
import type { Logger } from '../util/logger.js';
import type { TomTomApi } from './budget.js';
import { maxAgeMs, type Loaded } from './cache.js';

export const TOMTOM_URL = 'https://api.tomtom.com/';
const TIMEOUT_MS = 15_000;

/**
 * Why a TomTom call failed. `auth`: the key was refused (or the account is over its allowance:
 * TomTom answers 403 for both). `rate_limited`: 429 (queries per second). `no_route`: TomTom
 * found no driving route, or couldn't put a place on a road. `rejected`: any other 400, which
 * is our request being wrong, not the places. `upstream`: unreachable, 5xx or an answer we
 * can't read. Messages are ours, never TomTom's.
 */
export class TomTomError extends Error {
  constructor(
    readonly kind: 'auth' | 'rate_limited' | 'no_route' | 'rejected' | 'upstream',
    message: string,
  ) {
    super(message);
    this.name = 'TomTomError';
  }
}

/** The v5 Incident Details fields we read. */
const INCIDENT_FIELDS =
  '{incidents{type,geometry{type,coordinates},properties{id,iconCategory,magnitudeOfDelay,' +
  'events{description,code,iconCategory},startTime,endTime,from,to,length,delay,roadNumbers,' +
  'timeValidity,probabilityOfOccurrence,numberOfReports,lastReportTime}}}';

export interface IncidentQuery {
  box: BBox;
  /** Also future (planned) incidents, not just those happening now. */
  includeFuture: boolean;
}

export interface RouteQuery {
  from: Point;
  to: Point;
  /** Epoch ms. One of these, or neither for "now". */
  departAt?: number;
  arriveAt?: number;
}

export interface TomTomCall {
  /** The Cache-Control header TomTom sent, for get_data_status. */
  cacheControl?: string;
}

/**
 * TomTom's Traffic Incident Details v5, Calculate Route v1 and Copyrights v2, with plain fetch.
 * The key goes in the query string (v5 has no header option), so URLs are never logged: only
 * the API name and status.
 */
export class TomTomClient {
  readonly #key: string;
  readonly #fetch: typeof fetch;
  readonly #logger: Logger;
  /** Last Cache-Control seen per API, for get_data_status. */
  readonly lastCacheControl: Partial<Record<TomTomApi, string>> = {};

  constructor(options: { apiKey: string; fetch?: typeof fetch; logger: Logger }) {
    this.#key = options.apiKey;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#logger = options.logger;
  }

  incidents(query: IncidentQuery): Promise<Loaded<unknown>> {
    const url = new URL('traffic/services/5/incidentDetails', TOMTOM_URL);
    const b = query.box;
    url.searchParams.set('bbox', [b.minLon, b.minLat, b.maxLon, b.maxLat].map(fixed).join(','));
    url.searchParams.set('fields', INCIDENT_FIELDS);
    url.searchParams.set('language', 'en-GB');
    url.searchParams.set('timeValidityFilter', query.includeFuture ? 'present,future' : 'present');
    return this.#get('incidents', url);
  }

  route(query: RouteQuery): Promise<Loaded<unknown>> {
    const where = [query.from, query.to].map((p) => `${fixed(p.lat)},${fixed(p.lon)}`).join(':');
    const url = new URL(`routing/1/calculateRoute/${where}/json`, TOMTOM_URL);
    url.searchParams.set('traffic', 'true');
    url.searchParams.set('travelMode', 'car');
    url.searchParams.set('routeType', 'fastest');
    url.searchParams.set('computeTravelTimeFor', 'all');
    url.searchParams.set('sectionType', 'traffic');
    url.searchParams.set('routeRepresentation', 'polyline');
    if (query.arriveAt !== undefined) url.searchParams.set('arriveAt', utcSeconds(query.arriveAt));
    else
      url.searchParams.set(
        'departAt',
        query.departAt === undefined ? 'now' : utcSeconds(query.departAt),
      );
    return this.#get('routing', url);
  }

  copyrights(): Promise<Loaded<unknown>> {
    return this.#get('copyrights', new URL('map/2/copyrights/caption.json', TOMTOM_URL));
  }

  async #get(api: TomTomApi, url: URL): Promise<Loaded<unknown>> {
    url.searchParams.set('key', this.#key);
    let res: Response;
    try {
      res = await this.#fetch(url, {
        headers: { Accept: 'application/json', 'Accept-Encoding': 'gzip' },
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      this.#logger.warn('tomtom unreachable', { api, error: errorName(error) });
      throw new TomTomError('upstream', 'Could not reach TomTom');
    }
    const cacheControl = res.headers.get('cache-control');
    if (cacheControl !== null) this.lastCacheControl[api] = cacheControl;
    // API and status only: the URL carries the key and the caller's coordinates.
    this.#logger.info('tomtom call', { api, status: res.status, cacheControl });
    if (res.status === 403 || res.status === 401) {
      throw new TomTomError('auth', 'TomTom refused the API key, or the allowance is used up');
    }
    if (res.status === 429) throw new TomTomError('rate_limited', 'TomTom is rate limiting us');
    if (res.status === 400 && api === 'routing') {
      // Only TomTom's own "no route" codes mean the places are the problem. Its error text is
      // read for the code and never passed on.
      const code = await errorCode(res);
      this.#logger.warn('tomtom rejected a route request', { code: code ?? 'unknown' });
      if (code !== undefined && NO_ROUTE_CODES.has(code)) {
        throw new TomTomError('no_route', 'TomTom found no route');
      }
      throw new TomTomError('rejected', 'TomTom rejected the route request');
    }
    if (!res.ok) throw new TomTomError('upstream', `TomTom answered ${res.status}`);
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      throw new TomTomError('upstream', 'TomTom sent an answer we could not read');
    }
    return { value: body, maxAgeMs: maxAgeMs(cacheControl) };
  }

  toJSON(): string {
    return '[TomTomClient]';
  }
}

/** Calculate Route error codes that mean "no way to drive between those places". */
const NO_ROUTE_CODES = new Set(['NO_ROUTE_FOUND', 'MAP_MATCHING_FAILURE']);

/** `detailedError.code` (or `error.code`) from a TomTom error body, if it is a plain code. */
async function errorCode(res: Response): Promise<string | undefined> {
  try {
    const body = (await res.json()) as {
      detailedError?: { code?: unknown };
      error?: { code?: unknown };
    } | null;
    const code = body?.detailedError?.code ?? body?.error?.code;
    return typeof code === 'string' && /^[A-Z_]{1,40}$/.test(code) ? code : undefined;
  } catch {
    return undefined;
  }
}

function fixed(n: number): string {
  return n.toFixed(5);
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown';
}
