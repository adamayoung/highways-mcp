import { createHash } from 'node:crypto';
import { inspect } from 'node:util';

const REDACTED = '[REDACTED]';

/**
 * Who is calling, for one HTTP request: opened from our sealed access token, which carries the
 * fingerprint of the passphrase used to sign in. There is one owner and no upstream user account;
 * the fingerprint is what ties a token to the current passphrase. Redacted in every text form.
 */
export class HighwaysSession {
  readonly #accountId: string;

  constructor(accountId: string) {
    if (accountId.length === 0) throw new Error('Account id is required');
    this.#accountId = accountId;
    Object.freeze(this);
  }

  /** The passphrase fingerprint. Don't log it. */
  get accountId(): string {
    return this.#accountId;
  }

  /** Opaque, stable key for per-account limits. */
  get accountKey(): string {
    return accountKey(this.#accountId);
  }

  toJSON(): Record<string, string> {
    return { accountId: REDACTED };
  }

  toString(): string {
    return `HighwaysSession(${REDACTED})`;
  }

  [inspect.custom](): string {
    return this.toString();
  }
}

export function accountKey(accountId: string): string {
  return createHash('sha256')
    .update(`highways-mcp/account/${accountId}`)
    .digest('base64url')
    .slice(0, 22);
}
