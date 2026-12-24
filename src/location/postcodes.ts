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
/** postcodes.io's most: the best-known place with a name need not be among the first few. */
const PLACES_LIMIT = 100;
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
  name_2: z.string().nullish(),
  local_type: z.string().nullish(),
  country: z.string().nullish(),
  county_unitary: z.string().nullish(),
  region: z.string().nullish(),
  district_borough: z.string().nullish(),
  outcode: z.string().nullish(),
  latitude: z.number().nullish(),
  longitude: z.number().nullish(),
});
type PlaceRecord = z.infer<typeof PlaceResult>;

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
      url.searchParams.set('limit', String(PLACES_LIMIT));
      const body = await this.#get(url);
      const raw = this.#read(z.array(z.unknown()), body) ?? [];
      // One by one, so a record we can't read doesn't lose the others.
      const results = raw.flatMap((p) => PlaceResult.safeParse(p).data ?? []);
      if (raw.length > 0 && results.length === 0) throw this.#unreadable();
      const r = choosePlace(results, name, hints);
      if (r?.latitude != null && r.longitude != null) {
        place = {
          lat: r.latitude,
          lon: r.longitude,
          label: placeLabel(r),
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

function placeLabel(p: PlaceRecord): string {
  const where = p.county_unitary ?? p.region;
  return where == null ? p.name_1 : `${p.name_1}, ${where}`;
}

/** Lower case, no apostrophes, single spaces for other punctuation: "King's Lynn" = "Kings Lynn". */
function words(text: string): string {
  return text
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

const hasWords = (text: string, part: string) => ` ${text} `.includes(` ${part} `);

/** Words in area names that don't identify the area on their own. */
const COMMON_WORDS = new Set(
  'north south east west northern southern eastern western city county of the and upon'.split(' '),
);
/** Areas too big to say which of several places is meant, when nothing else given fits. */
const COUNTRIES = new Set(['england', 'wales', 'scotland', 'northern ireland']);

/**
 * How well a place fits an area: 2 for the area's own name, 1 for a shared word, 0 for neither.
 * The shared word is for historic counties: York is its own authority, in the region "Yorkshire
 * and the Humber", but people write "York, North Yorkshire".
 */
function areaFit(p: PlaceRecord, area: string): number {
  const fields = [p.county_unitary, p.district_borough, p.region, p.country]
    .filter((field) => field != null)
    .map(words)
    .filter((field) => field !== '');
  if (fields.some((field) => hasWords(field, area) || hasWords(area, field))) return 2;
  const telling = area.split(' ').filter((word) => !COMMON_WORDS.has(word));
  return fields.some((field) => telling.some((word) => hasWords(field, word))) ? 1 : 0;
}

const SIZES = ['city', 'town', 'suburban area', 'village', 'hamlet'];

/**
 * The place meant by a name and any areas after it ("York", "York, North Yorkshire"), chosen as
 * fuel-mcp does. postcodes.io doesn't put the best known first (a hamlet called York comes
 * before the city), so prefer places with that name, or a city
 * whose name starts with it, then the bigger settlement, then one its district is named after. If the areas given fit none of several
 * places, ask rather than guess.
 */
function choosePlace(
  results: readonly PlaceRecord[],
  name: string,
  hints: readonly string[],
): PlaceRecord | undefined {
  const wanted = words(name);
  const size = (p: PlaceRecord) => {
    const i = SIZES.indexOf(p.local_type?.toLowerCase() ?? '');
    return i === -1 ? SIZES.length : i;
  };
  const isNamed = (p: PlaceRecord) =>
    [p.name_1, p.name_2].some((n) => n != null && words(n) === wanted) ||
    (size(p) === 0 && words(p.name_1).startsWith(`${wanted} `));
  // Two towns of one name: the open data has no populations, but the better-known one usually
  // gives its name to its district or county (Ashford in the borough of Ashford, Kent, not the
  // one in Spelthorne, Surrey).
  const namesItsArea = (p: PlaceRecord) =>
    [p.district_borough, p.county_unitary].some(
      (area) => area != null && hasWords(words(area), words(p.name_1)),
    );
  const located = results
    .filter((p) => p.latitude != null && p.longitude != null)
    .sort((a, b) => size(a) - size(b) || Number(namesItsArea(b)) - Number(namesItsArea(a)));
  const named = located.filter(isNamed);
  const others = located.filter((p) => !isNamed(p));

  const areas = hints
    .filter((h) => !WHOLE_UK.test(h.toLowerCase().replaceAll('.', '')))
    .map(words)
    .filter((area) => area !== '');
  if (areas.length === 0) return named[0] ?? others[0];

  const total = (p: PlaceRecord, of: readonly string[]) =>
    of.reduce((sum, area) => sum + areaFit(p, area), 0);
  const best = (group: readonly PlaceRecord[], of: readonly string[]) =>
    [...group].sort((a, b) => total(b, of) - total(a, of))[0];
  // Every area fits, or failing that, some area smaller than a country does.
  const fitsAll = (p: PlaceRecord) => areas.every((area) => areaFit(p, area) > 0);
  const local = areas.filter((area) => !COUNTRIES.has(area));
  const fitsSome = (p: PlaceRecord) => total(p, local) > 0;
  const fitting =
    best(named.filter(fitsAll), areas) ??
    best(others.filter(fitsAll), areas) ??
    best(named.filter(fitsSome), local) ??
    best(others.filter(fitsSome), local);
  if (fitting !== undefined) return fitting;

  // "Reading, Berkshire": the open data knows only today's authorities, but there is one Reading.
  if (named.length === 1) return named[0];
  const choices = [...new Set((named.length > 0 ? named : others).map(placeLabel))].slice(0, 5);
  if (choices.length === 0) return undefined;
  throw new LocationError(
    'not_found',
    `Could not tell which place that is. Send one of these, a postcode, or lat and lon: ${choices.join('; ')}.`,
  );
}
