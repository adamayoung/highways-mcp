import {
  bearing,
  boxesOverlap,
  boxOf,
  distanceMiles,
  distanceToLineMiles,
  headingGap,
  subdivide,
  type Point,
} from '../geo/geo.js';
import { linesOf } from './geometry.js';
import type { Direction, TrafficItem } from './types.js';
import { NH_SOURCE } from './types.js';

/** How far an item may sit from the route line and still be on it (about 160 m). */
export const ON_ROUTE_MILES = 0.1;
/** Headings closer than this count as the same direction of travel. */
const SAME_HEADING_DEGREES = 50;
/** Long straight pieces are tested in steps this long, so one that only partly follows the route counts. */
const STEP_MILES = 0.25;
/** The most slack a coarse line gets for cutting corners. */
const MAX_SLACK_MILES = 0.5;
/** Distances closer than this are a tie (rounding at a shared corner). */
const SAME_PLACE_MILES = 1e-6;

/**
 * The route's heading (degrees) at the place on it nearest `p`: that of the one piece `p` is
 * beside, never a blend of the pieces either side of a bend. On a tie (a corner) the piece
 * before the bend wins.
 */
export function routeHeadingAt(route: readonly Point[], p: Point): number | undefined {
  let best: number | undefined;
  let bestD = Number.POSITIVE_INFINITY;
  for (let i = 0; i + 1 < route.length; i++) {
    const a = route[i] as Point;
    const b = route[i + 1] as Point;
    if (a.lat === b.lat && a.lon === b.lon) continue;
    const d = distanceToLineMiles(p, [a, b]);
    if (d < bestD - SAME_PLACE_MILES) {
      bestD = d;
      best = i;
    }
  }
  return best === undefined ? undefined : bearing(route[best] as Point, route[best + 1] as Point);
}

/** The compass heading a named direction stands for. */
const NOMINAL: Partial<Record<Direction, number>> = {
  northbound: 0,
  eastbound: 90,
  southbound: 180,
  westbound: 270,
};
/**
 * A heading within this of the named direction is that carriageway; one within this of its
 * reverse is the other. In between (a "northbound" road running due east) the name doesn't say.
 * Wider than a compass quarter on purpose: the M5 "northbound" runs north-east for miles, and a
 * route going south-west down it is on the other carriageway, not on a "westbound" road.
 */
const NAMED_WAY_DEGREES = 60;

/**
 * The ring motorways National Highways names clockwise and anticlockwise, by rough centre.
 * `reach` takes in the whole ring, so a place further out isn't on it.
 */
const RINGS: readonly { centre: Point; reach: number }[] = [
  { centre: { lat: 51.487, lon: -0.13 }, reach: 30 }, // M25 and the A282 at Dartford
  { centre: { lat: 53.474, lon: -2.25 }, reach: 12 }, // M60
];

/**
 * How a heading at a place fits a named carriageway direction: the same way, the opposite way,
 * or undefined when the name doesn't settle it (a "northbound" road running east just there).
 */
function fit(
  direction: Direction | undefined,
  heading: number,
  at: Point,
): 'same' | 'opposite' | undefined {
  if (direction === 'clockwise' || direction === 'anticlockwise') {
    // Clockwise is every compass heading in turn, so compare with the way round the centre.
    const ring = RINGS.find((r) => distanceMiles(r.centre, at) <= r.reach);
    if (ring === undefined) return undefined;
    const clockwise = headingGap(heading, bearing(ring.centre, at) + 90) < 90;
    return clockwise === (direction === 'clockwise') ? 'same' : 'opposite';
  }
  const named = direction === undefined ? undefined : NOMINAL[direction];
  if (named === undefined) return undefined;
  const gap = headingGap(heading, named);
  if (gap <= NAMED_WAY_DEGREES) return 'same';
  return gap >= 180 - NAMED_WAY_DEGREES ? 'opposite' : undefined;
}

/** A road within this of square to its named direction runs across its name: no help. */
const ACROSS_NAME_DEGREES = 15;

/**
 * The same question for a piece of the item's own line, which says more than the name alone. A
 * "northbound" carriageway can run west-south-west for a few miles (the M5 into Exeter), where
 * the name and a route heading the other way are nearly square to each other. But the line gives
 * the road's axis, and the name picks which way along it the traffic goes: the end nearer north.
 * `way` is the piece's bearing; NH draws lines in either order.
 */
function fitLine(
  direction: Direction | undefined,
  way: number,
  heading: number,
  at: Point,
): 'same' | 'opposite' | undefined {
  const named = direction === undefined ? undefined : NOMINAL[direction];
  if (named === undefined) return fit(direction, heading, at);
  const off = headingGap(way, named);
  if (Math.abs(off - 90) < ACROSS_NAME_DEGREES) return fit(direction, heading, at);
  const travel = off < 90 ? way : way + 180;
  const gap = headingGap(heading, travel);
  if (gap <= SAME_HEADING_DEGREES) return 'same';
  return gap >= 180 - SAME_HEADING_DEGREES ? 'opposite' : undefined;
}

