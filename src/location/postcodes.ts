import { z } from 'zod';
import { inUk } from '../geo/geo.js';
import type { Logger } from '../util/logger.js';

export const POSTCODES_URL = 'https://api.postcodes.io/';
const TIMEOUT_MS = 10_000;
const CACHE_MS = 24 * 60 * 60_000;
const CACHE_MAX = 2_000;

/** Letters first; then letters, digits, spaces and . , ' & ( ) - as in place names and our own labels. */
const PLACE_NAME = /^[\p{L}][\p{L}\d .,'&()-]{1,78}$/u;
const FULL_POSTCODE = /^[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}$/;
/** Curly and other apostrophes: phones type "King’s Lynn", postcodes.io wants "King's Lynn". */
const APOSTROPHES = /[\u2018\u2019\u02BC\u00B4`]/g;
/** Hints that fit every place we cover, so they say nothing about which one is meant. */
const WHOLE_UK = /^(uk|gb|(the )?united kingdom|(great )?britain)$/;
const OUTCODE = /^[A-Z]{1,2}\d[A-Z\d]?$/;

export interface Place {
  lat: number;
  lon: number;
  /** What we found, for the answer: "TT1 1AA", "TT1" or "York, North Yorkshire". */
  label: string;
  /** Full postcode or outcode, when known. */
  postcode?: string;
}

/** Why a location couldn't be used. Messages are ours and say what to send instead. */
export class LocationError extends Error {
  constructor(
    readonly kind: 'not_found' | 'invalid' | 'upstream',
    message: string,
  ) {
    super(message);
    this.name = 'LocationError';
  }
}

const PostcodeResult = z.object({
  postcode: z.string(),
  latitude: z.number().nullish(),
  longitude: z.number().nullish(),
  admin_district: z.string().nullish(),
});
const OutcodeResult = z.object({
  outcode: z.string(),
  latitude: z.number().nullish(),
  longitude: z.number().nullish(),
  admin_district: z.array(z.string()).nullish(),
});
const PlaceResult = z.object({
  name_1: z.string(),
  country: z.string().nullish(),
  county_unitary: z.string().nullish(),
  region: z.string().nullish(),
  district_borough: z.string().nullish(),
  outcode: z.string().nullish(),
  latitude: z.number().nullish(),
  longitude: z.number().nullish(),
});

/**
 * postcodes.io (ONS and OS open data, no key): postcode, outcode or place name to coordinates.
 * Answers are cached for a day. Coordinates never need it.
 */
export class Postcodes {
  readonly #fetch: typeof fetch;
  readonly #logger: Logger;
  readonly #now: () => number;
  readonly #cache = new Map<string, { place: Place; expires: number }>();

  constructor(options: { fetch?: typeof fetch; logger: Logger; now?: () => number }) {
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#logger = options.logger;
    this.#now = options.now ?? Date.now;
  }

  /** A full postcode ("TT1 1AA"), outcode ("TT1") or UK place name ("York"). */
  async lookup(query: string): Promise<Place> {
    const text = query.trim().replace(/\s+/g, ' ').replace(APOSTROPHES, "'");
    const upper = text.toUpperCase();
    const key = upper;
    const hit = this.#cache.get(key);
    if (hit !== undefined && hit.expires > this.#now()) return hit.place;

    let place: Place | undefined;
    if (FULL_POSTCODE.test(upper)) {
      const body = await this.#get(`postcodes/${encodeURIComponent(upper)}`);
      const r = this.#read(PostcodeResult, body);
      if (r?.latitude != null && r.longitude != null) {
        place = { lat: r.latitude, lon: r.longitude, label: r.postcode, postcode: r.postcode };
      }
    } else if (OUTCODE.test(upper)) {
      const body = await this.#get(`outcodes/${encodeURIComponent(upper)}`);
      const r = this.#read(OutcodeResult, body);
      if (r?.latitude != null && r.longitude != null) {
        place = { lat: r.latitude, lon: r.longitude, label: r.outcode, postcode: r.outcode };
      }
    } else if (PLACE_NAME.test(text)) {
      const { name, hints } = splitPlaceName(text);
      const url = new URL('places', POSTCODES_URL);
      url.searchParams.set('q', name);
      url.searchParams.set('limit', '10');
      const body = await this.#get(url);
      const raw = this.#read(z.array(z.unknown()), body) ?? [];
      // One by one, so a record we can't read doesn't lose the others.
      const results = raw.flatMap((p) => PlaceResult.safeParse(p).data ?? []);
      if (raw.length > 0 && results.length === 0) throw this.#unreadable();
      const usable = results.filter((p) => p.latitude != null && p.longitude != null);
      const r = bestMatch(usable, hints);
      if (r?.latitude != null && r.longitude != null) {
        const where = r.county_unitary ?? r.region;
        place = {
          lat: r.latitude,
          lon: r.longitude,
          label: where == null ? r.name_1 : `${r.name_1}, ${where}`,
          ...(r.outcode == null ? {} : { postcode: r.outcode }),
        };
      }
    } else {
      throw new LocationError(
        'invalid',
        'That is not a UK postcode, outcode or place name. Send a postcode like "SW1A 1AA", an ' +
          'outcode like "SW1A", a town name, or lat and lon.',
      );
    }
    if (place === undefined || !inUk(place.lat, place.lon)) {
      throw new LocationError(
        'not_found',
        `Could not find "${text.slice(0, 60)}". Check the postcode or place name, or send lat and lon.`,
      );
    }
    if (this.#cache.size >= CACHE_MAX) this.#cache.clear();
    this.#cache.set(key, { place, expires: this.#now() + CACHE_MS });
    return place;
  }

  async #get(path: string | URL): Promise<unknown> {
    const url = typeof path === 'string' ? new URL(path, POSTCODES_URL) : path;
    let res: Response;
    try {
      res = await this.#fetch(url, {
        headers: { Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      this.#logger.warn('postcodes.io unreachable', { path: url.pathname.split('/')[1] });
      throw new LocationError(
        'upstream',
        'The postcode lookup service is not answering. Try again, or send lat and lon instead.',
      );
    }
    // Log the endpoint only: the path and query hold the user's postcode or place.
    this.#logger.debug('postcodes.io call', {
      endpoint: url.pathname.split('/')[1],
      status: res.status,
    });
    if (res.status === 404) return { result: null };
    if (!res.ok) {
      throw new LocationError(
        'upstream',
        'The postcode lookup service is not answering. Try again, or send lat and lon instead.',
      );
    }
    try {
      return await res.json();
    } catch {
      throw this.#unreadable();
    }
  }

  /**
   * The `result` of an answer: null when there is no match. An answer without one, or with one
   * that doesn't fit, can't be read, and throws.
   */
  #read<T>(schema: z.ZodType<T>, body: unknown): T | null {
    const result = (body as { result?: unknown } | null)?.result;
    const parsed = schema.nullable().safeParse(result);
    if (!parsed.success) throw this.#unreadable();
    return parsed.data;
  }

  /** Not the same as "not found": the place may well exist. */
  #unreadable(): LocationError {
    this.#logger.warn('postcodes.io sent an answer we could not read');
    return new LocationError(
      'upstream',
      'The postcode lookup service sent an answer that could not be read. Try again, or send lat and lon instead.',
    );
  }

  toJSON(): string {
    return '[Postcodes]';
  }
}

/**
 * "York, North Yorkshire" -> name "York", hints ["North Yorkshire"]. "Newport (Shropshire)" ->
 * name "Newport", hints ["Shropshire"]. postcodes.io searches names only, so the area part is
 * used to pick between results.
 */
export function splitPlaceName(text: string): { name: string; hints: string[] } {
  const hints: string[] = [];
  const withoutBrackets = text.replace(/\(([^()]*)\)/g, (_, inner: string) => {
    hints.push(inner);
    return ' ';
  });
  const [first = '', ...rest] = withoutBrackets.split(',');
  hints.push(...rest);
  const tidy = (s: string) => s.replace(/[()]/g, ' ').replace(/\s+/g, ' ').trim();
  const name = tidy(first);
  return {
    name: name === '' ? tidy(text) : name,
    hints: hints.map(tidy).filter((h) => h !== ''),
  };
}

/**
 * "Newport, Shropshire, UK": the result that fits the most hints, and the first of those when
 * several do. With no useful hint, the first result.
 */
function bestMatch(
  places: readonly z.infer<typeof PlaceResult>[],
  hints: readonly string[],
): z.infer<typeof PlaceResult> | undefined {
  const useful = hints.filter((h) => !WHOLE_UK.test(h.toLowerCase().replaceAll('.', '')));
  const score = (p: z.infer<typeof PlaceResult>) => useful.filter((h) => inArea(p, h)).length;
  let best = places[0];
  for (const p of places) if (best !== undefined && score(p) > score(best)) best = p;
  return best;
}

function inArea(place: z.infer<typeof PlaceResult>, hint: string): boolean {
  const wanted = hint.toLowerCase();
  return [place.county_unitary, place.region, place.district_borough, place.country]
    .filter((v): v is string => typeof v === 'string')
    .some((v) => v.toLowerCase().includes(wanted) || wanted.includes(v.toLowerCase()));
}
