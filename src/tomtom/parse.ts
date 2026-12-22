import { KM_PER_MILE, type Point } from '../geo/geo.js';
import { parseInstant } from '../geo/time.js';
import { baseRoad, directionOfLine, normaliseRoad } from '../traffic/roads.js';
import { TOMTOM_SOURCE, type Kind, type Severity, type TrafficItem } from '../traffic/types.js';
import {
  CopyrightsCaption,
  IncidentFeature,
  IncidentsAnswer,
  LatLon,
  Route,
  RouteAnswer,
  RouteSection,
} from './upstream.js';

// v5 numbers and Orbis names for iconCategory.
const KIND_BY_CATEGORY: Record<string, Kind> = {
  '1': 'accident',
  accident: 'accident',
  '2': 'weather',
  fog: 'weather',
  '3': 'other',
  dangerousconditions: 'other',
  '4': 'weather',
  rain: 'weather',
  '5': 'weather',
  ice: 'weather',
  '6': 'jam',
  jam: 'jam',
  '7': 'lane_closure',
  laneclosed: 'lane_closure',
  '8': 'closure',
  roadclosed: 'closure',
  '9': 'roadworks',
  roadworks: 'roadworks',
  '10': 'weather',
  wind: 'weather',
  '11': 'weather',
  flooding: 'weather',
  '14': 'broken_down_vehicle',
  brokendownvehicle: 'broken_down_vehicle',
};

const SEVERITY_BY_MAGNITUDE: Record<string, Severity> = {
  '1': 'minor',
  minor: 'minor',
  '2': 'moderate',
  moderate: 'moderate',
  '3': 'major',
  major: 'major',
};

const key = (v: number | string | null | undefined) =>
  v === null || v === undefined ? '' : String(v).toLowerCase();

function pointsOf(geometry: IncidentFeature['geometry']): Point[] {
  const coords = geometry?.coordinates;
  if (coords === null || coords === undefined || coords.length === 0) return [];
  const list = (typeof coords[0] === 'number' ? [coords] : coords) as unknown[][];
  return list
    .filter((c) => typeof c[0] === 'number' && typeof c[1] === 'number')
    .map((c) => ({ lon: c[0] as number, lat: c[1] as number }));
}

/**
 * The road an incident is on, from its from/to names, when TomTom gives no road number. Those
 * names are where it starts and ends, so a side street "from A47 to Glebe Road" is not the A47:
 * both ends must name the same road, or there must be only one name.
 */
function roadFromNames(
  from: string | null | undefined,
  to: string | null | undefined,
): string | undefined {
  const a = from?.trim() || undefined;
  const b = to?.trim() || undefined;
  if (a === undefined || b === undefined) return normaliseRoad(a ?? b);
  const start = normaliseRoad(a);
  const end = normaliseRoad(b);
  if (start === undefined || end === undefined) return undefined;
  return baseRoad(start) === baseRoad(end) ? start : undefined;
}

/** One TomTom incident feature as a TrafficItem, or undefined if it has no usable geometry. */
export function incidentItem(raw: unknown): TrafficItem | undefined {
  const parsed = IncidentFeature.safeParse(raw);
  if (!parsed.success) return undefined;
  const p = parsed.data.properties ?? {};
  const points = pointsOf(parsed.data.geometry);
  if (points.length === 0) return undefined;
  const kind = KIND_BY_CATEGORY[key(p.iconCategory)] ?? 'other';
  const severity: Severity =
    kind === 'closure' ? 'closed' : (SEVERITY_BY_MAGNITUDE[key(p.magnitudeOfDelay)] ?? 'unknown');
  const road = normaliseRoad(p.roadNumbers?.[0]) ?? roadFromNames(p.from, p.to);
  const direction = directionOfLine(points);
  const where = whereText(road, direction, p.from ?? undefined, p.to ?? undefined);
  const description = (p.events ?? [])
    .map((e) => e.description)
    .filter((d): d is string => typeof d === 'string' && d !== '')
    .join('; ');
  const delaySeconds = p.delay ?? p.delayInSeconds;
  const lengthMetres = p.length ?? p.lengthInMeters;
  const id = p.id ?? `${points[0]?.lat},${points[0]?.lon}`;
  return {
    id: `tt:${id}`,
    sources: [TOMTOM_SOURCE],
    kind,
    severity,
    ...(road === undefined ? {} : { road }),
    ...(direction === undefined ? {} : { direction }),
    ...(where === '' ? {} : { where }),
    ...(description === '' ? {} : { description }),
    ...(delaySeconds == null || delaySeconds <= 0
      ? {}
      : { delayMinutes: Math.round(delaySeconds / 60) }),
    ...(lengthMetres == null
      ? {}
      : { lengthMiles: Math.round((lengthMetres / 1000 / KM_PER_MILE) * 10) / 10 }),
    ...optionalTime('starts', p.startTime),
    ...optionalTime('ends', p.endTime),
    ...optionalTime('lastUpdated', p.lastReportTime),
    ...(p.probabilityOfOccurrence == null ? {} : { confidence: p.probabilityOfOccurrence }),
    ...(p.timeValidity === 'future' ? { planned: true } : {}),
    points,
  };
}

