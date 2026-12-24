import { describe, expect, it } from 'vitest';
import { StaticNhSource } from '../../src/nh/store.js';
import { connect } from './harness.js';

describe('get_incidents', () => {
  it('merges both sources near home, most severe first', async () => {
    const t = await connect();
    const { data } = await t.call('get_incidents', {});
    expect(data.location).toEqual({ label: "home (the server's default location)" });
    expect(data.incidents.map((i: { id: string }) => i.id)).toEqual(['nh:NH-LANE', 'nh:NH-SMA']);
    expect(data.incidents[0]).toMatchObject({
      sources: ['National Highways', 'TomTom'],
      delayMinutes: 4,
    });
    expect(data.incidents[1]).toMatchObject({ kind: 'speed_limit', speedLimitMph: 40, road: 'A1' });
    expect(data.incidents[0].ageMinutes).toBe(8);
    expect(data.attribution).toHaveLength(2);
    const url = t.tomtom.calls[0] as URL;
    // TomTom's bbox is lon,lat order.
    const [minLon, minLat] = (url.searchParams.get('bbox') ?? '').split(',').map(Number);
    expect(minLon).toBeLessThan(-0.7);
    expect(minLat).toBeGreaterThan(52.4);
  });

  it('filters by road and kind', async () => {
    const t = await connect();
    const a1 = await t.call('get_incidents', { road: 'a1' });
    expect(a1.data.incidents.map((i: { id: string }) => i.id)).toEqual(['nh:NH-SMA']);
    const jams = await t.call('get_incidents', { categories: ['jam'] });
    expect(jams.data.incidents).toEqual([]);
    expect(jams.data.summary).toBe('Nothing reported within 10 miles.');
  });

  it('answers from National Highways alone when TomTom is not set up', async () => {
    const t = await connect({ tomtomKey: null });
    const { data, isError } = await t.call('get_incidents', { postcode: 'Testtown' });
    expect(isError).toBe(false);
    expect(data.location).toEqual({ label: 'Testtown, Testshire' });
    expect(data.incidents[0].sources).toEqual(['National Highways']);
    expect(data.notes[0]).toMatch(/TomTom is not set up/);
    expect(data.attribution).toEqual(["Powered by National Highways' Transport Data Feeds"]);
  });

  it('says when the daily incidents budget is used up', async () => {
    const t = await connect({ dailyIncidents: 1 });
    await t.call('get_incidents', {});
    const { data } = await t.call('get_incidents', { postcode: 'TT9 9ZZ' });
    expect(data.notes[0]).toMatch(/daily allowance/);
  });

  it('needs a place when there is no home', async () => {
    const t = await connect({ home: null });
    const { text } = await t.call('get_incidents', {});
    expect(text).toMatch(/no home location. Pass the user's location/);
    // A road alone: say why that isn't enough and what takes one.
    const road = await t.call('get_incidents', { road: 'A1' });
    expect(road.isError).toBe(true);
    expect(road.text).toMatch(/town or postcode on the A1.*get_planned_closures and get_signs/);
    expect(t.tomtom.calls).toHaveLength(0);
    // With a place it works as usual.
    expect((await t.call('get_incidents', { postcode: 'TT1 1AA' })).isError).toBe(false);
  });

  it('drops a planned closure once it has finished, even before the feed reloads', async () => {
    const t = await connect();
    const ids = async (): Promise<string[]> => {
      const { data } = await t.call('get_incidents', { radiusMiles: 15 });
      return (data.incidents as { id: string }[]).map((i) => i.id);
    };
    // NH-NIGHTS runs 20:00 to 06:00. The snapshot was loaded at 08:00 and still holds it.
    t.clock.now = Date.parse('2026-12-10T22:00:00Z');
    expect(await ids()).toContain('nh:NH-NIGHTS');
    t.clock.now = Date.parse('2026-12-11T06:30:00Z');
    expect(await ids()).not.toContain('nh:NH-NIGHTS');
  });

  it('never says "nothing reported" when no source could be checked', async () => {
    const none = await connect({ tomtomKey: null, nh: new StaticNhSource({}) });
    const a = await none.call('get_incidents', {});
    expect(a.isError).toBe(true);
    expect(a.text).toMatch(/not an all-clear/);

    // National Highways answered but TomTom didn't: local roads are unknown, and it says so.
    const half = await connect({ tomtomKey: null });
    const b = await half.call('get_incidents', { categories: ['jam'] });
    expect(b.data.summary).toBe(
      'Nothing reported by National Highways within 10 miles, but TomTom could not be checked, so local roads are unknown.',
    );
  });
});
