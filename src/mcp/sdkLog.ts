import type { SdkLogger } from '@modelcontextprotocol/server';
import type { Logger } from '../util/logger.js';

/** The MCP SDK's own diagnostics (tool names, schemas), which otherwise go to `console`. */
export function sdkLogger(logger: Logger): SdkLogger {
  return {
    debug: (...args) => logger.debug('mcp sdk', { detail: args.map(String).join(' ') }),
    warn: (...args) => logger.warn('mcp sdk', { detail: args.map(String).join(' ') }),
  };
}

/**
 * Logs a request the MCP SDK refused or couldn't answer. Never the error's message: the SDK
 * quotes what the client sent in it, and tool arguments say where the user is.
 */
export function logSdkError(logger: Logger, error: Error): void {
  const code = 'code' in error ? error.code : undefined;
  // "Rejected inbound request (some-check): ..." names the SDK check that failed.
  const check = /^Rejected [\w -]+ \(([\w-]+)\):/.exec(error.message)?.[1];
  logger.warn('mcp request refused', {
    error: error.name,
    ...(typeof code === 'number' || typeof code === 'string' ? { code } : {}),
    ...(check === undefined ? {} : { check }),
  });
}
