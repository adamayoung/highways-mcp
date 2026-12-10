import { z } from 'zod';
import { bearing, boxAreaKm2, boxOf, distanceToLineMiles, thin, type Point } from '../geo/geo.js';
import { HOUR_MS, londonClock, londonIso, MINUTE_MS } from '../geo/time.js';
import { MAX_BOX_KM2, TomTomUnavailable } from '../tomtom/source.js';
import { TomTomError } from '../tomtom/client.js';
import type { RouteResult } from '../tomtom/parse.js';
import { bySeverity, mergeItems } from '../traffic/merge.js';
import type { Direction, Sign, TrafficItem } from '../traffic/types.js';
import type { ToolContext } from '../mcp/context.js';
import { jsonResult, READ_ONLY, runTool, ToolInputError } from './result.js';
import {
  attributions,
  describeBriefly,
  itemView,
  minutesAgo,
  nhItems,
  placeInput,
  placeView,
  readTime,
  resolvePlace,
  type PlaceArgs,
  type ResolvedPlace,
  timeInput,
} from './shared.js';
import type { ToolModule } from './types.js';

/** Live traffic only says something about trips starting this soon. */
const LIVE_WINDOW_MS = 2 * HOUR_MS;
/** Route points kept for corridor tests. */
const MAX_ROUTE_POINTS = 600;
const MAX_ON_ROUTE = 15;
const MAX_SIGNS = 10;

const journeyFields = {
  from: placeInput
    .optional()
    .describe(
      "Start. Leave out for the server's home location if it has one; otherwise pass where the user is.",
    ),
  to: placeInput.describe('Destination: postcode, town or lat/lon.'),
  arriveBy: timeInput
    .optional()
    .describe('Arrive by this time: the answer gives a leave-by time. Use this OR departAt.'),
  departAt: timeInput.optional().describe('Leave at this time (default now).'),
  bufferMinutes: z
    .number()
    .int()
    .min(0)
    .max(60)
    .default(10)
    .describe('Slack taken off the leave-by time (default 10).'),
};

interface JourneyArgs {
  from?: PlaceArgs;
  to: PlaceArgs;
  arriveBy?: string;
  departAt?: string;
  bufferMinutes: number;
}

interface Journey {
  from: ResolvedPlace;
  to: ResolvedPlace;
  route: RouteResult;
  routeAsOf: number;
  travel: ReturnType<typeof travelView>;
  /** The trip's window, for deciding what's on the road while you drive. */
  start: number;
  end: number;
}

async function planJourney(context: ToolContext, args: JourneyArgs): Promise<Journey> {
  if (args.arriveBy !== undefined && args.departAt !== undefined) {
    throw new ToolInputError('invalid', 'Send arriveBy or departAt, not both.');
  }
  const now = context.now();
  const arriveAt =
    args.arriveBy === undefined ? undefined : readTime(context, args.arriveBy, 'arriveBy');
  const departAt =
    args.departAt === undefined ? undefined : readTime(context, args.departAt, 'departAt');
  if (arriveAt !== undefined && arriveAt <= now) {
    throw new ToolInputError(
      'invalid',
      'arriveBy is in the past. Send a later time, or leave it out to travel now.',
    );
  }
  // TomTom wants a departure in the future; "a minute ago" means now.
  const departure = departAt !== undefined && departAt > now + MINUTE_MS ? departAt : undefined;
  const from = await resolvePlace(context, args.from, 'start');
  const to = await resolvePlace(context, args.to, 'destination');
  const cached = await context.tomtom.route({
    from,
    to,
    ...(arriveAt === undefined ? {} : { arriveAt }),
    ...(departure === undefined ? {} : { departAt: departure }),
  });
  const route = cached.value;
  if (route === undefined) {
    throw new ToolInputError(
      'not_found',
      'TomTom found no driving route between those places. Check the start and destination.',
    );
  }
  const travel = travelView(context, route, {
    arriveAt,
    departAt: departure,
    bufferMinutes: args.bufferMinutes,
  });
  const start = route.departure ?? departure ?? now;
  const end = route.arrival ?? start + route.travelSeconds * 1000;
  return { from, to, route, routeAsOf: cached.asOf, travel, start, end };
}

