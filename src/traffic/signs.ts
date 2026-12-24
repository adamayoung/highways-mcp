import type { Sign } from './types.js';

/**
 * One entry per message. A queue or a delay is put on every sign for miles ("M5 J20-J22 / 15
 * MINS DELAY" on eight gantries), sometimes in capitals and sometimes not: the first of each
 * road, direction and wording is kept, in the order given, with how many signs show it.
 */
export function sameMessageOnce<T>(
  entries: readonly T[],
  signOf: (entry: T) => Sign,
): { item: T; count: number }[] {
  const seen = new Map<string, { item: T; count: number }>();
  for (const entry of entries) {
    const sign = signOf(entry);
    const key = [
      sign.road ?? '',
      sign.direction ?? '',
      sign.text.toLowerCase().replace(/\s+/g, ' ').trim(),
    ].join('|');
    const held = seen.get(key);
    if (held === undefined) seen.set(key, { item: entry, count: 1 });
    else held.count += 1;
  }
  return [...seen.values()];
}

/** What a sign's message is about, most useful to a driver first. */
export const SIGN_KINDS = ['traffic', 'journey_time', 'other'] as const;
export type SignKind = (typeof SIGN_KINDS)[number];

/** Words of a message about the road ahead: something happening, shut, slow or to look out for. */
const TRAFFIC =
  /\b(queues?|queuing|delays?|congestion|clos(?:ed|ures?)|accident|incident|obstruction|debris|animals?|pedestrians?|oncoming|break ?down|broken|stranded|fog|ice|icy|snow|winds?|flood(?:ing)?|spray|salt|gritting|slow|caution|road ?works|workforce|workers|diversion|diverted|divert|avoid|restrictions?|limit|hgvs?|no entry|shut|heavy)\b/i;
/** "TO J14 / 10 MINS", "J26 6 mins / J27 10 mins", "TO M6 VIA M69 / 7 MILES / 7 MINS". */
const JOURNEY_TIME = /\b\d+\s*(?:mins?|minutes|miles)\b/i;

/**
 * Sorts a message: traffic (queues, closures, weather, warnings), journey times to junctions, or
 * anything else, which is mostly safety campaigns ("DON'T DRINK / AND DRIVE"). A message with a
 * traffic word is traffic even with a time in it ("15 MINS DELAY").
 */
export function signKind(text: string): SignKind {
  if (TRAFFIC.test(text)) return 'traffic';
  return JOURNEY_TIME.test(text) ? 'journey_time' : 'other';
}

/** Traffic messages first, then journey times, then the rest; newest first within each. */
export function bySignUse(a: Sign, b: Sign): number {
  return (
    SIGN_KINDS.indexOf(signKind(a.text)) - SIGN_KINDS.indexOf(signKind(b.text)) ||
    (b.setAt ?? 0) - (a.setAt ?? 0) ||
    a.id.localeCompare(b.id)
  );
}
