import { z } from 'zod';
import { boxAreaKm2, boxOf, distanceToLineMiles, inBox, thin } from '../geo/geo.js';
import { HOUR_MS, londonClock, londonIso, MINUTE_MS } from '../geo/time.js';
import { MAX_BOX_KM2, TomTomUnavailable } from '../tomtom/source.js';
import { TomTomError } from '../tomtom/client.js';
import type { RouteResult } from '../tomtom/parse.js';
import { alongRoute, oppositeDirection } from '../traffic/along.js';
import { byImpact } from '../traffic/impact.js';
import { mergeItems } from '../traffic/merge.js';
import type { Sign, TrafficItem } from '../traffic/types.js';
import type { ToolContext } from '../mcp/context.js';
import { staleAfterMs } from '../nh/store.js';
import { jsonResult, READ_ONLY, runTool, ToolInputError } from './result.js';
import {
  attributions,
  closuresChecked,
  describeItem,
  durationText,
  happensDuring,
  itemView,
  LIVE_WINDOW_MS,
  minutesAgo,
  missingNote,
  nhItems,
  placeInput,
  placeView,
  readTime,
  resolvePlace,
  summariseItems,
  type PlaceArgs,
  type ResolvedPlace,
  TIME_FORMAT,
  timeInput,
} from './shared.js';
import { bySignUse, sameMessageOnce, signKind } from '../traffic/signs.js';
import type { ToolModule } from './types.js';

/** Route points kept for corridor tests. */
const MAX_ROUTE_POINTS = 600;
const MAX_ON_ROUTE = 15;
const MAX_SIGNS = 10;
/** A departAt this far in the past is a mistake, not "now". */
const PAST_GRACE_MS = 5 * MINUTE_MS;
/** How far either side of the route TomTom is asked about, and signs are looked for. */
const ROUTE_BOX_MILES = 0.5;
const SIGN_MILES = 0.2;

const journeyFields = {
  from: placeInput
    .optional()
    .describe(
      "Start. Leave out for the server's home location if it has one; otherwise pass where the user is.",
    ),
  to: placeInput.describe('Destination: postcode, town or lat/lon.'),
  arriveBy: timeInput
    .optional()
    .describe(
      `Arrive by this time: the answer gives a leave-by time. Use this OR departAt. ${TIME_FORMAT}.`,
    ),
  departAt: timeInput.optional().describe(`Leave at this time (default now). ${TIME_FORMAT}.`),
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
      'arriveBy is in the past. A time without a date means today: send the date too for another day (2026-12-11T09:30), or leave it out to travel now.',
    );
  }
  if (departAt !== undefined && departAt < now - PAST_GRACE_MS) {
    throw new ToolInputError(
      'invalid',
      'departAt is in the past. A time without a date means today: send the date too for another day (2026-12-11T09:30), or leave it out to travel now.',
    );
  }
  // TomTom wants a departure in the future; "a few minutes ago" means now.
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
  const when = { arriveAt, departAt: departure };
  const extra = liveExtraSeconds(route, when, now);
  const planned = departureOf(route, when, now) - extra * 1000;
  // Too late for the planned trip: the answer is about leaving now, so check that drive.
  const late = 'leaveByPassed' in travel;
  const start = late ? now : planned;
  const end =
    late || route.arrival === undefined
      ? start + (route.travelSeconds + extra) * 1000
      : route.arrival;
  return { from, to, route, routeAsOf: cached.asOf, travel, start, end };
}

/**
 * When the trip leaves. TomTom normally says; without its departure time, an arriveBy trip
 * leaves the travel time before the arrival, not now.
 */
function departureOf(
  route: RouteResult,
  when: { arriveAt?: number; departAt?: number },
  now: number,
): number {
  if (route.departure !== undefined) return route.departure;
  if (when.arriveAt !== undefined) return when.arriveAt - route.travelSeconds * 1000;
  return when.departAt ?? now;
}

/**
 * With arriveBy, how much longer the drive takes in live traffic than TomTom's own travel time,
 * for a trip starting within two hours. Measured against that travel time, not the typical one:
 * if TomTom has already counted live traffic there is nothing to add.
 */
function liveExtraSeconds(
  route: RouteResult,
  when: { arriveAt?: number; departAt?: number },
  now: number,
): number {
  if (when.arriveAt === undefined || route.liveSeconds === undefined) return 0;
  if (departureOf(route, when, now) - now > LIVE_WINDOW_MS) return 0;
  return Math.max(0, route.liveSeconds - route.travelSeconds);
}

