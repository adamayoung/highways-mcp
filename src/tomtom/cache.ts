export interface Cached<T> {
  value: T;
  /** When the value was fetched (ms since epoch). */
  asOf: number;
  /** True when no upstream call was made for this answer. */
  fromCache: boolean;
}

interface Entry {
  value: unknown;
  at: number;
  expires: number;
}

/** What a loader returns: the value and how long TomTom allows it to be kept. */
export interface Loaded<T> {
  value: T;
  /** From the response's Cache-Control max-age; 0 or undefined means don't keep it. */
  maxAgeMs?: number;
}

/**
 * tv-mcp's TtlCache, with one change for TomTom's terms (11.4): an entry lives only as long as
 * the response's own Cache-Control max-age allows, capped per call, and not at all without
 * one. Concurrent identical requests still share one upstream call. Bounded, oldest out first.
 */
export class MaxAgeCache {
  readonly #entries = new Map<string, Entry>();
  readonly #inFlight = new Map<string, Promise<Loaded<unknown>>>();
  readonly #now: () => number;
  readonly #maxEntries: number;

  constructor(options: { now?: () => number; maxEntries?: number } = {}) {
    this.#now = options.now ?? Date.now;
    this.#maxEntries = options.maxEntries ?? 500;
  }

  async get<T>(key: string, capMs: number, load: () => Promise<Loaded<T>>): Promise<Cached<T>> {
    const entry = this.#entries.get(key);
    if (entry !== undefined) {
      if (this.#now() < entry.expires) {
        return { value: entry.value as T, asOf: entry.at, fromCache: true };
      }
      this.#entries.delete(key);
    }
    let pending = this.#inFlight.get(key) as Promise<Loaded<T>> | undefined;
    const shared = pending !== undefined;
    if (pending === undefined) {
      pending = load();
      this.#inFlight.set(key, pending);
      const clear = () => this.#inFlight.delete(key);
      pending.then(clear, clear);
    }
    const loaded = await pending;
    const at = this.#now();
    const keepMs = Math.min(loaded.maxAgeMs ?? 0, capMs);
    if (!shared && keepMs > 0) this.#set(key, { value: loaded.value, at, expires: at + keepMs });
    return { value: loaded.value, asOf: at, fromCache: shared };
  }

  #set(key: string, entry: Entry): void {
    this.#entries.delete(key);
    if (this.#entries.size >= this.#maxEntries) {
      const oldest = this.#entries.keys().next();
      if (oldest.done !== true) this.#entries.delete(oldest.value);
    }
    this.#entries.set(key, entry);
  }
}

/** max-age in ms from a Cache-Control header, or undefined (no-store and no-cache mean 0; "private" is fine: this server has one user). */
export function maxAgeMs(cacheControl: string | null): number | undefined {
  if (cacheControl === null) return undefined;
  const directives = cacheControl.toLowerCase();
  if (/\b(no-store|no-cache)\b/.test(directives)) return 0;
  const m = /\bmax-age\s*=\s*"?(\d+)"?/.exec(directives);
  return m?.[1] === undefined ? undefined : Number(m[1]) * 1000;
}
