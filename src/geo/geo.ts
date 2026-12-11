const EARTH_RADIUS_MILES = 3958.8;
export const KM_PER_MILE = 1.609344;
const RAD = Math.PI / 180;

export interface Point {
  lat: number;
  lon: number;
}

/** A box: south-west and north-east corners. */
export interface BBox {
  minLat: number;
  minLon: number;
  maxLat: number;
  maxLon: number;
}

/** Great-circle distance in miles. */
export function distanceMiles(a: Point, b: Point): number {
  const dLat = (b.lat - a.lat) * RAD;
  const dLon = (b.lon - a.lon) * RAD;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * RAD) * Math.cos(b.lat * RAD) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_MILES * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Roughly the UK, Channel Islands and Isle of Man. */
export function inUk(lat: number, lon: number): boolean {
  return lat >= 49.8 && lat <= 60.9 && lon >= -8.7 && lon <= 1.8;
}

/** A box reaching `miles` from a point in every direction. */
export function boxAround(point: Point, miles: number): BBox {
  const dLat = miles / 69.0;
  const dLon = miles / (69.0 * Math.max(Math.cos(point.lat * RAD), 0.01));
  return {
    minLat: point.lat - dLat,
    minLon: point.lon - dLon,
    maxLat: point.lat + dLat,
    maxLon: point.lon + dLon,
  };
}

/** The smallest box holding every point, grown by `miles` on each side. */
export function boxOf(points: readonly Point[], miles = 0): BBox | undefined {
  if (points.length === 0) return undefined;
  let box: BBox = { minLat: 90, minLon: 180, maxLat: -90, maxLon: -180 };
  for (const p of points) {
    box = {
      minLat: Math.min(box.minLat, p.lat),
      minLon: Math.min(box.minLon, p.lon),
      maxLat: Math.max(box.maxLat, p.lat),
      maxLon: Math.max(box.maxLon, p.lon),
    };
  }
  const grow = boxAround({ lat: (box.minLat + box.maxLat) / 2, lon: 0 }, miles);
  const dLat = grow.maxLat - grow.minLat;
  const dLon = grow.maxLon - grow.minLon;
  return {
    minLat: box.minLat - dLat / 2,
    minLon: box.minLon - dLon / 2,
    maxLat: box.maxLat + dLat / 2,
    maxLon: box.maxLon + dLon / 2,
  };
}

/** A box's area in km². */
export function boxAreaKm2(box: BBox): number {
  const midLat = (box.minLat + box.maxLat) / 2;
  const height = distanceMiles({ lat: box.minLat, lon: 0 }, { lat: box.maxLat, lon: 0 });
  const width = distanceMiles({ lat: midLat, lon: box.minLon }, { lat: midLat, lon: box.maxLon });
  return height * width * KM_PER_MILE * KM_PER_MILE;
}

export function inBox(p: Point, box: BBox): boolean {
  return p.lat >= box.minLat && p.lat <= box.maxLat && p.lon >= box.minLon && p.lon <= box.maxLon;
}

export function boxesOverlap(a: BBox, b: BBox): boolean {
  return (
    a.minLat <= b.maxLat && b.minLat <= a.maxLat && a.minLon <= b.maxLon && b.minLon <= a.maxLon
  );
}

/**
 * Miles from a point to a line of points (a single point counts as a line of one). Flat-earth
 * projection around the point: well under 1% out over the tens of miles this is used for.
 */
export function distanceToLineMiles(p: Point, line: readonly Point[]): number {
  if (line.length === 0) return Number.POSITIVE_INFINITY;
  const kx = 69.0 * Math.cos(p.lat * RAD);
  const ky = 69.0;
  const project = (q: Point) => ({ x: (q.lon - p.lon) * kx, y: (q.lat - p.lat) * ky });
  let prev = project(line[0] as Point);
  let best = Math.hypot(prev.x, prev.y);
  for (let i = 1; i < line.length; i++) {
    const next = project(line[i] as Point);
    const dx = next.x - prev.x;
    const dy = next.y - prev.y;
    const len2 = dx * dx + dy * dy;
    const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, -(prev.x * dx + prev.y * dy) / len2));
    best = Math.min(best, Math.hypot(prev.x + t * dx, prev.y + t * dy));
    prev = next;
  }
  return best;
}

/** Shortest distance in miles between two lines (each point of one against the other). */
export function lineToLineMiles(a: readonly Point[], b: readonly Point[]): number {
  let best = Number.POSITIVE_INFINITY;
  for (const p of a) best = Math.min(best, distanceToLineMiles(p, b));
  for (const p of b) best = Math.min(best, distanceToLineMiles(p, a));
  return best;
}

/** Compass bearing in degrees from a to b. */
export function bearing(a: Point, b: Point): number {
  const y = Math.sin((b.lon - a.lon) * RAD) * Math.cos(b.lat * RAD);
  const x =
    Math.cos(a.lat * RAD) * Math.sin(b.lat * RAD) -
    Math.sin(a.lat * RAD) * Math.cos(b.lat * RAD) * Math.cos((b.lon - a.lon) * RAD);
  return (Math.atan2(y, x) / RAD + 360) % 360;
}

/** The angle between two headings, 0 to 180 degrees. */
export function headingGap(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

/**
 * A straight piece from a to b cut into equal pieces no longer than `maxMiles` (at most
 * `maxPieces` of them), as the points between: a, ..., b.
 */
export function subdivide(a: Point, b: Point, maxMiles: number, maxPieces = 200): Point[] {
  const n = Math.max(1, Math.min(maxPieces, Math.ceil(distanceMiles(a, b) / maxMiles)));
  const out: Point[] = [a];
  for (let i = 1; i < n; i++) {
    out.push({ lat: a.lat + ((b.lat - a.lat) * i) / n, lon: a.lon + ((b.lon - a.lon) * i) / n });
  }
  out.push(b);
  return out;
}

/** Keep every nth point (and the last), so long polylines stay cheap to test against. */
export function thin(points: readonly Point[], max: number): Point[] {
  if (points.length <= max) return [...points];
  const step = Math.ceil(points.length / max);
  const out: Point[] = [];
  for (let i = 0; i < points.length; i += step) out.push(points[i] as Point);
  const last = points[points.length - 1] as Point;
  if (out[out.length - 1] !== last) out.push(last);
  return out;
}

/** Rounded to 4 decimal places (about 10 m), for cache keys. */
export function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}
