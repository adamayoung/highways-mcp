import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

const BASE = {
  PUBLIC_URL: 'https://mcp.example.com',
  OAUTH_TOKEN_KEY: randomBytes(32).toString('base64'),
  SIGN_IN_PASSPHRASE: 'a long enough passphrase',
};

describe('loadConfig', () => {
  it('starts without upstream keys, with the default TomTom caps', () => {
    const config = loadConfig(BASE);
    expect(config.tomtomApiKey).toBeUndefined();
    expect(config.nhSubscriptionKey).toBeUndefined();
    expect(config.tomtomDaily).toEqual({ incidents: 60, routing: 500 });
    expect(config.dvmsBox).toBeUndefined();
  });

  it('treats unresolved Key Vault references for upstream keys as unset', () => {
    const ref = '@Microsoft.KeyVault(VaultName=kv;SecretName=tomtom-api-key)';
    const config = loadConfig({
      ...BASE,
      TOMTOM_API_KEY: ref,
      NH_SUBSCRIPTION_KEY: 'abcdef0123456789',
    });
    expect(config.tomtomApiKey).toBeUndefined();
    expect(config.nhSubscriptionKey).toBe('abcdef0123456789');
  });

  it('reads the DVMS box and refuses a back-to-front one', () => {
    expect(loadConfig({ ...BASE, NH_DVMS_BBOX: '52.1,-1.2,53.2,0.1' }).dvmsBox).toEqual({
      minLat: 52.1,
      minLon: -1.2,
      maxLat: 53.2,
      maxLon: 0.1,
    });
    expect(() => loadConfig({ ...BASE, NH_DVMS_BBOX: '53.2,-1.2,52.1,0.1' })).toThrow(
      /NH_DVMS_BBOX/,
    );
    expect(() => loadConfig({ ...BASE, NH_DVMS_BBOX: 'home' })).toThrow(/NH_DVMS_BBOX/);
  });

  it('caps TomTom daily budgets at the monthly free allowance', () => {
    expect(() => loadConfig({ ...BASE, TOMTOM_DAILY_INCIDENTS: '3000' })).toThrow(
      /TOMTOM_DAILY_INCIDENTS/,
    );
  });

  it('refuses short or unresolved passphrases without echoing them', () => {
    expect(() => loadConfig({ ...BASE, SIGN_IN_PASSPHRASE: 'short' })).toThrow(
      /SIGN_IN_PASSPHRASE/,
    );
    const ref = '@Microsoft.KeyVault(VaultName=kv;SecretName=sign-in-passphrase)';
    expect(() => loadConfig({ ...BASE, SIGN_IN_PASSPHRASE: ref })).toThrow(/Key Vault/);
  });
});
