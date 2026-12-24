import { describe, expect, it } from 'vitest';
import type { Point } from '../../src/geo/geo.js';
import { alongRoute, oppositeDirection } from '../../src/traffic/along.js';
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

  it('checks an NH direction where the route shares the road, not past where it turned off', () => {
    // North up the A-road for 3 miles, then off to the west. The closure runs on north for 9.
    const drive: Point[] = [
      ...Array.from({ length: 31 }, (_, i) => ({ lat: 52.5 + (i * 0.1) / 69, lon: -0.5 })),
      ...Array.from({ length: 30 }, (_, i) => ({ lat: 52.5 + 3 / 69, lon: -0.505 - i * 0.005 })),
    ];
    const nh = (direction: TrafficItem['direction'], spacing: number) =>
      item({
        sources: ['National Highways'],
        kind: 'closure',
        direction,
        points: Array.from({ length: Math.round(9 / spacing) + 1 }, (_, i) => ({
          lat: 52.5 + (i * spacing) / 69,
          lon: -0.5,
        })),
      });
    // Drawn coarsely, and with points so close that single pieces are too short for a heading.
    for (const spacing of [3, 0.3, 0.009]) {
      expect(alongRoute(nh('southbound', spacing), drive)).toBe(false);
      expect(alongRoute(nh('northbound', spacing), drive)).toBe(true);
    }
  });

  it('keeps a closure just before or just after a sharp turn', () => {
    // East for 4 miles, then hard back to the north-west, with sparse route points.
    const corner = { lat: 52.6, lon: -0.5 };
    const drive: Point[] = [
      { lat: 52.6, lon: -0.6 },
      { lat: 52.6, lon: -0.55 },
      corner,
      { lat: 52.63, lon: -0.55 },
      { lat: 52.66, lon: -0.6 },
    ];
    const before = [{ lat: 52.6, lon: -0.505 }, corner];
    const after = [corner, { lat: 52.603, lon: -0.505 }];
    expect(alongRoute(item({ points: before }), drive)).toBe(true);
    expect(alongRoute(item({ points: after }), drive)).toBe(true);
    expect(alongRoute(item({ points: [...before].reverse() }), drive)).toBe(false);
    expect(alongRoute(item({ points: [...after].reverse() }), drive)).toBe(false);
  });
});

