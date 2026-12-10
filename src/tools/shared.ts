import { z } from 'zod';
import { distanceMiles, distanceToLineMiles, inUk, type Point } from '../geo/geo.js';
import { londonIso, MINUTE_MS, parseUserTime } from '../geo/time.js';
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
      'A UK postcode ("TT1 1AA"), outcode ("TT1") or town name ("Peterborough"). Use this or ' +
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

export const timeInput = z
  .string()
  .trim()
  .max(40)
  .describe(
    'ISO 8601 date-time, e.g. 2026-12-11T09:30, or "09:30" for today. Without an offset it is UK time.',
  );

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
    return { lat: Number(coords[1]), lon: Number(coords[2]), label: 'home' };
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
    throw new ToolInputError(
      'invalid',
      "The server's home location setting could not be found. Ask the user for a postcode or town, or send lat and lon.",
    );
  }
}

/** What the answer says about a place: never the home postcode itself. */
export function placeView(place: ResolvedPlace) {
  return place.source === 'home'
    ? { label: "home (the server's default location)" }
    : { label: place.label };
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

/** Items within `miles` of a point. */
export function near(items: readonly TrafficItem[], point: Point, miles: number): TrafficItem[] {
  return items.filter((i) => distanceToLineMiles(point, i.points) <= miles);
}

export function minutesAgo(context: ToolContext, ms: number | undefined): number | undefined {
  return ms === undefined ? undefined : Math.max(0, Math.round((context.now() - ms) / MINUTE_MS));
}

/** An item as answers show it. Geometry stays on the server. */
export function itemView(context: ToolContext, item: TrafficItem, from?: Point) {
  const distance =
    from === undefined ? undefined : Math.round(distanceToLineMiles(from, item.points) * 10) / 10;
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

/** A short "1 lane closure on the A1 southbound" for summaries. */
export function describeBriefly(item: TrafficItem): string {
  const what: Record<string, string> = {
    accident: 'an accident',
    jam: 'queueing traffic',
    closure: 'a closure',
    lane_closure: 'a lane closure',
    roadworks: 'roadworks',
    weather: 'bad weather',
    broken_down_vehicle: 'a broken-down vehicle',
    speed_limit: 'a temporary speed limit',
    other: 'an incident',
  };
  const on =
    item.road === undefined
      ? ''
      : ` on the ${item.road}${item.direction && item.direction !== 'both' ? ` ${item.direction}` : ''}`;
  const delay =
    item.delayMinutes === undefined || item.delayMinutes === 0
      ? ''
      : ` (${item.delayMinutes} min delay)`;
  return `${what[item.kind] ?? 'an incident'}${on}${delay}`;
}

/** The distance from a point to an item, for sorting. */
export function distanceTo(item: TrafficItem, point: Point): number {
  return distanceToLineMiles(point, item.points);
}

export { distanceMiles };
