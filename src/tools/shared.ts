import { z } from 'zod';
import { distanceMiles, inUk, type Point } from '../geo/geo.js';
import { milesToItem } from '../traffic/geometry.js';
import { HOUR_MS, londonIso, MINUTE_MS, parseUserTime } from '../geo/time.js';
import { LocationError, type Place } from '../location/postcodes.js';
import type { ToolContext } from '../mcp/context.js';
import { type FeedName, NhDataError, staleAfterMs } from '../nh/store.js';
import { KINDS, type Direction, type TrafficItem } from '../traffic/types.js';
import { ToolInputError } from './result.js';

/** National Highways' required attribution (Developer Portal terms). */
export const NH_ATTRIBUTION = "Powered by National Highways' Transport Data Feeds";

export const placeFields = {
  postcode: z
    .string()
    .trim()
    .min(2)
    .max(60)
    .optional()
    .describe(
      'A UK postcode ("TT1 1AA"), outcode ("TT1") or town name ("Peterborough"), with its county ' +
        'if the name is a common one ("Newport, Isle of Wight"). Use this or ' +
        "lat/lon. Leave both out only if the server has a home location; otherwise pass the user's location.",
    ),
  lat: z.number().min(49).max(61).optional().describe('Latitude, with lon.'),
  lon: z.number().min(-9).max(2.5).optional().describe('Longitude, with lat.'),
};

/** A place as one object: for route_check's from and to. */
export const placeInput = z.object(placeFields);

export const roadInput = z
  .string()
  .trim()
  .toUpperCase()
  .transform((r) => r.replace(/\s+/g, ''))
  .pipe(
    z
      .string()
      .regex(/^(M\d{1,3}|A\d{1,4}(\(M\))?|B\d{1,4})$/, 'a road number like A1, A47, M1 or A1(M)'),
  )
  .describe('Road number, e.g. A1, A47, A14, M1, A43. A1 also matches A1(M).');

export const directionInput = z
  .enum(['northbound', 'southbound', 'eastbound', 'westbound', 'clockwise', 'anticlockwise'])
  .describe('Carriageway direction. Leave out for both.');

export const categoryInput = z.enum(KINDS);

/** How to write a time, for the description of every time input. */
export const TIME_FORMAT =
  'ISO 8601 like 2026-12-11T09:30, or "09:30" for today; UK time unless it has an offset';

export const timeInput = z.string().trim().max(40).describe(`A time: ${TIME_FORMAT}.`);

export interface PlaceArgs {
  postcode?: string;
  lat?: number;
  lon?: number;
}

export interface ResolvedPlace extends Place {
  source: 'postcode' | 'coordinates' | 'home';
}

/**
 * A place: lat/lon, then postcode or town, then HOME_LOCATION. The home location is personal,
 * so answers label it "home" and never echo it.
 */
export async function resolvePlace(
  context: ToolContext,
  args: PlaceArgs | undefined,
  what = 'location',
): Promise<ResolvedPlace> {
  if (args?.lat !== undefined || args?.lon !== undefined) {
    if (args.lat === undefined || args.lon === undefined) {
      throw new ToolInputError(
        'invalid',
        `Send lat and lon together for the ${what}, or a postcode.`,
      );
    }
    if (!inUk(args.lat, args.lon)) {
      throw new ToolInputError(
        'invalid',
        `The ${what} is outside the UK. This server covers England.`,
      );
    }
    return { lat: args.lat, lon: args.lon, label: 'given coordinates', source: 'coordinates' };
  }
  if (args?.postcode !== undefined) {
    return { ...(await context.postcodes.lookup(args.postcode)), source: 'postcode' };
  }
  const home = context.defaults.homeLocation;
  if (home === undefined) {
    throw new ToolInputError(
      'invalid',
      `No ${what} given and this server has no home location. Pass the user's location (their home or where they are now) as a postcode, town or lat and lon, and ask them if you don't know it.`,
    );
  }
  const place = await homePlace(context, home);
  return { ...place, label: 'home', source: 'home' };
}

