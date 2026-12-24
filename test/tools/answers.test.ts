import { describe, expect, it } from 'vitest';
import { type FeedName, type FeedSnapshot, StaticNhSource } from '../../src/nh/store.js';
import { happensDuring, homePlace } from '../../src/tools/shared.js';
import { windowFor } from '../../src/tools/closures.js';
import { mergeItems } from '../../src/traffic/merge.js';
import type { TrafficItem } from '../../src/traffic/types.js';
import { NOW, tomtomRoute } from '../fixtures.js';
import { connect, nhFeeds } from './harness.js';

// Answers must not say more than was checked, or describe the wrong time.

const TO = { postcode: 'TT9 9ZZ' };
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const A47 = [
  { lat: 52.6, lon: -0.6 },
  { lat: 52.6, lon: -0.5 },
];

const nh = (o: Partial<TrafficItem>): TrafficItem => ({
  id: 'nh:1',
  sources: ['National Highways'],
  kind: 'closure',
  severity: 'closed',
  road: 'A47',
  planned: true,
  points: A47,
  ...o,
});
const tt = (o: Partial<TrafficItem>): TrafficItem => ({
  id: 'tt:1',
  sources: ['TomTom'],
  kind: 'closure',
  severity: 'closed',
  road: 'A47',
  points: A47,
  ...o,
});

function feeds(items: Partial<Record<FeedName, TrafficItem[]>>) {
  const out: Partial<Record<FeedName, FeedSnapshot<unknown>>> = {};
  for (const feed of [
    'closures_unplanned',
    'closures_planned',
    'speed_unplanned',
    'speed_planned',
  ] as const)
    out[feed] = { data: items[feed] ?? [], asOf: NOW };
  return out;
}

function without(all: ReturnType<typeof feeds>, ...names: FeedName[]) {
  return new StaticNhSource(
    Object.fromEntries(Object.entries(all).filter(([k]) => !names.includes(k as FeedName))),
  );
}

describe('a feed that never loaded', () => {
  it('is not "no closures" in get_planned_closures', async () => {
    const t = await connect({ nh: without(feeds({}), 'closures_planned') });
    const { data } = await t.call('get_planned_closures', { road: 'A47', when: 'tomorrow' });
    expect(data.summary).not.toContain('No closures found');
    expect(data.summary).toMatch(/planned closures could not be checked yet.*not an all-clear/);
  });

  it('only matters for the closures the window is about', async () => {
    const t = await connect({ nh: without(feeds({}), 'closures_unplanned') });
    const tomorrow = await t.call('get_planned_closures', { road: 'A47', when: 'tomorrow' });
    expect(tomorrow.data.summary).toBe('No closures found.');
    const now = await t.call('get_planned_closures', { road: 'A47', when: 'now' });
    expect(now.data.summary).toMatch(/closures happening now could not be checked/);
  });

  it('is not "no planned closures" or "nothing reported" in route_check', async () => {
    const t = await connect({ nh: without(feeds({}), 'closures_planned') });
    t.tomtom.incidents = { incidents: [] };
    const live = await t.call('route_check', { to: TO });
    expect(live.data.summary).toMatch(/not all National Highways closures could be checked/);
    t.tomtom.route = tomtomRoute({
      departureTime: '2026-12-11T09:00:00+00:00',
      arrivalTime: '2026-12-11T09:41:00+00:00',
    });
    const later = await t.call('route_check', { to: TO, departAt: '2026-12-11T09:00' });
    expect(later.data.summary).toContain('Planned closures could not be checked.');
  });

  it('is not an all-clear in get_incidents', async () => {
    const t = await connect({ dailyIncidents: 0, nh: without(feeds({}), 'closures_planned') });
    const { data } = await t.call('get_incidents', {});
    expect(data.summary).toMatch(/not an all-clear/);
  });
});

describe('merging', () => {
  it('keeps a full closure apart from a lane closure on the same stretch', () => {
    for (const planned of [true, false]) {
      const out = mergeItems([nh({ kind: 'lane_closure', planned })], [tt({})], NOW);
      expect(out.map((i) => i.kind)).toEqual(['lane_closure', 'closure']);
    }
    expect(mergeItems([nh({})], [tt({})], NOW)).toHaveLength(1);
  });

  it('keeps what is happening now apart from works that have not started', () => {
    const later = nh({ starts: NOW + 240 * HOUR, ends: NOW + 250 * HOUR });
    expect(mergeItems([later], [tt({})], NOW).map((i) => i.id)).toEqual(['nh:1', 'tt:1']);
    const jam = mergeItems([later], [tt({ kind: 'jam', severity: 'major' })], NOW)[1];
    expect(jam?.relatedTo).toBeUndefined();
    // TomTom knows about the future works too: one event.
    const future = tt({ planned: true, starts: NOW + 240 * HOUR });
    expect(mergeItems([later], [future], NOW)).toHaveLength(1);
  });
});

