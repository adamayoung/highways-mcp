import { boxAreaKm2, round4, type BBox } from '../geo/geo.js';
import { DAY_MS, HOUR_MS, londonIso, MINUTE_MS } from '../geo/time.js';
import type { TrafficItem } from '../traffic/types.js';
import type { Logger } from '../util/logger.js';
import { type BudgetStatus, type TomTomApi, TomTomBudget } from './budget.js';
import { type Cached, MaxAgeCache } from './cache.js';
import { type RouteQuery, TomTomClient, TomTomError } from './client.js';
import {
  copyrightsCaption,
  hasNoRoutes,
  incidentItems,
  type RouteResult,
  routeResult,
} from './parse.js';

/** TomTom's largest Incident Details box. */
export const MAX_BOX_KM2 = 10_000;
/** Caps on how long a TomTom answer is kept, even if its max-age is longer. */
const INCIDENTS_CAP_MS = 60_000;
const ROUTES_CAP_MS = 120_000;
const ATTRIBUTION_MS = DAY_MS;

/** Used when the Copyrights API can't be reached. TomTom's terms ask for its notice. */
export function fallbackAttribution(now: number): string {
  return `© 1992-${new Date(now).getUTCFullYear()} TomTom. All rights reserved.`;
}

/**
 * Why TomTom can't be asked: no key set, or this server's daily share of the free allowance is
 * used up. Tools answer with National Highways data alone and say so.
 */
export class TomTomUnavailable extends Error {
  constructor(
    readonly kind: 'not_configured' | 'budget',
    readonly api: TomTomApi,
  ) {
    super(kind === 'budget' ? `TomTom ${api} budget used up` : 'TomTom is not configured');
    this.name = 'TomTomUnavailable';
  }
}

export interface TomTomStatus {
  configured: boolean;
  budget: Record<TomTomApi, BudgetStatus>;
  lastCacheControl: Partial<Record<TomTomApi, string>>;
  attributionFetchedAt?: string;
  lastError?: string;
}

export interface TomTomSource {
  readonly configured: boolean;
  /** Incidents in a box (at most MAX_BOX_KM2). One Incident Details request unless cached. */
  incidents(box: BBox, includeFuture: boolean): Promise<Cached<TrafficItem[]>>;
  /** One Calculate Route request unless cached. Undefined when TomTom found no route. */
  route(query: RouteQuery): Promise<Cached<RouteResult | undefined>>;
  /** TomTom's attribution text, fetched from the Copyrights API once a day. */
  attribution(): Promise<string>;
  /** Whether a request for this API would be allowed now. */
  available(api: TomTomApi): boolean;
  status(): TomTomStatus;
}

/**
 * TomTom, called on demand only: no polling and no warming at startup (terms 11.4). Each answer
 * is kept only for its own Cache-Control max-age, so a model asking the same thing twice in a
 * row spends one request. Every real request is counted against the daily budget.
 */
export class TomTomService implements TomTomSource {
  readonly #client: TomTomClient | undefined;
  readonly #budget: TomTomBudget;
  readonly #cache: MaxAgeCache;
  readonly #logger: Logger;
  readonly #now: () => number;
  /** The notice in use, when to ask for it again, and when TomTom last really sent it. */
  #attribution: { text: string; refreshAt: number; fetchedAt?: number } | undefined;
  #attributionLoading: Promise<string> | undefined;
  #lastError: string | undefined;

