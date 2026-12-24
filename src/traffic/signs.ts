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
