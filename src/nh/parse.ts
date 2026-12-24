import { KM_PER_MILE, type Point } from '../geo/geo.js';
import { parseInstant } from '../geo/time.js';
import { joinLines, lineMiles } from '../traffic/geometry.js';
import { nhDirection, normaliseRoad } from '../traffic/roads.js';
import {
  NH_SOURCE,
  type Direction,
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

/**
 * The parts of a location that each hold one `posList`, each with whatever description, road and
 * direction sit beside its own line. A location with one line (or none) comes back whole.
 */
function partsOf(location: Json): Json[] {
  if (typeof location !== 'object' || location === null) return [location];
  if ('posList' in location) {
    const lines = list(location.posList).filter((line) => typeof line !== 'number');
    return lines.length > 1 ? lines.map((line) => ({ ...location, posList: line })) : [location];
  }
  const holders = (Object.values(location) as Json[]).filter(
    (v) => findFirst(v, 'posList') !== undefined,
  );
  const lines = holders.flatMap((v) => partsOf(v));
  return lines.length > 1 ? lines : [location];
}

/** One carriageway of one road in a location. */
interface Stretch {
  lines: Point[][];
  road?: string;
  direction?: Direction;
  descriptions: string[];
}

function readPart(location: Json) {
  const descriptions = findAll(location, 'locationDescription')
    .map((d) => text(d))
    .filter((d): d is string => d !== undefined);
  return {
    points: pointsOf(location),
    road: normaliseRoad(text(findFirst(location, 'roadName'))) ?? normaliseRoad(descriptions[0]),
    direction: nhDirection(
      text(findFirst(location, 'directionOnLinearSection')) ??
        text(findFirst(location, 'direction')),
    ),
    descriptions,
  };
}

/**
 * What a location covers, by road and carriageway. NH cuts one closure into many pieces (over 30
 * seen live), in no order, each describing only itself: "M25 clockwise within J24", "M25 J25
 * clockwise exit". Pieces on one carriageway are one stretch with several lines; the words are
 * the longest piece's. Lines that don't touch are kept apart, never joined across a gap.
 */
function stretchesOf(location: Json): Stretch[] {
  const whole = readPart(location);
  const parts = partsOf(location)
    .map((line) => readPart(line))
    .filter((p) => p.points.length > 0);
  if (parts.length < 2) {
    const { points, ...rest } = whole;
    return points.length === 0 ? [] : [{ ...rest, lines: [points] }];
  }
  // A piece that doesn't name its road or direction goes with the first that does.
  const direction = parts.find((p) => p.direction !== undefined)?.direction ?? whole.direction;
  const groups = new Map<string, typeof parts>();
  for (const part of parts) {
    const placed = {
      ...part,
      road: part.road ?? whole.road,
      direction: part.direction ?? direction,
    };
    const key = `${placed.road ?? ''}|${placed.direction ?? ''}`;
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [placed]);
    else group.push(placed);
  }
  const wordless = parts.every((p) => p.descriptions.length === 0);
  return [...groups.values()].map((group) => {
    const longest = group
      .filter((p) => p.descriptions.length > 0)
      .reduce<(typeof parts)[number] | undefined>(
        (best, p) =>
          best === undefined || lineMiles(p.points) > lineMiles(best.points) ? p : best,
        undefined,
      );
    return {
      road: group[0]?.road,
      direction: group[0]?.direction,
      descriptions: longest?.descriptions ?? (wordless ? whole.descriptions : []),
      lines: joinLines(group.map((p) => p.points)).sort((a, b) => lineMiles(b) - lineMiles(a)),
    };
  });
}

/** "lane 1 closure", "lane 4,3,2 Closure", "lanes 1 and 2 closed", "lane closure". */
const LANE_CLOSURE =
  /(?<!\b(?:no|without)\s)\blanes?\b(?:[\s\d,&+/-]|\band\b|\bto\b|\bhard shoulder\b)*\bclos(?:ures?|ed)\b/i;
/** "Carriageway closure", "exit slip road closure", "full closure". */
const FULL_CLOSURE = /(?<!\b(?:no|without)\s)\b(?:carriageway|road|full)\s+(?:closures?|closed)\b/i;

/** What NH's own words say is closed, for records whose management type doesn't. */
function closureInWords(comments: readonly string[]): 'closure' | 'lane_closure' | undefined {
  if (comments.some((c) => FULL_CLOSURE.test(c))) return 'closure';
  return comments.some((c) => LANE_CLOSURE.test(c)) ? 'lane_closure' : undefined;
}

function kindOf(
  management: string | undefined,
  cause: string | undefined,
  planned: boolean,
  comments: readonly string[],
): Kind {
  const m = (management ?? '').toLowerCase();
  if (m.includes('roadclosed') || m.includes('carriagewayclosure')) return 'closure';
  if (/lane|narrow|contraflow|alternate/.test(m)) return 'lane_closure';
  const said = closureInWords(comments);
  // overnightClosures, intermittentShortTermClosures: something is closed, but the type doesn't
  // say what. Without words to say it's the whole road, don't claim that.
  if (m.includes('closure')) return said ?? 'lane_closure';
  const c = (cause ?? '').toLowerCase();
  if (c.includes('accident')) return 'accident';
  if (c.includes('vehicle') && c.includes('breakdown')) return 'broken_down_vehicle';
  if (c.includes('weather') || c.includes('flood')) return 'weather';
  if (said !== undefined) return said;
  return planned || c.includes('roadwork') || c.includes('maintenance') ? 'roadworks' : 'other';
}

const SEVERITY_BY_KIND: Partial<Record<Kind, Severity>> = {
  closure: 'closed',
  lane_closure: 'moderate',
  speed_limit: 'minor',
};

