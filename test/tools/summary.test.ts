import { describe, expect, it } from 'vitest';
import { describeItem, summariseItems } from '../../src/tools/shared.js';
import type { TrafficItem } from '../../src/traffic/types.js';

const item = (o: Partial<TrafficItem>): TrafficItem => ({
  id: 'tt:1',
  sources: ['TomTom'],
  kind: 'closure',
  severity: 'closed',
  points: [{ lat: 52.6, lon: -0.5 }],
  ...o,
});

describe('summaries', () => {
  it('says where, what, the delay and what caused it', () => {
    const slip = item({
      id: 'nh:slip',
      road: 'A1',
      where: 'B1234 exit slip at Testford',
      description: 'Exit slip road closed',
    });
    const queue = item({
      kind: 'jam',
      severity: 'major',
      road: 'A1',
      where: 'A1 northbound at Testford',
      description: 'Stationary traffic',
      delayMinutes: 17,
      relatedTo: 'nh:slip',
    });
    expect(describeItem(queue, [queue, slip])).toBe(
      'A1 northbound at Testford: stationary traffic, 17 min delay (linked to A1 B1234 exit slip at Testford: exit slip road closed)',
    );
  });

  it('lists the top items, then counts the rest by kind', () => {
    const items = [
      item({ road: 'A1', where: 'A1 northbound at Testford', description: 'Closed' }),
      item({ id: '2', where: 'on Mill Lane northbound' }),
      item({ id: '3', where: 'on Mill Lane' }),
      item({ id: '4', kind: 'jam', severity: 'minor' }),
    ];
    expect(summariseItems(items, 1)).toBe(
      'A1 northbound at Testford: closed. Also 3 more: 2 closures and 1 queue, mostly on local roads.',
    );
  });
});
