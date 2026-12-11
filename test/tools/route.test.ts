import { describe, expect, it } from 'vitest';
import { tomtomRoute } from '../fixtures.js';
import { StaticNhSource } from '../../src/nh/store.js';
import { audits, connect } from './harness.js';

const TO = { postcode: 'TT9 9ZZ' };

describe('route_check', () => {
  it('gives a leave-by time with live traffic and what is on the route', async () => {
    const t = await connect();
    // With arriveAt, TomTom's travel time uses typical traffic; live is 160 s worse.
    t.tomtom.route = tomtomRoute({ travelTimeInSeconds: 2_300 });
    const { data, isError } = await t.call('route_check', { to: TO, arriveBy: '09:30' });
    expect(isError).toBe(false);
    expect(data.from).toEqual({ label: "home (the server's default location)" });
    expect(data.to).toEqual({ label: 'TT9 9ZZ' });
    expect(data.travel).toMatchObject({
      distanceMiles: 27.4,
      durationMinutes: 41,
      leaveBy: '2026-12-10T08:26:20+00:00',
      arriveBy: '2026-12-10T09:30:00+00:00',
      bufferMinutes: 10,
      basis: 'TomTom route for the arrival time, with live traffic now',
    });

    // The lane closure is reported by both sources and merged; the westbound jam is on the
    // other carriageway, the M6 accident is far away, and the ended NH closure is gone.
    expect(data.onRoute).toHaveLength(1);
    expect(data.onRoute[0]).toMatchObject({
      kind: 'lane_closure',
      severity: 'moderate',
      road: 'A47',
      direction: 'eastbound',
      where: 'A47 eastbound between A1 and A1260',
      description: 'Lane 2 closed for barrier repairs',
      delayMinutes: 4,
      sources: ['National Highways', 'TomTom'],
    });
    expect(data.plannedLater.map((i: { id: string }) => i.id)).toEqual(['nh:NH-NIGHTS']);
    expect(data.signs).toEqual([
      expect.objectContaining({ sign: 'A47/1234B', text: 'QUEUE AHEAD / SLOW DOWN', road: 'A47' }),
    ]);
    expect(data.summary).toContain('Leave by 08:26 to arrive 09:30');
    expect(data.summary).toContain(
      'A47 eastbound between A1 and A1260: lane 2 closed for barrier repairs, 4 min delay.',
    );
    expect(data.attribution).toEqual([
      '©1992 - 2026 TomTom. All rights reserved.',
      "Powered by National Highways' Transport Data Feeds",
    ]);

    // One route, one incidents and one copyrights request; the key never reaches a log line.
    expect(t.tomtom.calls.map((u) => u.pathname.split('/')[1])).toEqual([
      'routing',
      'traffic',
      'map',
    ]);
    const incidents = t.tomtom.calls[1] as URL;
    expect(incidents.searchParams.get('timeValidityFilter')).toBe('present');
    expect(t.lines.join('\n')).not.toContain('test-tomtom-key-123');
    expect(t.lines.join('\n')).not.toContain('TT1 1AA');
    expect(audits(t.lines)).toEqual([
      expect.objectContaining({
        tool: 'route_check',
        outcome: 'ok',
        details: expect.objectContaining({ onRoute: 1 }),
      }),
    ]);
  });

  it("asks TomTom again only once the answer's max-age has passed", async () => {
    const t = await connect();
    await t.call('route_check', { to: TO });
    await t.call('route_check', { to: TO });
    expect(t.tomtom.calls.filter((u) => u.pathname.startsWith('/routing'))).toHaveLength(1);
    t.clock.now += 31_000;
    await t.call('route_check', { to: TO });
    expect(t.tomtom.calls.filter((u) => u.pathname.startsWith('/routing'))).toHaveLength(2);
  });

  it('still serves a cached answer once the daily cap is reached', async () => {
    const t = await connect({ dailyRouting: 1 });
    expect((await t.call('get_travel_time', { to: TO })).isError).toBe(false);
    // The cap is spent, but the answer is still within its max-age: no request, no refusal.
    const again = await t.call('get_travel_time', { to: TO });
    expect(again.isError).toBe(false);
    expect(t.tomtom.calls.filter((u) => u.pathname.startsWith('/routing'))).toHaveLength(1);
    t.clock.now += 31_000;
    expect((await t.call('get_travel_time', { to: TO })).isError).toBe(true);
    expect(t.tomtom.calls.filter((u) => u.pathname.startsWith('/routing'))).toHaveLength(1);
  });

  it('keeps nothing when TomTom sends no Cache-Control', async () => {
    const t = await connect();
    t.tomtom.cacheControl = undefined;
    await t.call('get_travel_time', { to: TO });
    await t.call('get_travel_time', { to: TO });
    expect(t.tomtom.calls.filter((u) => u.pathname.startsWith('/routing'))).toHaveLength(2);
  });

  it('says typical traffic for a trip more than two hours away', async () => {
    const t = await connect();
    t.tomtom.route = tomtomRoute({
      departureTime: '2026-12-10T16:00:00+00:00',
      arrivalTime: '2026-12-10T16:41:00+00:00',
    });
    const { data } = await t.call('get_travel_time', { to: TO, arriveBy: '2026-12-10T16:51' });
    expect(data.travel.basis).toBe('TomTom route based on typical traffic for that time');
    expect(data.travel.leaveBy).toBe('2026-12-10T15:50:00+00:00');
    const url = t.tomtom.calls[0] as URL;
    expect(url.searchParams.get('arriveAt')).toBe('2026-12-10T16:51:00Z');
    expect(url.searchParams.get('departAt')).toBeNull();
  });

  it('refuses arriveBy with departAt, and arriveBy in the past', async () => {
    const t = await connect();
    expect(
      (await t.call('route_check', { to: TO, arriveBy: '09:30', departAt: '09:00' })).text,
    ).toMatch(/not both/);
    expect((await t.call('route_check', { to: TO, arriveBy: '07:00' })).text).toMatch(
      /in the past/,
    );
    expect((await t.call('route_check', { to: TO, arriveBy: 'teatime' })).text).toMatch(
      /Could not read arriveBy/,
    );
    expect(t.tomtom.calls).toHaveLength(0);
  });

  it('works out leave-by from the arrival time when TomTom gives no departure time', async () => {
    const t = await connect();
    t.tomtom.route = tomtomRoute({ departureTime: undefined, arrivalTime: undefined });
    const { data } = await t.call('get_travel_time', { to: TO, arriveBy: '12:00' });
    // 41 min before 12:00, less the 10 min buffer; not "leave now".
    expect(data.travel.leaveBy).toBe('2026-12-10T11:09:00+00:00');
    expect(data.travel.leaveByPassed).toBeUndefined();
  });

  it('refuses a departAt in the past, and reads a few minutes ago as now', async () => {
    const t = await connect();
    expect((await t.call('route_check', { to: TO, departAt: '07:00' })).text).toMatch(
      /departAt is in the past/,
    );
    expect(t.tomtom.calls).toHaveLength(0);
    const { isError } = await t.call('get_travel_time', { to: TO, departAt: '07:57' });
    expect(isError).toBe(false);
    const url = t.tomtom.calls[0] as URL;
    expect(url.searchParams.get('departAt')).toBe('now');
  });

  it('explains when TomTom has no key, or refuses it', async () => {
    const none = await connect({ tomtomKey: null });
    const a = await none.call('route_check', { to: TO });
    expect(a.isError).toBe(true);
    expect(a.text).toMatch(/TomTom is not set up/);

    const refused = await connect();
    refused.tomtom.status = 403;
    const b = await refused.call('get_travel_time', { to: TO });
    expect(b.text).toMatch(/TomTom refused/);
    expect(b.text).not.toContain('SECRET-DETAIL');
  });

  it('stops at the daily routing cap', async () => {
    const t = await connect({ dailyRouting: 1 });
    t.tomtom.cacheControl = undefined;
    expect((await t.call('get_travel_time', { to: TO })).isError).toBe(false);
    const second = await t.call('get_travel_time', { to: TO });
    expect(second.text).toMatch(/daily TomTom routing allowance is used up/);
    expect(t.tomtom.calls).toHaveLength(2); // one route, one copyrights
  });

  it('says when TomTom finds no route', async () => {
    const t = await connect();
    t.tomtom.route = { routes: [] };
    const { text, isError } = await t.call('get_travel_time', { to: TO });
    expect(isError).toBe(true);
    expect(text).toMatch(/no driving route/);

    // TomTom's own "no route" codes on a 400 mean the same.
    t.tomtom.status = 400;
    t.tomtom.errorBody = { detailedError: { code: 'NO_ROUTE_FOUND', message: 'SECRET-DETAIL' } };
    t.clock.now += 1;
    expect((await t.call('get_travel_time', { to: TO })).text).toMatch(/no driving route/);
  });

  it('does not blame the places for a rejected request or an unreadable answer', async () => {
    const t = await connect();
    t.tomtom.status = 400;
    t.tomtom.errorBody = { detailedError: { code: 'BAD_INPUT', message: 'SECRET-DETAIL' } };
    const rejected = await t.call('get_travel_time', { to: TO });
    expect(rejected.isError).toBe(true);
    expect(rejected.text).toMatch(/could not work with that request/);
    expect(rejected.text).not.toMatch(/no driving route|SECRET-DETAIL/);

    const odd = await connect();
    odd.tomtom.route = { routes: [{ summary: 'not what we expect' }] };
    const unreadable = await odd.call('get_travel_time', { to: TO });
    expect(unreadable.isError).toBe(true);
    expect(unreadable.text).toMatch(/TomTom is not answering/);
  });

  it('says when the time to leave by has already passed', async () => {
    // 08:00 now, a 38-minute drive, to arrive by 08:20: leave-by was 07:32.
    const t = await connect();
    t.tomtom.route = tomtomRoute({
      departureTime: '2026-12-10T07:42:00+00:00',
      arrivalTime: '2026-12-10T08:20:00+00:00',
    });
    const { data } = await t.call('get_travel_time', { to: TO, arriveBy: '08:20' });
    expect(data.travel.leaveByPassed).toBe(true);
    expect(data.travel.arriveAroundIfLeavingNow > data.travel.arriveBy).toBe(true);
    expect(data.summary).toMatch(
      /has passed\. Leaving now gets you there around \d\d:\d\d, after 08:20\./,
    );
    expect(data.summary).not.toMatch(/Leave by/);
  });

  it('leaves out what is happening now for a trip more than two hours away', async () => {
    const t = await connect();
    t.tomtom.route = tomtomRoute({
      departureTime: '2026-12-11T09:00:00+00:00',
      arrivalTime: '2026-12-11T09:38:00+00:00',
    });
    const { data } = await t.call('route_check', { to: TO, departAt: '2026-12-11T09:00' });
    // No incidents request: today's queue and today's unplanned lane closure say nothing about
    // tomorrow, and neither do the signs.
    expect(t.tomtom.calls.map((u) => u.pathname.split('/')[1])).toEqual(['routing', 'map']);
    expect(data.onRoute).toEqual([]);
    expect(data.signs).toEqual([]);
    expect(data.summary).toContain('No planned closures on the route at that time.');
    expect(data.notes.join(' ')).toMatch(/more than two hours away/);
  });

  it('does not call the route clear when incidents could not be checked', async () => {
    const t = await connect({ dailyIncidents: 0, nh: new StaticNhSource({}) });
    const { data } = await t.call('route_check', { to: TO });
    expect(data.summary).toContain('Incidents on the route could not be checked.');
    expect(data.summary).not.toMatch(/Nothing reported/);
  });
});

describe('route_check without a home location', () => {
  it('needs a start, and works with one', async () => {
    const t = await connect({ home: null });
    const missing = await t.call('route_check', { to: TO });
    expect(missing.text).toMatch(/No start given and this server has no home location/);
    expect(t.tomtom.calls).toHaveLength(0);
    const ok = await t.call('route_check', { from: { postcode: 'Testtown' }, to: TO });
    expect(ok.isError).toBe(false);
    expect(ok.data.from).toEqual({ label: 'Testtown, Testshire' });
    // The server's own label, and other place-name punctuation, are accepted back.
    for (const name of ['Testtown, Testshire', 'Testtown (Testshire)']) {
      const again = await t.call('get_travel_time', { from: { postcode: name }, to: TO });
      expect(again.isError, name).toBe(false);
    }
  });
});
