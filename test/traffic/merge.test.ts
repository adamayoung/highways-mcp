import { describe, expect, it } from 'vitest';
import { mergeItems } from '../../src/traffic/merge.js';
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

describe('mergeItems', () => {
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
    expect(mergeItems([nh({})], [tt({ road: 'A1(M)' })])).toHaveLength(2);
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
    expect(normaliseRoad('High Street')).toBeUndefined();
    expect(roadMatches('A1(M)', 'A1')).toBe(true);
    expect(roadMatches('A1', 'A1(M)')).toBe(false);
  });
});
