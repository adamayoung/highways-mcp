import { HOUR_MS } from '../geo/time.js';
import { distanceMiles, distanceToLineMiles, type Point } from '../geo/geo.js';
import { baseRoad } from './roads.js';
import type { TrafficItem } from './types.js';

/** Same place: within about 300 m. */
const SAME_PLACE_MILES = 0.19;

const hourOf = (ms: number | undefined) =>
  ms === undefined ? 'x' : String(Math.round(ms / HOUR_MS));

function lengthMiles(points: readonly Point[]): number {
  let total = 0;
  for (let i = 0; i + 1 < points.length; i++) {
    total += distanceMiles(points[i] as Point, points[i + 1] as Point);
  }
  return total;
}

/** Is every part of `inner` (its points and the middle of each piece) on `outer`? */
function coveredBy(inner: readonly Point[], outer: readonly Point[]): boolean {
  const probes: Point[] = [...inner];
  for (let i = 0; i + 1 < inner.length; i++) {
    const a = inner[i] as Point;
    const b = inner[i + 1] as Point;
    probes.push({ lat: (a.lat + b.lat) / 2, lon: (a.lon + b.lon) / 2 });
  }
  return probes.every((p) => distanceToLineMiles(p, outer) <= SAME_PLACE_MILES);
}

/**
 * National Highways sometimes publishes one closure several times under different ids. Keep one
 * of each: same road, direction, kind, start and end (to the hour), within ~300 m. The most
 * recently updated copy wins.
 */
export function dedupeItems(items: readonly TrafficItem[]): TrafficItem[] {
  const groups = new Map<string, TrafficItem[]>();
  const out: TrafficItem[] = [];
  for (const item of items) {
    if (item.road === undefined) {
      out.push(item);
      continue;
    }
    const key = [
      item.road,
      item.direction ?? '',
      item.kind,
      item.planned === true ? 'p' : 'u',
      item.speedLimitMph ?? '',
      hourOf(item.starts),
      hourOf(item.ends),
    ].join('|');
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [item]);
    else group.push(item);
  }
  for (const group of groups.values()) {
    const kept: TrafficItem[] = [];
    const longestFirst = group
      .map((item) => ({ item, length: lengthMiles(item.points) }))
      .sort(
        (a, b) =>
          b.length - a.length ||
          (b.item.lastUpdated ?? 0) - (a.item.lastUpdated ?? 0) ||
          a.item.id.localeCompare(b.item.id),
      );
    for (const { item } of longestFirst) {
      if (!kept.some((k) => coveredBy(item.points, k.points))) kept.push(item);
    }
    out.push(...kept);
  }
  return out;
}

function timesOverlap(a: TrafficItem, b: TrafficItem): boolean {
  return (
    (a.starts ?? Number.NEGATIVE_INFINITY) <= (b.ends ?? Number.POSITIVE_INFINITY) &&
    (b.starts ?? Number.NEGATIVE_INFINITY) <= (a.ends ?? Number.POSITIVE_INFINITY)
  );
}

/** The part of time a list is about. */
export interface TimeWindow {
  start: number;
  end: number;
  /** How long a live limit with no end time is taken to last. */
  liveUntil: number;
}

/** Is `lower` in force for all of the time `limit` is, within the window? */
function lastsAsLong(lower: TrafficItem, limit: TrafficItem, window: TimeWindow): boolean {
  const from = (i: TrafficItem) => Math.max(i.starts ?? window.start, window.start);
  const to = (i: TrafficItem) =>
    Math.min(i.ends ?? (i.planned === true ? window.end : window.liveUntil), window.end);
  return from(lower) <= from(limit) && to(lower) >= to(limit);
}

/** Does `lower` override `limit`: the same stretch, carriageway and time, at a lower speed? */
function overrides(lower: TrafficItem, limit: TrafficItem): boolean {
  if (lower === limit || lower.kind !== 'speed_limit') return false;
  if (lower.speedLimitMph === undefined || limit.speedLimitMph === undefined) return false;
  // Equal limits: the live (unplanned) one stands for both.
  const slower =
    lower.speedLimitMph < limit.speedLimitMph ||
    (lower.speedLimitMph === limit.speedLimitMph &&
      lower.planned !== true &&
      limit.planned === true);
  if (!slower) return false;
  if (lower.road === undefined || limit.road === undefined) return false;
  if (baseRoad(lower.road) !== baseRoad(limit.road)) return false;
  const directions = [lower.direction, limit.direction];
  if (
    !directions.includes(undefined) &&
    !directions.includes('both') &&
    lower.direction !== limit.direction
  )
    return false;
  return timesOverlap(lower, limit) && coveredBy(limit.points, lower.points);
}

/**
 * A planned and an unplanned speed limit on the same stretch at once: drivers get the lower one,
 * so list only that. A limit is dropped only where the lower one covers all of it, so a
 * neighbouring stretch at another speed stays. For a list covering days, pass its `window`: a
 * limit then also stays if the lower one covers only part of its time.
 */
export function keepLowerSpeedLimits<T extends TrafficItem>(
  items: readonly T[],
  window?: TimeWindow,
): T[] {
  const limits = items.filter((i) => i.kind === 'speed_limit');
  if (limits.length < 2) return [...items];
  return items.filter(
    (item) =>
      item.kind !== 'speed_limit' ||
      !limits.some(
        (other) =>
          overrides(other, item) && (window === undefined || lastsAsLong(other, item, window)),
      ),
  );
}
