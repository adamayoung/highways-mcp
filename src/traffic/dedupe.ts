import { HOUR_MS } from '../geo/time.js';
import { lineToLineMiles } from '../geo/geo.js';
import type { TrafficItem } from './types.js';

/** Same place: within about 300 m. */
const SAME_PLACE_MILES = 0.19;

const hourOf = (ms: number | undefined) =>
  ms === undefined ? 'x' : String(Math.round(ms / HOUR_MS));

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
    const newestFirst = [...group].sort(
      (a, b) => (b.lastUpdated ?? 0) - (a.lastUpdated ?? 0) || a.id.localeCompare(b.id),
    );
    for (const item of newestFirst) {
      if (!kept.some((k) => lineToLineMiles(k.points, item.points) <= SAME_PLACE_MILES)) {
        kept.push(item);
      }
    }
    out.push(...kept);
  }
  return out;
}
