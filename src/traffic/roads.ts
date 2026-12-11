import { bearing, type Point } from '../geo/geo.js';
import type { Direction } from './types.js';

/**
 * A road number. A capital letter may have a space before the digits ("A 47"); a lower-case one
 * must not ("a47"), so prose like "a 40mph limit" isn't read as the A40. The number must not run
 * into more digits or a lower-case word ("40mph"). "A1M" is read as A1(M).
 */
const ROAD = /\b([MAB]\s?|[mab])(\d{1,4})(\s?\([Mm]\)|M)?(?![\p{Ll}\d])/u;

/**
 * "A 47" -> "A47", "a1(m)" -> "A1(M)". "A1" and "A1(M)" stay distinct. Undefined when the text
 * holds no road number.
 */
export function normaliseRoad(text: string | undefined | null): string | undefined {
  if (text === undefined || text === null) return undefined;
  const m = ROAD.exec(text);
  if (m === null) return undefined;
  return `${(m[1] ?? '').trim().toUpperCase()}${m[2] ?? ''}${m[3] === undefined ? '' : '(M)'}`;
}

/** The road without its motorway suffix: "A1(M)" -> "A1". */
export function baseRoad(road: string): string {
  return road.replace('(M)', '');
}

/** Does an item's road match a road the caller asked for? A1 also matches A1(M). */
export function roadMatches(itemRoad: string | undefined, wanted: string): boolean {
  if (itemRoad === undefined) return false;
  return itemRoad === wanted || itemRoad.replace('(M)', '') === wanted;
}

const NH_DIRECTIONS: Record<string, Direction> = {
  northbound: 'northbound',
  southbound: 'southbound',
  eastbound: 'eastbound',
  westbound: 'westbound',
  clockwise: 'clockwise',
  anticlockwise: 'anticlockwise',
  both: 'both',
  bothways: 'both',
  allDirections: 'both',
};

/** DATEX directionOnLinearSection / direction values ("northBound", "both") to ours. */
export function nhDirection(value: string | undefined): Direction | undefined {
  if (value === undefined) return undefined;
  const key = value.replace(/[\s_-]/g, '').toLowerCase();
  return Object.entries(NH_DIRECTIONS).find(([k]) => k.toLowerCase() === key)?.[1];
}

/**
 * TomTom gives no direction, so take it from the line's overall bearing: north/south when it
 * runs more that way than east/west. Undefined for a point or a loop.
 */
export function directionOfLine(points: readonly Point[]): Direction | undefined {
  if (points.length < 2) return undefined;
  const first = points[0] as Point;
  const last = points[points.length - 1] as Point;
  if (first.lat === last.lat && first.lon === last.lon) return undefined;
  const b = bearing(first, last);
  if (b >= 315 || b < 45) return 'northbound';
  if (b < 135) return 'eastbound';
  if (b < 225) return 'southbound';
  return 'westbound';
}

/** Does a direction the caller asked for match an item's? "both" and unknown always match. */
export function directionMatches(item: Direction | undefined, wanted: Direction): boolean {
  return item === undefined || item === 'both' || item === wanted;
}
