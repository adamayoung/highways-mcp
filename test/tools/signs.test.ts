import { describe, expect, it } from 'vitest';
import { connect } from './harness.js';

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
});
