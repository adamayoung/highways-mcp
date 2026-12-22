import { describe, expect, it } from 'vitest';
import { NhClient } from '../../src/nh/client.js';
import { FEEDS, feedStatusView, NhStore } from '../../src/nh/store.js';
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
    // A day back: a closure that has run for hours must not fall out of the window.
    expect(url.searchParams.get('startDateTime')).toBe('2026-12-09T08:00:00');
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

  it('holds every feed back after a 429, not just the one that got it', async () => {
    const s = setup();
    const calls: string[] = [];
    const logger = createLogger({ level: 'silent' });
    const client = new NhClient({
      subscriptionKey: 'k'.repeat(20),
      logger,
      fetch: (input) => {
        calls.push(new URL(input instanceof Request ? input.url : input.toString()).pathname);
        return Promise.resolve(
          new Response('{}', { status: 429, headers: { 'retry-after': '120' } }),
        );
      },
      now: () => s.clock.now,
      sleep: () => Promise.resolve(),
    });
    const store = new NhStore({ client, logger, now: () => s.clock.now });
    // All five feeds are due at startup. The first gets a 429 with Retry-After: 120.
    store.start();
    await new Promise((resolve) => setTimeout(resolve, 30));
    store.stop();
    expect(calls).toEqual(['/roads/v2.0/closures']);
    expect(store.status().closures_unplanned?.lastError).toBe('rate_limited');
    // Never tried, but not "still loading" either: it's held back for the same reason.
    expect(store.status().signs?.lastAttempt).toBeUndefined();
    expect(store.status().signs?.lastError).toBe('rate_limited');
  });

  /** A started store whose key is refused for paths starting with `refused`. */
  async function startRefused(refused: string) {
    const s = setup();
    const calls: string[] = [];
    const logger = createLogger({ level: 'silent' });
    const client = new NhClient({
      subscriptionKey: 'k'.repeat(20),
      logger,
      fetch: (input) => {
        const { pathname } = new URL(input instanceof Request ? input.url : input.toString());
        calls.push(pathname);
        const status = pathname.startsWith(refused) ? 401 : 200;
        return Promise.resolve(new Response('{}', { status }));
      },
      now: () => s.clock.now,
      sleep: () => Promise.resolve(),
    });
    const store = new NhStore({ client, logger, now: () => s.clock.now });
    store.start();
    await new Promise((resolve) => setTimeout(resolve, 30));
    store.stop();
    return { store, calls };
  }

  it('records a refused key on every feed, with one call per endpoint', async () => {
    const { store, calls } = await startRefused('/');
    expect(calls).toEqual([
      '/roads/v2.0/closures',
      '/sma/v1.0/speedManagedAreas',
      '/dvms/v1.0/vms',
    ]);
    for (const feed of FEEDS) {
      expect(store.status()[feed]).toMatchObject({ loaded: false, lastError: 'auth' });
    }
  });

  it('keeps the other products going when the key is refused for one', async () => {
    const { store, calls } = await startRefused('/sma');
    expect(calls).toHaveLength(4);
    const status = store.status();
    for (const feed of ['closures_unplanned', 'signs', 'closures_planned'] as const) {
      expect(status[feed]?.loaded).toBe(true);
      expect(status[feed]?.lastError).toBeUndefined();
    }
    for (const feed of ['speed_unplanned', 'speed_planned'] as const) {
      expect(status[feed]).toMatchObject({ loaded: false, lastError: 'auth' });
    }
  });

  it('flags a feed cut off at the page limit', async () => {
    const s = setup();
    let n = 0;
    const logger = createLogger({ level: 'silent' });
    const client = new NhClient({
      subscriptionKey: 'k'.repeat(20),
      logger,
      fetch: () =>
        Promise.resolve(
          new Response(JSON.stringify(nhSigns()), {
            headers: {
              'x-next': `https://api.data.nationalhighways.co.uk/dvms/v1.0/vms?pageCursor=${++n}`,
            },
          }),
        ),
      now: () => s.clock.now,
      sleep: () => Promise.resolve(),
    });
    const store = new NhStore({ client, logger, now: () => s.clock.now });
    await store.refresh('signs');
    expect(store.status().signs).toMatchObject({ loaded: true, truncated: true });
    expect(feedStatusView(store.status().signs, s.clock.now, 'signs')).toMatchObject({
      truncated: true,
    });
  });
});
