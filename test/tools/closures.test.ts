import { describe, expect, it } from 'vitest';
import { StaticNhSource } from '../../src/nh/store.js';
import { NOW } from '../fixtures.js';
import { connect } from './harness.js';

describe('get_planned_closures', () => {
  it('lists overnight works on a road, with no TomTom calls', async () => {
    const t = await connect();
    const { data } = await t.call('get_planned_closures', { road: 'A47', when: 'tonight' });
    expect(data.window).toEqual({
      from: '2026-12-10T19:00:00+00:00',
      to: '2026-12-11T07:00:00+00:00',
    });
    expect(data.location).toBeUndefined();
    // NH-LANE is a live unplanned closure with no known end. At 08:00 it says nothing about
    // tonight, so it's left out.
    expect(data.closures).toEqual([
      expect.objectContaining({
        id: 'nh:NH-NIGHTS',
        kind: 'closure',
        severity: 'closed',
        direction: 'both',
        status: 'planned',
        overnight: true,
        starts: '2026-12-10T20:00:00+00:00',
        ends: '2026-12-11T06:00:00+00:00',
      }),
    ]);
    expect(data.summary).toBe(
      'A47 both directions A1 to A1260: carriageway closed for resurfacing, diversion via A1 (overnight Thu 10 Dec 20:00 to 06:00).',
    );
    expect(data.attribution).toEqual(["Powered by National Highways' Transport Data Feeds"]);
    expect(t.tomtom.calls).toHaveLength(0);
  });

  it('counts a live incident with no end only for a window starting soon', async () => {
    const t = await connect();
    const ids = async (when: string): Promise<string[]> => {
      const { data } = await t.call('get_planned_closures', { road: 'A47', when });
      return (data.closures as { id: string }[]).map((c) => c.id);
    };
    expect(await ids('now')).toEqual(['nh:NH-LANE']);
    expect(await ids('today')).toContain('nh:NH-LANE');
    expect(await ids('tomorrow')).not.toContain('nh:NH-LANE');
    // By the evening, tonight is close enough for it to count.
    t.clock.now = Date.parse('2026-12-10T18:00:00Z');
    expect(await ids('tonight')).toContain('nh:NH-LANE');
  });

  it('gives a closure spanning several days its whole span, not a run of nights', async () => {
    const weekend = {
      id: 'nh:WEEKEND',
      sources: ['National Highways'],
      kind: 'closure',
      severity: 'closed',
      road: 'A47',
      where: 'A47 both directions A1 to A1260',
      planned: true,
      starts: Date.parse('2026-12-11T21:00:00Z'),
      ends: Date.parse('2026-12-14T06:00:00Z'),
      points: [{ lat: 52.6, lon: -0.45 }],
    };
    const t = await connect({
      nh: new StaticNhSource({ closures_planned: { data: [weekend], asOf: NOW } }),
    });
    const { data } = await t.call('get_planned_closures', { road: 'A47' });
    expect(data.closures[0]).toMatchObject({ id: 'nh:WEEKEND', overnight: false });
    expect(data.summary).toContain('(Fri 11 Dec 21:00 to Mon 14 Dec 06:00)');
  });

  it('searches around home by default', async () => {
    const t = await connect();
    const { data } = await t.call('get_planned_closures', {});
    expect(data.closures.map((c: { id: string }) => c.id).sort()).toEqual([
      'nh:NH-LANE',
      'nh:NH-NIGHTS',
      'nh:NH-SMA',
    ]);
  });

  it('says the data is still loading after a restart', async () => {
    const t = await connect({ nh: new StaticNhSource({}) });
    const { text, isError } = await t.call('get_planned_closures', { road: 'A1' });
    expect(isError).toBe(true);
    expect(text).toMatch(/still loading/);
  });

  it('says when National Highways is not set up', async () => {
    const t = await connect({ nh: new StaticNhSource({}, false) });
    expect((await t.call('get_planned_closures', {})).text).toMatch(/not set up/);
  });
});