  constructor(options: {
    apiKey?: string;
    fetch?: typeof fetch;
    logger: Logger;
    now?: () => number;
    dailyIncidents: number;
    dailyRouting: number;
  }) {
    this.#logger = options.logger;
    this.#now = options.now ?? Date.now;
    this.#client =
      options.apiKey === undefined
        ? undefined
        : new TomTomClient({
            apiKey: options.apiKey,
            fetch: options.fetch,
            logger: options.logger,
          });
    this.#budget = new TomTomBudget({
      dailyIncidents: options.dailyIncidents,
      dailyRouting: options.dailyRouting,
      now: this.#now,
    });
    this.#cache = new MaxAgeCache({ now: this.#now });
  }

  get configured(): boolean {
    return this.#client !== undefined;
  }

  available(api: TomTomApi): boolean {
    return this.#client !== undefined && this.#budget.available(api);
  }

  async incidents(box: BBox, includeFuture: boolean): Promise<Cached<TrafficItem[]>> {
    const client = this.#need('incidents');
    if (boxAreaKm2(box) > MAX_BOX_KM2) throw new Error('incident box too large');
    const key = [
      'incidents',
      round4(box.minLat),
      round4(box.minLon),
      round4(box.maxLat),
      round4(box.maxLon),
      includeFuture,
    ].join('|');
    const cached = await this.#cache.get(key, INCIDENTS_CAP_MS, async () => {
      this.#spend('incidents');
      const loaded = await this.#tracked(client.incidents({ box, includeFuture }));
      return { value: incidentItems(loaded.value), maxAgeMs: loaded.maxAgeMs };
    });
    return cached;
  }

  async route(query: RouteQuery): Promise<Cached<RouteResult | undefined>> {
    const client = this.#need('routing');
    const minute = (ms: number | undefined) =>
      ms === undefined ? '' : String(Math.round(ms / MINUTE_MS));
    const key = [
      'route',
      round4(query.from.lat),
      round4(query.from.lon),
      round4(query.to.lat),
      round4(query.to.lon),
      query.arriveAt === undefined ? 'depart' : 'arrive',
      minute(query.arriveAt ?? query.departAt),
    ].join('|');
    return this.#cache.get(key, ROUTES_CAP_MS, async () => {
      this.#spend('routing');
      try {
        const loaded = await this.#tracked(client.route(query));
        const value = routeResult(loaded.value);
        // An answer with routes we can't read is TomTom's (or our parser's) problem, not "no
        // route": only an empty list means there is none.
        if (value === undefined && !hasNoRoutes(loaded.value)) {
          throw new TomTomError('upstream', 'TomTom sent a route we could not read');
        }
        return { value, maxAgeMs: loaded.maxAgeMs };
      } catch (error) {
        if (error instanceof TomTomError && error.kind === 'no_route') return { value: undefined };
        throw error;
      }
    });
  }

  async attribution(): Promise<string> {
    const now = this.#now();
    if (this.#attribution !== undefined && now < this.#attribution.refreshAt) {
      return this.#attribution.text;
    }
    const client = this.#client;
    if (client === undefined || !this.#budget.available('copyrights')) {
      return this.#attribution?.text ?? fallbackAttribution(now);
    }
    this.#attributionLoading ??= (async () => {
      try {
        this.#budget.take('copyrights');
        const loaded = await client.copyrights();
        const caption = copyrightsCaption(loaded.value);
        if (caption === undefined) {
          throw new TomTomError('upstream', 'TomTom sent a copyright notice we could not read');
        }
        // A daily refresh of TomTom's own notice, not a cached Result.
        const text = /all rights reserved/i.test(caption)
          ? caption
          : `${caption} All rights reserved.`;
        this.#attribution = { text, refreshAt: now + ATTRIBUTION_MS, fetchedAt: now };
        return text;
      } catch (error) {
        this.#logger.warn('tomtom copyrights failed', {
          kind: error instanceof TomTomError ? error.kind : 'internal',
        });
        // Try again in an hour rather than on every call.
        const text = this.#attribution?.text ?? fallbackAttribution(now);
        this.#attribution = { ...this.#attribution, text, refreshAt: now + HOUR_MS };
        return text;
      } finally {
        this.#attributionLoading = undefined;
      }
    })();
    return this.#attributionLoading;
  }

  status(): TomTomStatus {
    return {
      configured: this.configured,
      budget: this.#budget.status(),
      lastCacheControl: { ...this.#client?.lastCacheControl },
      ...(this.#attribution?.fetchedAt === undefined
        ? {}
        : { attributionFetchedAt: londonIso(this.#attribution.fetchedAt) }),
      ...(this.#lastError === undefined ? {} : { lastError: this.#lastError }),
    };
  }

  /**
   * The client, or why there is none. The budget is not checked here: an answer still in the
   * cache costs nothing, so it's served after the daily cap. `#spend` checks the budget when a
   * real request is about to go out.
   */
  #need(api: TomTomApi): TomTomClient {
    if (this.#client === undefined) throw new TomTomUnavailable('not_configured', api);
    return this.#client;
  }

  #spend(api: TomTomApi): void {
    if (!this.#budget.take(api)) throw new TomTomUnavailable('budget', api);
  }

  async #tracked<T>(call: Promise<T>): Promise<T> {
    try {
      const value = await call;
      this.#lastError = undefined;
      return value;
    } catch (error) {
      this.#lastError = error instanceof TomTomError ? error.kind : 'internal';
      throw error;
    }
  }

  toJSON(): string {
    return '[TomTomService]';
  }
}
