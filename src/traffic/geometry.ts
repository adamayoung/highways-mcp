import { distanceMiles, distanceToLineMiles, lineToLineMiles, type Point } from '../geo/geo.js';
import type { TrafficItem } from './types.js';

/** Every line an item is drawn with: nearly always one, but NH closures can have dozens. */
export function linesOf(item: TrafficItem): readonly Point[][] {
  return item.lines ?? [item.points];
}

export function lineMiles(points: readonly Point[]): number {
  let total = 0;
  for (let i = 0; i + 1 < points.length; i++) {
    total += distanceMiles(points[i] as Point, points[i + 1] as Point);
  }
  return total;
}

/** Miles from a place to the nearest part of an item. */
export function milesToItem(p: Point, item: TrafficItem): number {
  return Math.min(...linesOf(item).map((line) => distanceToLineMiles(p, line)));
}

/** Miles between the nearest parts of two items. */
export function milesBetween(a: TrafficItem, b: TrafficItem): number {
  return Math.min(...linesOf(a).flatMap((x) => linesOf(b).map((y) => lineToLineMiles(x, y))));
}

/** Lines whose ends are this close (about 50 m) carry on from each other. */
const JOIN_MILES = 0.03;

/**
 * Pieces of road joined end to end where one carries on from another, whatever order they come
 * in. Pieces that don't touch stay apart: a line drawn between them would be road nobody closed.
 */
export function joinLines(pieces: readonly (readonly Point[])[]): Point[][] {
  const left = pieces.filter((p) => p.length > 0).map((p) => [...p]);
  const touches = (a: readonly Point[], b: readonly Point[]) =>
    distanceMiles(a[a.length - 1] as Point, b[0] as Point) <= JOIN_MILES;
  const out: Point[][] = [];
  for (let line = left.shift(); line !== undefined; line = left.shift()) {
    for (;;) {
      const current: Point[] = line;
      const after = left.findIndex((p) => touches(current, p));
      if (after >= 0) {
        line = [...current, ...left.splice(after, 1).flat()];
        continue;
      }
      const before = left.findIndex((p) => touches(p, current));
      if (before < 0) break;
      line = [...left.splice(before, 1).flat(), ...current];
    }
    out.push(line);
  }
  return out;
}
