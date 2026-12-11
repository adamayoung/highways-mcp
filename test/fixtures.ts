// Made-up places and upstream answers. Nothing here is a real home or a real incident.

/** Thursday 2026-12-10 08:00 UTC (= UK time in December). */
export const NOW = Date.parse('2026-12-10T08:00:00Z');

/** A made-up town ("TT1 1AA", "Testtown"): the default home in tests. */
export const CENTRE = { lat: 52.6, lon: -0.7 };
/** A made-up city ("TT9 9ZZ", "Testcity") about 19 miles due east. */
export const DEST = { lat: 52.6, lon: -0.3 };

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });

/** A fake postcodes.io answering a few known places; records every URL asked for. */
export function fakePostcodes() {
  const calls: string[] = [];
  const fetch = (input: string | URL | Request): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input);
    calls.push(url.pathname + url.search);
    const path = decodeURIComponent(url.pathname);
    if (path === '/postcodes/TT1 1AA') {
      return Promise.resolve(
        json({ result: { postcode: 'TT1 1AA', latitude: CENTRE.lat, longitude: CENTRE.lon } }),
      );
    }
    if (path === '/postcodes/TT9 9ZZ') {
      return Promise.resolve(
        json({ result: { postcode: 'TT9 9ZZ', latitude: DEST.lat, longitude: DEST.lon } }),
      );
    }
    if (path === '/outcodes/TT1') {
      return Promise.resolve(
        json({ result: { outcode: 'TT1', latitude: CENTRE.lat, longitude: CENTRE.lon } }),
      );
    }
    if (path === '/places') {
      const q = url.searchParams.get('q');
      const place =
        q === 'Testtown'
          ? { name: 'Testtown', ...CENTRE }
          : q === 'Testcity'
            ? { name: 'Testcity', ...DEST }
            : undefined;
      return Promise.resolve(
        json({
          result:
            place === undefined
              ? []
              : [
                  {
                    name_1: place.name,
                    county_unitary: 'Testshire',
                    latitude: place.lat,
                    longitude: place.lon,
                  },
                ],
        }),
      );
    }
    return Promise.resolve(json({ status: 404, error: 'Not found' }, 404));
  };
  return { fetch: fetch satisfies typeof globalThis.fetch, calls };
}

/** Points along latitude 52.6 from lon `from` to lon `to`, `n` of them. */
export function lineAlong(
  from: number,
  to: number,
  n = 40,
  lat = 52.6,
): { lat: number; lon: number }[] {
  return Array.from({ length: n }, (_, i) => ({ lat, lon: from + ((to - from) * i) / (n - 1) }));
}

// ---- TomTom ----------------------------------------------------------------------------------

/** v5 Incident Details: a lane closure on the route (eastbound), a westbound jam on the other
 * carriageway, and a far-away accident. */
export function tomtomIncidents() {
  const feature = (props: Record<string, unknown>, coords: number[][]) => ({
    type: 'Feature',
    geometry: {
      type: coords.length === 1 ? 'Point' : 'LineString',
      coordinates: coords.length === 1 ? coords[0] : coords,
    },
    properties: props,
  });
  return {
    incidents: [
      feature(
        {
          id: 'tt-lane',
          iconCategory: 7,
          magnitudeOfDelay: 2,
          events: [{ description: 'Lane closed', code: 701, iconCategory: 7 }],
          startTime: '2026-12-09T20:00:00Z',
          endTime: '2026-12-10T10:00:00Z',
          from: 'A1',
          to: 'A1260',
          length: 3200,
          delay: 240,
          roadNumbers: ['A47'],
          timeValidity: 'present',
          probabilityOfOccurrence: 'certain',
          numberOfReports: 4,
          lastReportTime: '2026-12-10T07:52:00Z',
        },
        [
          [-0.52, 52.6],
          [-0.5, 52.6],
          [-0.48, 52.6],
        ],
      ),
      feature(
        {
          id: 'tt-westbound-jam',
          iconCategory: 6,
          magnitudeOfDelay: 3,
          events: [{ description: 'Stationary traffic' }],
          from: 'A1260',
          to: 'A1',
          delay: 600,
          roadNumbers: ['A47'],
          lastReportTime: '2026-12-10T07:55:00Z',
        },
        [
          [-0.38, 52.6002],
          [-0.42, 52.6002],
        ],
      ),
      feature(
        { id: 'tt-far', iconCategory: 1, magnitudeOfDelay: 3, roadNumbers: ['M6'], delay: 900 },
        [[-2.0, 52.5]],
      ),
      { broken: true },
    ],
  };
}

