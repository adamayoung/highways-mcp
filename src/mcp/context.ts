import type { CallerClient } from '../audit/audit.js';
import type { HighwaysSession } from '../auth/session.js';
import type { Postcodes } from '../location/postcodes.js';
import type { NhSource } from '../nh/store.js';
import type { TomTomSource } from '../tomtom/source.js';
import type { Logger } from '../util/logger.js';

export interface Defaults {
  /** HOME_LOCATION: used when a call gives no place. Personal: never log or echo it. */
  readonly homeLocation?: string;
}

/**
 * Everything a tool handler needs about the current request. A new context (and MCP server) is
 * built for every HTTP request; the NH feeds, TomTom client and postcode cache are shared and
 * hold no per-user data.
 */
export interface ToolContext {
  readonly session: HighwaysSession;
  /** National Highways feeds, polled in the background and held in memory. */
  readonly nh: NhSource;
  /** TomTom, called on demand within its daily budget. */
  readonly tomtom: TomTomSource;
  readonly postcodes: Postcodes;
  readonly defaults: Defaults;
  /** Clock (ms since epoch), injectable for tests. */
  readonly now: () => number;
  /** Request-scoped logger (already tagged with a request id). */
  readonly logger: Logger;
  /** Which OAuth client is calling, for the audit log. */
  readonly client?: CallerClient;
}
