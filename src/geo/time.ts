const LONDON = 'Europe/London';

const parts = new Intl.DateTimeFormat('en-GB', {
  timeZone: LONDON,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

/** The UK calendar day ("2026-12-10"), hour and "HH:MM:SS" for an instant. */
export function londonParts(ms: number): { day: string; hour: number; time: string } {
  const p = Object.fromEntries(parts.formatToParts(ms).map((x) => [x.type, x.value]));
  return {
    day: `${p.year}-${p.month}-${p.day}`,
    hour: Number(p.hour),
    time: `${p.hour}:${p.minute}:${p.second}`,
  };
}

/** Minutes the UK is ahead of UTC at an instant (0 or 60). */
export function londonOffsetMinutes(ms: number): number {
  const { day, time } = londonParts(ms);
  return Math.round((Date.parse(`${day}T${time}Z`) - Math.floor(ms / 1000) * 1000) / MINUTE_MS);
}

/** An instant as UK local time with offset, e.g. 2026-12-09T07:12:00+00:00. */
export function londonIso(input: string | number | undefined): string | undefined {
  if (input === undefined) return undefined;
  const ms = typeof input === 'number' ? input : Date.parse(input);
  if (Number.isNaN(ms)) return typeof input === 'string' ? input : undefined;
  const { day, time } = londonParts(ms);
  const offset = londonOffsetMinutes(ms);
  const sign = offset < 0 ? '-' : '+';
  const abs = Math.abs(offset);
  return `${day}T${time}${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
}

/** "HH:MM" in UK time. */
export function londonClock(ms: number): string {
  return londonParts(ms).time.slice(0, 5);
}

/** The instant of a UK wall-clock time ("2026-12-11T09:30:00"), across clock changes. */
export function fromLondonWallClock(local: string): number | undefined {
  const asUtc = Date.parse(`${local}Z`);
  if (Number.isNaN(asUtc)) return undefined;
  let ms = asUtc - londonOffsetMinutes(asUtc) * MINUTE_MS;
  // Near a clock change the first guess can use the other side's offset: check once more.
  ms = asUtc - londonOffsetMinutes(ms) * MINUTE_MS;
  return ms;
}

/** Midnight at the start of a UK day ("2026-12-10"). */
export function londonMidnight(day: string): number {
  return fromLondonWallClock(`${day}T00:00:00`) ?? Date.parse(`${day}T00:00:00Z`);
}

/** yyyy-MM-dd for the UK day `n` days after `day`. */
export function addDays(day: string, n: number): string {
  const date = new Date(`${day}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + n);
  return date.toISOString().slice(0, 10);
}

/** Is "2026-02-30" a real day? Date.parse rolls it over to 2 March instead of refusing it. */
function isRealDay(day: string): boolean {
  const ms = Date.parse(`${day}T00:00:00Z`);
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 10) === day;
}

/**
 * A time a caller sent: ISO 8601 with or without seconds and offset. Without an offset it is UK
 * time. A bare "HH:MM" is today (UK) at that time. Undefined when it can't be read.
 */
export function parseUserTime(text: string, now: number): number | undefined {
  const trimmed = text.trim();
  const clock = /^(\d{1,2}):(\d{2})$/.exec(trimmed);
  if (clock !== null) {
    const hh = clock[1]?.padStart(2, '0');
    if (Number(hh) > 23 || Number(clock[2]) > 59) return undefined;
    return fromLondonWallClock(`${londonParts(now).day}T${hh}:${clock[2]}:00`);
  }
  const m =
    /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2})(?::(\d{2}))?(?:\.\d+)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/i.exec(
      trimmed,
    );
  if (m?.[1] === undefined || !isRealDay(m[1])) return undefined;
  const local = `${m[1]}T${m[2] ?? '00:00'}:${m[3] ?? '00'}`;
  if (m[4] === undefined) return fromLondonWallClock(local);
  const zone = m[4].toUpperCase() === 'Z' ? 'Z' : m[4].replace(/^([+-]\d{2})(\d{2})$/, '$1:$2');
  const ms = Date.parse(`${local}${zone}`);
  return Number.isNaN(ms) ? undefined : ms;
}

/**
 * Milliseconds for an upstream timestamp, or undefined. A date-time with no zone is read as UTC,
 * not in the server's own time zone: it's the form we send National Highways, and the answer
 * must not depend on where the server runs.
 */
export function parseInstant(text: string | undefined | null): number | undefined {
  if (text === undefined || text === null || text === '') return undefined;
  const trimmed = text.trim();
  const zoneless = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(trimmed);
  const ms = Date.parse(zoneless ? `${trimmed}Z` : trimmed);
  return Number.isNaN(ms) ? undefined : ms;
}

/** ISO 8601 in UTC to the second, the form both upstreams take. */
/**
 * A UTC time with no zone suffix ("2026-12-10T08:00:00"). National Highways rejects times that
 * end in "Z" with a 422, but accepts this form.
 */
export function nhDateTime(ms: number): string {
  return utcSeconds(ms).replace(/Z$/, '');
}

export function utcSeconds(ms: number): string {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z');
}