export function tomtomRoute(overrides: Record<string, unknown> = {}) {
  return {
    formatVersion: '0.0.12',
    routes: [
      {
        summary: {
          lengthInMeters: 44_100,
          travelTimeInSeconds: 2_460,
          trafficDelayInSeconds: 360,
          trafficLengthInMeters: 3_000,
          departureTime: '2026-12-10T08:39:00+00:00',
          arrivalTime: '2026-12-10T09:20:00+00:00',
          noTrafficTravelTimeInSeconds: 2_100,
          historicTrafficTravelTimeInSeconds: 2_300,
          liveTrafficIncidentsTravelTimeInSeconds: 2_460,
          ...overrides,
        },
        legs: [
          { points: lineAlong(-0.7, -0.3, 80).map((p) => ({ latitude: p.lat, longitude: p.lon })) },
        ],
        sections: [
          { startPointIndex: 0, endPointIndex: 79, sectionType: 'TRAVEL_MODE', travelMode: 'car' },
          {
            startPointIndex: 35,
            endPointIndex: 40,
            sectionType: 'TRAFFIC',
            simpleCategory: 'JAM',
            delayInSeconds: 240,
          },
        ],
      },
    ],
  };
}

export interface FakeTomTom {
  fetch: typeof globalThis.fetch;
  calls: URL[];
  /** Cache-Control sent with every answer (undefined: none). */
  cacheControl?: string;
  status?: number;
  /** The body sent with `status` (default: an error with text that must never be passed on). */
  errorBody?: unknown;
  route: unknown;
  incidents: unknown;
}

/** A fake api.tomtom.com. Other hosts go to `fallback` (postcodes.io). */
export function fakeTomTom(fallback: typeof globalThis.fetch): FakeTomTom {
  const fake: FakeTomTom = {
    calls: [],
    cacheControl: 'max-age=30',
    route: tomtomRoute(),
    incidents: tomtomIncidents(),
    fetch: (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.host !== 'api.tomtom.com') return fallback(input, init);
      fake.calls.push(url);
      const headers: Record<string, string> =
        fake.cacheControl === undefined ? {} : { 'Cache-Control': fake.cacheControl };
      if (fake.status !== undefined)
        return Promise.resolve(
          json(fake.errorBody ?? { error: 'upstream says no: SECRET-DETAIL' }, fake.status),
        );
      if (url.pathname.startsWith('/traffic/services/5/incidentDetails')) {
        return Promise.resolve(json(fake.incidents, 200, headers));
      }
      if (url.pathname.startsWith('/routing/1/calculateRoute/'))
        return Promise.resolve(json(fake.route, 200, headers));
      if (url.pathname === '/map/2/copyrights/caption.json') {
        return Promise.resolve(
          json({ formatVersion: '0.0.1', copyrightsCaption: '©1992 - 2026 TomTom.' }, 200, headers),
        );
      }
      return Promise.resolve(json({}, 404));
    },
  };
  return fake;
}

// ---- National Highways (DATEX II JSON) --------------------------------------------------------

function closureRecord(o: {
  id: string;
  type?: string;
  comment?: string;
  description: string;
  road: string;
  direction: string;
  posList: string;
  start: string;
  end: string;
  status?: string;
  cause?: string;
  speedKmh?: number;
}) {
  const body: Record<string, unknown> = {
    idG: o.id,
    versionG: '1',
    situationRecordVersionTime: '2026-12-10T07:30:00Z',
    probabilityOfOccurrence: 'certain',
    validity: {
      validityStatus: o.status ?? 'active',
      validityTimeSpecification: { overallStartTime: o.start, overallEndTime: o.end },
    },
    ...(o.cause === undefined ? {} : { cause: { causeType: o.cause } }),
    ...(o.type === undefined ? {} : { roadOrCarriagewayOrLaneManagementType: { value: o.type } }),
    ...(o.speedKmh === undefined
      ? {}
      : { temporarySpeedLimit: o.speedKmh, complianceOption: 'mandatory' }),
    ...(o.comment === undefined
      ? {}
      : { generalPublicComment: [{ comment: { values: [{ lang: 'en', value: o.comment }] } }] }),
    locationReference: {
      locLinearLocation: {
        gmlLineString: { locGmlLineString: { posList: o.posList } },
        supplementaryPositionalDescription: { locationDescription: o.description },
        locSingleRoadLinearLocation: {
          linearWithinLinearElement: [
            {
              linearElement: { locLinearElementByCode: { roadName: o.road } },
              directionOnLinearSection: o.direction,
            },
          ],
        },
      },
    },
  };
  return o.speedKmh === undefined
    ? { sitRoadOrCarriagewayOrLaneManagement: body }
    : { sitSpeedManagement: body };
}

