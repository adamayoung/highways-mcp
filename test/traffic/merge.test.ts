import { describe, expect, it } from 'vitest';
import { mergeItems as merge } from '../../src/traffic/merge.js';
import { normaliseRoad, roadMatches } from '../../src/traffic/roads.js';
import type { TrafficItem } from '../../src/traffic/types.js';

const nh = (o: Partial<TrafficItem>): TrafficItem => ({
  id: 'nh:1',
  sources: ['National Highways'],
  kind: 'closure',
  severity: 'closed',
  road: 'A1',
  planned: true,
  points: [
    { lat: 52.6, lon: -0.5 },
    { lat: 52.62, lon: -0.5 },
  ],
  ...o,
});
const tt = (o: Partial<TrafficItem>): TrafficItem => ({
  id: 'tt:1',
  sources: ['TomTom'],
  kind: 'roadworks',
  severity: 'major',
  road: 'A1',
  delayMinutes: 9,
  points: [{ lat: 52.61, lon: -0.501 }],
  ...o,
});

const NOW = Date.parse('2026-12-10T08:00:00Z');
const mergeItems = (a: TrafficItem[], b: TrafficItem[]) => merge(a, b, NOW);

describe('mergeItems', () => {
  it('merges A1 and A1(M) names for the same stretch', () => {
    const out = mergeItems([nh({ road: 'A1(M)' })], [tt({ road: 'A1' })]);
    expect(out).toHaveLength(1);
    expect(out[0]?.sources).toEqual(['National Highways', 'TomTom']);
  });

  it('lists only the lower of two speed limits on the same stretch at once', () => {
    const limit = (o: Partial<TrafficItem>) =>
      nh({ kind: 'speed_limit', severity: 'minor', direction: 'northbound', ...o });
    const planned50 = limit({ id: 'nh:p50', planned: true, speedLimitMph: 50 });
    const live40 = limit({ id: 'nh:u40', planned: false, speedLimitMph: 40 });
    // A 60 further north overlaps neither, so it stays.
    const next60 = limit({
      id: 'nh:p60',
      speedLimitMph: 60,
      points: [
        { lat: 52.63, lon: -0.5 },
        { lat: 52.65, lon: -0.5 },
      ],
    });
    // The other carriageway keeps its own limit.
    const south50 = limit({ id: 'nh:s50', speedLimitMph: 50, direction: 'southbound' });
    expect(mergeItems([planned50, live40, next60, south50], []).map((i) => i.id)).toEqual([
      'nh:u40',
      'nh:p60',
      'nh:s50',
    ]);
  });

  it('keeps opposite carriageways apart', () => {
    // NH closes the northbound side; TomTom has roadworks and a queue heading south 20 m away.
    const north = nh({ direction: 'northbound' });
    const southLine = [
      { lat: 52.62, lon: -0.5002 },
      { lat: 52.6, lon: -0.5002 },
    ];
    const works = tt({ id: 'tt:works', points: southLine, direction: 'southbound' });
    const jam = tt({ id: 'tt:jam', kind: 'jam', points: southLine, direction: 'southbound' });
    const out = mergeItems([north], [works, jam]);
    expect(out.map((i) => i.id)).toEqual(['nh:1', 'tt:works', 'tt:jam']);
    expect(out[0]).toMatchObject({ sources: ['National Highways'] });
    expect(out[0]?.delayMinutes).toBeUndefined();
    expect(out[2]?.relatedTo).toBeUndefined();

    // The same two heading north are the same event, and the queue is linked to the closure.
    const northLine = [...southLine].reverse();
    const same = mergeItems(
      [north],
      [
        { ...works, points: northLine, direction: 'northbound' },
        { ...jam, points: northLine, direction: 'northbound' },
      ],
    );
    expect(same.map((i) => i.id)).toEqual(['nh:1', 'tt:jam']);
    expect(same[0]).toMatchObject({ delayMinutes: 9, sources: ['National Highways', 'TomTom'] });
    expect(same[1]?.relatedTo).toBe('nh:1');
  });

  it('still merges on a road that runs diagonally, or round a ring', () => {
    // "Northbound" on a stretch heading north-east; TomTom calls that line eastbound.
    const diagonal = [
      { lat: 52.6, lon: -0.5 },
      { lat: 52.61, lon: -0.48 },
    ];
    const a = mergeItems(
      [nh({ direction: 'northbound', points: diagonal })],
      [tt({ points: diagonal, direction: 'eastbound' })],
    );
    expect(a).toHaveLength(1);
    const b = mergeItems([nh({ direction: 'clockwise' })], [tt({ direction: 'southbound' })]);
    expect(b).toHaveLength(1);
  });

  it('merges the same event, keeping NH on what is closed and TomTom on the delay', () => {
    const [one, ...rest] = mergeItems([nh({})], [tt({})]);
    expect(rest).toEqual([]);
    expect(one).toMatchObject({
      id: 'nh:1',
      kind: 'closure',
      severity: 'closed',
      delayMinutes: 9,
      sources: ['National Highways', 'TomTom'],
    });
  });

  it('keeps different roads, far places and different times apart', () => {
    expect(mergeItems([nh({})], [tt({ road: 'A14' })])).toHaveLength(2);
    expect(mergeItems([nh({})], [tt({ points: [{ lat: 52.7, lon: -0.5 }] })])).toHaveLength(2);
    expect(mergeItems([nh({ starts: 0, ends: 1000 })], [tt({ starts: 2000 })])).toHaveLength(2);
  });

  it('links a jam to the closure it sits on', () => {
    const out = mergeItems([nh({})], [tt({ kind: 'jam' })]);
    expect(out[1]).toMatchObject({ id: 'tt:1', relatedTo: 'nh:1' });
  });
});

describe('roads', () => {
  it('normalises road numbers and keeps A1(M) distinct', () => {
    expect(normaliseRoad('A 47 eastbound')).toBe('A47');
    expect(normaliseRoad('a1(m) J17')).toBe('A1(M)');
    expect(normaliseRoad('A1M northbound')).toBe('A1(M)');
    expect(normaliseRoad('M25J10')).toBe('M25');
    // Prose is not a road number.
    expect(normaliseRoad('Lane 1 closed with a 40mph limit')).toBeUndefined();
    expect(normaliseRoad('a40mph limit')).toBeUndefined();
    expect(normaliseRoad('B1234')).toBe('B1234');
    expect(normaliseRoad('High Street')).toBeUndefined();
    expect(roadMatches('A1(M)', 'A1')).toBe(true);
    expect(roadMatches('A1', 'A1(M)')).toBe(false);
  });
});
