import { z } from 'zod';
import {
  DAY_MS,
  HOUR_MS,
  addDays,
  fromLondonWallClock,
  londonIso,
  londonMidnight,
  londonParts,
} from '../geo/time.js';
import { directionMatches, roadMatches } from '../traffic/roads.js';
import type { TrafficItem } from '../traffic/types.js';
import type { ToolContext } from '../mcp/context.js';
import { jsonResult, READ_ONLY, runTool } from './result.js';
import {
  attributions,
  directionInput,
  distanceTo,
  itemView,
  near,
  nhItems,
  placeFields,
  placeView,
  resolvePlace,
  roadInput,
} from './shared.js';
import type { ToolModule } from './types.js';

const MAX_ITEMS = 30;

export const WHEN = ['now', 'tonight', 'today', 'tomorrow', 'next_7_days', 'next_14_days'] as const;
export type When = (typeof WHEN)[number];

/** The window a `when` covers, in UK time. "tonight" is 19:00 to 07:00. */
export function windowFor(when: When, now: number): { start: number; end: number } {
  const today = londonParts(now).day;
  const at = (day: string, hh: string) => fromLondonWallClock(`${day}T${hh}:00:00`) ?? now;
  switch (when) {
    case 'now':
      return { start: now, end: now };
    case 'tonight': {
      // Before 07:00 "tonight" is the night we're in.
      const night = londonParts(now).hour < 7 ? addDays(today, -1) : today;
      return { start: Math.max(now, at(night, '19')), end: at(addDays(night, 1), '07') };
    }
    case 'today':
      return { start: now, end: londonMidnight(addDays(today, 1)) };
    case 'tomorrow':
      return { start: londonMidnight(addDays(today, 1)), end: londonMidnight(addDays(today, 2)) };
    case 'next_7_days':
      return { start: now, end: now + 7 * DAY_MS };
    case 'next_14_days':
      return { start: now, end: now + 14 * DAY_MS };
  }
}

/**
 * NH publishes one overall start and end for a run of nights. A window that starts in the
 * evening and ends in the morning is overnight work, and each night is listed by its start date.
 */
export function nightsOf(item: TrafficItem): { overnight: boolean; nights?: string[] } {
  if (item.starts === undefined || item.ends === undefined) return { overnight: false };
  const start = londonParts(item.starts);
  const end = londonParts(item.ends);
  const overnight =
    start.hour >= 18 &&
    end.hour <= 8 &&
    end.day > start.day &&
    item.ends - item.starts >= 6 * HOUR_MS;
  if (!overnight) return { overnight: false };
  const nights: string[] = [];
  for (let day = start.day; day < end.day && nights.length < 31; day = addDays(day, 1))
    nights.push(day);
  return { overnight: true, nights };
}

function closureView(context: ToolContext, item: TrafficItem, from?: { lat: number; lon: number }) {
  return { ...itemView(context, item, from), ...nightsOf(item) };
}

export const closureTools: ToolModule = {
  name: 'closures',
  register(server, context) {
    server.registerTool(
      'get_planned_closures',
      {
        title: 'Planned closures',
        description:
          'Road closures, lane closures, roadworks and temporary speed limits on motorways and ' +
          'major A roads, from National Highways: "is the A47 shut overnight this week?", ' +
          '"any closures near me tonight?". Covers today to 14 days ahead; overnight works list ' +
          'each night. With a road and no place it searches that whole road; otherwise around the ' +
          "place (the server home location, or pass the user's). National Highways roads only: local roads are in get_incidents. " +
          'No TomTom requests.',
        inputSchema: {
          road: roadInput.optional(),
          direction: directionInput.optional(),
          when: z
            .enum(WHEN)
            .default('next_7_days')
            .describe('"tonight" is 19:00 to 07:00 UK time.'),
          ...placeFields,
          radiusMiles: z
            .number()
            .min(1)
            .max(60)
            .default(25)
            .describe('Search radius (default 25).'),
        },
        annotations: READ_ONLY,
      },
      (args) =>
        runTool(context, 'get_planned_closures', async () => {
          const now = context.now();
          const nh = nhItems(
            context,
            ['closures_planned', 'closures_unplanned', 'speed_planned', 'speed_unplanned'],
            {
              required: true,
            },
          );
          const placeGiven =
            args.postcode !== undefined || args.lat !== undefined || args.lon !== undefined;
          const place =
            args.road === undefined || placeGiven ? await resolvePlace(context, args) : undefined;
          const { start, end } = windowFor(args.when, now);

          let items = nh.items.filter(
            (i) =>
              (i.starts ?? Number.NEGATIVE_INFINITY) <= end &&
              (i.ends ?? Number.POSITIVE_INFINITY) >= start,
          );
          if (args.road !== undefined)
            items = items.filter((i) => roadMatches(i.road, args.road as string));
          if (args.direction !== undefined) {
            items = items.filter((i) =>
              directionMatches(i.direction, args.direction as NonNullable<typeof args.direction>),
            );
          }
          if (place !== undefined) items = near(items, place, args.radiusMiles);
          items.sort(
            (a, b) =>
              (a.starts ?? 0) - (b.starts ?? 0) ||
              (place === undefined ? 0 : distanceTo(a, place) - distanceTo(b, place)) ||
              a.id.localeCompare(b.id),
          );

          return jsonResult(
            {
              ...(args.road === undefined ? {} : { road: args.road }),
              ...(args.direction === undefined ? {} : { direction: args.direction }),
              when: args.when,
              window: { from: londonIso(start), to: londonIso(end) },
              ...(place === undefined
                ? {}
                : { location: placeView(place), radiusMiles: args.radiusMiles }),
              closures: items.slice(0, MAX_ITEMS).map((i) => closureView(context, i, place)),
              ...(items.length > MAX_ITEMS ? { more: items.length - MAX_ITEMS } : {}),
              ...(nh.asOf === undefined ? {} : { dataAsOf: londonIso(nh.asOf) }),
              ...(nh.stale ? { dataStale: true } : {}),
              ...(nh.missing.length === 0
                ? {}
                : { notes: ['Some National Highways feeds are still loading.'] }),
              attribution: await attributions(context, { tomtom: false, nh: true }),
            },
            { when: args.when, items: items.length, road: args.road !== undefined },
          );
        }),
    );
  },
};
