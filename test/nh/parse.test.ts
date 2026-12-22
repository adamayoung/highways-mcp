import { describe, expect, it } from 'vitest';
import { signs, signText, situationItems } from '../../src/nh/parse.js';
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

  it('makes one item per separate stretch, each with its own words', () => {
    const part = (posList: string, locationDescription: string, direction: string) => ({
      gmlLineString: { posList },
      supplementaryPositionalDescription: { locationDescription, roadName: 'A1' },
      directionOnLinearSection: direction,
    });
    const items = read({
      locationContainedInGroup: [
        part('52.1 -0.5 52.2 -0.5', 'A1 northbound at Testtown', 'northBound'),
        part('52.8 -0.5 52.7 -0.5', 'A1 southbound at Testford', 'southBound'),
      ],
    });
    expect(items.map((i) => [i.id, i.where, i.direction, i.points.length])).toEqual([
      ['nh:R1#1', 'A1 northbound at Testtown', 'northbound', 2],
      ['nh:R1#2', 'A1 southbound at Testford', 'southbound', 2],
    ]);
  });

  it('gives shared words to every stretch, and reads a list of lines under one key', () => {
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
      expect(items.map((i) => [i.id, i.road, i.where, i.direction])).toEqual([
        ['nh:R1#1', 'A1', 'A1 northbound', 'northbound'],
        ['nh:R1#2', 'A1', 'A1 northbound', 'northbound'],
      ]);
    }
  });

  it('joins lines that carry on from each other', () => {
    const items = read({
      roadName: 'A1',
      gmlLineString: [{ posList: '52.1 -0.5 52.2 -0.5' }, { posList: '52.2 -0.5 52.3 -0.5' }],
    });
    expect(items.map((i) => [i.id, i.points.length])).toEqual([['nh:R1', 4]]);
  });
});
