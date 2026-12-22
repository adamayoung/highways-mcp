import { describe, expect, it } from 'vitest';
import { MAX_PAGES, NhClient, NhError, nextUrl } from '../../src/nh/client.js';
import { createLogger } from '../../src/util/logger.js';

function fake(pages: { body: unknown; next?: string; status?: number; retryAfter?: string }[]) {
  const seen: { url: string; headers: Record<string, string> }[] = [];
  let i = 0;
  const fetch = (input: string | URL | Request, init?: RequestInit) => {
    seen.push({
      url: input instanceof Request ? input.url : input.toString(),
      headers: init?.headers as Record<string, string>,
    });
    const page = pages[Math.min(i++, pages.length - 1)] as (typeof pages)[number];
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (page.next !== undefined) headers['x-next'] = page.next;
    if (page.retryAfter !== undefined) headers['retry-after'] = page.retryAfter;
    return Promise.resolve(
      new Response(JSON.stringify(page.body), { status: page.status ?? 200, headers }),
    );
  };
  return { fetch, seen };
}

function client(f: ReturnType<typeof fake>, clock = { now: 0 }) {
  const lines: string[] = [];
  const sleeps: number[] = [];
  const c = new NhClient({
    subscriptionKey: 'nh-secret-key-0001',
    fetch: f.fetch,
    logger: createLogger({ level: 'debug', sink: (l) => lines.push(l) }),
    now: () => clock.now,
    sleep: (ms) => {
      sleeps.push(ms);
      clock.now += ms;
      return Promise.resolve();
    },
  });
  return { c, lines, sleeps };
}

describe('NhClient', () => {
  it('asks for JSON with the key in a header and follows x-next, spaced 6.5 s apart', async () => {
    const f = fake([
      {
        body: { page: 1 },
        next: 'https://api.data.nationalhighways.co.uk/roads/v2.0/closures?pageCursor=abc',
      },
      { body: { page: 2 } },
    ]);
    const { c, lines, sleeps } = client(f);
    const { pages } = await c.fetchAll('roads/v2.0/closures', { closureType: 'unplanned' });
    expect(pages).toEqual([{ page: 1 }, { page: 2 }]);
    expect(f.seen[0]?.url).toBe(
      'https://api.data.nationalhighways.co.uk/roads/v2.0/closures?closureType=unplanned',
    );
    expect(f.seen[0]?.headers).toMatchObject({
      'Ocp-Apim-Subscription-Key': 'nh-secret-key-0001',
      'X-Response-MediaType': 'application/json',
    });
    expect(sleeps).toEqual([6_500]);
    expect(lines.join('\n')).not.toContain('nh-secret-key-0001');
  });

  it('takes a bare cursor in x-next', () => {
    const current = new URL('https://api.data.nationalhighways.co.uk/dvms/v1.0/vms?bBox=1,2,3,4');
    expect(nextUrl('c0ffee==', current)?.searchParams.get('pageCursor')).toBe('c0ffee==');
  });

  it('never follows x-next off National Highways or to plain http', () => {
    const current = new URL('https://api.data.nationalhighways.co.uk/roads/v2.0/closures');
    expect(nextUrl('https://evil.example.com/steal', current)).toBeUndefined();
    expect(
      nextUrl('http://api.data.nationalhighways.co.uk/roads/v2.0/closures?x=1', current),
    ).toBeUndefined();
    expect(nextUrl(current.href, current)).toBeUndefined();
  });

  it('maps a refused key and rate limiting to our own errors', async () => {
    await expect(
      client(fake([{ body: { message: 'no' }, status: 401 }])).c.fetchAll('x', {}),
    ).rejects.toMatchObject({
      kind: 'auth',
    });
    const limited = client(fake([{ body: {}, status: 429, retryAfter: '30' }]));
    const error = (await limited.c.fetchAll('x', {}).catch((e: unknown) => e)) as NhError;
    expect(error).toBeInstanceOf(NhError);
    expect(error.kind).toBe('rate_limited');
    expect(error.retryAfterMs).toBe(30_000);
  });

  it('says so when it will not follow the next-page link', async () => {
    const path = 'roads/v2.0/closures';
    const here = `https://api.data.nationalhighways.co.uk/${path}`;
    for (const next of ['https://evil.example.com/steal', `${here}?x=1`.replace('s:', ':'), here]) {
      const f = fake([{ body: { page: 1 }, next }]);
      const { c, lines } = client(f);
      expect(await c.fetchAll(path, {})).toEqual({ pages: [{ page: 1 }], truncated: true });
      expect(f.seen).toHaveLength(1);
      expect(lines.join('\n')).toContain('nh next page link refused');
      expect(lines.join('\n')).not.toContain('evil.example.com');
    }
    const blank = client(fake([{ body: {}, next: ' ' }]));
    expect((await blank.c.fetchAll(path, {})).truncated).toBe(false);
  });

  it('says so when paging stops at the page limit', async () => {
    // A feed that never runs out: every page points at another.
    let n = 0;
    const endless = {
      seen: [],
      fetch: () =>
        Promise.resolve(
          new Response(JSON.stringify({ page: ++n }), {
            headers: {
              'x-next': `https://api.data.nationalhighways.co.uk/roads/v2.0/closures?pageCursor=${n}`,
            },
          }),
        ),
    };
    const { c } = client(endless);
    const all = await c.fetchAll('roads/v2.0/closures', {});
    expect(all.pages).toHaveLength(MAX_PAGES);
    expect(all.truncated).toBe(true);

    const whole = await client(fake([{ body: {} }])).c.fetchAll('x', {});
    expect(whole.truncated).toBe(false);
  });
});