/** Is a named carriageway direction the opposite of the way the route goes here? */
export function oppositeDirection(
  direction: Direction | undefined,
  route: readonly Point[],
  at: Point,
): boolean {
  const heading = routeHeadingAt(route, at);
  return heading !== undefined && fit(direction, heading, at) === 'opposite';
}

/**
 * Does an item lie along the route, in the route's direction of travel? A buffer test isn't
 * enough: in a town it catches both carriageways of every road the route passes. So:
 *
 * - A point item must be within ON_ROUTE_MILES of the route line.
 * - A line item must run along the route for at least half its length (or half a mile), with
 *   each counted piece heading the same way as the route there. A side street that crosses the
 *   route, or a parallel road further than ~160 m away, doesn't count.
 * - TomTom lines run in the direction of traffic, so heading the opposite way means the other
 *   carriageway. NH geometry order isn't reliable, so NH lines may run either way and their
 *   named direction (northbound, clockwise...) is checked against the route instead, over the
 *   stretch they share: elsewhere the route may have turned off and say nothing about it.
 *
 * An item drawn with several lines is on the route if any one of them is. But which carriageway
 * an NH item is on is settled over all its lines together: a northbound closure comes with the
 * slip roads that feed it, and a drive the other way that leaves by a slip beside one of them
 * (the M5 southbound to the A30 at Exeter) is still not on the closed carriageway.
 */
export function alongRoute(item: TrafficItem, route: readonly Point[]): boolean {
  const lines = linesOf(item).map((line) => lineAlongRoute(item, line, route));
  const same = lines.reduce((sum, l) => sum + l.same, 0);
  const opposite = lines.reduce((sum, l) => sum + l.opposite, 0);
  if (item.sources.includes(NH_SOURCE) && opposite > same) return false;
  return lines.some((l) => l.on);
}

/** One line against the route: is it along it, and for how many miles each way round? */
interface LineFit {
  on: boolean;
  same: number;
  opposite: number;
}
const OFF: LineFit = { on: false, same: 0, opposite: 0 };

function lineAlongRoute(
  item: TrafficItem,
  pts: readonly Point[],
  route: readonly Point[],
): LineFit {
  if (pts.length === 0 || route.length === 0) return OFF;
  // A cheap first cut: the item's own box must touch the route's. Not "a vertex inside the
  // route's box": a long closure drawn with two points has none near a short trip through it.
  const box = boxOf(route, 0.5);
  const own = boxOf(pts);
  if (box !== undefined && own !== undefined && !boxesOverlap(own, box)) return OFF;

  const fromNh = item.sources.includes(NH_SOURCE);
  const eitherWay = fromNh || item.direction === 'both';
  const mid = pts[Math.floor(pts.length / 2)] as Point;
  const atPoint = () =>
    distanceToLineMiles(mid, route) <= ON_ROUTE_MILES &&
    !(fromNh && oppositeDirection(item.direction, route, mid));
  if (pts.length === 1) return { ...OFF, on: atPoint() };

  let total = 0;
  let along = 0;
  // Miles of the shared stretch where the route goes the item's named way, and against it.
  let same = 0;
  let opposite = 0;
  const count = (miles: number, heading: number | undefined, at: Point, way?: number) => {
    along += miles;
    if (heading === undefined) return;
    const how =
      way === undefined
        ? fit(item.direction, heading, at)
        : fitLine(item.direction, way, heading, at);
    if (how === 'same') same += miles;
    if (how === 'opposite') opposite += miles;
  };
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i] as Point;
    const b = pts[i + 1] as Point;
    const length = distanceMiles(a, b);
    if (length === 0) continue;
    total += length;
    if (length < 0.01) {
      if (distanceToLineMiles(a, route) <= ON_ROUTE_MILES) {
        count(length, routeHeadingAt(route, a), a);
      }
      continue;
    }
    // Coarse NH geometry can cut corners: allow more slack on long straight pieces.
    const tolerance = Math.min(MAX_SLACK_MILES, Math.max(ON_ROUTE_MILES, 0.15 * length));
    const way = bearing(a, b);
    const steps = subdivide(a, b, STEP_MILES);
    const stepLength = length / (steps.length - 1);
    for (let j = 0; j + 1 < steps.length; j++) {
      const p = steps[j] as Point;
      const q = steps[j + 1] as Point;
      const centre = { lat: (p.lat + q.lat) / 2, lon: (p.lon + q.lon) / 2 };
      if (distanceToLineMiles(centre, route) > tolerance) continue;
      const heading = routeHeadingAt(route, centre);
      if (heading === undefined) continue;
      const gap = headingGap(way, heading);
      if (gap <= SAME_HEADING_DEGREES || (eitherWay && gap >= 180 - SAME_HEADING_DEGREES)) {
        count(stepLength, heading, centre, way);
      }
    }
  }
  if (total === 0) return { ...OFF, on: atPoint() };
  return {
    on: !(fromNh && opposite > same) && (along >= 0.5 * total || along >= 0.5),
    same,
    opposite,
  };
}
