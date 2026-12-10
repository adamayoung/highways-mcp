import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * The sign-in check. There is no upstream account to sign in with, so the owner proves they know
 * SIGN_IN_PASSPHRASE. Sessions carry a keyed fingerprint of it (never the passphrase), so changing
 * the passphrase ends every session.
 */
export class Passphrase {
  readonly #key: Buffer;
  readonly #current: Buffer;

  constructor(passphrase: string, key: Buffer) {
    this.#key = key;
    this.#current = this.#digest(passphrase.normalize('NFC'));
  }

  /** The fingerprint a session carries: 22 base64url characters. */
  get fingerprint(): string {
    return this.#current.toString('base64url').slice(0, 22);
  }

  /** Constant-time check of what the user typed. */
  matches(attempt: string): boolean {
    return timingSafeEqual(this.#digest(attempt.normalize('NFC')), this.#current);
  }

  /** True while a session's fingerprint is the current passphrase's. */
  isCurrent(fingerprint: string): boolean {
    const want = Buffer.from(this.fingerprint);
    const got = Buffer.from(fingerprint);
    return want.length === got.length && timingSafeEqual(want, got);
  }

  #digest(value: string): Buffer {
    return createHmac('sha256', this.#key).update(`highways-mcp/passphrase/${value}`).digest();
  }

  toJSON(): string {
    return '[Passphrase]';
  }
}
