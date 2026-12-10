import { describe, expect, it } from 'vitest';
import { NhClient } from '../../src/nh/client.js';
import { NhStore } from '../../src/nh/store.js';
import { createLogger } from '../../src/util/logger.js';
import { nhSigns, nhUnplannedClosures, NOW } from '../fixtures.js';

function setup() {
  const clock = { now: NOW };
  const state = { status: 200, calls: [] as URL[] };
  const fetch = (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    state.calls.push(url);
    const body = url.pathname.startsWith('/dvms')
      ? nhSigns()
      : url.pathname.startsWith('/roads')
        ? nhUnplannedClosures()
        : {};
    return Promise.resolve(new Response(JSON.stringify(body), { status: state.status }));
  };
  const logger = createLogger({ level: 'silent' });
  const client = new NhClient({
    subscriptionKey: 'k'.repeat(20),
    fetch,
    logger,
    now: () => clock.now,
    sleep: () => Promise.resolve(),
  });
  const store = new NhStore({
    client,
    logger,
    now: () => clock.now,
    box: { minLat: 52, minLon: -1, maxLat: 53, maxLon: 0 },
  });
  return { clock, state, store };
}

describe('NhStore', () => {
  it('loads a feed and keeps the last good snapshot when a poll fails', async () => {
    const s = setup();
    expect(s.store.items('closures_unplanned')).toBeUndefined();
    await s.store.refresh('closures_unplanned');
    const url = s.state.calls[0] as URL;
    expect(url.searchParams.get('closureType')).toBe('unplanned');
    expect(url.searchParams.get('startDateTime')).toBe('2026-12-10T02:00:00Z');
    expect(s.store.items('closures_unplanned')?.data.map((i) => i.id)).toEqual(['nh:NH-LANE']);

    s.state.status = 500;
    s.clock.now += 5 * 60_000;
    await s.store.refresh('closures_unplanned');
    expect(s.store.items('closures_unplanned')?.asOf).toBe(NOW);
    expect(s.store.status().closures_unplanned).toMatchObject({
      loaded: true,
      lastSuccess: NOW,
      lastError: 'upstream',
    });
  });

  it('asks DVMS for its box in lat,lon order', async () => {
    const s = setup();
    await s.store.refresh('signs');
    expect((s.state.calls[0] as URL).searchParams.get('bBox')).toBe(
      '52.0000,-1.0000,53.0000,0.0000',
    );
    expect(s.store.signs()?.data).toHaveLength(2);
  });

  it('pulls signs for the whole network without a box, and polls nothing without a key', async () => {
    const logger = createLogger({ level: 'silent' });
    expect(new NhStore({ logger }).status()).toEqual({});

    const s = setup();
    const client = new NhClient({
      subscriptionKey: 'k'.repeat(20),
      logger,
      fetch: (input) => {
        s.state.calls.push(new URL(input instanceof Request ? input.url : input.toString()));
        return Promise.resolve(new Response(JSON.stringify(nhSigns())));
      },
      sleep: () => Promise.resolve(),
    });
    const store = new NhStore({ client, logger, now: () => s.clock.now });
    await store.refresh('signs');
    expect((s.state.calls[0] as URL).searchParams.has('bBox')).toBe(false);
    expect(store.signs()?.data).toHaveLength(2);
    expect(store.status().signs).toMatchObject({ loaded: true, national: true });
  });
});
