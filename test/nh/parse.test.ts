import { describe, expect, it } from 'vitest';
import { signs, situationItems } from '../../src/nh/parse.js';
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
  it('reads lit signs and drops blank ones', () => {
    const list = signs(nhSigns());
    expect(list.map((s) => [s.id, s.road, s.text])).toEqual([
      ['A47/1234B', 'A47', 'QUEUE AHEAD / SLOW DOWN'],
      ['A1/9999J', 'A1', 'FOG / SLOW DOWN'],
    ]);
    expect(list[0]?.point).toEqual({ lat: 52.6003, lon: -0.55 });
  });
});
