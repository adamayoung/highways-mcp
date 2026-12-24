import { describe, expect, it } from 'vitest';
import { signs, signText, situationItems } from '../../src/nh/parse.js';
import { near } from '../../src/tools/shared.js';
import { alongRoute } from '../../src/traffic/along.js';
import { dedupeItems } from '../../src/traffic/dedupe.js';
import type { TrafficItem } from '../../src/traffic/types.js';
import { nhPlannedClosures, nhSigns, nhSpeedAreas, nhUnplannedClosures, NOW } from '../fixtures.js';

describe('situationItems', () => {
  it('keeps active unplanned records past their placeholder end, and drops suspended ones', () => {
    const items = situationItems(nhUnplannedClosures(), { planned: false, now: NOW });
    expect(items).toHaveLength(1);
    expect(items[0]?.ends).toBeUndefined();
    expect(items[0]).toMatchObject({
      id: 'nh:NH-LANE',
      kind: 'lane_closure',
      severity: 'moderate',
      road: 'A47',
      direction: 'eastbound',
      where: 'A47 eastbound between A1 and A1260',
      description: 'Lane 2 closed for barrier repairs',
      status: 'active',
      planned: false,
      points: [
        { lat: 52.6, lon: -0.515 },
        { lat: 52.6, lon: -0.49 },
      ],
    });
  });

  it('reads planned full closures and speed limits in mph', () => {
    const planned = situationItems(nhPlannedClosures(), { planned: true, now: NOW });
    expect(planned.map((i) => [i.id, i.kind, i.direction])).toEqual([
      ['nh:NH-NIGHTS', 'closure', 'both'],
      ['nh:NH-FAR', 'lane_closure', 'southbound'],
    ]);
    const [speed] = situationItems(nhSpeedAreas(), { planned: false, now: NOW });
    expect(speed).toMatchObject({
      kind: 'speed_limit',
      speedLimitMph: 40,
      compliance: 'mandatory',
    });
  });

  it('reads records that are not wrapped in a type key, and skips ones it cannot place', () => {
    const body = {
      D2Payload: {
        situation: {
          idG: 'S1',
          situationRecord: [
            {
              idG: 'BARE',
              validity: { validityStatus: 'active' },
              roadOrCarriagewayOrLaneManagementType: 'roadClosed',
              locationReference: { posList: '52.1 -1.1 52.2 -1.2', roadName: 'M1' },
            },
            { idG: 'NOWHERE', validity: {} },
            'nonsense',
          ],
        },
      },
    };
    const items = situationItems(body, { planned: false, now: NOW });
    expect(items.map((i) => [i.id, i.kind, i.road, i.severity])).toEqual([
      ['nh:BARE', 'closure', 'M1', 'closed'],
    ]);
    expect(situationItems(null, { planned: false, now: NOW })).toEqual([]);
  });
});

describe('signs', () => {
  it('reads text lines whatever shape they come in', () => {
    const withLines = (textLine: unknown) => ({
      D2Payload: {
        vmsControllerStatus: [
          {
            vmsStatus: [
              {
                vmsStatus: {
                  vmsMessage: [{ vmsMessage: { textLine } }],
                  vmsStatusExtensionG: {
                    externalIdentifier: 'A1/0001A',
                    latitude: 52.6,
                    longitude: -0.5,
                  },
                },
              },
            ],
          },
        ],
      },
    });
    const shown = (textLine: unknown) => signs(withLines(textLine)).map((s) => s.text);
    expect(shown(['QUEUE', 'AHEAD'])).toEqual(['QUEUE / AHEAD']);
    expect(shown('FOG')).toEqual(['FOG']);
    expect(shown([{ value: 'QUEUE' }, { values: [{ lang: 'en', value: 'AHEAD' }] }])).toEqual([
      'QUEUE / AHEAD',
    ]);
    expect(shown([{ textLine: { textLine: 'SLOW' } }, { textLine: ['DOWN'] }])).toEqual([
      'SLOW / DOWN',
    ]);
    expect(shown([])).toEqual([]);
  });

  it('reads lit signs and drops blank ones', () => {
    const list = signs(nhSigns());
    expect(list.map((s) => [s.id, s.road, s.text])).toEqual([
      ['A47/1234B', 'A47', 'QUEUE AHEAD / SLOW DOWN'],
      ['A1/9999J', 'A1', 'FOG / SLOW DOWN'],
    ]);
    expect(list[0]?.point).toEqual({ lat: 52.6003, lon: -0.55 });
  });
});

describe('signText', () => {
  it('takes out pictogram codes', () => {
    expect(signText(['Caution', '[hca1]'])).toBe('Caution');
    expect(signText(['[hca1] QUEUE', 'AHEAD'])).toBe('QUEUE / AHEAD');
    expect(signText(['[hca1]'])).toBe('(symbol only)');
    expect(signText(['  '])).toBeUndefined();
  });
});

