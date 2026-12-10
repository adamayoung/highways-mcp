import { describe, expect, it } from 'vitest';
import { TomTomBudget } from '../../src/tomtom/budget.js';
import { MaxAgeCache, maxAgeMs } from '../../src/tomtom/cache.js';
import { incidentItems, routeResult, whereText } from '../../src/tomtom/parse.js';
import { tomtomIncidents, tomtomRoute } from '../fixtures.js';

describe('TomTom parsing', () => {
  it('turns v5 incidents into items, skipping broken features', () => {
    const items = incidentItems(tomtomIncidents());
    expect(items.map((i) => [i.id, i.kind, i.severity, i.road, i.direction])).toEqual([
      ['tt:tt-lane', 'lane_closure', 'moderate', 'A47', 'eastbound'],
      ['tt:tt-westbound-jam', 'jam', 'major', 'A47', 'westbound'],
      ['tt:tt-far', 'accident', 'major', 'M6', undefined],
    ]);
    expect(items[0]).toMatchObject({
      delayMinutes: 4,
      lengthMiles: 2,
      where: 'A47 eastbound between A1 and A1260',
    });
    expect(incidentItems({ nope: 1 })).toEqual([]);
  });

  it('reads the route summary, points and traffic sections', () => {
    const r = routeResult(tomtomRoute());
    expect(r).toMatchObject({ distanceMiles: 27.4, travelSeconds: 2460, historicSeconds: 2300 });
    expect(r?.points).toHaveLength(80);
    expect(r?.trafficSections).toEqual([
      expect.objectContaining({ kind: 'JAM', delaySeconds: 240 }),
    ]);
    expect(routeResult({ routes: [{}] })).toBeUndefined();
  });
});

describe('maxAgeMs', () => {
  it('reads max-age and treats no-store as nothing', () => {
    expect(maxAgeMs('public, max-age=60')).toBe(60_000);
    expect(maxAgeMs('no-store')).toBe(0);
    expect(maxAgeMs('private, max-age=10')).toBe(10_000);
    expect(maxAgeMs(null)).toBeUndefined();
  });
});

describe('MaxAgeCache', () => {
  it('keeps an answer for its max-age, capped, and shares calls in flight', async () => {
    const clock = { now: 0 };
    const cache = new MaxAgeCache({ now: () => clock.now });
    let loads = 0;
    const load = () => {
      loads++;
      return Promise.resolve({ value: loads, maxAgeMs: 600_000 });
    };
    const [a, b] = await Promise.all([cache.get('k', 60_000, load), cache.get('k', 60_000, load)]);
    expect([a.value, b.value, loads]).toEqual([1, 1, 1]);
    expect((await cache.get('k', 60_000, load)).fromCache).toBe(true);
    clock.now += 60_001;
    expect((await cache.get('k', 60_000, load)).value).toBe(2);
  });
});

describe('TomTomBudget', () => {
  it('caps each day and resets at UK midnight', () => {
    const clock = { now: Date.parse('2026-12-10T23:00:00Z') };
    const budget = new TomTomBudget({ dailyIncidents: 2, dailyRouting: 1, now: () => clock.now });
    expect([budget.take('incidents'), budget.take('incidents'), budget.take('incidents')]).toEqual([
      true,
      true,
      false,
    ]);
    expect(budget.status().incidents).toMatchObject({
      requestsToday: 2,
      leftToday: 0,
      requestsThisMonth: 2,
    });
    clock.now += 2 * 3_600_000;
    expect(budget.take('incidents')).toBe(true);
    expect(budget.status().incidents).toMatchObject({ requestsToday: 1, requestsThisMonth: 3 });
  });
});

describe('whereText', () => {
  it('names the road when TomTom gives one', () => {
    expect(whereText('A1', 'northbound', 'Testford', 'Testcity')).toBe(
      'A1 northbound between Testford and Testcity',
    );
  });

  it('reads local roads with no number', () => {
    expect(whereText(undefined, 'northbound', 'Mill Lane', 'Mill Lane')).toBe(
      'on Mill Lane northbound',
    );
    expect(whereText(undefined, 'eastbound', 'Testford', 'Glebe Road')).toBe(
      'local road eastbound between Testford and Glebe Road',
    );
  });
});
