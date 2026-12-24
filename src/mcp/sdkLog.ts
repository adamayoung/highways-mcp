import type { SdkLogger } from '@modelcontextprotocol/server';
import type { LogFields, Logger } from '../util/logger.js';

/** The MCP SDK's own diagnostics (tool names, schemas), which otherwise go to `console`. */
export function sdkLogger(logger: Logger): SdkLogger {
  return {
    debug: (...args) => logger.debug('mcp sdk', { detail: args.map(String).join(' ') }),
    warn: (...args) => logger.warn('mcp sdk', { detail: args.map(String).join(' ') }),
  };
}

/**
 * What may be logged of an error from the MCP SDK. Never its message: the SDK quotes what the
 * client sent in it, and tool arguments say where the user is.
 */
export function sdkErrorFields(error: unknown): LogFields {
  if (!(error instanceof Error)) return { error: typeof error };
  const code = 'code' in error ? error.code : undefined;
  // "Rejected inbound request (some-check): ..." names the SDK check that failed.
  const check = /^Rejected [\w -]+ \(([\w-]+)\):/.exec(error.message)?.[1];
  return {
    error: error.name,
    ...(typeof code === 'number' || typeof code === 'string' ? { code } : {}),
    ...(check === undefined ? {} : { check }),
  };
}

/** Logs a request the MCP SDK refused or couldn't answer. */
export function logSdkError(logger: Logger, error: unknown): void {
  logger.warn('mcp request refused', sdkErrorFields(error));
}