const situations = (records: unknown[]) => ({
  D2Payload: { situation: records.map((r, i) => ({ idG: `S${i}`, situationRecord: [r] })) },
});

/**
 * Unplanned closures: a lane closure on the route that TomTom also reports, and a suspended one.
 * Like live NH data, each unplanned record's end time is 15 minutes after its start.
 */
export function nhUnplannedClosures() {
  return situations([
    closureRecord({
      id: 'NH-LANE',
      type: 'laneClosures',
      cause: 'roadMaintenance',
      comment: 'Lane 2 closed for barrier repairs',
      description: 'A47 eastbound between A1 and A1260',
      road: 'A47',
      direction: 'eastBound',
      posList: '52.6 -0.515 52.6 -0.49',
      start: '2026-12-09T20:00:00Z',
      end: '2026-12-09T20:15:00Z',
    }),
    closureRecord({
      id: 'NH-OLD',
      type: 'roadClosed',
      description: 'A1 northbound at Testford',
      road: 'A1',
      direction: 'northBound',
      posList: '52.61 -0.6 52.62 -0.6',
      start: '2026-12-01T20:00:00Z',
      end: '2026-12-01T20:15:00Z',
      status: 'suspended',
    }),
  ]);
}

/**
 * Planned closures: an overnight full closure of the A47 tonight, and one far away. Like live NH
 * data, each night is its own record.
 */
export function nhPlannedClosures() {
  return situations([
    closureRecord({
      id: 'NH-NIGHTS',
      type: 'carriagewayClosures',
      cause: 'roadworks',
      comment: 'Carriageway closed for resurfacing, diversion via A1',
      description: 'A47 both directions A1 to A1260',
      road: 'A47',
      direction: 'both',
      posList: '52.6 -0.45 52.6 -0.4',
      start: '2026-12-10T20:00:00Z',
      end: '2026-12-11T06:00:00Z',
      status: 'planned',
    }),
    closureRecord({
      id: 'NH-FAR',
      type: 'laneClosures',
      description: 'M6 southbound J10 to J9',
      road: 'M6',
      direction: 'southBound',
      posList: '52.6 -2.0 52.59 -2.0',
      start: '2026-12-11T20:00:00Z',
      end: '2026-12-12T06:00:00Z',
      status: 'planned',
    }),
  ]);
}

export function nhSpeedAreas() {
  return situations([
    closureRecord({
      id: 'NH-SMA',
      description: 'A1 southbound near Testford',
      road: 'A1',
      direction: 'southBound',
      posList: '52.7 -0.65 52.65 -0.66',
      start: '2026-12-09T00:00:00Z',
      end: '2026-12-09T00:15:00Z',
      speedKmh: 64.3736,
    }),
  ]);
}

function sign(id: string, lines: string[], lat: number, lon: number, road: string) {
  return {
    vmsStatus: {
      workingStatus: 'working',
      vmsMessage: [
        {
          vmsMessage: {
            timeLastSet: '2026-12-10T07:40:00Z',
            displayAreaSettings: [
              {
                displayAreaSettings: {
                  vmsTextDisplay: { textLine: lines.map((l) => ({ textLine: { textLine: l } })) },
                },
              },
            ],
          },
        },
      ],
      vmsStatusExtensionG: {
        externalIdentifier: id,
        vmsLocation: {
          locPointLocation: {
            pointByCoordinates: { pointCoordinates: { latitude: lat, longitude: lon } },
            supplementaryPositionalDescription: { roadInformation: [{ roadName: road }] },
          },
        },
      },
    },
  };
}

export function nhSigns() {
  return {
    D2Payload: {
      vmsControllerStatus: [
        {
          vmsControllerReference: { idG: 'C1' },
          vmsStatus: [sign('A47/1234B', ['QUEUE AHEAD', 'SLOW DOWN'], 52.6003, -0.55, 'A47')],
        },
        {
          vmsControllerReference: { idG: 'C2' },
          vmsStatus: [sign('A1/5678A', [], 52.7, -0.65, 'A1')],
        },
        {
          vmsControllerReference: { idG: 'C3' },
          vmsStatus: [sign('A1/9999J', ['FOG', 'SLOW DOWN'], 52.75, -0.64, 'A1')],
        },
      ],
    },
  };
}