/** HOME_LOCATION as a place. Errors never quote it. */
export async function homePlace(
  context: Pick<ToolContext, 'postcodes'>,
  home: string,
): Promise<Place> {
  const coords = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/.exec(home);
  if (coords?.[1] !== undefined && coords[2] !== undefined) {
    const lat = Number(coords[1]);
    const lon = Number(coords[2]);
    if (!inUk(lat, lon)) throw homeNotFound();
    return { lat, lon, label: 'home' };
  }
  try {
    return { ...(await context.postcodes.lookup(home)), label: 'home' };
  } catch (error) {
    if (error instanceof LocationError && error.kind === 'upstream') {
      throw new LocationError(
        'upstream',
        'The postcode lookup service is not answering, so the home location could not be found. Try again, or send a postcode or lat and lon.',
      );
    }
    throw homeNotFound();
  }
}

function homeNotFound(): ToolInputError {
  return new ToolInputError(
    'invalid',
    "The server's home location setting could not be found. Ask the user for a postcode or town, or send lat and lon.",
  );
}

/** What the answer says about a place: never the home postcode itself. */
export function placeView(place: ResolvedPlace) {
  return place.source === 'home'
    ? { label: "home (the server's default location)" }
    : { label: place.label };
}

/** "44 min", "2 hr", "5 hr 43 min". */
export function durationText(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  const rest = minutes % 60;
  return `${Math.floor(minutes / 60)} hr${rest === 0 ? '' : ` ${rest} min`}`;
}

/** A caller's time, or a clear error. */
export function readTime(context: ToolContext, text: string, name: string): number {
  const ms = parseUserTime(text, context.now());
  if (ms === undefined) {
    throw new ToolInputError(
      'invalid',
      `Could not read ${name} "${text.slice(0, 40)}". Use ISO 8601 like 2026-12-11T09:30, or "09:30" for today.`,
    );
  }
  return ms;
}

/** Items from National Highways feeds, with the oldest feed time. Throws while none loaded. */
export function nhItems(
  context: ToolContext,
  feeds: readonly Exclude<FeedName, 'signs'>[],
  options: { required?: boolean } = {},
): { items: TrafficItem[]; asOf?: number; missing: FeedName[]; stale: boolean } {
  if (!context.nh.configured) {
    if (options.required === true) throw new NhDataError('not_configured');
    return { items: [], missing: [...feeds], stale: false };
  }
  const items: TrafficItem[] = [];
  const missing: FeedName[] = [];
  let asOf: number | undefined;
  let stale = false;
  for (const feed of feeds) {
    const snapshot = context.nh.items(feed);
    if (snapshot === undefined) {
      missing.push(feed);
      continue;
    }
    items.push(...snapshot.data);
    asOf = asOf === undefined ? snapshot.asOf : Math.min(asOf, snapshot.asOf);
    if (context.now() - snapshot.asOf > staleAfterMs(feed)) stale = true;
  }
  if (options.required === true && missing.length === feeds.length) {
    const failing = feeds.some((f) => context.nh.status()[f]?.lastError !== undefined);
    throw new NhDataError(failing ? 'unavailable' : 'warming');
  }
  return { items, ...(asOf === undefined ? {} : { asOf }), missing, stale };
}

/** Live traffic only says something about the next couple of hours. */
export const LIVE_WINDOW_MS = 2 * HOUR_MS;

/**
 * Is an item happening at some point between `start` and `end`? An item with an end time is
 * judged by its times. One without is live and open-ended (a TomTom incident, or an unplanned
 * NH record, whose published end time is a placeholder): nobody knows how long it will last, so
 * it only counts for a window that starts within LIVE_WINDOW_MS of now. This morning's crash
 * says nothing about tomorrow. Something that only touches the edge of a window with a length
 * (it starts at midnight, "today" ends at midnight) isn't in it.
 */
export function happensDuring(item: TrafficItem, start: number, end: number, now: number): boolean {
  const starts = item.starts ?? Number.NEGATIVE_INFINITY;
  const instant = start === end;
  if (instant ? starts > end : starts >= end) return false;
  if (item.ends !== undefined) return instant ? item.ends >= start : item.ends > start;
  return item.planned === true || start - now <= LIVE_WINDOW_MS;
}

