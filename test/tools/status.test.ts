import { describe, expect, it } from 'vitest';
import { connect } from './harness.js';

describe('get_data_status', () => {
  it('reports each feed and the TomTom budget without calling anything', async () => {
    const t = await connect();
    await t.call('get_travel_time', { to: { postcode: 'TT9 9ZZ' } });
    const { data } = await t.call('get_data_status');
    expect(data.nationalHighways.feeds.closures_unplanned).toMatchObject({
      loaded: true,
      refreshEveryMinutes: 5,
    });
    expect(data.tomtom.requests.routing).toMatchObject({
      requestsToday: 1,
      dailyCap: 500,
      monthlyFreeAllowance: 20_000,
    });
    expect(data.tomtom.lastCacheControl).toEqual({
      routing: 'max-age=30',
      copyrights: 'max-age=30',
    });
    expect(t.tomtom.calls).toHaveLength(2);
  });
});
