import { z } from 'zod';
import { londonIso } from '../geo/time.js';
import { FEEDS, feedStatusView } from '../nh/store.js';
import { jsonResult, READ_ONLY, runTool } from './result.js';
import { NH_ATTRIBUTION } from './shared.js';
import type { ToolModule } from './types.js';

export const statusTools: ToolModule = {
  name: 'status',
  register(server, context) {
    server.registerTool(
      'get_data_status',
      {
        title: 'Data freshness',
        description:
          'How fresh the data is: when each National Highways feed last loaded and whether it ' +
          "failed, and how much of today's TomTom allowance this server has used. Use it when " +
          'answers look wrong, out of date or TomTom data is missing. Calls nothing upstream.',
        inputSchema: z.object({}),
        annotations: READ_ONLY,
      },
      () =>
        runTool(context, 'get_data_status', () => {
          const now = context.now();
          const nhStatus = context.nh.status();
          const tomtom = context.tomtom.status();
          return Promise.resolve(
            jsonResult({
              nationalHighways: {
                configured: context.nh.configured,
                feeds: Object.fromEntries(
                  FEEDS.map((f) => [f, feedStatusView(nhStatus[f], now, f)]),
                ),
              },
              tomtom: {
                configured: tomtom.configured,
                calledOnDemandOnly: true,
                requests: tomtom.budget,
                ...(Object.keys(tomtom.lastCacheControl).length === 0
                  ? {}
                  : { lastCacheControl: tomtom.lastCacheControl }),
                ...(tomtom.attributionFetchedAt === undefined
                  ? {}
                  : { attributionFetchedAt: tomtom.attributionFetchedAt }),
                ...(tomtom.lastError === undefined ? {} : { lastError: tomtom.lastError }),
                note: 'Request counts are since the last restart. TomTom bills per month.',
              },
              asOf: londonIso(now),
              attribution: [NH_ATTRIBUTION],
            }),
          );
        }),
    );
  },
};
