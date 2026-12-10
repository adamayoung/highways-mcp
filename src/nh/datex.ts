// Small, forgiving readers for National Highways' DATEX II v3.4 JSON. NH's JSON is a mechanical
// rendering of the XML schema: element names vary in nesting depth between releases (it broke
// once in Closures v2.0), single items may or may not come as arrays, and text can be a plain
// string or a multilingual {values: [{lang, value}]}. So we look fields up by name anywhere
// under the right object rather than by exact path, and never trust a shape.

export type Json = unknown;

function isObject(x: Json): x is Record<string, Json> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

/** A value as a list: arrays as they are, one value as a list of one, nothing as none. */
export function list(x: Json): Json[] {
  if (x === undefined || x === null) return [];
  return Array.isArray(x) ? x : [x];
}

/** Every value under `key` at any depth (depth-first, document order). */
export function findAll(x: Json, key: string, out: Json[] = [], depth = 0): Json[] {
  if (depth > 40) return out;
  if (Array.isArray(x)) {
    for (const item of x) findAll(item, key, out, depth + 1);
  } else if (isObject(x)) {
    for (const [k, v] of Object.entries(x)) {
      if (k === key) out.push(v);
      findAll(v, key, out, depth + 1);
    }
  }
  return out;
}

/** The first value under `key` at any depth. */
export function findFirst(x: Json, key: string): Json {
  return findAll(x, key)[0];
}

const TEXT_KEYS = ['value', 'values', 'comment', '_', '#text', 'text'];

/** The text in a DATEX value: a string, a {value}, a multilingual list (English first). */
export function text(x: Json, depth = 0): string | undefined {
  if (depth > 8 || x === undefined || x === null) return undefined;
  if (typeof x === 'string') return x.trim() === '' ? undefined : x.trim();
  if (typeof x === 'number' || typeof x === 'boolean') return String(x);
  if (Array.isArray(x)) {
    const items: Json[] = x;
    const isEnglish = (v: Json) =>
      isObject(v) &&
      /^en/i.test(
        typeof v.lang === 'string' ? v.lang : typeof v['@lang'] === 'string' ? v['@lang'] : '',
      );
    for (const v of [...items.filter(isEnglish), ...items]) {
      const t = text(v, depth + 1);
      if (t !== undefined) return t;
    }
    return undefined;
  }
  if (isObject(x)) {
    for (const k of TEXT_KEYS) {
      if (k in x) {
        const t = text(x[k], depth + 1);
        if (t !== undefined) return t;
      }
    }
  }
  return undefined;
}

export function number(x: Json): number | undefined {
  const t = text(x);
  if (t === undefined) return undefined;
  const n = Number(t);
  return Number.isFinite(n) ? n : undefined;
}

/** "lat lon lat lon ..." (GML posList) to points. Odd trailing numbers are dropped. */
export function posList(value: string): { lat: number; lon: number }[] {
  const nums = value
    .trim()
    .split(/[\s,]+/)
    .map(Number)
    .filter((n) => Number.isFinite(n));
  const points: { lat: number; lon: number }[] = [];
  for (let i = 0; i + 1 < nums.length; i += 2) {
    points.push({ lat: nums[i] as number, lon: nums[i + 1] as number });
  }
  return points;
}

/** The D2Payload, wherever it sits in the answer. */
export function payload(body: Json): Json {
  if (isObject(body)) {
    for (const key of ['D2Payload', 'd2Payload', 'payload']) {
      if (key in body) return body[key];
    }
  }
  return body;
}

/** Every object that has `key` as a direct child: e.g. every situation (has situationRecord). */
export function objectsWith(x: Json, key: string, out: Record<string, Json>[] = [], depth = 0) {
  if (depth > 40) return out;
  if (Array.isArray(x)) {
    for (const item of x) objectsWith(item, key, out, depth + 1);
  } else if (isObject(x)) {
    if (key in x) {
      out.push(x);
      return out;
    }
    for (const v of Object.values(x)) objectsWith(v, key, out, depth + 1);
  }
  return out;
}

/**
 * A situation record's own fields. DATEX JSON either puts them on the record or wraps them in
 * one key naming the type ({"sitRoadOrCarriagewayOrLaneManagement": {...}}).
 */
export function unwrapRecord(
  record: Json,
): { type?: string; body: Record<string, Json> } | undefined {
  if (!isObject(record)) return undefined;
  const own = ['validity', 'idG', 'id', 'locationReference', 'situationRecordVersionTime'];
  if (own.some((k) => k in record)) {
    const type = text(record['@xsi:type'] ?? record.type ?? record['xsi:type']);
    return { ...(type === undefined ? {} : { type }), body: record };
  }
  const entries = Object.entries(record).filter(([, v]) => isObject(v));
  if (entries.length === 1) {
    const [type, body] = entries[0] as [string, Record<string, Json>];
    return { type, body };
  }
  return undefined;
}
