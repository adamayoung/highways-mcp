import { describe, expect, it } from 'vitest';
import { StaticNhSource } from '../../src/nh/store.js';
import { connect } from './harness.js';

describe('get_planned_closures', () => {
  it('lists overnight works on a road, night by night, with no TomTom calls', async () => {
    // NH-LANE is a live unplanned closure with no known end, so it may still be there tonight.
    // The full closure comes first: same day, bigger impact.
    const t = await connect();
    const { data } = await t.call('get_planned_closures', { road: 'A47', when: 'tonight' });
    expect(data.window).toEqual({
      from: '2026-12-10T19:00:00+00:00',
      to: '2026-12-11T07:00:00+00:00',
    });
    expect(data.location).toBeUndefined();
    expect(data.closures).toEqual([
      expect.objectContaining({
        id: 'nh:NH-NIGHTS',
        kind: 'closure',
        severity: 'closed',
        direction: 'both',
        status: 'planned',
        overnight: true,
        nights: ['2026-12-10', '2026-12-11', '2026-12-12'],
        starts: '2026-12-10T20:00:00+00:00',
      }),
      expect.objectContaining({ id: 'nh:NH-LANE', status: 'active' }),
    ]);
    expect(data.summary).toMatch(
      /^A47 both directions A1 to A1260: carriageway closed for resurfacing, diversion via A1 \(20:00 to 06:00, 3 nights from Thu 10 Dec\)\./,
    );
    expect(data.attribution).toEqual(["Powered by National Highways' Transport Data Feeds"]);
    expect(t.tomtom.calls).toHaveLength(0);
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
