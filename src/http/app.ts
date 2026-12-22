import { randomUUID } from 'node:crypto';
import { hostHeaderValidation } from '@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import express, {
  type ErrorRequestHandler,
  type Express,
  type Request,
  type Response,
} from 'express';
import { ToolCallLimiter } from '../auth/callLimiter.js';
import { type AuthLocals, mcpAuth, sendJsonRpcError } from '../auth/middleware.js';
import { FailedAuthLimiter } from '../auth/rateLimiter.js';
import type { Config } from '../config.js';
import type { ToolContext } from '../mcp/context.js';
import { createMcpServer } from '../mcp/server.js';
import { createOAuthServer } from '../oauth/router.js';
import { Passphrase } from '../auth/passphrase.js';
import { boxAround } from '../geo/geo.js';
import { Postcodes } from '../location/postcodes.js';
import { NhClient } from '../nh/client.js';
import { FEEDS, NhStore, staleAfterMs, type NhSource } from '../nh/store.js';
import { TomTomService, type TomTomSource } from '../tomtom/source.js';
import { homePlace } from '../tools/shared.js';
import { defaultToolModules, type ToolModule } from '../tools/index.js';
import type { Logger } from '../util/logger.js';
import { SERVER_VERSION } from '../version.js';

export interface AppDependencies {
  logger: Logger;
  toolModules?: readonly ToolModule[];
  /** `fetch` for postcodes.io, TomTom and National Highways. Defaults to the global one. */
  fetch?: typeof fetch;
  limiter?: FailedAuthLimiter;
  /** Clock for OAuth token expiry and quota, injectable for tests. */
  now?: () => number;
  /** Per-account tool call limits. Defaults to one built from the config. */
  callLimiter?: ToolCallLimiter;
  /** National Highways feeds. Defaults to an NhStore polling with the configured key. */
  nh?: NhSource;
  /** TomTom. Defaults to a TomTomService with the configured key and daily caps. */
  tomtom?: TomTomSource;
}

