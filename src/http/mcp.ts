import {
  NodeStreamableHTTPServerTransport,
  toNodeHandler,
  toWebRequest,
} from '@modelcontextprotocol/node';
import { type AuthInfo, createMcpHandler, isLegacyRequest } from '@modelcontextprotocol/server';
import type { Request, Response } from 'express';
import type { ToolCallLimiter } from '../auth/callLimiter.js';
import { sendJsonRpcError } from '../auth/middleware.js';
import type { ToolContext } from '../mcp/context.js';
import { logSdkError, sdkLogger } from '../mcp/sdkLog.js';
import { createMcpServer } from '../mcp/server.js';
import type { ToolModule } from '../tools/index.js';
import type { Logger } from '../util/logger.js';

export interface ServeMcpOptions {
  logger: Logger;
  toolModules: readonly ToolModule[];
  callLimiter: ToolCallLimiter;
}

/**
 * Answers authenticated POSTs to /mcp in both protocol generations:
 *
 * - 2026-07-28, where every request stands alone, through the SDK's `createMcpHandler`.
 * - 2025-11-25 and earlier (the `initialize` handshake) through a stateless transport. Not the
 *   handler's own fallback for these clients: it answers with an SSE stream, and this server has
 *   always answered them with plain JSON.
 *
 * Both are stateless: a fresh MCP server per request, so tokens never outlive it. Expects
 * `req.body` parsed by `express.json()`.
 */
export function serveMcp(options: ServeMcpOptions) {
  const { logger, toolModules, callLimiter } = options;
  const serverFor = (context: ToolContext) =>
    createMcpServer(context, toolModules, { limiter: callLimiter });

  const modern = toNodeHandler(
    createMcpHandler(({ authInfo }) => serverFor(contextOf(authInfo)), {
      legacy: 'reject',
      logger: sdkLogger(logger),
      onerror: (error) => logSdkError(logger, error),
    }),
    { onerror: (error) => logSdkError(logger, error) },
  );

  const legacy = async (req: Request, res: Response, context: ToolContext) => {
    const server = serverFor(context);
    const transport = new NodeStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    server.server.onerror = (error) => logSdkError(context.logger, error);
    await transport.handleRequest(req, res, req.body);
  };

  return async (req: Request, res: Response, context: ToolContext): Promise<void> => {
    // No parsed body means it wasn't JSON: the transport has the right answer (400 or 415).
    if (req.body === undefined) {
      await legacy(req, res, context);
      return;
    }
    let probe: globalThis.Request;
    try {
      probe = await toWebRequest(req, req.body);
    } catch (error) {
      // A Host header that doesn't make a URL.
      logSdkError(context.logger, error);
      sendJsonRpcError(res, 400, -32600, 'Invalid request');
      return;
    }
    if (await isLegacyRequest(probe, req.body)) {
      await legacy(req, res, context);
      return;
    }
    await modern(Object.assign(req, { auth: authInfoFor(context) }), res, req.body);
  };
}

/**
 * The SDK hands the server factory only its `AuthInfo`, so the request's context travels in it.
 * `mcpAuth` has already checked the access token, and nothing reads it after that: leave it out.
 */
function authInfoFor(context: ToolContext): AuthInfo {
  return { token: '', clientId: context.client?.id ?? 'unknown', scopes: [], extra: { context } };
}

function contextOf(authInfo: AuthInfo | undefined): ToolContext {
  const context = authInfo?.extra?.context;
  if (context === undefined) throw new Error('MCP request without a context');
  return context as ToolContext;
}
