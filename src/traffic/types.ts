import type { Point } from '../geo/geo.js';

export const NH_SOURCE = 'National Highways';
export const TOMTOM_SOURCE = 'TomTom';
export type Source = typeof NH_SOURCE | typeof TOMTOM_SOURCE;

/** What an item is, in the words tools use (also the get_incidents category filter). */
export const KINDS = [
  'accident',
  'jam',
  'closure',
  'lane_closure',
  'roadworks',
  'weather',
  'broken_down_vehicle',
  'speed_limit',
  'other',
] as const;
export type Kind = (typeof KINDS)[number];

export type Severity = 'closed' | 'major' | 'moderate' | 'minor' | 'unknown';
export const SEVERITY_RANK: Record<Severity, number> = {
  closed: 4,
  major: 3,
  moderate: 2,
  minor: 1,
  unknown: 0,
};

export type Direction =
  'northbound' | 'southbound' | 'eastbound' | 'westbound' | 'clockwise' | 'anticlockwise' | 'both';

/**
 * One thing happening on a road, from either source, in one shape. Built per answer from
 * upstream data; TomTom-derived items are never stored (TomTom terms 11.4 and 11.6.1).
 */
export interface TrafficItem {
  /** Source-prefixed id, e.g. "nh:GUID" or "tt:abc". */
  id: string;
  sources: Source[];
  kind: Kind;
  severity: Severity;
  /** Road number, e.g. "A1", "A47", "M1", "A1(M)". */
  road?: string;
  direction?: Direction;
  /** Where, in words: "A1 southbound between A43 and A47". */
  where?: string;
  description?: string;
  /** Live delay from TomTom. */
  delayMinutes?: number;
  lengthMiles?: number;
  /** Epoch ms. */
  starts?: number;
  ends?: number;
  lastUpdated?: number;
  /** NH validity status: planned, active, suspended. */
  status?: string;
  /** Temporary limit from a National Highways speed managed area, also on works that have one. */
  speedLimitMph?: number;
  /** "mandatory" or "advisory" for speed limits. */
  compliance?: string;
  /** TomTom probabilityOfOccurrence or NH's. */
  confidence?: string;
  /** NH: planned (roadworks) or unplanned (set by signs and signals). */
  planned?: boolean;
  /** A TomTom jam on the same stretch as an NH closure: the closure's id. */
  relatedTo?: string;
  /** Geometry: a point or a line. Never sent to clients. */
  points: Point[];
  /**
   * Every line, when NH draws one closure as several that don't join up (carriageway and slip
   * roads, say). `points` is then the longest. Read with `linesOf`.
   */
  lines?: Point[][];
}

/** A gantry or roadside sign from DVMS. */
export interface Sign {
  id: string;
  road?: string;
  direction?: Direction;
  /** Lines joined with " / ". Empty signs are dropped when parsed. */
  text: string;
  setAt?: number;
  point: Point;
}
