import { describe, expect, it } from 'vitest';
import { TomTomBudget } from '../../src/tomtom/budget.js';
import { MaxAgeCache, maxAgeMs } from '../../src/tomtom/cache.js';
import { incidentItems, routeResult, whereText } from '../../src/tomtom/parse.js';
import { TomTomService } from '../../src/tomtom/source.js';
import { createLogger } from '../../src/util/logger.js';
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

  it('takes the road from the from/to names only when they are that road', () => {
    const road = (from?: string, to?: string, roadNumbers: string[] = []) =>
      incidentItems({
        incidents: [
          {
            geometry: { type: 'Point', coordinates: [-0.7, 52.6] },
            properties: { id: 'x', iconCategory: 8, from, to, roadNumbers },
          },
        ],
      })[0]?.road;
    // A side street that starts or ends at the A47 is not the A47.
    expect(road('A47', 'Glebe Road')).toBeUndefined();
    expect(road('Glebe Road', 'A47')).toBeUndefined();
    expect(road('A47', 'A1')).toBeUndefined();
    expect(road('A47 Testford', 'A47 Testham')).toBe('A47');
    expect(road('A1(M) Testford', 'A1 Testham')).toBe('A1(M)');
    expect(road('A47')).toBe('A47');
    expect(road('A1', 'A1260', ['A47'])).toBe('A47');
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

describe('TomTom attribution', () => {
  it('reports when TomTom really sent its notice, not when a fetch failed', async () => {
    const clock = { now: Date.parse('2026-12-10T08:00:00Z') };
    const good = { copyrightsCaption: '© Test TomTom. All rights reserved.' };
    let answer: { body: unknown; status: number } = { body: {}, status: 500 };
    let calls = 0;
    const tomtom = new TomTomService({
      apiKey: 'test-tomtom-key-123',
      fetch: () => {
        calls++;
        return Promise.resolve(
          new Response(JSON.stringify(answer.body), { status: answer.status }),
        );
      },
      logger: createLogger({ level: 'error', sink: () => undefined }),
      now: () => clock.now,
      dailyIncidents: 60,
      dailyRouting: 500,
    });
    const hour = 3_600_000;

    expect(await tomtom.attribution()).toContain('TomTom');
    expect(tomtom.status().attributionFetchedAt).toBeUndefined();
    await tomtom.attribution();
    expect(calls).toBe(1);

    // An answer with no notice in it is a failure too.
    clock.now += hour;
    answer = { body: {}, status: 200 };
    await tomtom.attribution();
    expect(tomtom.status().attributionFetchedAt).toBeUndefined();

    clock.now += hour;
    answer = { body: good, status: 200 };
    expect(await tomtom.attribution()).toBe(good.copyrightsCaption);
    expect(tomtom.status().attributionFetchedAt).toBe('2026-12-10T10:00:00+00:00');

    // A failed daily refresh keeps the notice and the time it came.
    clock.now += 24 * hour;
    answer = { body: {}, status: 500 };
    expect(await tomtom.attribution()).toBe(good.copyrightsCaption);
    expect(tomtom.status().attributionFetchedAt).toBe('2026-12-10T10:00:00+00:00');
    expect(calls).toBe(4);
  });
});
