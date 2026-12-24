import { bearing, headingGap } from '../geo/geo.js';
import { joinSameRecord, keepLowerSpeedLimits } from './dedupe.js';
import { milesBetween } from './geometry.js';
import { baseRoad } from './roads.js';
import {
  type Direction,
  NH_SOURCE,
  SEVERITY_RANK,
  TOMTOM_SOURCE,
  type TrafficItem,
} from './types.js';

/** Two items closer than this (about 300 m) can be the same event. */
const SAME_PLACE_MILES = 0.19;

const closureKinds = new Set(['closure', 'lane_closure', 'roadworks']);

function timesOverlap(a: TrafficItem, b: TrafficItem): boolean {
  const aStart = a.starts ?? Number.NEGATIVE_INFINITY;
  const bStart = b.starts ?? Number.NEGATIVE_INFINITY;
  const aEnd = a.ends ?? Number.POSITIVE_INFINITY;
  const bEnd = b.ends ?? Number.POSITIVE_INFINITY;
  return aStart <= bEnd && bStart <= aEnd;
}

/**
 * TomTom reports it happening now, but the NH item hasn't started: two events, even though a
 * TomTom item with no end time overlaps everything after it.
 */
function onlyOneStarted(tomtom: TrafficItem, nh: TrafficItem, now: number): boolean {
  const live = tomtom.planned !== true && (tomtom.starts ?? now) <= now;
  return live && nh.starts !== undefined && nh.starts > now;
}

function samePlace(a: TrafficItem, b: TrafficItem): boolean {
  return (
    a.road !== undefined &&
    b.road !== undefined &&
    // A1 and A1(M) are named either way by the two sources for the same stretch.
    baseRoad(a.road) === baseRoad(b.road) &&
    milesBetween(a, b) <= SAME_PLACE_MILES &&
    timesOverlap(a, b)
  );
}

const NOMINAL: Partial<Record<Direction, number>> = {
  northbound: 0,
  eastbound: 90,
  southbound: 180,
  westbound: 270,
};
/** A TomTom line heading further than this from NH's named direction is the other carriageway. */
const OTHER_CARRIAGEWAY_DEGREES = 110;

/**
 * Could a TomTom item be on the carriageway an NH item names? Both carriageways of a road sit
 * well inside SAME_PLACE_MILES, so place alone can't tell them apart. TomTom lines run with the
 * traffic, so the line's own heading is compared with NH's named direction: a "northbound" road
 * can run north-east, but not south. Unknown, "both" and clockwise/anticlockwise fit either.
 */
export function sameCarriageway(tomtom: TrafficItem, nh: TrafficItem): boolean {
  if (tomtom.direction === 'both' || nh.direction === 'both') return true;
  const named = nh.direction === undefined ? undefined : NOMINAL[nh.direction];
  if (named === undefined) return true;
  const first = tomtom.points[0];
  const last = tomtom.points[tomtom.points.length - 1];
  if (
    first !== undefined &&
    last !== undefined &&
    (first.lat !== last.lat || first.lon !== last.lon)
  )
    return headingGap(bearing(first, last), named) <= OTHER_CARRIAGEWAY_DEGREES;
  const said = tomtom.direction === undefined ? undefined : NOMINAL[tomtom.direction];
  return said === undefined || headingGap(said, named) < 180;
}

/** A TomTom item reporting the same thing as an NH item. */
function compatible(tomtom: TrafficItem, nh: TrafficItem): boolean {
  if (nh.kind === 'speed_limit') return false;
  // A full closure must not disappear into a lane closure, roadworks or an accident nearby.
  if (tomtom.kind === 'closure' && nh.kind !== 'closure') return false;
  if (closureKinds.has(tomtom.kind) && closureKinds.has(nh.kind)) return true;
  // Anything TomTom sees on a stretch NH has closed unplanned is the same event.
  return nh.planned === false && tomtom.kind !== 'jam';
}

/**
 * Merge TomTom and National Highways items describing the same event. NH wins on what is
 * closed, lanes and planned times; TomTom adds the live delay and its severity. A TomTom jam on
 * the same stretch as an NH closure stays separate, with `relatedTo` naming the closure. Items
 * on opposite carriageways are never merged or linked. Where NH has two speed limits on one
 * stretch at once (a planned and an unplanned one), only the lower is kept, and
 * works published with their limit under one id are one item. Something TomTom
 * reports now is never merged into or linked to NH works that start after `now`.
 *
 * Done per answer, in memory, and never stored (TomTom terms 11.6.1).
 */
export function mergeItems(
  nh: readonly TrafficItem[],
  tomtom: readonly TrafficItem[],
  now: number,
): TrafficItem[] {
  const merged = joinSameRecord(keepLowerSpeedLimits(nh)).map((item) => ({
    ...item,
    sources: [...item.sources],
  }));
  const out: TrafficItem[] = [];
  for (const t of tomtom) {
    const sameEvent = (n: TrafficItem) =>
      !onlyOneStarted(t, n, now) && samePlace(t, n) && sameCarriageway(t, n);
    const match = merged.find((n) => compatible(t, n) && sameEvent(n));
    if (match !== undefined) {
      if (!match.sources.includes(TOMTOM_SOURCE)) match.sources.push(TOMTOM_SOURCE);
      if (t.delayMinutes !== undefined) {
        match.delayMinutes = Math.max(match.delayMinutes ?? 0, t.delayMinutes);
      }
      if (SEVERITY_RANK[t.severity] > SEVERITY_RANK[match.severity]) match.severity = t.severity;
      match.lengthMiles ??= t.lengthMiles;
      if ((t.lastUpdated ?? 0) > (match.lastUpdated ?? 0)) match.lastUpdated = t.lastUpdated;
      continue;
    }
    const related =
      t.kind === 'jam'
        ? merged.find(
            (n) => closureKinds.has(n.kind) && n.sources.includes(NH_SOURCE) && sameEvent(n),
          )
        : undefined;
    out.push(related === undefined ? t : { ...t, relatedTo: related.id });
  }
  return [...merged, ...out];
}

/** Most severe first, then longest delay, then most recently updated. */
export function bySeverity(a: TrafficItem, b: TrafficItem): number {
  return (
    SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] ||
    (b.delayMinutes ?? 0) - (a.delayMinutes ?? 0) ||
    (b.lastUpdated ?? 0) - (a.lastUpdated ?? 0) ||
    a.id.localeCompare(b.id)
  );
}
