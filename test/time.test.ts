import { describe, expect, it } from 'vitest';
import { londonIso, parseUserTime } from '../src/geo/time.js';
import { nightsOf, windowFor } from '../src/tools/closures.js';

const SUMMER = Date.parse('2026-07-01T10:00:00Z'); // 11:00 BST

describe('UK time', () => {
  it('reads times without an offset as UK time, in winter and summer', () => {
    expect(parseUserTime('2026-12-11T09:30', 0)).toBe(Date.parse('2026-12-11T09:30:00Z'));
    expect(parseUserTime('2026-07-02T09:30', 0)).toBe(Date.parse('2026-07-02T08:30:00Z'));
    expect(parseUserTime('14:05', SUMMER)).toBe(Date.parse('2026-07-01T13:05:00Z'));
    expect(parseUserTime('2026-07-02T09:30:00Z', 0)).toBe(Date.parse('2026-07-02T09:30:00Z'));
    expect(parseUserTime('25:00', 0)).toBeUndefined();
    expect(parseUserTime('soon', 0)).toBeUndefined();
    expect(londonIso(SUMMER)).toBe('2026-07-01T11:00:00+01:00');
  });

  it('works out "tonight" and "tomorrow" in UK time', () => {
    expect(windowFor('tonight', SUMMER)).toEqual({
      start: Date.parse('2026-07-01T18:00:00Z'),
      end: Date.parse('2026-07-02T06:00:00Z'),
    });
    // At 02:00 "tonight" is the night we're in.
    const early = Date.parse('2026-12-10T02:00:00Z');
    expect(windowFor('tonight', early)).toEqual({
      start: early,
      end: Date.parse('2026-12-10T07:00:00Z'),
    });
    expect(windowFor('tomorrow', SUMMER).start).toBe(Date.parse('2026-07-01T23:00:00Z'));
  });

  it('lists the nights of an overnight run, and not a daytime one', () => {
    const base = { id: 'x', sources: [], kind: 'closure', severity: 'closed', points: [] } as const;
    expect(
      nightsOf({
        ...base,
        sources: [],
        points: [],
        starts: Date.parse('2026-12-14T20:00:00Z'),
        ends: Date.parse('2026-12-16T06:00:00Z'),
      }),
    ).toEqual({ overnight: true, nights: ['2026-12-14', '2026-12-15'] });
    expect(
      nightsOf({
        ...base,
        sources: [],
        points: [],
        starts: Date.parse('2026-12-14T09:00:00Z'),
        ends: Date.parse('2026-12-14T15:00:00Z'),
      }),
    ).toEqual({ overnight: false });
  });
});
