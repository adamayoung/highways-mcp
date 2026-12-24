import { describe, expect, it } from 'vitest';
import { describeItem, durationText, summariseItems } from '../../src/tools/shared.js';
import { bySignUse, sameMessageOnce, signKind } from '../../src/traffic/signs.js';
import type { Sign, TrafficItem } from '../../src/traffic/types.js';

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

describe('wording', () => {
  it('keeps a road number or junction at the start of a description in capitals', () => {
    const closure = item({
      road: 'M5',
      where: 'M5 northbound between J31 and J30',
      description: 'M5 northbound Jct 31 to 30 - carriageway closed',
    });
    expect(describeItem(closure)).toBe(
      'M5 northbound between J31 and J30: M5 northbound Jct 31 to 30 - carriageway closed',
    );
    expect(
      describeItem(item({ road: 'A1', where: 'A1 at Testford', description: 'J17 shut' })),
    ).toBe('A1 at Testford: J17 shut');
  });

  it('gives long drives in hours', () => {
    expect(durationText(44)).toBe('44 min');
    expect(durationText(120)).toBe('2 hr');
    expect(durationText(343)).toBe('5 hr 43 min');
  });

  it('lists a message once however many signs show it', () => {
    const sign = (id: string, text: string, direction: Sign['direction'] = 'southbound'): Sign => ({
      id,
      road: 'M5',
      direction,
      text,
      point: { lat: 51.4, lon: -2.7 },
    });
    const messages = sameMessageOnce(
      [
        sign('a', 'M5 J20-J22 / Clevedon / 15 mins delay'),
        sign('b', 'M5 J20-J22 / CLEVEDON / 15 MINS DELAY'),
        sign('c', 'QUEUE / CAUTION'),
        sign('d', 'QUEUE / CAUTION', 'northbound'),
      ],
      (s) => s,
    );
    expect(messages.map((m) => [m.item.id, m.count])).toEqual([
      ['a', 2],
      ['c', 1],
      ['d', 1],
    ]);
  });
});

describe('sign messages', () => {
  // Wording as seen live on 2026-12-24.
  it.each([
    ['M5 J20-J22 / Clevedon / 15 mins delay', 'traffic'],
    ['QUEUE / CAUTION', 'traffic'],
    ['M5 J30 - J31 / 36 HOUR CLOSURE / FROM 8PM 24 DEC', 'traffic'],
    ['TWICKENHAM RUGBY / MON 28 DECEMBER / A316 EXPECT DELAYS', 'traffic'],
    ['M48 BRIDGE / WEIGHT LIMIT / HGVS USE M4 WEST', 'traffic'],
    ['SALT / SPREADING', 'traffic'],
    ['FOG / SLOW DOWN', 'traffic'],
    ['TO J14 / 10 MINS', 'journey_time'],
    ['J26 6 mins / J27 10 mins / J29 23 mins', 'journey_time'],
    ['TO M6 VIA M69 / 7 MILES / 7 MINS', 'journey_time'],
    ["DON'T DRINK / AND DRIVE", 'other'],
    ['DRUG DRIVING / COSTS LIVES', 'other'],
    ['(symbol only)', 'other'],
  ])('reads "%s" as %s', (text, kind) => {
    expect(signKind(text)).toBe(kind);
  });

  it('puts traffic messages first, then journey times, then the rest, newest first', () => {
    const sign = (id: string, text: string, setAt: number): Sign => ({
      id,
      text,
      setAt,
      point: { lat: 51.4, lon: -2.7 },
    });
    const sorted = [
      sign('campaign', "DON'T DRINK / AND DRIVE", 50),
      sign('time', 'TO J14 / 10 MINS', 40),
      sign('old-queue', 'QUEUE / CAUTION', 10),
      sign('new-queue', 'QUEUE / AFTER JCT', 30),
    ].sort(bySignUse);
    expect(sorted.map((s) => s.id)).toEqual(['new-queue', 'old-queue', 'time', 'campaign']);
  });
});