describe('situationItems freshness', () => {
  const record = (o: Record<string, unknown>) => ({
    D2Payload: {
      situation: [
        {
          idG: 'S1',
          situationRecord: [
            {
              sitRoadOrCarriagewayOrLaneManagement: {
                idG: 'R1',
                situationRecordVersionTime: o.updated,
                validity: {
                  validityStatus: o.status,
                  validityTimeSpecification: { overallStartTime: o.start, overallEndTime: o.end },
                },
                locationReference: { posList: '52.6 -0.5 52.6 -0.49' },
                roadName: 'A14',
              },
            },
          ],
        },
      ],
    },
  });

  it('drops suspended records and ones under way that have not been updated for weeks', () => {
    const fresh = {
      updated: '2026-12-10T07:00:00Z',
      status: 'active',
      start: '2026-12-01T00:00:00Z',
      end: '2027-03-01T00:00:00Z',
    };
    expect(situationItems(record(fresh), { planned: true, now: NOW })).toHaveLength(1);
    expect(
      situationItems(record({ ...fresh, status: 'suspended' }), { planned: true, now: NOW }),
    ).toHaveLength(0);
    expect(
      situationItems(record({ ...fresh, updated: '2026-03-10T07:00:00Z' }), {
        planned: true,
        now: NOW,
      }),
    ).toHaveLength(0);
    // Not started yet: an old update time is fine.
    expect(
      situationItems(
        record({ ...fresh, updated: '2026-03-10T07:00:00Z', start: '2026-12-20T00:00:00Z' }),
        { planned: true, now: NOW },
      ),
    ).toHaveLength(1);
  });
});

describe('situationItems kinds', () => {
  const read = (type: string | undefined, comment?: string, cause?: string) => {
    const [item] = situationItems(
      {
        situation: {
          situationRecord: {
            idG: 'R1',
            roadOrCarriagewayOrLaneManagementType: type,
            cause: { causeType: cause },
            generalPublicComment: comment === undefined ? [] : [{ comment }],
            locationReference: { posList: '52.6 -0.5 52.6 -0.49', roadName: 'M25' },
          },
        },
      },
      { planned: true, now: NOW },
    );
    return `${item?.kind} ${item?.severity}`;
  };

  it('reads what is closed from the comment when the type does not say', () => {
    // Wording as seen live on 2026-12-22.
    for (const comment of [
      'M25 Clockwise, Jct 26 to Jct 27 lane 1 closure',
      'M25 Anti-Clockwise Jct 17 to Jct 16 Lane 4,3,2 Closure',
      'M25 Anti-clockwise Jct 30 to Jct 29 lane closure',
      'M25 Clockwise Jct 6 exit slip road lane 2 closure',
      'A1 both directions Buckden to Alconbury mobile lane 1 and 2 closure',
      'M6 Southbound lanes 1 and 2 closure (MP 308/3 to 303/9)',
    ]) {
      expect(read(undefined, comment), comment).toBe('lane_closure moderate');
      expect(read('overnightClosures', comment), comment).toBe('lane_closure moderate');
    }
    expect(read(undefined, 'M6 Southbound Jct 6 to Jct 5 carriageway closure')).toBe(
      'closure closed',
    );
    expect(read('overnightClosures', 'M6 southbound jct 16 exit slip road closure')).toBe(
      'closure closed',
    );
  });

  it('leaves works that close no lane as roadworks, and lets the type win', () => {
    expect(read(undefined, 'M6 southbound Jct 39 hard shoulder (442/7b to 440/6b)')).toBe(
      'roadworks minor',
    );
    expect(read(undefined, 'Verge works, no lane closures')).toBe('roadworks minor');
    expect(read('carriagewayClosures', 'Lane 1 closure from 20:00')).toBe('closure closed');
    expect(read(undefined, 'Lane 1 closed', 'accident')).toBe('accident minor');
  });

  it('never claims a full closure from a type that does not say what is closed', () => {
    expect(read('overnightClosures')).toBe('lane_closure moderate');
    expect(read('intermittentShortTermClosures', 'Works at Testtown')).toBe(
      'lane_closure moderate',
    );
  });
});