describe('ring roads', () => {
  // Rough junction positions, clockwise.
  const M25: Point[] = [
    [51.68, -0.04],
    [51.68, 0.12],
    [51.6, 0.26],
    [51.485, 0.27],
    [51.395, 0.17],
    [51.28, 0.15],
    [51.262, -0.06],
    [51.264, -0.195],
    [51.317, -0.45],
    [51.407, -0.54],
    [51.497, -0.495],
    [51.57, -0.51],
    [51.66, -0.535],
    [51.72, -0.38],
    [51.685, -0.22],
  ].map(([lat, lon]) => ({ lat: lat as number, lon: lon as number }));
  const M60: Point[] = Array.from({ length: 12 }, (_, i) => ({
    lat: 53.474 + 0.084 * Math.cos((i * Math.PI) / 6),
    lon: -2.25 + 0.14 * Math.sin((i * Math.PI) / 6),
  }));

  it.each([
    ['M25', M25],
    ['M60', M60],
  ])('tells the two carriageways of the %s apart all the way round', (_name, ring) => {
    for (let i = 0; i < ring.length; i++) {
      const a = ring[i] as Point;
      const b = ring[(i + 1) % ring.length] as Point;
      const sign = { lat: (a.lat + b.lat) / 2, lon: (a.lon + b.lon) / 2 };
      const nh = (direction: TrafficItem['direction']) =>
        item({ sources: ['National Highways'], kind: 'closure', direction, points: [a, b] });

      expect(oppositeDirection('clockwise', [a, b], sign)).toBe(false);
      expect(oppositeDirection('anticlockwise', [a, b], sign)).toBe(true);
      expect(oppositeDirection('clockwise', [b, a], sign)).toBe(true);
      expect(oppositeDirection('anticlockwise', [b, a], sign)).toBe(false);
      expect(alongRoute(nh('clockwise'), [a, b])).toBe(true);
      expect(alongRoute(nh('anticlockwise'), [a, b])).toBe(false);
      expect(alongRoute(nh('clockwise'), [b, a])).toBe(false);
      expect(alongRoute(nh('anticlockwise'), [b, a])).toBe(true);
    }
  });

  it('keeps an item on a ring it does not know', () => {
    expect(oppositeDirection('clockwise', route, { lat: 52.6, lon: -0.5 })).toBe(false);
    expect(oppositeDirection('anticlockwise', route, { lat: 52.6, lon: -0.5 })).toBe(false);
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

describe('alongRoute on a road running diagonally', () => {
  // A "northbound" carriageway running north-east (like the M5 through Devon), about 14 miles.
  const northEast: Point[] = Array.from({ length: 21 }, (_, i) => ({
    lat: 50.6 + i * 0.007,
    lon: -3.6 + i * 0.012,
  }));
  const southWest = [...northEast].reverse();
  const closure = (direction: TrafficItem['direction']) =>
    item({
      id: 'nh:diagonal',
      sources: ['National Highways'],
      kind: 'closure',
      direction,
      points: [northEast[8] as Point, northEast[12] as Point],
    });

  it('drops a northbound closure for a drive south-west down the other carriageway', () => {
    // The route's heading here is about 228 degrees: "westbound" by quarters, but plainly not north.
    expect(alongRoute(closure('northbound'), southWest)).toBe(false);
    expect(alongRoute(closure('northbound'), northEast)).toBe(true);
    expect(alongRoute(closure('southbound'), southWest)).toBe(true);
    expect(alongRoute(closure('southbound'), northEast)).toBe(false);
  });

  it('keeps works on both carriageways whichever way the drive goes', () => {
    expect(alongRoute(closure('both'), southWest)).toBe(true);
    expect(alongRoute(closure('both'), northEast)).toBe(true);
  });

  it('does not judge a road running across its name', () => {
    // An "eastbound" road running a little west of north: the name settles nothing.
    const north: Point[] = Array.from({ length: 11 }, (_, i) => ({ lat: 52 + i * 0.01, lon: -1 }));
    const works = item({
      sources: ['National Highways'],
      direction: 'eastbound',
      points: [north[3] as Point, north[6] as Point],
    });
    expect(alongRoute(works, north)).toBe(true);
    expect(alongRoute(works, [...north].reverse())).toBe(true);
  });
});

describe('alongRoute where a carriageway runs nearly square to its name', () => {
  // A "northbound" carriageway running east-north-east (bearing about 65 degrees), like the M5
  // into Exeter. A drive the other way heads 245: neither north nor south by name alone.
  const up: Point[] = Array.from({ length: 21 }, (_, i) => ({
    lat: 50.67 + i * 0.002,
    lon: -3.54 + i * 0.0068,
  }));
  const down = [...up].reverse();
  const closure = (points: Point[]) =>
    item({
      id: 'nh:bend',
      sources: ['National Highways'],
      kind: 'closure',
      direction: 'northbound',
      points,
    });

  it("uses the line's own axis to tell the carriageways apart, drawn in either order", () => {
    const drawn = [up[6] as Point, up[10] as Point, up[14] as Point];
    for (const points of [drawn, [...drawn].reverse()]) {
      expect(alongRoute(closure(points), down)).toBe(false);
      expect(alongRoute(closure(points), up)).toBe(true);
    }
  });
});

describe('alongRoute for a closure drawn with its slip roads', () => {
  // A drive south down a motorway that leaves by a slip heading north-west. The northbound
  // closure is drawn as the main carriageway plus an entry slip lying beside that exit.
  const main: Point[] = Array.from({ length: 11 }, (_, i) => ({ lat: 50.8 - i * 0.01, lon: -3.5 }));
  const slip: Point[] = Array.from({ length: 6 }, (_, i) => ({
    lat: 50.7 + i * 0.004,
    lon: -3.5 - i * 0.006,
  }));
  const drive = [...main, ...slip.slice(1)];
  const closure = item({
    id: 'nh:slips',
    sources: ['National Highways'],
    kind: 'closure',
    direction: 'northbound',
    points: main.slice(4, 11),
    lines: [main.slice(4, 11), slip.slice(0, 4)],
  });

  it('is not on a drive down the other carriageway that leaves beside a slip', () => {
    expect(alongRoute(closure, drive)).toBe(false);
  });

  it('is on a drive up the slip and the carriageway', () => {
    expect(alongRoute(closure, [...drive].reverse())).toBe(true);
  });
});