/**
 * Which closures were really checked, so "nothing found" is only said of a feed that loaded:
 * one loaded feed says nothing about the others.
 */
export function closuresChecked(nh: { missing: readonly FeedName[] }): {
  live: boolean;
  planned: boolean;
} {
  return {
    live: !nh.missing.includes('closures_unplanned'),
    planned: !nh.missing.includes('closures_planned'),
  };
}

/** A note about feeds with no data yet: still loading, or failing. */
export function missingNote(context: ToolContext, missing: readonly FeedName[]): string {
  const status = context.nh.status();
  return missing.some((f) => status[f]?.lastError !== undefined)
    ? 'Some National Highways data could not be loaded.'
    : 'Some National Highways data is still loading.';
}

/** Items within `miles` of a point. */
export function near(items: readonly TrafficItem[], point: Point, miles: number): TrafficItem[] {
  return items.filter((i) => milesToItem(point, i) <= miles);
}

export function minutesAgo(context: ToolContext, ms: number | undefined): number | undefined {
  return ms === undefined ? undefined : Math.max(0, Math.round((context.now() - ms) / MINUTE_MS));
}

/** An item as answers show it. Geometry stays on the server. */
export function itemView(context: ToolContext, item: TrafficItem, from?: Point) {
  const distance = from === undefined ? undefined : Math.round(milesToItem(from, item) * 10) / 10;
  return {
    kind: item.kind,
    severity: item.severity,
    ...(item.road === undefined ? {} : { road: item.road }),
    ...(item.direction === undefined ? {} : { direction: item.direction }),
    ...(item.where === undefined ? {} : { where: item.where }),
    ...(item.description === undefined ? {} : { description: item.description }),
    ...(item.delayMinutes === undefined ? {} : { delayMinutes: item.delayMinutes }),
    ...(item.lengthMiles === undefined ? {} : { lengthMiles: item.lengthMiles }),
    ...(item.speedLimitMph === undefined ? {} : { speedLimitMph: item.speedLimitMph }),
    ...(item.compliance === undefined ? {} : { compliance: item.compliance }),
    ...(distance === undefined ? {} : { distanceMiles: distance }),
    ...(item.status === undefined ? {} : { status: item.status }),
    ...(item.starts === undefined ? {} : { starts: londonIso(item.starts) }),
    ...(item.ends === undefined ? {} : { ends: londonIso(item.ends) }),
    ...(item.lastUpdated === undefined
      ? {}
      : {
          lastUpdated: londonIso(item.lastUpdated),
          ageMinutes: minutesAgo(context, item.lastUpdated),
        }),
    ...(item.confidence === undefined ? {} : { confidence: item.confidence }),
    sources: item.sources,
    ...(item.relatedTo === undefined ? {} : { relatedTo: item.relatedTo }),
    id: item.id,
  };
}

/** Attribution lines for an answer: TomTom's when it used TomTom data, NH's when it used NH's. */
export async function attributions(
  context: ToolContext,
  used: { tomtom: boolean; nh: boolean },
): Promise<string[]> {
  const out: string[] = [];
  if (used.tomtom) out.push(await context.tomtom.attribution());
  if (used.nh) out.push(NH_ATTRIBUTION);
  return out;
}

/** Does an item's direction fit a wanted direction? Unknown and "both" fit any. */
export function directionFits(item: TrafficItem, wanted: Direction | undefined): boolean {
  return (
    wanted === undefined ||
    item.direction === undefined ||
    item.direction === 'both' ||
    item.direction === wanted
  );
}

const WHAT: Record<string, string> = {
  accident: 'accident',
  jam: 'queueing traffic',
  closure: 'closed',
  lane_closure: 'lane closed',
  roadworks: 'roadworks',
  weather: 'bad weather',
  broken_down_vehicle: 'broken-down vehicle',
  speed_limit: 'temporary speed limit',
  other: 'incident',
};

