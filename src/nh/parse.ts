import { KM_PER_MILE, type Point } from '../geo/geo.js';
import { parseInstant } from '../geo/time.js';
import { nhDirection, normaliseRoad } from '../traffic/roads.js';
import {
  NH_SOURCE,
  type Kind,
  type Severity,
  type Sign,
  type TrafficItem,
} from '../traffic/types.js';
import {
  findAll,
  findFirst,
  list,
  number,
  objectsWith,
  payload,
  posList,
  text,
  unwrapRecord,
  type Json,
} from './datex.js';

function pointsOf(location: Json): Point[] {
  const points: Point[] = [];
  for (const raw of findAll(location, 'posList')) {
    const t = text(raw);
    if (t !== undefined) points.push(...posList(t));
  }
  if (points.length === 0) {
    for (const c of findAll(location, 'pointCoordinates')) {
      const lat = number(findFirst(c, 'latitude'));
      const lon = number(findFirst(c, 'longitude'));
      if (lat !== undefined && lon !== undefined) points.push({ lat, lon });
    }
  }
  return points.filter((p) => Math.abs(p.lat) <= 90 && Math.abs(p.lon) <= 180);
}

function kindOf(management: string | undefined, cause: string | undefined, planned: boolean): Kind {
  const m = (management ?? '').toLowerCase();
  if (m.includes('roadclosed') || m.includes('carriagewayclosure')) return 'closure';
  if (/lane|narrow|contraflow|alternate/.test(m)) return 'lane_closure';
  const c = (cause ?? '').toLowerCase();
  if (c.includes('accident')) return 'accident';
  if (c.includes('vehicle') && c.includes('breakdown')) return 'broken_down_vehicle';
  if (c.includes('weather') || c.includes('flood')) return 'weather';
  return planned || c.includes('roadwork') || c.includes('maintenance') ? 'roadworks' : 'other';
}

const SEVERITY_BY_KIND: Partial<Record<Kind, Severity>> = {
  closure: 'closed',
  lane_closure: 'moderate',
  speed_limit: 'minor',
};

/** "carriagewayClosures" -> "carriageway closures". */
function words(camel: string | undefined): string | undefined {
  return camel?.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
}

/**
 * Situations from Closures v2 or Speed Managed Areas as TrafficItems. Records are read one by
 * one, so one we can't read never drops the batch. Items that ended before `now` are dropped:
 * NH keeps completed closures "active" for 7 days after they end.
 *
 * Unplanned records are the exception. Live NH data gives every unplanned closure and speed
 * limit an end time 15 minutes after its start, even while it's still "active" and being
 * updated, so that end time means nothing: an active unplanned record is kept and its end time
 * left out. An unplanned record that isn't active ("suspended") still goes by its end time.
 */
export function situationItems(
  body: Json,
  options: { planned: boolean; now: number },
): TrafficItem[] {
  const items: TrafficItem[] = [];
  for (const situation of objectsWith(payload(body), 'situationRecord')) {
    for (const raw of list(situation.situationRecord)) {
      try {
        const item = recordItem(raw, situation, options.planned);
        if (item !== undefined && (item.ends === undefined || item.ends >= options.now)) {
          items.push(item);
        }
      } catch {
        // A record we can't read: skip it.
      }
    }
  }
  return items;
}