/**
 * The time part of an answer. With arriveBy, TomTom's departure time uses typical traffic for
 * that time; when the trip starts within two hours, today's live extra (live minus typical) is
 * added, so leave-by reflects what's happening now.
 */
function travelView(
  context: ToolContext,
  route: RouteResult,
  when: { arriveAt?: number; departAt?: number; bufferMinutes: number },
) {
  const now = context.now();
  const departure = route.departure ?? when.departAt ?? now;
  const live = departure - now <= LIVE_WINDOW_MS;
  const liveExtraSeconds =
    when.arriveAt !== undefined &&
    live &&
    route.liveSeconds !== undefined &&
    route.historicSeconds !== undefined
      ? Math.max(0, route.liveSeconds - route.historicSeconds)
      : 0;
  const durationMinutes = Math.round((route.travelSeconds + liveExtraSeconds) / 60);
  const trafficDelayMinutes = Math.round((route.trafficDelaySeconds + liveExtraSeconds) / 60);
  const base = {
    distanceMiles: route.distanceMiles,
    durationMinutes,
    trafficDelayMinutes,
    ...(route.noTrafficSeconds === undefined
      ? {}
      : { noTrafficMinutes: Math.round(route.noTrafficSeconds / 60) }),
    ...(route.historicSeconds === undefined
      ? {}
      : { typicalMinutes: Math.round(route.historicSeconds / 60) }),
  };
  if (when.arriveAt !== undefined) {
    const leaveBy = departure - liveExtraSeconds * 1000 - when.bufferMinutes * MINUTE_MS;
    return {
      ...base,
      leaveBy: londonIso(leaveBy),
      arriveBy: londonIso(when.arriveAt),
      bufferMinutes: when.bufferMinutes,
      basis: live
        ? 'TomTom route for the arrival time, with live traffic now'
        : 'TomTom route based on typical traffic for that time',
    };
  }
  const arrival = route.arrival ?? departure + route.travelSeconds * 1000;
  return {
    ...base,
    departAt: londonIso(departure),
    arriveAround: londonIso(arrival),
    basis: live
      ? 'TomTom route with live traffic'
      : 'TomTom route based on typical traffic for that time',
  };
}

function travelSentence(travel: ReturnType<typeof travelView>): string {
  const slower =
    travel.trafficDelayMinutes > 0 ? ` (${travel.trafficDelayMinutes} min of traffic delay)` : '';
  const head = `${travel.durationMinutes} min, ${travel.distanceMiles} miles${slower}.`;
  if ('leaveBy' in travel && travel.leaveBy !== undefined && travel.arriveBy !== undefined) {
    return `${head} Leave by ${travel.leaveBy.slice(11, 16)} to arrive ${travel.arriveBy.slice(11, 16)}.`;
  }
  if ('arriveAround' in travel && travel.arriveAround !== undefined) {
    return `${head} Arrive around ${travel.arriveAround.slice(11, 16)}.`;
  }
  return head;
}

