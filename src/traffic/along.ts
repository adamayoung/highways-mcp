import {
  bearing,
  boxOf,
  distanceMiles,
  distanceToLineMiles,
  inBox,
  type Point,
} from '../geo/geo.js';
import type { Direction, TrafficItem } from './types.js';
import { NH_SOURCE } from './types.js';

/** How far an item may sit from the route line and still be on it (about 160 m). */
export const ON_ROUTE_MILES = 0.1;
/** Headings closer than this count as the same direction of travel. */
const SAME_HEADING_DEGREES = 50;

function headingGap(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

/** The index of the route point nearest `p`. */
function nearestIndex(route: readonly Point[], p: Point): number {
  let best = 0;
  let bestD = Number.POSITIVE_INFINITY;
  for (let i = 0; i < route.length; i++) {
    const q = route[i] as Point;
    const d = (q.lat - p.lat) ** 2 + ((q.lon - p.lon) * Math.cos((p.lat * Math.PI) / 180)) ** 2;
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  return best;
}

/** The route's heading (degrees) at the point nearest `p`. */
export function routeHeadingAt(route: readonly Point[], p: Point): number | undefined {
  if (route.length < 2) return undefined;
  const i = nearestIndex(route, p);
  const a = route[Math.max(0, i - 1)] as Point;
  const b = route[Math.min(route.length - 1, i + 1)] as Point;
  return bearing(a, b);
}

export function compass(deg: number): Direction {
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

/** Is a named carriageway direction the opposite of the way the route goes here? */
export function oppositeDirection(
  direction: Direction | undefined,
  route: readonly Point[],
  at: Point,
): boolean {
  const opposite = direction === undefined ? undefined : OPPOSITE[direction];
  if (opposite === undefined) return false;
  const heading = routeHeadingAt(route, at);
  return heading !== undefined && compass(heading) === opposite;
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
 *   named direction (northbound...) is checked against the route instead.
 */
export function alongRoute(item: TrafficItem, route: readonly Point[]): boolean {
  const pts = item.points;
  if (pts.length === 0 || route.length === 0) return false;
  const box = boxOf(route, 0.5);
  if (box !== undefined && !pts.some((p) => inBox(p, box))) return false;

  const fromNh = item.sources.includes(NH_SOURCE);
  const eitherWay = fromNh || item.direction === 'both';
  const mid = pts[Math.floor(pts.length / 2)] as Point;
  if (fromNh && oppositeDirection(item.direction, route, mid)) return false;

  if (pts.length === 1) return distanceToLineMiles(mid, route) <= ON_ROUTE_MILES;

  let total = 0;
  let along = 0;
  for (let i = 0; i + 1 < pts.length; i++) {
    const a = pts[i] as Point;
    const b = pts[i + 1] as Point;
    const length = distanceMiles(a, b);
    if (length === 0) continue;
    total += length;
    // Coarse NH geometry can cut corners: allow more slack on long straight pieces.
    const tolerance = Math.max(ON_ROUTE_MILES, 0.15 * length);
    const centre = { lat: (a.lat + b.lat) / 2, lon: (a.lon + b.lon) / 2 };
    if (distanceToLineMiles(centre, route) > tolerance) continue;
    if (length < 0.01) {
      along += length;
      continue;
    }
    const heading = routeHeadingAt(route, centre);
    if (heading === undefined) continue;
    const gap = headingGap(bearing(a, b), heading);
    if (gap <= SAME_HEADING_DEGREES || (eitherWay && gap >= 180 - SAME_HEADING_DEGREES)) {
      along += length;
    }
  }
  if (total === 0) return distanceToLineMiles(mid, route) <= ON_ROUTE_MILES;
  return along >= 0.5 * total || along >= 0.5;
}