export function createApp(config: Config, deps: AppDependencies): Express {
  const { logger } = deps;
  const toolModules = deps.toolModules ?? defaultToolModules;
  const fetchImpl = deps.fetch ?? globalThis.fetch;
  const now = deps.now ?? Date.now;
  // One process-wide cache of postcode lookups: public data shared by every caller.
  const postcodes = new Postcodes({
    fetch: fetchImpl,
    logger: logger.child({ component: 'postcodes' }),
    now,
  });
  const nh = deps.nh ?? startNhStore(config, logger, now, fetchImpl, postcodes);
  const tomtom =
    deps.tomtom ??
    new TomTomService({
      apiKey: config.tomtomApiKey,
      fetch: fetchImpl,
      logger: logger.child({ component: 'tomtom' }),
      now,
      dailyIncidents: config.tomtomDaily.incidents,
      dailyRouting: config.tomtomDaily.routing,
    });
  const passphrase = new Passphrase(config.passphrase, config.oauth.tokenKey);
  const limiter =
    deps.limiter ??
    new FailedAuthLimiter({ limit: config.authFailureLimit, windowMs: config.authFailureWindowMs });

  const callLimiter =
    deps.callLimiter ??
    new ToolCallLimiter({
      windows: [
        { limit: config.callLimits.perMinute, windowMs: 60_000 },
        { limit: config.callLimits.perHour, windowMs: 3_600_000 },
      ],
    });

  const app = express();
  app.disable('x-powered-by');
  // Who may set X-Forwarded-For: a proxy on this machine by default, or N hops (TRUST_PROXY=1
  // behind Azure App Service's front end).
  app.set('trust proxy', config.trustProxy);

  // Request log: method, path, status, timing, IP. Never headers, bodies or query strings.
  app.use((req, res, next) => {
    const started = process.hrtime.bigint();
    res.on('finish', () => {
      logger.info('request', {
        method: req.method,
        // originalUrl: req.path is rewritten by routers. Drop the query string.
        path: req.originalUrl.split('?')[0],
        status: res.statusCode,
        ms: Number((process.hrtime.bigint() - started) / 1_000_000n),
        ip: req.ip,
      });
    });
    next();
  });

  app.get('/healthz', (_req, res) => {
    // GIT_SHA is baked into the image, so a deploy can tell the new container is the live one.
    const revision = process.env.GIT_SHA;
    res.json({
      status: 'ok',
      version: SERVER_VERSION,
      ...(revision === undefined || revision === '' ? {} : { revision }),
    });
  });

  // For the uptime test: fails while National Highways data is missing or stale (a refused key,
  // an upstream change), so that raises the same alert as a server that is down. TomTom is
  // on-demand and not checked here. /healthz stays a plain liveness check for App Service.
  app.get('/healthz/data', (_req, res) => {
    if (!nh.configured) {
      res.status(503).json({ status: 'not_configured' });
      return;
    }
    const status = nh.status();
    const at = now();
    let loading = false;
    let stale = false;
    let oldest: number | undefined;
    for (const feed of FEEDS) {
      const s = status[feed];
      if (s === undefined) continue;
      if (s.lastSuccess === undefined) {
        loading = true;
        continue;
      }
      if (at - s.lastSuccess > staleAfterMs(feed)) stale = true;
      oldest = oldest === undefined ? s.lastSuccess : Math.min(oldest, s.lastSuccess);
    }
    const state = stale ? 'stale' : loading ? 'loading' : 'ok';
    res.status(state === 'ok' ? 200 : 503).json({
      status: state,
      ...(oldest === undefined ? {} : { asOf: new Date(oldest).toISOString() }),
    });
  });

  const oauth = createOAuthServer({
    config: config.oauth,
    passphrase,
    limiter,
    logger,
    now: deps.now,
  });
  app.use(oauth.router);

  const mcp = express.Router();
  if (config.allowedHosts.length > 0) {
    mcp.use(hostHeaderValidation([...config.allowedHosts]));
  }
  mcp.post(
    '/',
    mcpAuth({
      isAllowed: (accountId) => passphrase.isCurrent(accountId),
      logger,
      bearer: {
        sessionFor: (token) => oauth.provider.sessionForAccessToken(token),
        clientFor: (token) => oauth.provider.clientForAccessToken(token),
        resourceMetadataUrl: oauth.resourceMetadataUrl,
      },
    }),
    express.json({ limit: '1mb' }),
    async (req: Request, res: Response<unknown, AuthLocals>) => {
      const requestLogger = logger.child({ requestId: randomUUID() });
      const { session, client } = res.locals;
      const context: ToolContext = {
        session,
        nh,
        tomtom,
        postcodes,
        defaults: { homeLocation: config.homeLocation },
        now,
        logger: requestLogger,
        client,
      };

      // Stateless: a fresh server + transport per request, so tokens never outlive it.
      const server = createMcpServer(context, toolModules, { limiter: callLimiter });
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      res.on('close', () => {
        void transport.close();
        void server.close();
      });

      try {
        await server.connect(transport);
        await transport.handleRequest(req, res, req.body);
      } catch (error) {
        requestLogger.error('mcp request failed', { error });
        if (!res.headersSent) sendJsonRpcError(res, 500, -32603, 'Internal server error');
      }
    },
  );
  mcp.all('/', (_req, res) => {
    // Stateless server: no standalone SSE stream (GET) and no sessions to end (DELETE).
    res.setHeader('Allow', 'POST');
    sendJsonRpcError(res, 405, -32000, 'Method not allowed');
  });
  app.use('/mcp', mcp);

  app.use((_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  const onError: ErrorRequestHandler = (error: unknown, _req, res, _next) => {
    const status = httpStatusOf(error);
    if (status === 400 || status === 413) {
      sendJsonRpcError(res, status, -32700, status === 413 ? 'Request too large' : 'Parse error');
      return;
    }
    logger.error('unhandled error', { error });
    if (!res.headersSent) sendJsonRpcError(res, 500, -32603, 'Internal server error');
  };
  app.use(onError);

  return app;
}

function httpStatusOf(error: unknown): number | undefined {
  if (typeof error === 'object' && error !== null && 'status' in error) {
    if (typeof error.status === 'number') return error.status;
  }
  return undefined;
}

/** About 120 km square around home: the A1, A47, A14 and M1 near it. */
const DVMS_BOX_MILES = 37;

function startNhStore(
  config: Config,
  logger: Logger,
  now: () => number,
  fetchImpl: typeof fetch,
  postcodes: Postcodes,
): NhSource {
  const log = logger.child({ component: 'nh' });
  const client =
    config.nhSubscriptionKey === undefined
      ? undefined
      : new NhClient({
          subscriptionKey: config.nhSubscriptionKey,
          fetch: fetchImpl,
          logger: log,
          now,
        });
  const store = new NhStore({ client, logger: log, now, box: config.dvmsBox });
  store.start();
  const home = config.homeLocation;
  if (client !== undefined && config.dvmsBox === undefined && home !== undefined) {
    // The signs box comes from home, which may need a postcode lookup. Never log where it is.
    homePlace({ postcodes }, home)
      .then((place) => store.setBox(boxAround(place, DVMS_BOX_MILES)))
      .catch(() =>
        log.warn(
          'home location lookup failed: signs are pulled for the whole network, every 10 minutes',
        ),
      );
  }
  return store;
}
