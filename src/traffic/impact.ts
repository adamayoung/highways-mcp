import type { TrafficItem } from './types.js';

export type RoadClass = 'motorway' | 'a_road' | 'b_road' | 'local';

/** M1, A1(M) -> motorway; A47 -> a_road; B1234 -> b_road; anything else is a local road. */
export function roadClass(road: string | undefined): RoadClass {
  if (road === undefined) return 'local';
  if (road.startsWith('M') || road.endsWith('(M)')) return 'motorway';
  if (road.startsWith('A')) return 'a_road';
  if (road.startsWith('B')) return 'b_road';
  return 'local';
}

const ROAD_WEIGHT: Record<RoadClass, number> = {
  motorway: 1.5,
  a_road: 1.2,
  b_road: 0.8,
  local: 0.5,
};

/** What an item does to traffic before its delay is counted. */
function baseScore(item: TrafficItem): number {
  switch (item.kind) {
    case 'closure':
      return 40;
    case 'accident':
      return 30;
    case 'jam':
      return item.severity === 'major' ? 30 : item.severity === 'moderate' ? 15 : 5;
    case 'lane_closure':
    case 'broken_down_vehicle':
      return 15;
    case 'weather':
      return 10;
    case 'roadworks':
      return 8;
    default:
      return 5;
  }
}

/**
 * How much an item matters to a driver: live delay counts most (10 points a minute), then what
 * it is, weighted by the kind of road. A 17-minute queue on the A1 (about 240) beats a short
 * closure on a lane with no number (about 20).
 */
export function impactScore(item: TrafficItem): number {
  return (baseScore(item) + 10 * (item.delayMinutes ?? 0)) * ROAD_WEIGHT[roadClass(item.road)];
}

/** Biggest impact first, then most recently updated. */
export function byImpact(a: TrafficItem, b: TrafficItem): number {
  return (
    impactScore(b) - impactScore(a) ||
    (b.lastUpdated ?? 0) - (a.lastUpdated ?? 0) ||
    a.id.localeCompare(b.id)
  );
}