describe('windows', () => {
  it('leaves out what only touches midnight', () => {
    const today = windowFor('today', NOW);
    const tomorrow = windowFor('tomorrow', NOW);
    const fromMidnight = nh({ starts: today.end, ends: today.end + 5 * HOUR });
    expect(happensDuring(fromMidnight, today.start, today.end, NOW)).toBe(false);
    expect(happensDuring(fromMidnight, tomorrow.start, tomorrow.end, NOW)).toBe(true);
    const toMidnight = nh({ starts: NOW, ends: today.end });
    expect(happensDuring(toMidnight, today.start, today.end, NOW)).toBe(true);
    expect(happensDuring(toMidnight, tomorrow.start, tomorrow.end, NOW)).toBe(false);
    // "now" is an instant, so its edges count.
    expect(happensDuring(nh({ starts: NOW }), NOW, NOW, NOW)).toBe(true);
  });
});

describe('speed limits in get_planned_closures', () => {
  const limit = (o: Partial<TrafficItem>) =>
    nh({ kind: 'speed_limit', severity: 'minor', starts: NOW - HOUR, ...o });
  const limits = async (when: string, planned: TrafficItem) => {
    const live = limit({ id: 'nh:u', planned: false, speedLimitMph: 40 });
    const t = await connect({
      nh: new StaticNhSource(feeds({ speed_planned: [planned], speed_unplanned: [live] })),
    });
    const { data } = await t.call('get_planned_closures', { road: 'A47', when });
    return (data.closures as { speedLimitMph: number }[]).map((c) => c.speedLimitMph).sort();
  };

  it('gives only the lower of two in force at once', async () => {
    const soon = limit({ id: 'nh:p', speedLimitMph: 50, ends: NOW + HOUR });
    expect(await limits('now', soon)).toEqual([40]);
  });

  it("keeps next week's limit when only today's is lower", async () => {
    const nextWeek = limit({
      id: 'nh:p',
      speedLimitMph: 50,
      starts: NOW + 120 * HOUR,
      ends: NOW + 130 * HOUR,
    });
    expect(await limits('next_7_days', nextWeek)).toEqual([40, 50]);
  });
});

describe('works published with their own speed limit', () => {
  // NH lists the scheme under one id in both the closures feed and the speed feed.
  const scheme = (id: string, speedLimitMph: number, where: string, points = A47) => {
    const works = nh({
      id,
      kind: 'roadworks',
      severity: 'minor',
      where,
      points,
      description: 'Works',
    });
    return {
      works,
      limit: { ...works, kind: 'speed_limit', speedLimitMph, compliance: 'mandatory' } as const,
    };
  };
  const a = scheme('nh:a', 50, 'A47 at Testford');
  // Further along, so neither limit covers the other.
  const further = A47.map((p) => ({ ...p, lon: p.lon + 0.2 }));
  const b = scheme('nh:b', 40, 'A47 at Testby', further);
  const source = () =>
    new StaticNhSource(
      feeds({
        closures_planned: [a.works, b.works],
        speed_planned: [a.limit, b.limit],
      }),
    );

  it('are listed once, with the limit, by get_planned_closures', async () => {
    const t = await connect({ nh: source() });
    const { data } = await t.call('get_planned_closures', { road: 'A47', when: 'now' });
    const seen = (data.closures as { id: string; kind: string; speedLimitMph: number }[]).map(
      (c) => [c.id, c.kind, c.speedLimitMph],
    );
    expect(seen.sort()).toEqual([
      ['nh:a', 'roadworks', 50],
      ['nh:b', 'roadworks', 40],
    ]);
    expect(data.summary).toContain('A47 at Testby: works, 40 mph limit');
  });

  it('are merged in get_incidents and route_check too', () => {
    const merged = mergeItems([a.works, b.works, a.limit, b.limit], [], NOW);
    expect(merged.map((i) => [i.id, i.kind, i.speedLimitMph, i.compliance])).toEqual([
      ['nh:a', 'roadworks', 50, 'mandatory'],
      ['nh:b', 'roadworks', 40, 'mandatory'],
    ]);
    // Whichever feed comes first.
    expect(mergeItems([a.limit, a.works], [], NOW)[0]?.kind).toBe('roadworks');
  });

  it('keep the two carriageways of one record apart', () => {
    const other = { ...a.works, direction: 'westbound' } as const;
    expect(mergeItems([a.works, other], [], NOW)).toHaveLength(2);
  });

  it('are still found by get_incidents when only speed limits are asked for', async () => {
    const t = await connect({
      nh: new StaticNhSource(feeds({ closures_unplanned: [a.works], speed_unplanned: [a.limit] })),
    });
    const { data } = await t.call('get_incidents', { road: 'A47', categories: ['speed_limit'] });
    expect(data.incidents.map((i: { id: string }) => i.id)).toEqual(['nh:a']);
  });
});