/** The compass direction the route is heading at the point nearest `p`. */
function routeDirectionAt(route: readonly Point[], p: Point): Direction | undefined {
  if (route.length < 2) return undefined;
  let best = 0;
  let bestD = Number.POSITIVE_INFINITY;
  for (let i = 0; i < route.length; i++) {
    const d = Math.abs((route[i] as Point).lat - p.lat) + Math.abs((route[i] as Point).lon - p.lon);
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  const a = route[Math.max(0, best - 2)] as Point;
  const b = route[Math.min(route.length - 1, best + 2)] as Point;
  const deg = bearing(a, b);
  if (deg >= 315 || deg < 45) return 'northbound';
  if (deg < 135) return 'eastbound';
  if (deg < 225) return 'southbound';
  return 'westbound';
}

const OPPOSITE: Partial<Record<Direction, Direction>> = {
  northbound: 'southbound',
  southbound: 'northbound',
  eastbound: 'westbound',
  westbound: 'eastbound',
};

/** On the corridor and not clearly on the other carriageway. */
function onRoute(item: TrafficItem, route: readonly Point[], miles: number): boolean {
  if (!item.points.some((p) => distanceToLineMiles(p, route) <= miles)) return false;
  const dir = item.direction;
  if (dir === undefined || OPPOSITE[dir] === undefined) return true;
  const here = item.points[Math.floor(item.points.length / 2)] as Point;
  const routeDir = routeDirectionAt(route, here);
  return routeDir === undefined || OPPOSITE[dir] !== routeDir;
}

function overlaps(item: TrafficItem, start: number, end: number): boolean {
  return (
    (item.starts ?? Number.NEGATIVE_INFINITY) <= end &&
    (item.ends ?? Number.POSITIVE_INFINITY) >= start
  );
}

function signView(context: ToolContext, sign: Sign) {
  return {
    sign: sign.id,
    ...(sign.road === undefined ? {} : { road: sign.road }),
    ...(sign.direction === undefined ? {} : { direction: sign.direction }),
    text: sign.text,
    ...(sign.setAt === undefined
      ? {}
      : { setAt: londonIso(sign.setAt), ageMinutes: minutesAgo(context, sign.setAt) }),
  };
}

export const routeTools: ToolModule = {
  name: 'route',
  register(server, context) {
    server.registerTool(
      'route_check',
      {
        title: 'Check a drive',
        description:
          'How a drive looks: "how\'s my drive to Peterborough for 9:30?", "anything on the way to ' +
          'Leicester?". Gives the journey time with traffic, a leave-by time (with arriveBy), and ' +
          'everything on the route: live incidents (TomTom), closures, speed limits and gantry ' +
          'signs (National Highways), plus planned closures later today. Use one call per ' +
          'journey; get_travel_time is the cheaper choice when only the time matters. Costs 1 ' +
          'TomTom route and 1 incidents request.',
        inputSchema: {
          ...journeyFields,
          corridorMiles: z
            .number()
            .min(0.2)
            .max(3)
            .default(1)
            .describe('How far either side of the route counts as "on it" (default 1).'),
        },
        annotations: READ_ONLY,
      },
      (args) =>
        runTool(context, 'route_check', async () => {
          const journey = await planJourney(context, args);
          const now = context.now();
          const line = thin(journey.route.points, MAX_ROUTE_POINTS);
          const notes: string[] = [];

          // TomTom incidents in the route's box, unless it's bigger than TomTom allows.
          let tomtomItems: TrafficItem[] = [];
          let usedTomTomIncidents = false;
          const box = boxOf(line, args.corridorMiles);
          if (box !== undefined && boxAreaKm2(box) <= MAX_BOX_KM2) {
            try {
              const cached = await context.tomtom.incidents(box, false);
              usedTomTomIncidents = true;
              tomtomItems = cached.value.filter((i) => onRoute(i, line, args.corridorMiles));
            } catch (error) {
              if (!(error instanceof TomTomUnavailable || error instanceof TomTomError))
                throw error;
              notes.push(
                error instanceof TomTomUnavailable && error.kind === 'budget'
                  ? "TomTom's daily allowance for this server is used up; live incidents on local roads are missing."
                  : 'TomTom incidents are unavailable right now; live incidents on local roads are missing.',
              );
            }
          } else {
            notes.push(
              'The route is too long for one TomTom incidents check; only National Highways data is shown for incidents.',
            );
          }

          const nh = nhItems(context, [
            'closures_unplanned',
            'speed_unplanned',
            'closures_planned',
            'speed_planned',
          ]);
          if (!context.nh.configured)
            notes.push('National Highways data is not set up on this server.');
          else if (nh.missing.length > 0)
            notes.push('Some National Highways data is still loading.');
          const nhOnRoute = nh.items.filter((i) => onRoute(i, line, args.corridorMiles));
          const during = nhOnRoute.filter((i) => overlaps(i, journey.start, journey.end));
          const items = mergeItems(during, tomtomItems)
            .filter((i) => overlaps(i, journey.start, journey.end))
            .sort(bySeverity);
          const laterEnd = Math.max(journey.end, now) + 24 * HOUR_MS;
          const plannedLater = nhOnRoute
            .filter(
              (i) =>
                i.kind !== 'speed_limit' &&
                (i.starts ?? 0) > journey.end &&
                (i.starts ?? 0) <= laterEnd,
            )
            .sort((a, b) => (a.starts ?? 0) - (b.starts ?? 0));

          const signs = (context.nh.signs()?.data ?? [])
            .filter((s) => distanceToLineMiles(s.point, line) <= Math.min(args.corridorMiles, 0.5))
            .sort((a, b) => (b.setAt ?? 0) - (a.setAt ?? 0))
            .slice(0, MAX_SIGNS);

          const serious = items.filter((i) => i.severity !== 'minor' && i.severity !== 'unknown');
          const mention = (serious.length > 0 ? serious : items).slice(0, 2).map(describeBriefly);
          const summary = [
            travelSentence(journey.travel),
            items.length === 0
              ? 'Nothing reported on the route.'
              : `${items.length} thing${items.length === 1 ? '' : 's'} on the route, including ${mention.join(' and ')}.`,
            plannedLater.length > 0
              ? `Planned later: ${describeBriefly(plannedLater[0] as TrafficItem)} from ${londonClock(plannedLater[0]?.starts ?? 0)}.`
              : '',
          ]
            .filter((s) => s !== '')
            .join(' ');

          const usedNh = nh.items.length > 0 || signs.length > 0;
          return jsonResult(
            {
              from: placeView(journey.from),
              to: placeView(journey.to),
              travel: journey.travel,
              onRoute: items.slice(0, MAX_ON_ROUTE).map((i) => itemView(context, i)),
              ...(items.length > MAX_ON_ROUTE ? { moreOnRoute: items.length - MAX_ON_ROUTE } : {}),
              signs: signs.map((s) => signView(context, s)),
              plannedLater: plannedLater.slice(0, 5).map((i) => itemView(context, i)),
              summary,
              asOf: londonIso(now),
              ...(nh.asOf === undefined ? {} : { nhDataAsOf: londonIso(nh.asOf) }),
              ...(nh.stale ? { nhDataStale: true } : {}),
              ...(notes.length === 0 ? {} : { notes }),
              attribution: await attributions(context, { tomtom: true, nh: usedNh }),
            },
            {
              onRoute: items.length,
              signs: signs.length,
              tomtomIncidents: usedTomTomIncidents,
              arriveBy: args.arriveBy !== undefined,
            },
          );
        }),
    );

    server.registerTool(
      'get_travel_time',
      {
        title: 'Travel time',
        description:
          'Just the driving time with traffic: "how long to Peterborough right now?", "when ' +
          'should I leave to get to Leicester for 2pm?". With arriveBy it gives a leave-by time. ' +
          'For what is on the road as well, use route_check. Costs 1 TomTom route request.',
        inputSchema: journeyFields,
        annotations: READ_ONLY,
      },
      (args) =>
        runTool(context, 'get_travel_time', async () => {
          const journey = await planJourney(context, args);
          return jsonResult(
            {
              from: placeView(journey.from),
              to: placeView(journey.to),
              travel: journey.travel,
              summary: travelSentence(journey.travel),
              asOf: londonIso(journey.routeAsOf),
              attribution: await attributions(context, { tomtom: true, nh: false }),
            },
            { arriveBy: args.arriveBy !== undefined },
          );
        }),
    );
  },
};
