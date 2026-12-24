import { z } from 'zod';
import { boxAround, boxesOverlap, distanceMiles, inBox } from '../geo/geo.js';
import { londonIso } from '../geo/time.js';
import { NhDataError, staleAfterMs } from '../nh/store.js';
import { directionMatches, roadMatches } from '../traffic/roads.js';
import { jsonResult, READ_ONLY, runTool, ToolInputError } from './result.js';
import {
  attributions,
  directionInput,
  minutesAgo,
  placeFields,
  placeView,
  resolvePlace,
  roadInput,
} from './shared.js';
import { bySignUse, sameMessageOnce, signKind } from '../traffic/signs.js';
import type { ToolModule } from './types.js';

const MAX_SIGNS = 30;
const NOTE =
  'Signs showing nothing are left out. Some instructional messages are not published by National Highways.';

export const signTools: ToolModule = {
  name: 'signs',
  register(server, context) {
    server.registerTool(
      'get_signs',
      {
        title: 'Motorway signs',
        description:
          'What the National Highways electronic signs (gantries and roadside message signs) say ' +
          'right now: "what do the A1 signs say?". Queues, closures and warnings come first, then ' +
          'journey times, then anything else (mostly safety campaigns), newest first; each message once ' +
          '(signsShowingThis counts the signs with it). Give a road, a place, or ' +
          "both (with neither, the server's home location if it has one). No TomTom requests.",
        inputSchema: z.object({
          road: roadInput.optional(),
          direction: directionInput.optional(),
          ...placeFields,
          radiusMiles: z
            .number()
            .min(1)
            .max(40)
            .default(20)
            .describe('Search radius (default 20).'),
        }),
        annotations: READ_ONLY,
      },
      (args) =>
        runTool(context, 'get_signs', async () => {
          if (!context.nh.configured) throw new NhDataError('not_configured');
          const snapshot = context.nh.signs();
          if (snapshot === undefined) {
            const status = context.nh.status().signs;
            throw new NhDataError(
              status === undefined
                ? 'not_configured'
                : status.lastError === undefined
                  ? 'warming'
                  : 'unavailable',
            );
          }
          const placeGiven =
            args.postcode !== undefined || args.lat !== undefined || args.lon !== undefined;
          const place =
            args.road === undefined || placeGiven ? await resolvePlace(context, args) : undefined;
          let signs = snapshot.data.map((s) => ({
            sign: s,
            distance: place === undefined ? undefined : distanceMiles(place, s.point),
          }));
          if (place !== undefined)
            signs = signs.filter((s) => (s.distance ?? 0) <= args.radiusMiles);
          if (args.road !== undefined)
            signs = signs.filter((s) => roadMatches(s.sign.road, args.road as string));
          if (args.direction !== undefined) {
            signs = signs.filter((s) =>
              directionMatches(
                s.sign.direction,
                args.direction as NonNullable<typeof args.direction>,
              ),
            );
          }
          // With a box set, only part of the network is held: an empty list from outside it
          // must not read as "nothing showing".
          const held = snapshot.box;
          const asked = place === undefined ? undefined : boxAround(place, args.radiusMiles);
          if (held !== undefined && asked !== undefined && !boxesOverlap(asked, held)) {
            throw new ToolInputError(
              'not_found',
              'This server only holds motorway signs for one area, and that place is outside it. Signs there are not available.',
            );
          }
          const partial =
            held !== undefined &&
            (asked === undefined ||
              !inBox({ lat: asked.minLat, lon: asked.minLon }, held) ||
              !inBox({ lat: asked.maxLat, lon: asked.maxLon }, held));
          signs.sort((a, b) => bySignUse(a.sign, b.sign));

          const messages = sameMessageOnce(signs, (s) => s.sign);

          const stale = context.now() - snapshot.asOf > staleAfterMs('signs');

          return jsonResult(
            {
              ...(place === undefined
                ? {}
                : { location: placeView(place), radiusMiles: args.radiusMiles }),
              signs: messages.slice(0, MAX_SIGNS).map(({ item: { sign, distance }, count }) => ({
                sign: sign.id,
                ...(count > 1 ? { signsShowingThis: count } : {}),
                ...(sign.road === undefined ? {} : { road: sign.road }),
                ...(sign.direction === undefined ? {} : { direction: sign.direction }),
                text: sign.text,
                about: signKind(sign.text),
                ...(sign.setAt === undefined
                  ? {}
                  : { setAt: londonIso(sign.setAt), ageMinutes: minutesAgo(context, sign.setAt) }),
                ...(distance === undefined
                  ? {}
                  : { distanceMiles: Math.round(distance * 10) / 10 }),
              })),
              ...(messages.length > MAX_SIGNS ? { more: messages.length - MAX_SIGNS } : {}),
              note: partial
                ? `${NOTE} This server only holds signs for one area, so signs outside it are missing.`
                : NOTE,
              dataAsOf: londonIso(snapshot.asOf),
              ...(stale
                ? {
                    dataStale: true,
                    warning: `The signs feed has not updated for ${minutesAgo(context, snapshot.asOf)} minutes, so the signs may say something else now.`,
                  }
                : {}),
              attribution: await attributions(context, { tomtom: false, nh: true }),
            },
            { signs: signs.length, road: args.road !== undefined },
          );
        }),
    );
  },
};
