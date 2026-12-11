import { describe, expect, it } from 'vitest';
import type { Point } from '../../src/geo/geo.js';
import { alongRoute } from '../../src/traffic/along.js';
import { dedupeItems } from '../../src/traffic/dedupe.js';
import { byImpact, impactScore } from '../../src/traffic/impact.js';
import type { TrafficItem } from '../../src/traffic/types.js';

// A route heading east along latitude 52.6, a point every ~0.4 miles.
const route: Point[] = Array.from({ length: 61 }, (_, i) => ({ lat: 52.6, lon: -0.7 + i * 0.01 }));
const MILE_LAT = 1 / 69;

const item = (o: Partial<TrafficItem>): TrafficItem => ({
  id: 'tt:1',
  sources: ['TomTom'],
  kind: 'jam',
  severity: 'moderate',
  points: [
    { lat: 52.6, lon: -0.5 },
    { lat: 52.6, lon: -0.48 },
  ],
  ...o,
});

describe('alongRoute', () => {
  it('keeps a long closure drawn with two points when a short trip runs through it', () => {
    // 21 miles of A-road as one straight line; the trip is the 3 miles in its middle.
    const closure = item({
      id: 'nh:long',
      sources: ['National Highways'],
      kind: 'closure',
      points: [
        { lat: 52.6, lon: -0.65 },
        { lat: 52.6, lon: -0.15 },
      ],
    });
    const short: Point[] = Array.from({ length: 8 }, (_, i) => ({
      lat: 52.6,
      lon: -0.44 + i * 0.01,
    }));
    expect(alongRoute(closure, short)).toBe(true);
    // A trip that only shares the first few miles of it still drives into the closure.
    const start: Point[] = Array.from({ length: 21 }, (_, i) => ({
      lat: 52.6,
      lon: -0.8 + i * 0.01,
    }));
    expect(alongRoute(closure, start)).toBe(true);
    // The same line a mile to the north is another road.
    const north = closure.points.map((p) => ({ lat: p.lat + MILE_LAT, lon: p.lon }));
    expect(alongRoute({ ...closure, points: north }, short)).toBe(false);
  });

  it('keeps a queue on the route heading the same way', () => {
    expect(alongRoute(item({}), route)).toBe(true);
  });

  it('drops the same queue on the other carriageway (TomTom lines run with the traffic)', () => {
    expect(
      alongRoute(
        item({
          points: [
            { lat: 52.6002, lon: -0.48 },
            { lat: 52.6002, lon: -0.5 },
          ],
        }),
        route,
      ),
    ).toBe(false);
  });

  it('drops a parallel road half a mile away, which a 1-mile buffer used to catch', () => {
    const lat = 52.6 + 0.5 * MILE_LAT;
    expect(
      alongRoute(
        item({
          points: [
            { lat, lon: -0.5 },
            { lat, lon: -0.48 },
          ],
        }),
        route,
      ),
    ).toBe(false);
  });

  it('drops a side street that crosses the route', () => {
    expect(
      alongRoute(
        item({
          kind: 'closure',
          points: [
            { lat: 52.6 - 0.2 * MILE_LAT, lon: -0.5 },
            { lat: 52.6 + 0.2 * MILE_LAT, lon: -0.5 },
          ],
        }),
        route,
      ),
    ).toBe(false);
  });

  it('reads NH lines either way round, but checks their named direction', () => {
    const reversed = [
      { lat: 52.6, lon: -0.48 },
      { lat: 52.6, lon: -0.5 },
    ];
    const nh = (direction: TrafficItem['direction']) =>
      item({ id: 'nh:1', sources: ['National Highways'], direction, points: reversed });
    expect(alongRoute(nh('eastbound'), route)).toBe(true);
    expect(alongRoute(nh('westbound'), route)).toBe(false);
    expect(alongRoute(nh('both'), route)).toBe(true);
  });

  it('keeps a point item only right next to the route', () => {
    expect(alongRoute(item({ points: [{ lat: 52.6005, lon: -0.5 }] }), route)).toBe(true);
    expect(alongRoute(item({ points: [{ lat: 52.6 + 0.3 * MILE_LAT, lon: -0.5 }] }), route)).toBe(
      false,
    );
  });
});

describe('impact', () => {
  it('ranks a long queue on the A1 above a short closure on a lane', () => {
    const queue = item({ road: 'A1', severity: 'major', delayMinutes: 17 });
    const lane = item({ id: 'tt:2', kind: 'closure', severity: 'closed', lengthMiles: 0.1 });
    expect(impactScore(queue)).toBeGreaterThan(impactScore(lane));
    expect([lane, queue].sort(byImpact)[0]).toBe(queue);
  });
});

describe('dedupeItems', () => {
  const closure = (id: string, o: Partial<TrafficItem> = {}): TrafficItem =>
    item({
      id,
      sources: ['National Highways'],
      kind: 'lane_closure',
      road: 'M1',
      direction: 'southbound',
      planned: true,
      starts: Date.UTC(2026, 11, 10, 20),
      ends: Date.UTC(2026, 11, 11, 6),
      ...o,
    });

  it('keeps one of the same closure published under different ids', () => {
    const out = dedupeItems([
      closure('nh:a', { lastUpdated: 1 }),
      closure('nh:b', { lastUpdated: 2 }),
      closure('nh:c'),
    ]);
    expect(out.map((i) => i.id)).toEqual(['nh:b']);
  });

  it('keeps a copy that runs further, and drops the shorter one inside it', () => {
    const longer = closure('nh:long', {
      lastUpdated: 1,
      points: [
        { lat: 52.6, lon: -0.5 },
        { lat: 52.6, lon: -0.46 },
      ],
    });
    const out = dedupeItems([closure('nh:short', { lastUpdated: 2 }), longer]);
    expect(out.map((i) => i.id)).toEqual(['nh:long']);
  });

  it('keeps an overlapping copy that reaches beyond the kept one', () => {
    const further = closure('nh:further', {
      points: [
        { lat: 52.6, lon: -0.49 },
        { lat: 52.6, lon: -0.47 },
      ],
    });
    expect(dedupeItems([closure('nh:a'), further])).toHaveLength(2);
  });

  it('keeps closures on other nights, directions or stretches', () => {
    const out = dedupeItems([
      closure('nh:a'),
      closure('nh:b', { starts: Date.UTC(2026, 11, 11, 20), ends: Date.UTC(2026, 11, 12, 6) }),
      closure('nh:c', { direction: 'northbound' }),
      closure('nh:d', {
        points: [
          { lat: 52.7, lon: -0.5 },
          { lat: 52.7, lon: -0.48 },
        ],
      }),
    ]);
    expect(out).toHaveLength(4);
  });
});
