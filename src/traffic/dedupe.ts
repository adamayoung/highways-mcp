import { HOUR_MS } from '../geo/time.js';
import { distanceMiles, distanceToLineMiles, type Point } from '../geo/geo.js';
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
