import type { BBox } from '../geo/geo.js';
import { HOUR_MS, londonIso, MINUTE_MS, nhDateTime } from '../geo/time.js';
import type { Sign, TrafficItem } from '../traffic/types.js';
import type { Logger } from '../util/logger.js';
import { type NhClient, NhError } from './client.js';
import { dedupeItems } from '../traffic/dedupe.js';
import { signs, situationItems } from './parse.js';

export type FeedName =
  'closures_unplanned' | 'speed_unplanned' | 'signs' | 'closures_planned' | 'speed_planned';

/** Load order at startup: live feeds first, then the national planned ones. */
export const FEEDS: readonly FeedName[] = [
  'closures_unplanned',
  'speed_unplanned',
  'signs',
  'closures_planned',
  'speed_planned',
];

interface FeedSpec {
  path: string;
  everyMs: number;
  params(now: number, box: BBox | undefined): Record<string, string>;
}

/**
 * How far back the live feeds ask. Unplanned records carry a placeholder end 15 minutes after
 * their start, so if NH filters on that, a window of a few hours would lose a closure that has
 * been running longer than the window. A day covers any incident still worth showing; records
 * that are over come back "suspended" or past their end and are dropped when parsed.
 */
const LIVE_LOOKBACK_MS = 24 * HOUR_MS;

const liveWindow = (now: number) => ({
  startDateTime: nhDateTime(now - LIVE_LOOKBACK_MS),
  endDateTime: nhDateTime(now + 2 * HOUR_MS),
});
const plannedWindow = (now: number) => ({
  startDateTime: nhDateTime(now),
  endDateTime: nhDateTime(now + 14 * 24 * HOUR_MS),
});

const SPECS: Record<FeedName, FeedSpec> = {
  closures_unplanned: {
    path: 'roads/v2.0/closures',
    everyMs: 5 * MINUTE_MS,
    params: (now) => ({ closureType: 'unplanned', ...liveWindow(now) }),
  },
  speed_unplanned: {
    path: 'sma/v1.0/speedManagedAreas',
    everyMs: 5 * MINUTE_MS,
    params: (now) => ({ speedRestrictionType: 'unplanned', ...liveWindow(now) }),
  },
  signs: {
    path: 'dvms/v1.0/vms',
    everyMs: 3 * MINUTE_MS,
    // DVMS is the only feed with a server-side box, and it's lat,lon order (TomTom is lon,lat).
    // Without a box (no home location or NH_DVMS_BBOX) the whole network is pulled, less often.
    params: (_now, box): Record<string, string> =>
      box === undefined
        ? {}
        : {
            bBox: [box.minLat, box.minLon, box.maxLat, box.maxLon]
              .map((n) => n.toFixed(4))
              .join(','),
          },
  },
  closures_planned: {
    path: 'roads/v2.0/closures',
    everyMs: 30 * MINUTE_MS,
    params: (now) => ({ closureType: 'planned', ...plannedWindow(now) }),
  },
  speed_planned: {
    path: 'sma/v1.0/speedManagedAreas',
    everyMs: 60 * MINUTE_MS,
    params: (now) => ({ speedRestrictionType: 'planned', ...plannedWindow(now) }),
  },
};

/** How often the national (no-box) signs pull runs: it may be many pages. */
export const NATIONAL_SIGNS_EVERY_MS = 10 * MINUTE_MS;

function everyMs(feed: FeedName, box: BBox | undefined): number {
  return feed === 'signs' && box === undefined ? NATIONAL_SIGNS_EVERY_MS : SPECS[feed].everyMs;
}

/** A feed is stale once it has missed a few refreshes (and at least 20 minutes). */
export function staleAfterMs(feed: FeedName): number {
  return Math.max(20 * MINUTE_MS, everyMs(feed, undefined) * 2.5);
}

/** Back off this long after NH refuses the key for a product, so a bad key spends few calls. */
const AUTH_BACKOFF_MS = 30 * MINUTE_MS;
const FAILURE_RETRY_MS = 2 * MINUTE_MS;

export interface FeedStatus {
  loaded: boolean;
  lastSuccess?: number;
  lastAttempt?: number;
  records?: number;
  pages?: number;
  /** The last load didn't get every page (see NhClient.fetchAll), so records are missing. */
  truncated?: boolean;
  lastError?: 'auth' | 'rate_limited' | 'upstream' | 'config';
  /** Signs only: pulled for the whole network (no box). */
  national?: boolean;
}

export interface FeedSnapshot<T> {
  data: T[];
  asOf: number;
  /** Signs only: the area they were pulled for. Undefined means the whole network. */
  box?: BBox;
}