/**
 * "A1 northbound between Testford and Testcity". TomTom gives no road number for local roads,
 * only the from/to names, so those read "on Mill Lane northbound" when both names are the
 * same street, or "local road eastbound between Testham and Glebe Road".
 */
export function whereText(
  road: string | undefined,
  direction: string | undefined,
  from: string | undefined,
  to: string | undefined,
): string {
  const a = from?.trim() || undefined;
  const b = to?.trim() || undefined;
  if (road === undefined && a !== undefined && (b === undefined || a === b)) {
    return [`on ${a}`, direction].filter((x) => x !== undefined).join(' ');
  }
  const span = a !== undefined && b !== undefined ? `between ${a} and ${b}` : (a ?? b);
  const span2 = span === undefined ? undefined : span.startsWith('between') ? span : `at ${span}`;
  return [road ?? (span2 === undefined ? undefined : 'local road'), direction, span2]
    .filter((x) => x !== undefined && x !== '')
    .join(' ');
}

function optionalTime(name: 'starts' | 'ends' | 'lastUpdated', text: string | null | undefined) {
  const ms = parseInstant(text);
  return ms === undefined ? {} : { [name]: ms };
}

/** Every incident in an answer; one bad feature never drops the rest. */
export function incidentItems(body: unknown): TrafficItem[] {
  const list = IncidentsAnswer.safeParse(body).data?.incidents ?? [];
  return list.map(incidentItem).filter((i): i is TrafficItem => i !== undefined);
}

export interface RouteResult {
  distanceMiles: number;
  travelSeconds: number;
  trafficDelaySeconds: number;
  noTrafficSeconds?: number;
  historicSeconds?: number;
  liveSeconds?: number;
  departure?: number;
  arrival?: number;
  points: Point[];
  /** Slow stretches TomTom found on the route. */
  trafficSections: { kind?: string; delaySeconds?: number; speedKmh?: number; points: Point[] }[];
}

/** The first route in a Calculate Route answer, or undefined. */
export function routeResult(body: unknown): RouteResult | undefined {
  const first = RouteAnswer.safeParse(body).data?.routes?.[0];
  const route = Route.safeParse(first);
  if (!route.success) return undefined;
  const s = route.data.summary;
  if (s?.travelTimeInSeconds == null || s.lengthInMeters == null) return undefined;
  const points: Point[] = [];
  for (const leg of route.data.legs ?? []) {
    for (const raw of leg.points ?? []) {
      const p = LatLon.safeParse(raw);
      if (p.success) points.push({ lat: p.data.latitude, lon: p.data.longitude });
    }
  }
  const trafficSections = (route.data.sections ?? [])
    .map((raw) => RouteSection.safeParse(raw).data)
    .filter((sec) => sec !== undefined && key(sec.sectionType) === 'traffic')
    .map((sec) => ({
      ...(sec?.simpleCategory == null ? {} : { kind: sec.simpleCategory }),
      ...(sec?.delayInSeconds == null ? {} : { delaySeconds: sec.delayInSeconds }),
      ...(sec?.effectiveSpeedInKmh == null ? {} : { speedKmh: sec.effectiveSpeedInKmh }),
      points: points.slice(sec?.startPointIndex ?? 0, (sec?.endPointIndex ?? 0) + 1),
    }));
  const t = (text: string | null | undefined) => parseInstant(text);
  return {
    distanceMiles: Math.round((s.lengthInMeters / 1000 / KM_PER_MILE) * 10) / 10,
    travelSeconds: s.travelTimeInSeconds,
    trafficDelaySeconds: s.trafficDelayInSeconds ?? 0,
    ...(s.noTrafficTravelTimeInSeconds == null
      ? {}
      : { noTrafficSeconds: s.noTrafficTravelTimeInSeconds }),
    ...(s.historicTrafficTravelTimeInSeconds == null
      ? {}
      : { historicSeconds: s.historicTrafficTravelTimeInSeconds }),
    ...(s.liveTrafficIncidentsTravelTimeInSeconds == null
      ? {}
      : { liveSeconds: s.liveTrafficIncidentsTravelTimeInSeconds }),
    ...(t(s.departureTime) === undefined ? {} : { departure: t(s.departureTime) }),
    ...(t(s.arrivalTime) === undefined ? {} : { arrival: t(s.arrivalTime) }),
    points,
    trafficSections,
  };
}

/** A well-formed Calculate Route answer that holds no routes. */
export function hasNoRoutes(body: unknown): boolean {
  const routes = RouteAnswer.safeParse(body).data?.routes;
  return Array.isArray(routes) && routes.length === 0;
}

/** The attribution text from the Copyrights API, or undefined. */
export function copyrightsCaption(body: unknown): string | undefined {
  const caption = CopyrightsCaption.safeParse(body).data?.copyrightsCaption;
  return caption === null || caption === undefined || caption.trim() === ''
    ? undefined
    : caption.trim();
}