/** The time part of an answer. With arriveBy, leave-by includes `liveExtraSeconds`. */
function travelView(
  context: ToolContext,
  route: RouteResult,
  when: { arriveAt?: number; departAt?: number; bufferMinutes: number },
) {
  const now = context.now();
  const departure = departureOf(route, when, now);
  const live = departure - now <= LIVE_WINDOW_MS;
  const extraSeconds = liveExtraSeconds(route, when, now);
  const durationMinutes = Math.round((route.travelSeconds + extraSeconds) / 60);
  const trafficDelayMinutes = Math.round((route.trafficDelaySeconds + extraSeconds) / 60);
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
    const leaveBy = departure - extraSeconds * 1000 - when.bufferMinutes * MINUTE_MS;
    return {
      ...base,
      leaveBy: londonIso(leaveBy),
      arriveBy: londonIso(when.arriveAt),
      bufferMinutes: when.bufferMinutes,
      // Too late to leave by then: say so, and when leaving now would get there.
      ...(leaveBy < now
        ? {
            leaveByPassed: true,
            arriveAroundIfLeavingNow: londonIso(now + (route.travelSeconds + extraSeconds) * 1000),
          }
        : {}),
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
  const head = `${durationText(travel.durationMinutes)}, ${travel.distanceMiles} miles${slower}.`;
  if ('leaveBy' in travel && travel.leaveBy !== undefined && travel.arriveBy !== undefined) {
    if (travel.arriveAroundIfLeavingNow !== undefined) {
      const late = travel.arriveAroundIfLeavingNow > travel.arriveBy;
      return (
        `${head} The time to leave by (${travel.leaveBy.slice(11, 16)}) has passed. Leaving now gets ` +
        `you there around ${travel.arriveAroundIfLeavingNow.slice(11, 16)}, ` +
        (late
          ? `after ${travel.arriveBy.slice(11, 16)}.`
          : `before ${travel.arriveBy.slice(11, 16)} but with less than the ${travel.bufferMinutes} min of slack.`)
      );
    }
    return `${head} Leave by ${travel.leaveBy.slice(11, 16)} to arrive ${travel.arriveBy.slice(11, 16)}.`;
  }
  if ('arriveAround' in travel && travel.arriveAround !== undefined) {
    return `${head} Arrive around ${travel.arriveAround.slice(11, 16)}.`;
  }
  return head;
}

const ROUTE_NH_FEEDS = [
  'closures_unplanned',
  'speed_unplanned',
  'closures_planned',
  'speed_planned',
] as const;

/** What "no items" means, given which sources were actually checked: never a false all-clear. */
function nothingText(checked: {
  liveTrip: boolean;
  tomtom: boolean;
  nhConfigured: boolean;
  closures: { live: boolean; planned: boolean };
}): string {
  const { live, planned } = checked.closures;
  if (!checked.liveTrip) {
    return planned
      ? 'No planned closures on the route at that time.'
      : 'Planned closures could not be checked.';
  }
  if (checked.tomtom) {
    return (live && planned) || !checked.nhConfigured
      ? 'Nothing reported on the route.'
      : 'TomTom reports nothing on the route, but not all National Highways closures could be checked.';
  }
  return live && planned
    ? 'Nothing reported on National Highways roads on the route, but live incidents on other roads could not be checked.'
    : live || planned
      ? 'Nothing found on the route, but TomTom and some National Highways closures could not be checked, so this is not an all-clear.'
      : 'Incidents on the route could not be checked.';
}

function signView(context: ToolContext, { item: sign, count }: { item: Sign; count: number }) {
  return {
    sign: sign.id,
    ...(count > 1 ? { signsShowingThis: count } : {}),
    ...(sign.road === undefined ? {} : { road: sign.road }),
    ...(sign.direction === undefined ? {} : { direction: sign.direction }),
    text: sign.text,
    about: signKind(sign.text),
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
          'signs (National Highways), plus planned closures later today. For a trip more than two ' +
          'hours away only planned closures are checked: what is happening now will have changed. ' +
          'Use one call per journey; get_travel_time is the cheaper choice when only the time ' +
          'matters. Costs 1 TomTom route and, for a trip within two hours, 1 incidents request.',
        inputSchema: z.object(journeyFields),
        annotations: READ_ONLY,
      },
      (args) =>
        runTool(context, 'route_check', async () => {
          const journey = await planJourney(context, args);
          const now = context.now();
          const line = thin(journey.route.points, MAX_ROUTE_POINTS);
          const notes: string[] = [];

          // TomTom incidents in the route's box, unless it's bigger than TomTom allows. They are
          // what's happening now, so a trip later on doesn't spend a request on them.
          let tomtomItems: TrafficItem[] = [];
          let usedTomTomIncidents = false;
          const liveTrip = journey.start - now <= LIVE_WINDOW_MS;
          const box = boxOf(line, ROUTE_BOX_MILES);
          // Without the route's line nothing can be placed on it, so nothing is an all-clear.
          const lineKnown = line.length >= 2;
          if (!lineKnown) {
            notes.push(
              "TomTom gave the journey time but not the route's path, so incidents, closures and signs on it could not be checked.",
            );
          } else if (!liveTrip) {
            notes.push(
              'This trip is more than two hours away, so incidents happening now are left out; planned closures for that time are included.',
            );
          } else if (box !== undefined && boxAreaKm2(box) <= MAX_BOX_KM2) {
            try {
              const cached = await context.tomtom.incidents(box, false);
              usedTomTomIncidents = true;
              tomtomItems = cached.value.filter((i) => alongRoute(i, line));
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

          const nh = nhItems(context, ROUTE_NH_FEEDS);
          const closures = closuresChecked(nh);
          if (!context.nh.configured)
            notes.push('National Highways data is not set up on this server.');
          else if (nh.missing.length > 0) notes.push(missingNote(context, nh.missing));
          const nhOnRoute = nh.items.filter((i) => alongRoute(i, line));
          const duringTrip = (i: TrafficItem) => happensDuring(i, journey.start, journey.end, now);
          const items = mergeItems(nhOnRoute.filter(duringTrip), tomtomItems, now)
            .filter(duringTrip)
            .sort(byImpact);
          const laterEnd = Math.max(journey.end, now) + 24 * HOUR_MS;
          const plannedLater = nhOnRoute
            .filter(
              (i) =>
                i.kind !== 'speed_limit' &&
                (i.starts ?? 0) > journey.end &&
                (i.starts ?? 0) <= laterEnd,
            )
            .sort((a, b) => (a.starts ?? 0) - (b.starts ?? 0));

          // Signs say what is showing now, so they only belong on a trip starting soon.
          const heldSigns = liveTrip && lineKnown ? context.nh.signs() : undefined;
          const signsStale =
            heldSigns !== undefined && now - heldSigns.asOf > staleAfterMs('signs');
          if (signsStale)
            notes.push('The motorway signs feed has stopped updating, so signs are left out.');
          // No signs held at all (just restarted, or the feed is failing): an empty list would
          // read as "no signs lit".
          if (liveTrip && lineKnown && context.nh.configured && heldSigns === undefined)
            notes.push('Motorway signs could not be loaded, so signs are left out.');
          const signSnapshot = signsStale ? undefined : heldSigns;
          if (
            signSnapshot?.box !== undefined &&
            !line.every((p) => inBox(p, signSnapshot.box as NonNullable<typeof signSnapshot.box>))
          ) {
            notes.push(
              'This server only holds motorway signs for one area, and part of this route is outside it, so signs there are missing.',
            );
          }
          const signs = sameMessageOnce(
            (signSnapshot?.data ?? [])
              .filter(
                (s) =>
                  distanceToLineMiles(s.point, line) <= SIGN_MILES &&
                  !oppositeDirection(s.direction, line, s.point),
              )
              .sort(bySignUse),
            (s) => s,
          ).slice(0, MAX_SIGNS);

          const summary = [
            travelSentence(journey.travel),
            items.length > 0
              ? summariseItems(items, 2)
              : lineKnown
                ? nothingText({
                    liveTrip,
                    tomtom: usedTomTomIncidents,
                    nhConfigured: context.nh.configured,
                    closures,
                  })
                : 'What is on the route could not be checked.',
            items.length > 0 && context.nh.configured && !closures.planned
              ? 'Planned closures could not be checked.'
              : '',
            plannedLater.length > 0
              ? `Planned later: ${describeItem(plannedLater[0] as TrafficItem)}, from ${londonClock(plannedLater[0]?.starts ?? 0)}.`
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
        inputSchema: z.object(journeyFields),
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
