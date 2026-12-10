import { z } from 'zod';
import { boxAround } from '../geo/geo.js';
import { londonIso } from '../geo/time.js';
import { TomTomError } from '../tomtom/client.js';
import { TomTomUnavailable } from '../tomtom/source.js';
import { bySeverity, mergeItems } from '../traffic/merge.js';
import { roadMatches } from '../traffic/roads.js';
import { SEVERITY_RANK, type TrafficItem } from '../traffic/types.js';
import { jsonResult, READ_ONLY, runTool } from './result.js';
import {
  attributions,
  categoryInput,
  describeBriefly,
  distanceTo,
  itemView,
  near,
  nhItems,
  placeFields,
  placeView,
  resolvePlace,
  roadInput,
} from './shared.js';
import type { ToolModule } from './types.js';

const MAX_ITEMS = 25;

export const incidentTools: ToolModule = {
  name: 'incidents',
  register(server, context) {
    server.registerTool(
      'get_incidents',
      {
        title: 'Incidents near a place',
        description:
          'What is happening on the roads around a place right now: "anything on the A1 this ' +
          'morning?", "is there traffic near Stamford?". Accidents, queues, closures, lane ' +
          'closures, roadworks and weather, from TomTom (every road) and National Highways ' +
          '(motorways and major A roads), merged when they report the same thing, most severe ' +
          'first. For a journey use route_check instead; for closures later this week use ' +
          'get_planned_closures. Costs 1 TomTom incidents request.',
        inputSchema: {
          ...placeFields,
          radiusMiles: z
            .number()
            .min(1)
            .max(30)
            .default(10)
            .describe('Search radius (default 10, max 30: TomTom allows 10,000 km²).'),
          road: roadInput.optional().describe('Only this road, e.g. A1.'),
          categories: z
            .array(categoryInput)
            .max(9)
            .optional()
            .describe('Only these kinds. Default all.'),
          includePlanned: z
            .boolean()
            .default(false)
            .describe('Also include works and closures starting in the future.'),
        },
        annotations: READ_ONLY,
      },
      (args) =>
        runTool(context, 'get_incidents', async () => {
          const place = await resolvePlace(context, args);
          const now = context.now();
          const notes: string[] = [];

          let tomtom: TrafficItem[] = [];
          let usedTomTom = false;
          try {
            const cached = await context.tomtom.incidents(
              boxAround(place, args.radiusMiles),
              args.includePlanned,
            );
            tomtom = near(cached.value, place, args.radiusMiles);
            usedTomTom = true;
          } catch (error) {
            if (!(error instanceof TomTomUnavailable || error instanceof TomTomError)) throw error;
            notes.push(
              error instanceof TomTomUnavailable && error.kind === 'not_configured'
                ? 'TomTom is not set up on this server; only National Highways roads are covered.'
                : error instanceof TomTomUnavailable
                  ? "TomTom's daily allowance for this server is used up; live incidents on local roads are missing."
                  : 'TomTom is not answering; live incidents on local roads are missing.',
            );
          }

          const nh = nhItems(context, [
            'closures_unplanned',
            'speed_unplanned',
            'closures_planned',
          ]);
          if (nh.missing.length > 0 && context.nh.configured)
            notes.push('Some National Highways data is still loading.');
          const nhNear = near(nh.items, place, args.radiusMiles).filter(
            (i) =>
              i.planned !== true ||
              (args.includePlanned ? (i.ends ?? Infinity) >= now : (i.starts ?? 0) <= now),
          );

          let items = mergeItems(nhNear, tomtom);
          if (args.road !== undefined)
            items = items.filter((i) => roadMatches(i.road, args.road as string));
          if (args.categories !== undefined) {
            const wanted = new Set<string>(args.categories);
            items = items.filter((i) => wanted.has(i.kind));
          }
          items.sort(
            (a, b) =>
              SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] ||
              distanceTo(a, place) - distanceTo(b, place) ||
              bySeverity(a, b),
          );

          const where = `${args.road === undefined ? '' : `on the ${args.road} `}within ${args.radiusMiles} miles`;
          const summary =
            items.length === 0
              ? `Nothing reported ${where}.`
              : `${items.length} ${items.length === 1 ? 'item' : 'items'} ${where}: ${items
                  .slice(0, 3)
                  .map(describeBriefly)
                  .join('; ')}.`;

          return jsonResult(
            {
              location: placeView(place),
              radiusMiles: args.radiusMiles,
              ...(args.road === undefined ? {} : { road: args.road }),
              incidents: items.slice(0, MAX_ITEMS).map((i) => itemView(context, i, place)),
              ...(items.length > MAX_ITEMS ? { more: items.length - MAX_ITEMS } : {}),
              summary,
              asOf: londonIso(now),
              ...(nh.asOf === undefined ? {} : { nhDataAsOf: londonIso(nh.asOf) }),
              ...(nh.stale ? { nhDataStale: true } : {}),
              ...(notes.length === 0 ? {} : { notes }),
              attribution: await attributions(context, {
                tomtom: usedTomTom,
                nh: nh.items.length > 0,
              }),
            },
            {
              radiusMiles: args.radiusMiles,
              items: items.length,
              road: args.road !== undefined,
              tomtom: usedTomTom,
            },
          );
        }),
    );
  },
};
