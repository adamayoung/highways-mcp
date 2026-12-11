import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { type AuditDetails, annotate, type ErrorClass } from '../audit/audit.js';
import { LocationError } from '../location/postcodes.js';
import type { ToolContext } from '../mcp/context.js';
import { NhDataError } from '../nh/store.js';
import { TomTomError } from '../tomtom/client.js';
import { TomTomUnavailable } from '../tomtom/source.js';

/** Annotations for every tool: they read public traffic data and change nothing. */
export const READ_ONLY: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

/** A successful tool result carrying JSON (pretty-printed text plus structured content). */
export function jsonResult(data: Record<string, unknown>, details?: AuditDetails): CallToolResult {
  const result: CallToolResult = {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
  };
  return details === undefined ? result : annotate(result, { details });
}

/** A tool-level error the model can see and react to (not a protocol error). */
export function errorResult(message: string, errorClass?: ErrorClass): CallToolResult {
  const result: CallToolResult = { content: [{ type: 'text', text: message }], isError: true };
  return errorClass === undefined ? result : annotate(result, { errorClass });
}

/** Bad input the schema couldn't catch (both arriveBy and departAt, a time we can't read). */
export class ToolInputError extends Error {
  constructor(
    readonly kind: 'invalid' | 'not_found',
    message: string,
  ) {
    super(message);
    this.name = 'ToolInputError';
  }
}

/** No source could be asked, so there is nothing to answer with: not the same as "all clear". */
export class NoSourceError extends Error {
  constructor() {
    super('no traffic source answered');
    this.name = 'NoSourceError';
  }
}

/**
 * Runs a tool body and maps failures to tool errors in one place. Messages are ours, never
 * upstream text, and say what the model can do next.
 */
export async function runTool(
  context: ToolContext,
  tool: string,
  body: () => Promise<CallToolResult>,
): Promise<CallToolResult> {
  try {
    return await body();
  } catch (error) {
    if (error instanceof ToolInputError) return errorResult(error.message, error.kind);
    if (error instanceof NoSourceError) {
      return errorResult(
        'Neither TomTom nor National Highways could be checked just now, so this is not an all-clear. Try again in a minute; get_data_status shows what is wrong.',
        'upstream',
      );
    }
    if (error instanceof LocationError) {
      return errorResult(error.message, error.kind === 'upstream' ? 'upstream' : error.kind);
    }
    if (error instanceof NhDataError) {
      return errorResult(
        error.kind === 'warming'
          ? 'National Highways data is still loading after a restart. Try again in a minute.'
          : error.kind === 'not_configured'
            ? 'National Highways data is not set up on this server (no subscription key).'
            : 'National Highways data is unavailable right now. Try again later.',
        'upstream',
      );
    }
    if (error instanceof TomTomUnavailable) {
      return errorResult(
        error.kind === 'budget'
          ? `This server's daily TomTom ${error.api} allowance is used up, so travel times are unavailable until midnight UK time. get_planned_closures and get_signs still work.`
          : 'TomTom is not set up on this server (no API key), so travel times are unavailable.',
        'quota',
      );
    }
    if (error instanceof TomTomError) {
      return errorResult(
        error.kind === 'auth'
          ? "TomTom refused this server's key (or its monthly allowance is used up). Travel times are unavailable; National Highways tools still work."
          : error.kind === 'rate_limited'
            ? 'TomTom is busy. Try again in a few seconds.'
            : error.kind === 'rejected'
              ? 'TomTom could not work with that request. Check the places and the time; sending the same thing again will not help.'
              : 'TomTom is not answering right now. Try again in a minute.',
        error.kind === 'rate_limited' ? 'rate_limited' : 'upstream',
      );
    }
    context.logger.error('tool failed', { tool, error });
    return errorResult('Something went wrong on the server. Try again in a minute.', 'internal');
  }
}
