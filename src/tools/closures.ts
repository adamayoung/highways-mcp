import { z } from 'zod';
import {
  DAY_MS,
  addDays,
  fromLondonWallClock,
  londonIso,
  londonMidnight,
  londonClock,
  londonParts,
} from '../geo/time.js';
import { joinSameRecord, keepLowerSpeedLimits } from '../traffic/dedupe.js';
import { byImpact, impactScore } from '../traffic/impact.js';
import { directionMatches, roadMatches } from '../traffic/roads.js';
import type { TrafficItem } from '../traffic/types.js';
import type { ToolContext } from '../mcp/context.js';
import { jsonResult, READ_ONLY, runTool } from './result.js';
import {
  attributions,
  closuresChecked,
  directionInput,
  describeItem,
  distanceTo,
  happensDuring,
  itemView,
  LIVE_WINDOW_MS,
  missingNote,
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
 * Overnight work: starts in the evening and ends the next morning. NH publishes each night of a
 * run as its own record (seen live 2026-12-11), so a record spanning several days is one
 * continuous closure, not a run of nights, and isn't marked overnight.
 */
export function isOvernight(item: TrafficItem): boolean {
  if (item.starts === undefined || item.ends === undefined) return false;
  const start = londonParts(item.starts);
  const end = londonParts(item.ends);
  return start.hour >= 18 && end.hour <= 8 && end.day === addDays(start.day, 1);
}

/** Works running more than two weeks: big schemes, listed after the closures that come and go. */
export function longRunning(item: TrafficItem): boolean {
  return (
    item.starts !== undefined && item.ends !== undefined && item.ends - item.starts > 14 * DAY_MS
  );
}

/** " (overnight Wed 10 Dec 21:00 to 05:00)" or " (Fri 11 Dec 21:00 to Mon 14 Dec 06:00)". */
function timesText(item: TrafficItem): string {
  if (item.starts === undefined) return '';
  const clock = (ms: number) => londonClock(ms);
  if (item.ends === undefined) return ` (from ${dayText(item.starts)} ${clock(item.starts)})`;
  return isOvernight(item)
    ? ` (overnight ${dayText(item.starts)} ${clock(item.starts)} to ${clock(item.ends)})`
    : ` (${dayText(item.starts)} ${clock(item.starts)} to ${dayText(item.ends)} ${clock(item.ends)})`;
}

function dayText(ms: number): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London',
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  }).format(ms);
}

function closureView(context: ToolContext, item: TrafficItem, from?: { lat: number; lon: number }) {
  return {
    ...itemView(context, item, from),
    overnight: isOvernight(item),
    ...(longRunning(item) ? { longRunning: true } : {}),
  };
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
          '"any closures near me tonight?". Covers today to 14 days ahead; each night of overnight ' +
          'works is its own entry, and incidents happening now are only included when the window ' +
          'starts within two hours. With a road and no place it searches that whole road; otherwise around the ' +
          "place (the server home location, or pass the user's). National Highways roads only: local roads are in get_incidents. " +
          'No TomTom requests.',
        inputSchema: z.object({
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
        }),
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

          // NH says drivers get the lower of two limits on one stretch, so list only that.
          let items = joinSameRecord(
            keepLowerSpeedLimits(
              nh.items.filter((i) => happensDuring(i, start, end, now)),
              { start, end, liveUntil: now + LIVE_WINDOW_MS },
            ),
          );
          if (args.road !== undefined)
            items = items.filter((i) => roadMatches(i.road, args.road as string));
          if (args.direction !== undefined) {
            items = items.filter((i) =>
              directionMatches(i.direction, args.direction as NonNullable<typeof args.direction>),
            );
          }
          if (place !== undefined) items = near(items, place, args.radiusMiles);
          const dayOf = (i: TrafficItem) => londonParts(Math.max(i.starts ?? start, start)).day;
          items.sort(
            (a, b) =>
              Number(longRunning(a)) - Number(longRunning(b)) ||
              dayOf(a).localeCompare(dayOf(b)) ||
              impactScore(b) - impactScore(a) ||
              (a.starts ?? 0) - (b.starts ?? 0) ||
              byImpact(a, b) ||
              (place === undefined ? 0 : distanceTo(a, place) - distanceTo(b, place)),
          );
          const short = items.filter((i) => !longRunning(i));
          const sentences: string[] = [];
          const checked = closuresChecked(nh);
          // Closures happening now only count for a window that starts soon.
          const unchecked = [
            ...(checked.planned ? [] : ['planned closures']),
            ...(checked.live || start - now > LIVE_WINDOW_MS ? [] : ['closures happening now']),
          ].join(' and ');
          if (items.length === 0 && unchecked === '') sentences.push('No closures found.');
          for (const i of short.slice(0, 3)) sentences.push(`${describeItem(i)}${timesText(i)}.`);
          if (short.length > 3) sentences.push(`${short.length - 3} more after those.`);
          const longCount = items.length - short.length;
          if (longCount > 0) {
            const schemes = `${longCount} long-running scheme${longCount === 1 ? '' : 's'} (over two weeks)`;
            sentences.push(
              short.length > 0
                ? `Plus ${schemes}, listed last.`
                : `Nothing short-term in that time, only ${schemes}.`,
            );
          }
          if (unchecked !== '') {
            sentences.push(
              `National Highways' ${unchecked} could not be checked yet, so this is not an all-clear.`,
            );
          }
          const summary = sentences.join(' ');

          return jsonResult(
            {
              ...(args.road === undefined ? {} : { road: args.road }),
              ...(args.direction === undefined ? {} : { direction: args.direction }),
              when: args.when,
              window: { from: londonIso(start), to: londonIso(end) },
              ...(place === undefined
                ? {}
                : { location: placeView(place), radiusMiles: args.radiusMiles }),
              summary,
              closures: items.slice(0, MAX_ITEMS).map((i) => closureView(context, i, place)),
              ...(items.length > MAX_ITEMS ? { more: items.length - MAX_ITEMS } : {}),
              ...(nh.asOf === undefined ? {} : { dataAsOf: londonIso(nh.asOf) }),
              ...(nh.stale ? { dataStale: true } : {}),
              ...(nh.missing.length === 0 ? {} : { notes: [missingNote(context, nh.missing)] }),
              attribution: await attributions(context, { tomtom: false, nh: true }),
            },
            { when: args.when, items: items.length, road: args.road !== undefined },
          );
        }),
    );
  },
};