const NOUN: Record<string, [string, string]> = {
  accident: ['accident', 'accidents'],
  jam: ['queue', 'queues'],
  closure: ['closure', 'closures'],
  lane_closure: ['lane closure', 'lane closures'],
  roadworks: ['set of roadworks', 'sets of roadworks'],
  weather: ['weather warning', 'weather warnings'],
  broken_down_vehicle: ['broken-down vehicle', 'broken-down vehicles'],
  speed_limit: ['speed limit', 'speed limits'],
  other: ['other incident', 'other incidents'],
};

/** The first clause of a description, short enough to quote: "Stationary traffic". */
function shortText(text: string | undefined, max = 60): string | undefined {
  const first = text?.split(/[;.]\s/)[0]?.trim();
  if (first === undefined || first === '') return undefined;
  const clipped = first.length > max ? `${first.slice(0, max - 1).trimEnd()}…` : first;
  // "Stationary traffic" reads better lower-case mid-sentence; "M5 northbound" and "A47" don't.
  return /^\p{Lu}\p{Ll}/u.test(clipped)
    ? clipped.charAt(0).toLowerCase() + clipped.slice(1)
    : clipped;
}

/** "A1 northbound at Testford": where an item is, in words a person can place. */
export function placeText(item: TrafficItem): string {
  if (item.where !== undefined && item.where !== '') {
    return item.road !== undefined && !item.where.includes(item.road)
      ? `${item.road} ${item.where}`
      : item.where;
  }
  if (item.road !== undefined) {
    return [item.road, item.direction === 'both' ? undefined : item.direction]
      .filter((x) => x !== undefined)
      .join(' ');
  }
  return 'a local road';
}

/**
 * One item as a sentence fragment an assistant can quote: "A1 northbound at Testford: stationary
 * traffic, 17 min delay (linked to: B1234 exit slip closed)".
 */
export function describeItem(item: TrafficItem, all: readonly TrafficItem[] = []): string {
  const delay =
    item.delayMinutes === undefined || item.delayMinutes === 0
      ? ''
      : `, ${item.delayMinutes} min delay`;
  const related =
    item.relatedTo === undefined ? undefined : all.find((i) => i.id === item.relatedTo);
  const cause =
    related === undefined ? '' : ` (linked to ${placeText(related)}: ${whatText(related, 40)})`;
  const what = whatText(item);
  const mph = item.speedLimitMph;
  const limit =
    mph === undefined || new RegExp(`\\b${mph} ?mph`, 'i').test(what) ? '' : `, ${mph} mph limit`;
  return `${placeText(item)}: ${what}${limit}${delay}${cause}`;
}

function whatText(item: TrafficItem, max = 60): string {
  return item.kind === 'speed_limit' && item.speedLimitMph !== undefined
    ? `${item.speedLimitMph} mph limit`
    : (shortText(item.description, max) ?? WHAT[item.kind] ?? 'incident');
}

/**
 * A summary for a list already in impact order: the top few in full, then a count of the rest by
 * kind. "A1 northbound at Testford: stationary traffic, 17 min delay. Also 12 more: 9 closures
 * and 3 queues, mostly on local roads."
 */
export function summariseItems(items: readonly TrafficItem[], top = 3): string {
  if (items.length === 0) return '';
  const head = items
    .slice(0, top)
    .map((i) => describeItem(i, items))
    .join('. ');
  const rest = items.slice(top);
  if (rest.length === 0) return `${head}.`;
  const counts = new Map<string, number>();
  for (const i of rest) counts.set(i.kind, (counts.get(i.kind) ?? 0) + 1);
  const parts = [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([kind, n]) => {
      const [one, many] = NOUN[kind] ?? ['incident', 'incidents'];
      return `${n} ${n === 1 ? one : many}`;
    });
  const list =
    parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;
  const local = rest.filter((i) => i.road === undefined || i.road.startsWith('B')).length;
  const mostlyLocal = local * 2 > rest.length ? ', mostly on local roads' : '';
  return `${head}. Also ${rest.length} more: ${list}${mostlyLocal}.`;
}

/** The distance from a point to an item, for sorting. */
export function distanceTo(item: TrafficItem, point: Point): number {
  return milesToItem(point, item);
}

export { distanceMiles };
