import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { HighwaysSession } from '../../src/auth/session.js';
import { Postcodes } from '../../src/location/postcodes.js';
import type { ToolContext } from '../../src/mcp/context.js';
import { createMcpServer } from '../../src/mcp/server.js';
import { signs, situationItems } from '../../src/nh/parse.js';
import {
  type FeedName,
  type FeedSnapshot,
  type NhSource,
  StaticNhSource,
} from '../../src/nh/store.js';
import { TomTomService } from '../../src/tomtom/source.js';
import { defaultToolModules } from '../../src/tools/index.js';
import { createLogger } from '../../src/util/logger.js';
import {
  fakePostcodes,
  fakeTomTom,
  nhPlannedClosures,
  nhSigns,
  nhSpeedAreas,
  nhUnplannedClosures,
  NOW,
} from '../fixtures.js';

export const HOME = 'TT1 1AA';

/** Every NH feed loaded from the fixtures, as of `asOf`. */
export function nhFeeds(now = NOW, asOf = now): Partial<Record<FeedName, FeedSnapshot<unknown>>> {
  return {
    closures_unplanned: {
      data: situationItems(nhUnplannedClosures(), { planned: false, now }),
      asOf,
    },
    closures_planned: { data: situationItems(nhPlannedClosures(), { planned: true, now }), asOf },
    speed_unplanned: { data: situationItems(nhSpeedAreas(), { planned: false, now }), asOf },
    speed_planned: { data: [], asOf },
    signs: { data: signs(nhSigns()), asOf },
  };
}

export async function connect(
  options: {
    now?: number;
    home?: string | null;
    nh?: NhSource;
    tomtomKey?: string | null;
    dailyIncidents?: number;
    dailyRouting?: number;
  } = {},
) {
  const clock = { now: options.now ?? NOW };
  const lines: string[] = [];
  const logger = createLogger({ level: 'debug', sink: (line) => lines.push(line) });
  const postcodes = fakePostcodes();
  const tomtomFake = fakeTomTom(postcodes.fetch);
  const tomtomKey =
    options.tomtomKey === null ? undefined : (options.tomtomKey ?? 'test-tomtom-key-123');
  const tomtom = new TomTomService({
    apiKey: tomtomKey,
    fetch: tomtomFake.fetch,
    logger,
    now: () => clock.now,
    dailyIncidents: options.dailyIncidents ?? 60,
    dailyRouting: options.dailyRouting ?? 500,
  });
  const context: ToolContext = {
    session: new HighwaysSession('fingerprint'),
    nh: options.nh ?? new StaticNhSource(nhFeeds(clock.now)),
    tomtom,
    postcodes: new Postcodes({ fetch: postcodes.fetch, logger, now: () => clock.now }),
    defaults: options.home === null ? {} : { homeLocation: options.home ?? HOME },
    now: () => clock.now,
    logger,
    client: { auth: 'oauth', id: 'test-client', name: 'Test' },
  };
  const server = createMcpServer(context, defaultToolModules);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    return {
      result,
      isError: result.isError === true,
      text: (result.content as { text?: string }[]).map((c) => c.text ?? '').join('\n'),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- tests read answers freely
      data: result.structuredContent as Record<string, any>,
    };
  };

  return { client, call, clock, lines, postcodes, tomtom: tomtomFake, context };
}

export const audits = (lines: string[]) =>
  lines
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((line) => line.msg === 'audit');
