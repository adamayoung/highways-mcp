import { describe, expect, it } from 'vitest';
import { StaticNhSource } from '../../src/nh/store.js';
import { connect, nhFeeds } from './harness.js';

describe('get_signs', () => {
  it('lists signs with a message near home, blank ones left out', async () => {
    const t = await connect();
    const { data } = await t.call('get_signs', {});
    expect(data.signs.map((s: { sign: string }) => s.sign).sort()).toEqual([
      'A1/9999J',
      'A47/1234B',
    ]);
    expect(data.note).toMatch(/instructional messages/);
    expect(data.signs[0].ageMinutes).toBe(20);
  });

  it('takes a road without a place', async () => {
    const t = await connect();
    const { data } = await t.call('get_signs', { road: 'A1' });
    expect(data.signs).toEqual([
      expect.objectContaining({ sign: 'A1/9999J', text: 'FOG / SLOW DOWN' }),
    ]);
  });

  it('says so when the place is outside the area signs are held for', async () => {
    // Signs pulled for a box around home only (NH_DVMS_BBOX or a home location).
    const box = { minLat: 52.3, minLon: -1.1, maxLat: 52.9, maxLon: -0.3 };
    const feeds = nhFeeds();
    const nh = new StaticNhSource({ ...feeds, signs: { ...feeds.signs!, box } });
    const t = await connect({ nh });
    const inside = await t.call('get_signs', { radiusMiles: 5 });
    expect(inside.data.note).not.toMatch(/one area/);
    // A radius reaching past the edge, or a whole road: some signs may be missing.
    expect((await t.call('get_signs', { radiusMiles: 40 })).data.note).toMatch(/one area/);
    expect((await t.call('get_signs', { road: 'M25' })).data.note).toMatch(/one area/);
    // Nowhere near the box: an empty list would read as "nothing showing".
    const outside = await t.call('get_signs', { lat: 51.5, lon: -0.1 });
    expect(outside.isError).toBe(true);
    expect(outside.text).toMatch(/outside it/);
  });
});
