import type { z } from 'zod';

/** Treat empty strings as unset so `X=` in a .env file falls back to the default. */
export function cleanEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter(
      (entry): entry is [string, string] => entry[1] !== '' && entry[1] !== undefined,
    ),
  );
}

export function unresolvedKeyVault(name: string, value: string): void {
  if (value.startsWith('@Microsoft.KeyVault(')) {
    throw new Error(
      `Invalid configuration: ${name} is an unresolved Key Vault reference. Check the app's ` +
        'identity has Key Vault Secrets User on the vault',
    );
  }
}

export function formatIssues(error: z.ZodError): string {
  // Name the setting, never echo its value: some are secrets.
  return error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ');
}