describe('signs that stopped updating', () => {
  const stale = () => {
    const all = nhFeeds();
    return new StaticNhSource({
      ...all,
      signs: { ...(all.signs as FeedSnapshot<unknown>), asOf: NOW - 6 * HOUR },
    });
  };

  it('are flagged by get_signs and left out of route_check', async () => {
    const t = await connect({ nh: stale() });
    const signs = (await t.call('get_signs', { road: 'A47' })).data;
    expect(signs.dataStale).toBe(true);
    expect(signs.warning).toMatch(/not updated for 360 minutes/);
    const route = (await t.call('route_check', { to: TO })).data;
    expect(route.signs).toEqual([]);
    expect(route.notes.join(' ')).toMatch(/signs feed has stopped updating/);
  });

  it('are not flagged while fresh', async () => {
    const t = await connect();
    expect((await t.call('get_signs', { road: 'A47' })).data.dataStale).toBeUndefined();
  });
});

describe('route_check times and geometry', () => {
  it('does not add live delay TomTom has already counted', async () => {
    // The fixture's travel time equals its live time.
    const t = await connect();
    const { data } = await t.call('get_travel_time', { to: TO, arriveBy: '09:30' });
    expect(data.travel).toMatchObject({
      durationMinutes: 41,
      trafficDelayMinutes: 6,
      leaveBy: '2026-12-10T08:29:00+00:00',
    });
  });

  it('checks the drive from now once the time to leave by has passed', async () => {
    const closed = nh({ id: 'nh:over', starts: NOW - 3 * HOUR, ends: NOW + MINUTE });
    const soon = nh({ id: 'nh:soon', starts: NOW + 30 * MINUTE, ends: NOW + 3 * HOUR });
    const t = await connect({
      nh: new StaticNhSource(feeds({ closures_planned: [closed, soon] })),
    });
    t.tomtom.incidents = { incidents: [] };
    t.tomtom.route = tomtomRoute({
      departureTime: '2026-12-10T07:39:00+00:00',
      arrivalTime: '2026-12-10T08:20:00+00:00',
    });
    // 41 minutes from 08:00 is 08:41, so a closure from 08:30 is on the way.
    const { data } = await t.call('route_check', { to: TO, arriveBy: '08:20' });
    const ids = data.onRoute.map((i: { id: string }) => i.id);
    expect(ids).toContain('nh:soon');
    expect(data.plannedLater).toEqual([]);
    // Over before the drive starts.
    t.clock.now += 5 * MINUTE;
    const later = await t.call('route_check', { to: TO, arriveBy: '08:20' });
    expect(later.data.onRoute.map((i: { id: string }) => i.id)).not.toContain('nh:over');
  });

  it("says so when the route's path is missing, and asks TomTom for no incidents", async () => {
    const t = await connect();
    const route = tomtomRoute() as { routes: Record<string, unknown>[] };
    t.tomtom.route = { routes: [{ ...route.routes[0], legs: undefined }] };
    const { data } = await t.call('route_check', { to: TO });
    expect(data.travel.durationMinutes).toBe(41);
    expect(data.summary).toContain('What is on the route could not be checked.');
    expect(data.summary).not.toMatch(/Nothing reported/);
    expect(t.tomtom.calls.map((u) => u.pathname.split('/')[1])).toEqual(['routing', 'map']);
  });
});

describe('HOME_LOCATION as coordinates', () => {
  it('is refused outside the UK, without being quoted', async () => {
    const { context } = await connect();
    await expect(homePlace(context, '152.6,-0.4')).rejects.toThrow(/home location setting/);
    await expect(homePlace(context, '152.6,-0.4')).rejects.not.toThrow(/152/);
    expect(await homePlace(context, '52.6,-0.4')).toMatchObject({ lat: 52.6, lon: -0.4 });
  });
});