/** Thrown by tools while the feeds they need haven't loaded. */
export class NhDataError extends Error {
  constructor(readonly kind: 'warming' | 'not_configured' | 'unavailable') {
    super(`National Highways data ${kind}`);
    this.name = 'NhDataError';
  }
}

export interface NhSource {
  readonly configured: boolean;
  /** The last good snapshot of a situation feed, or undefined while it hasn't loaded. */
  items(feed: Exclude<FeedName, 'signs'>): FeedSnapshot<TrafficItem> | undefined;
  signs(): FeedSnapshot<Sign> | undefined;
  status(): Partial<Record<FeedName, FeedStatus>>;
}

/**
 * National Highways feeds polled in the background and held in memory, like tv-mcp's EPG
 * store. NH data is OGL-licensed, so unlike TomTom it may be held. One client queue spaces every
 * request, so all feeds together stay under 10 calls a minute. A failed poll keeps the last good
 * snapshot; tools say how old it is.
 */
export class NhStore implements NhSource {
  readonly #client: NhClient | undefined;
  readonly #logger: Logger;
  readonly #now: () => number;
  #box: BBox | undefined;
  readonly #feeds: Partial<Record<FeedName, FeedSnapshot<unknown>>> = {};
  readonly #status: Partial<Record<FeedName, FeedStatus>> = {};
  readonly #due: Partial<Record<FeedName, number>> = {};
  #timer: NodeJS.Timeout | undefined;
  #running = false;
  #stopped = false;

  constructor(options: {
    client?: NhClient;
    logger: Logger;
    now?: () => number;
    /** The DVMS box. Without one, signs are pulled for the whole network every 10 minutes. */
    box?: BBox;
  }) {
    this.#client = options.client;
    this.#logger = options.logger;
    this.#now = options.now ?? Date.now;
    this.#box = options.box;
    for (const feed of FEEDS) {
      if (this.#enabled(feed)) this.#status[feed] = { loaded: false };
    }
  }

  get configured(): boolean {
    return this.#client !== undefined;
  }

  /** Set the DVMS box later (it's derived from the home location, which needs a lookup). */
  setBox(box: BBox): void {
    this.#box = box;
    this.#due.signs = this.#now();
    this.#kick(0);
  }

  #enabled(_feed: FeedName): boolean {
    return this.#client !== undefined;
  }

  /** Load every feed now (live ones first), then keep each on its schedule. */
  start(): void {
    if (this.#client === undefined) {
      this.#logger.warn('national highways polling off: no NH_SUBSCRIPTION_KEY');
      return;
    }
    const now = this.#now();
    for (const feed of FEEDS) this.#due[feed] = now;
    this.#kick(0);
  }

