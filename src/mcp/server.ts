import { McpServer } from '@modelcontextprotocol/server';
import { annotationOf, auditToolCall } from '../audit/audit.js';
import { callRefusalMessage, type ToolCallLimiter } from '../auth/callLimiter.js';
import { errorResult } from '../tools/result.js';
import { defaultToolModules, type ToolModule } from '../tools/index.js';
import { SERVER_NAME, SERVER_VERSION } from '../version.js';
import type { ToolContext } from './context.js';
import { sdkLogger } from './sdkLog.js';

const INTRO =
  'Live and planned traffic for England: TomTom for incidents and travel times on every road, ' +
  'National Highways for closures, signs and speed limits on motorways and major A roads. ' +
  'route_check answers "how is my drive to X" with travel time, a leave-by time and everything ' +
  'on the route: use it for journeys. get_travel_time gives just the time. get_incidents answers ' +
  '"anything on the A1"; get_planned_closures answers "is the A47 shut this week"; get_signs ' +
  'gives gantry messages. ';
const PLACES_WITH_HOME =
  'Places are a postcode, town or lat/lon; with none, the server uses its home location. ';
const PLACES_WITHOUT_HOME =
  'Places are a postcode, town or lat/lon. This server has no home location: always pass where ' +
  'the user is (from on route_check and get_travel_time, postcode or lat/lon on the others), ' +
  "using the user's home or current location if you know it, and ask them if you don't. ";
const OUTRO =
  'Times are UK time. Say how old each item is, quote the source, and include the attribution. ' +
  'TomTom calls are limited each month, so prefer one route_check per journey over several ' +
  'calls, and do not repeat a call just to re-check. Read-only.';

/** The server instructions, which depend on whether HOME_LOCATION is set. */
export function serverInstructions(hasHome: boolean): string {
  return INTRO + (hasHome ? PLACES_WITH_HOME : PLACES_WITHOUT_HOME) + OUTRO;
}

export interface McpServerOptions {
  /** Per-account tool call limits. Every tool call is counted when set. */
  limiter?: ToolCallLimiter;
}

/** Build an MCP server bound to one request's context, with every tool module registered. */
export function createMcpServer(
  context: ToolContext,
  modules: readonly ToolModule[] = defaultToolModules,
  options: McpServerOptions = {},
): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      instructions: serverInstructions(context.defaults.homeLocation !== undefined),
      // The tools never change while the server runs. Saying so also makes the SDK end a
      // `subscriptions/listen` stream at once instead of holding it open for nothing.
      capabilities: { tools: { listChanged: false } },
      logger: sdkLogger(context.logger),
    },
  );
  wrapToolCalls(server, context, options.limiter);
  for (const module of modules) {
    module.register(server, context);
  }
  return server;
}

/**
 * Wrap `registerTool` so every tool, however it's registered, is counted against the caller's
 * limits before its handler runs and writes one audit line when it finishes. Arguments are
 * validated before this runs, so malformed calls are neither counted nor audited.
 */
function wrapToolCalls(server: McpServer, context: ToolContext, limiter?: ToolCallLimiter): void {
  type Handler = (...params: unknown[]) => unknown;
  const register = server.registerTool.bind(server);
  const wrapped = (name: string, config: unknown, handler: Handler) => {
    const guarded: Handler = async (...params) => {
      const started = Date.now();
      let result: unknown;
      const refusal = limiter?.take(context.session.accountKey);
      if (refusal !== undefined) {
        context.logger.warn('tool call rate limited', {
          tool: name,
          limit: refusal.limit,
          windowSeconds: refusal.windowMs / 1000,
        });
        result = errorResult(callRefusalMessage(name, refusal), 'rate_limited');
      } else {
        try {
          result = await handler(...params);
        } catch (error) {
          audit(name, started, { isError: true }, 'internal');
          throw error;
        }
      }
      audit(name, started, result);
      return result;
    };
    return register(name, config as never, guarded as never);
  };
  server.registerTool = wrapped as typeof server.registerTool;

  const audit = (tool: string, started: number, result: unknown, forced?: 'internal') => {
    const { errorClass, details } = annotationOf(result);
    const isError =
      typeof result === 'object' && result !== null && 'isError' in result && result.isError;
    auditToolCall(context.logger, {
      tool,
      outcome: isError === true ? 'error' : 'ok',
      errorClass: forced ?? errorClass ?? (isError === true ? 'internal' : undefined),
      ms: Date.now() - started,
      client: context.client,
      details,
    });
  };
}
