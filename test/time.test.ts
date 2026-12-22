import { describe, expect, it } from 'vitest';
import { londonIso, parseInstant, parseUserTime } from '../src/geo/time.js';
import { isOvernight, windowFor } from '../src/tools/closures.js';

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

  it('refuses a day that does not exist instead of rolling it over', () => {
    for (const text of ['2026-02-30', '2026-02-30T09:30', '2026-02-29T09:30:00Z', '2026-13-01']) {
      expect(parseUserTime(text, 0), text).toBeUndefined();
    }
    expect(parseUserTime('2026-04-31T09:30:00+01:00', 0)).toBeUndefined();
    expect(parseUserTime('2028-02-29T09:30', 0)).toBe(Date.parse('2028-02-29T09:30:00Z'));
  });

  it('reads upstream times without a zone as UTC, whatever the server zone', () => {
    expect(parseInstant('2026-07-02T09:30:00')).toBe(Date.parse('2026-07-02T09:30:00Z'));
    expect(parseInstant('2026-07-02T09:30:00.250')).toBe(Date.parse('2026-07-02T09:30:00.250Z'));
    expect(parseInstant('2026-07-02T09:30:00+01:00')).toBe(Date.parse('2026-07-02T08:30:00Z'));
    expect(parseInstant('garbage')).toBeUndefined();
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

  it('marks one night of works as overnight, but not a daytime or a several-day closure', () => {
    const item = (starts: string, ends: string) => ({
      id: 'x',
      sources: [],
      kind: 'closure' as const,
      severity: 'closed' as const,
      points: [],
      starts: Date.parse(starts),
      ends: Date.parse(ends),
    });
    expect(isOvernight(item('2026-12-14T20:00:00Z', '2026-12-15T06:00:00Z'))).toBe(true);
    expect(isOvernight(item('2026-12-14T09:00:00Z', '2026-12-14T15:00:00Z'))).toBe(false);
    // Friday 21:00 to Monday 06:00 is a weekend closure, not three nights: NH lists each night
    // of overnight works as its own record.
    expect(isOvernight(item('2026-12-11T21:00:00Z', '2026-12-14T06:00:00Z'))).toBe(false);
  });
});