  stop(): void {
    this.#stopped = true;
    if (this.#timer !== undefined) clearTimeout(this.#timer);
  }

  #kick(delayMs: number): void {
    if (this.#stopped || this.#running) return;
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => void this.#loop(), Math.max(0, delayMs));
    this.#timer.unref();
  }

  async #loop(): Promise<void> {
    if (this.#running) return;
    this.#running = true;
    try {
      for (;;) {
        if (this.#stopped) return;
        const next = this.#nextDue();
        if (next === undefined) return;
        const wait = next.at - this.#now();
        if (wait > 0) {
          this.#running = false;
          this.#kick(wait);
          return;
        }
        await this.refresh(next.feed);
      }
    } finally {
      this.#running = false;
    }
  }

  #nextDue(): { feed: FeedName; at: number } | undefined {
    let best: { feed: FeedName; at: number } | undefined;
    for (const feed of FEEDS) {
      const at = this.#due[feed];
      if (at === undefined || !this.#enabled(feed)) continue;
      // FEEDS order breaks ties, so the live feeds load first.
      if (best === undefined || at < best.at) best = { feed, at };
    }
    return best;
  }

  /** Poll one feed now. Never throws: failures are recorded in its status. */
  async refresh(feed: FeedName): Promise<void> {
    const client = this.#client;
    if (client === undefined || !this.#enabled(feed)) return;
    const spec = SPECS[feed];
    const started = this.#now();
    // The box as it is now: setBox can change it while this pull is still running.
    const box = this.#box;
    const status: FeedStatus = (this.#status[feed] ??= { loaded: false });
    status.lastAttempt = started;
    try {
      const { pages, truncated } = await client.fetchAll(spec.path, spec.params(started, box));
      const now = this.#now();
      const data: { id: string }[] =
        feed === 'signs'
          ? dedupe(pages.flatMap((page) => signs(page)))
          : dedupeItems(
              dedupe(
                pages.flatMap((page) =>
                  situationItems(page, { planned: feed.endsWith('_planned'), now }),
                ),
              ),
            );
      this.#feeds[feed] =
        feed === 'signs' && box !== undefined ? { data, asOf: now, box } : { data, asOf: now };
      if (feed === 'signs') status.national = box === undefined;
      Object.assign(status, {
        loaded: true,
        lastSuccess: now,
        records: data.length,
        pages: pages.length,
      });
      if (truncated) status.truncated = true;
      else delete status.truncated;
      delete status.lastError;
      this.#due[feed] = started + everyMs(feed, this.#box);
      this.#logger.info('nh feed loaded', {
        feed,
        records: data.length,
        pages: pages.length,
        ...(truncated ? { truncated } : {}),
        ms: now - started,
      });
    } catch (error) {
      const kind = error instanceof NhError ? error.kind : 'upstream';
      status.lastError = kind;
      const retry =
        kind === 'auth'
          ? AUTH_BACKOFF_MS
          : error instanceof NhError && error.retryAfterMs !== undefined
            ? error.retryAfterMs
            : Math.min(everyMs(feed, this.#box), FAILURE_RETRY_MS);
      const until = this.#now() + retry;
      this.#due[feed] = until;
      // A 429 is about the key, which every feed shares, so hold them all back: otherwise the
      // next due feed calls again 6.5 s later, ignoring Retry-After. A refused key may be refused
      // for one product only (NH subscriptions are per product), so hold back just the feeds on
      // the same endpoint. A feed held back never gets to fail itself, so it takes the reason.
      if (kind === 'auth' || kind === 'rate_limited') {
        for (const other of FEEDS) {
          const due = this.#due[other];
          if (due === undefined || due >= until) continue;
          if (kind === 'auth' && SPECS[other].path !== spec.path) continue;
          this.#due[other] = until;
          (this.#status[other] ??= { loaded: false }).lastError = kind;
        }
      }
      this.#logger.warn('nh feed failed', { feed, kind, retryInSeconds: Math.round(retry / 1000) });
    }
  }

  items(feed: Exclude<FeedName, 'signs'>): FeedSnapshot<TrafficItem> | undefined {
    return this.#feeds[feed] as FeedSnapshot<TrafficItem> | undefined;
  }

  signs(): FeedSnapshot<Sign> | undefined {
    return this.#feeds.signs as FeedSnapshot<Sign> | undefined;
  }

  status(): Partial<Record<FeedName, FeedStatus>> {
    return structuredClone(this.#status);
  }
}

function dedupe<T extends { id: string }>(data: T[]): T[] {
  const seen = new Map<string, T>();
  for (const item of data) seen.set(item.id, item);
  return [...seen.values()];
}

/** A fixed source for tests and local runs. */
export class StaticNhSource implements NhSource {
  readonly configured: boolean;
  readonly #feeds: Partial<Record<FeedName, FeedSnapshot<unknown>>>;

  constructor(feeds: Partial<Record<FeedName, FeedSnapshot<unknown>>>, configured = true) {
    this.#feeds = feeds;
    this.configured = configured;
  }

  items(feed: Exclude<FeedName, 'signs'>): FeedSnapshot<TrafficItem> | undefined {
    return this.#feeds[feed] as FeedSnapshot<TrafficItem> | undefined;
  }

  signs(): FeedSnapshot<Sign> | undefined {
    return this.#feeds.signs as FeedSnapshot<Sign> | undefined;
  }

  status(): Partial<Record<FeedName, FeedStatus>> {
    const out: Partial<Record<FeedName, FeedStatus>> = {};
    for (const feed of FEEDS) {
      const f = this.#feeds[feed];
      if (f !== undefined)
        out[feed] = { loaded: true, lastSuccess: f.asOf, records: f.data.length };
    }
    return out;
  }
}

/** Status in the shape get_data_status shows. */
export function feedStatusView(status: FeedStatus | undefined, now: number, feed: FeedName) {
  if (status === undefined) return { enabled: false };
  const stale = status.lastSuccess === undefined || now - status.lastSuccess > staleAfterMs(feed);
  return {
    loaded: status.loaded,
    ...(status.lastSuccess === undefined ? {} : { lastSuccess: londonIso(status.lastSuccess) }),
    ...(status.records === undefined ? {} : { records: status.records }),
    ...(status.pages === undefined ? {} : { pages: status.pages }),
    ...(status.truncated === true ? { truncated: true } : {}),
    ...(status.loaded && stale ? { stale: true } : {}),
    ...(status.lastError === undefined ? {} : { lastError: status.lastError }),
    refreshEveryMinutes:
      (feed === 'signs' && status.national === true
        ? NATIONAL_SIGNS_EVERY_MS
        : SPECS[feed].everyMs) / MINUTE_MS,
  };
}
