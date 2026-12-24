import { z } from 'zod';
import { boxAround } from '../geo/geo.js';
import { londonIso } from '../geo/time.js';
import { TomTomError } from '../tomtom/client.js';
import { TomTomUnavailable } from '../tomtom/source.js';
import { byImpact } from '../traffic/impact.js';
import { mergeItems } from '../traffic/merge.js';
import { roadMatches } from '../traffic/roads.js';
import type { TrafficItem } from '../traffic/types.js';
import { jsonResult, NoSourceError, READ_ONLY, runTool, ToolInputError } from './result.js';
import {
  attributions,
  categoryInput,
  closuresChecked,
  distanceTo,
  itemView,
  missingNote,
  near,
  nhItems,
  placeFields,
  placeView,
  resolvePlace,
  roadInput,
  summariseItems,
} from './shared.js';
import type { ToolModule } from './types.js';

const MAX_ITEMS = 25;
const NH_FEEDS = ['closures_unplanned', 'speed_unplanned', 'closures_planned'] as const;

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
          '(motorways and major A roads), merged when they report the same thing, biggest ' +
          'impact first (delay, then what it is, then the kind of road). For a journey use route_check instead; for closures later this week use ' +
          'get_planned_closures. Costs 1 TomTom incidents request.',
        inputSchema: z.object({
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
        }),
        annotations: READ_ONLY,
      },
      (args) =>
        runTool(context, 'get_incidents', async () => {
          const placeGiven =
            args.postcode !== undefined || args.lat !== undefined || args.lon !== undefined;
          if (
            args.road !== undefined &&
            !placeGiven &&
            context.defaults.homeLocation === undefined
          ) {
            throw new ToolInputError(
              'invalid',
              `get_incidents looks around a place, so a road alone is not enough. Pass a town or postcode on the ${args.road} near where the user means (or their own location) with the road. For a whole motorway or major A road, get_planned_closures and get_signs take a road alone.`,
            );
          }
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

          const nh = nhItems(context, NH_FEEDS);
          const closures = closuresChecked(nh);
          const allClosures = closures.live && closures.planned;
          // "Nothing reported" from no source at all would read as an all-clear.
          if (!usedTomTom && !closures.live && !closures.planned) throw new NoSourceError();
          if (nh.missing.length > 0 && context.nh.configured)
            notes.push(missingNote(context, nh.missing));
          // Not over yet (the snapshot is only pruned when a feed reloads), and, unless planned
          // works were asked for, already started.
          const nhNear = near(nh.items, place, args.radiusMiles).filter(
            (i) =>
              (i.ends ?? Infinity) >= now &&
              (i.planned !== true || args.includePlanned || (i.starts ?? 0) <= now),
          );

          let items = mergeItems(nhNear, tomtom, now);
          if (args.road !== undefined)
            items = items.filter((i) => roadMatches(i.road, args.road as string));
          if (args.categories !== undefined) {
            const wanted = new Set<string>(args.categories);
            // Works can carry a speed limit of their own.
            items = items.filter(
              (i) =>
                wanted.has(i.kind) || (wanted.has('speed_limit') && i.speedLimitMph !== undefined),
            );
          }
          items.sort((a, b) => byImpact(a, b) || distanceTo(a, place) - distanceTo(b, place));

          const where = `${args.road === undefined ? '' : `on the ${args.road} `}within ${args.radiusMiles} miles`;
          const summary =
            items.length === 0
              ? usedTomTom
                ? allClosures || !context.nh.configured
                  ? `Nothing reported ${where}.`
                  : `Nothing reported by TomTom ${where}, but not all National Highways closures could be checked.`
                : allClosures
                  ? `Nothing reported by National Highways ${where}, but TomTom could not be checked, so local roads are unknown.`
                  : `Nothing found ${where}, but TomTom and some National Highways closures could not be checked, so this is not an all-clear.`
              : `${items.length} ${items.length === 1 ? 'item' : 'items'} ${where}, biggest first. ${summariseItems(items)}`;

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