/**
 * NH names one carriageway even for works it describes as on both ("A30 both directions Five
 * Lanes to Kennards House lane closures"). Its own words win, or a drive the other way is told
 * nothing.
 */
const BOTH_WAYS = /\bboth (?:directions|ways|carriageways)\b/i;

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
 * left out. Suspended records, and ones under way that haven't been updated for four weeks,
 * are dropped too.
 */
export function situationItems(
  body: Json,
  options: { planned: boolean; now: number },
): TrafficItem[] {
  const items: TrafficItem[] = [];
  for (const situation of objectsWith(payload(body), 'situationRecord')) {
    for (const raw of list(situation.situationRecord)) {
      try {
        for (const item of recordItems(raw, situation, options.planned)) {
          if (current(item, options.now)) items.push(item);
        }
      } catch {
        // A record we can't read: skip it.
      }
    }
  }
  return items;
}

/** Records not updated for this long, and already under way, are treated as abandoned. */
export const STALE_AFTER_MS = 28 * 24 * 60 * 60 * 1000;

/**
 * Still worth showing: not ended, not suspended, and (once under way) updated in the last four
 * weeks. Live data has closures last touched months ago that are long gone.
 */
function current(item: TrafficItem, now: number): boolean {
  if (item.ends !== undefined && item.ends < now) return false;
  if (item.status?.toLowerCase() === 'suspended') return false;
  const underWay = item.starts === undefined || item.starts <= now;
  return !(underWay && item.lastUpdated !== undefined && now - item.lastUpdated > STALE_AFTER_MS);
}

/** One item per carriageway in the record: nearly always just one. */
function recordItems(raw: Json, situation: Record<string, Json>, planned: boolean): TrafficItem[] {
  const record = unwrapRecord(raw);
  if (record === undefined) return [];
  const r = record.body;
  const location = r.locationReference ?? findFirst(r, 'locationReference');
  const stretches = stretchesOf(location ?? r);
  if (stretches.length === 0) return [];
  const id = text(r.idG) ?? text(r.id) ?? text(situation.idG) ?? text(situation.id);
  if (id === undefined) return [];

  const speedKmh = number(findFirst(r, 'temporarySpeedLimit'));
  const isSpeed =
    speedKmh !== undefined || (record.type ?? '').toLowerCase().includes('speedmanagement');
  const management = text(findFirst(r, 'roadOrCarriagewayOrLaneManagementType'));
  const cause =
    text(findFirst(findFirst(r, 'cause'), 'causeType')) ?? text(findFirst(r, 'causeType'));
  const comments = findAll(r, 'generalPublicComment')
    .flatMap((c) => list(c))
    .map((c) => text(findFirst(c, 'comment') ?? c))
    .filter((c): c is string => c !== undefined);
  const kind: Kind = isSpeed ? 'speed_limit' : kindOf(management, cause, planned, comments);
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

  return stretches.map((stretch, index) => {
    const road = stretch.road ?? normaliseRoad(comments[0]);
    const { descriptions, lines } = stretch;
    const direction =
      stretches.length === 1 && comments.some((c) => BOTH_WAYS.test(c))
        ? 'both'
        : stretch.direction;
    const fallbackWhere = [road, direction === 'both' ? 'both directions' : direction]
      .filter((x) => x !== undefined)
      .join(' ');
    const where = descriptions[0] ?? (fallbackWhere === '' ? undefined : fallbackWhere);
    const description =
      comments.find((c) => c !== where) ??
      (isSpeed && speedKmh !== undefined
        ? `${Math.round(speedKmh / KM_PER_MILE)} mph temporary speed limit`
        : [words(management), cause === undefined ? undefined : `(${words(cause)})`]
            .filter((x) => x !== undefined)
            .join(' ') || undefined);

    return {
      // The store keeps one item per id, so each carriageway in a record needs its own.
      id: stretches.length === 1 ? `nh:${id}` : `nh:${id}#${index + 1}`,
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
      points: lines[0] ?? [],
      ...(lines.length > 1 ? { lines } : {}),
    };
  });
}

/** Pictogram codes NH puts in text lines, like "[hca1]". Their meanings aren't published. */
const PICTOGRAM_CODE = /\[[a-z0-9_-]{1,12}\]/gi;

/**
 * A sign's lines joined with " / ", with pictogram codes taken out. A sign showing only a
 * pictogram says so; one showing nothing at all is undefined.
 */
export function signText(lines: readonly string[]): string | undefined {
  const raw = lines.map((l) => l.trim()).filter((l) => l !== '');
  if (raw.length === 0) return undefined;
  const words = raw
    .map((l) => l.replace(PICTOGRAM_CODE, ' ').replace(/\s+/g, ' ').trim())
    .filter((l) => l !== '');
  return words.length === 0 ? '(symbol only)' : words.join(' / ');
}

/**
 * A sign's text lines, in order. Each `textLine` may be a string, a {value} or multilingual
 * object, a list of any of those, or wrap another `textLine`: like the rest of NH's DATEX JSON,
 * the nesting isn't to be trusted.
 */
function textLines(message: Json): string[] {
  const out: string[] = [];
  const read = (x: Json, depth: number): void => {
    if (depth > 12 || x === undefined || x === null) return;
    if (Array.isArray(x)) {
      for (const v of x as Json[]) read(v, depth + 1);
      return;
    }
    const nested = objectsWith(x, 'textLine');
    if (nested.length > 0) {
      for (const o of nested) read(o.textLine, depth + 1);
      return;
    }
    const line = text(x);
    if (line !== undefined) out.push(line);
  };
  for (const holder of objectsWith(message, 'textLine')) read(holder.textLine, 0);
  return out;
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
        const shown = signText(textLines(findFirst(entry, 'vmsMessage') ?? entry));
        if (shown === undefined) return;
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
          text: shown,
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