function recordItem(
  raw: Json,
  situation: Record<string, Json>,
  planned: boolean,
): TrafficItem | undefined {
  const record = unwrapRecord(raw);
  if (record === undefined) return undefined;
  const r = record.body;
  const location = r.locationReference ?? findFirst(r, 'locationReference');
  const points = pointsOf(location ?? r);
  if (points.length === 0) return undefined;
  const id = text(r.idG) ?? text(r.id) ?? text(situation.idG) ?? text(situation.id);
  if (id === undefined) return undefined;

  const speedKmh = number(findFirst(r, 'temporarySpeedLimit'));
  const isSpeed =
    speedKmh !== undefined || (record.type ?? '').toLowerCase().includes('speedmanagement');
  const management = text(findFirst(r, 'roadOrCarriagewayOrLaneManagementType'));
  const cause =
    text(findFirst(findFirst(r, 'cause'), 'causeType')) ?? text(findFirst(r, 'causeType'));
  const kind: Kind = isSpeed ? 'speed_limit' : kindOf(management, cause, planned);

  const descriptions = findAll(location, 'locationDescription')
    .map((d) => text(d))
    .filter((d): d is string => d !== undefined);
  const comments = findAll(r, 'generalPublicComment')
    .flatMap((c) => list(c))
    .map((c) => text(findFirst(c, 'comment') ?? c))
    .filter((c): c is string => c !== undefined);
  const roadText = text(findFirst(location, 'roadName'));
  const road =
    normaliseRoad(roadText) ?? normaliseRoad(descriptions[0]) ?? normaliseRoad(comments[0]);
  const direction = nhDirection(
    text(findFirst(location, 'directionOnLinearSection')) ?? text(findFirst(location, 'direction')),
  );
  const validity = r.validity ?? findFirst(r, 'validity');
  const starts = parseInstant(text(findFirst(validity, 'overallStartTime')));
  const status = text(findFirst(validity, 'validityStatus'));
  const placeholderEnd = !planned && status?.toLowerCase() === 'active';
  const ends = placeholderEnd
    ? undefined
    : parseInstant(text(findFirst(validity, 'overallEndTime')));
  const updated = parseInstant(
    text(r.situationRecordVersionTime) ?? text(findFirst(r, 'situationRecordVersionTime')),
  );
  const probability = text(findFirst(r, 'probabilityOfOccurrence'));
  const compliance = text(findFirst(r, 'complianceOption'));

  const fallbackWhere = [road, direction].filter((x) => x !== undefined).join(' ');
  const where = descriptions[0] ?? (fallbackWhere === '' ? undefined : fallbackWhere);
  const description =
    comments.find((c) => c !== where) ??
    (isSpeed && speedKmh !== undefined
      ? `${Math.round(speedKmh / KM_PER_MILE)} mph temporary speed limit`
      : [words(management), cause === undefined ? undefined : `(${words(cause)})`]
          .filter((x) => x !== undefined)
          .join(' ') || undefined);

  return {
    id: `nh:${id}`,
    sources: [NH_SOURCE],
    kind,
    severity: SEVERITY_BY_KIND[kind] ?? (planned ? 'minor' : 'unknown'),
    ...(road === undefined ? {} : { road }),
    ...(direction === undefined ? {} : { direction }),
    ...(where === undefined ? {} : { where }),
    ...(description === undefined ? {} : { description }),
    ...(starts === undefined ? {} : { starts }),
    ...(ends === undefined ? {} : { ends }),
    ...(updated === undefined ? {} : { lastUpdated: updated }),
    ...(status === undefined ? {} : { status }),
    ...(speedKmh === undefined ? {} : { speedLimitMph: Math.round(speedKmh / KM_PER_MILE) }),
    ...(compliance === undefined ? {} : { compliance }),
    ...(probability === undefined ? {} : { confidence: probability }),
    planned,
    points,
  };
}

/**
 * Signs from DVMS. A sign showing nothing has no message and is dropped. Text only: NH doesn't
 * publish pictograms, and leaves some instructional messages out by design.
 */
export function signs(body: Json): Sign[] {
  const out: Sign[] = [];
  for (const controller of objectsWith(payload(body), 'vmsStatus')) {
    const entries = list(controller.vmsStatus);
    entries.forEach((entry, index) => {
      try {
        const lines = findAll(findFirst(entry, 'vmsMessage') ?? entry, 'textLine').filter(
          (l): l is string => typeof l === 'string' && l.trim() !== '',
        );
        if (lines.length === 0) return;
        const lat =
          number(findFirst(entry, 'latitude')) ?? number(findFirst(controller, 'latitude'));
        const lon =
          number(findFirst(entry, 'longitude')) ?? number(findFirst(controller, 'longitude'));
        if (lat === undefined || lon === undefined) return;
        const name =
          text(findFirst(entry, 'externalIdentifier')) ??
          text(findFirst(controller, 'externalIdentifier'));
        const ref = text(findFirst(controller, 'idG')) ?? name;
        if (ref === undefined) return;
        const roadName =
          text(findFirst(entry, 'roadName')) ?? text(findFirst(controller, 'roadName'));
        const road = normaliseRoad(roadName) ?? normaliseRoad(name);
        const direction = nhDirection(
          text(findFirst(entry, 'direction')) ?? text(findFirst(controller, 'direction')),
        );
        const setAt = parseInstant(text(findFirst(entry, 'timeLastSet')));
        out.push({
          id: entries.length > 1 ? `${name ?? ref}#${index + 1}` : (name ?? ref),
          ...(road === undefined ? {} : { road }),
          ...(direction === undefined ? {} : { direction }),
          text: lines.map((l) => l.trim().replace(/\s+/g, ' ')).join(' / '),
          ...(setAt === undefined ? {} : { setAt }),
          point: { lat, lon },
        });
      } catch {
        // A sign we can't read: skip it.
      }
    });
  }
  return out;
}