describe('situationItems with several lines', () => {
  const read = (locationReference: unknown) =>
    situationItems(
      {
        situation: {
          situationRecord: {
            idG: 'R1',
            roadOrCarriagewayOrLaneManagementType: 'roadClosed',
            validity: {},
            locationReference,
          },
        },
      },
      { planned: true, now: NOW },
    );

  const part = (posList: string, locationDescription: string, direction = 'northBound') => ({
    gmlLineString: { posList },
    supplementaryPositionalDescription: { locationDescription, roadName: 'A1' },
    directionOnLinearSection: direction,
  });

  it('keeps one closure cut into many pieces as one item, joining only what touches', () => {
    // As NH sends them (seen live 2026-12-22): out of order, each piece with its own words.
    const items = read({
      locationContainedInGroup: [
        part('52.2 -0.5 52.3 -0.5', 'A1 northbound within J2'),
        part('52.31 -0.501 52.312 -0.503', 'A1 J2 northbound exit'),
        part('52.0 -0.5 52.2 -0.5', 'A1 northbound between J1 and J2'),
        part('52.7 -0.5 52.75 -0.5', 'A1 northbound at Testford'),
      ],
    });
    expect(items.map((i) => [i.id, i.where, i.direction])).toEqual([
      ['nh:R1', 'A1 northbound between J1 and J2', 'northbound'],
    ]);
    expect(items[0]?.lines?.map((l) => [l[0]?.lat, l[l.length - 1]?.lat])).toEqual([
      [52.0, 52.3],
      [52.7, 52.75],
      [52.31, 52.312],
    ]);
    expect(items[0]?.points).toBe(items[0]?.lines?.[0]);
    // The road between the pieces isn't closed.
    expect(near(items, { lat: 52.5, lon: -0.5 }, 5)).toHaveLength(0);
    expect(near(items, { lat: 52.72, lon: -0.5 }, 1)).toHaveLength(1);
    const trip = (from: number, to: number) => [
      { lat: from, lon: -0.5 },
      { lat: to, lon: -0.5 },
    ];
    expect(alongRoute(items[0] as TrafficItem, trip(52.4, 52.6))).toBe(false);
    expect(alongRoute(items[0] as TrafficItem, trip(52.65, 52.8))).toBe(true);
  });

  it('makes an item for each carriageway', () => {
    const items = read({
      locationContainedInGroup: [
        part('52.1 -0.5 52.2 -0.5', 'A1 northbound at Testtown'),
        part('52.2 -0.501 52.1 -0.501', 'A1 southbound at Testtown', 'southBound'),
      ],
    });
    expect(items.map((i) => [i.id, i.where, i.direction, i.lines])).toEqual([
      ['nh:R1#1', 'A1 northbound at Testtown', 'northbound', undefined],
      ['nh:R1#2', 'A1 southbound at Testtown', 'southbound', undefined],
    ]);
  });

  it('gives words for the whole location to its lines, and reads a list under one key', () => {
    const shared = {
      locationDescription: 'A1 northbound',
      roadName: 'A1',
      direction: 'northBound',
    };
    const lines = ['52.1 -0.5 52.2 -0.5', '52.7 -0.5 52.8 -0.5'];
    for (const location of [
      { ...shared, posList: lines },
      { ...shared, gmlLineString: lines.map((posList) => ({ posList })) },
    ]) {
      const items = read(location);
      expect(items.map((i) => [i.id, i.road, i.where, i.direction, i.lines?.length])).toEqual([
        ['nh:R1', 'A1', 'A1 northbound', 'northbound', 2],
      ]);
    }
  });

  it('counts copies of a many-piece closure once', () => {
    const [item] = read({
      locationContainedInGroup: [
        part('52.1 -0.5 52.2 -0.5', 'A1 northbound at Testtown'),
        part('52.7 -0.5 52.8 -0.5', 'A1 northbound at Testford'),
      ],
    }) as [TrafficItem];
    const { lines, ...firstOnly } = item;
    expect(dedupeItems([item, { ...item, id: 'nh:R2' }])).toHaveLength(1);
    expect(lines).toHaveLength(2);
    expect(dedupeItems([{ ...firstOnly, id: 'nh:R2' }, item]).map((i) => i.id)).toEqual(['nh:R1']);
  });
});

describe('situationItems for works on both carriageways', () => {
  const read = (comment: string) =>
    situationItems(
      {
        situation: {
          situationRecord: {
            idG: 'R1',
            generalPublicComment: [{ comment }],
            locationReference: {
              posList: '52.6 -0.5 52.6 -0.49',
              roadName: 'A30',
              directionOnLinearSection: 'eastBound',
            },
          },
        },
      },
      { planned: true, now: NOW },
    )[0]?.direction;

  it("takes NH's word that works are in both directions, though it names one carriageway", () => {
    // Wording as seen live on 2026-12-24.
    expect(read('A30 both directions Five Lanes to Kennards House lane closures')).toBe('both');
    expect(read('M5 Both Directions Jct 9 to Jct 20 mobile lane closures')).toBe('both');
    expect(read('A30 eastbound Layby closure 115/3-115/5')).toBe('eastbound');
  });
});
