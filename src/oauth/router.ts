import {
  metadataHandler,
  createOAuthMetadata,
  mcpAuthRouter,
} from '@modelcontextprotocol/server-legacy/auth';
import express, { type Request, type RequestHandler, type Response, Router } from 'express';
import { z } from 'zod';
import { auditAuth } from '../audit/audit.js';
import { clientKey } from '../auth/middleware.js';
import type { FailedAuthLimiter } from '../auth/rateLimiter.js';
import type { OAuthConfig } from '../config.js';
import type { Logger } from '../util/logger.js';
import type { Passphrase } from '../auth/passphrase.js';
import { sendMessagePage, sendSignInPage } from './loginPage.js';
import { HighwaysOAuthProvider } from './provider.js';
import { MAX_TOKEN_LENGTH, TokenSealer } from './sealer.js';

const RESOURCE_NAME = 'Highways MCP: England traffic';

export interface OAuthServer {
  /** Mount at the app root: metadata, /register, /authorize, /login and /token. */
  router: Router;
  provider: HighwaysOAuthProvider;
  /** URL of the RFC 9728 protected resource metadata, for `WWW-Authenticate` on /mcp. */
  resourceMetadataUrl: string;
}

export interface OAuthServerOptions {
  config: OAuthConfig;
  /** SIGN_IN_PASSPHRASE: what the sign-in form checks. */
  passphrase: Passphrase;
  limiter: FailedAuthLimiter;
  logger: Logger;
  now?: () => number;
}

const SignInForm = z.object({
  request: z.string().min(1).max(MAX_TOKEN_LENGTH),
  passphrase: z.string().max(1024),
});

/**
 * The server's own OAuth 2.1 authorization server. Sign-in is one passphrase (SIGN_IN_PASSPHRASE):
 * the data is public, so the passphrase only keeps the server and its TomTom quota to its
 * owner. The MCP SDK's router supplies the standard endpoints and metadata.
 */
export function createOAuthServer(options: OAuthServerOptions): OAuthServer {
  const { config, passphrase, limiter, logger } = options;
  const issuer = new URL(config.publicUrl.origin);
  const resource = new URL('/mcp', issuer);

  const provider = new HighwaysOAuthProvider({
    sealer: new TokenSealer(config.tokenKey),
    resource,
    redirectUris: config.redirectUris,
    isAllowed: (accountId) => passphrase.isCurrent(accountId),
    logger,
    accessTokenTtlSeconds: config.accessTokenTtlSeconds,
    refreshTokenTtlSeconds: config.refreshTokenTtlSeconds,
    now: options.now,
  });

  // express-rate-limit, keyed the same way as our own limiter (App Service appends ports to IPs).
  const rateLimit = (limit: number) => ({
    limit,
    windowMs: 15 * 60 * 1000,
    keyGenerator: (req: Request) => clientKey(req),
    validate: false,
  });

  const metadata = createOAuthMetadata({ provider, issuerUrl: issuer });

  const router = Router();
  // RFC 9207: we send `iss` on every authorization response (see withIssuer), and say so. ChatGPT
  // only uses its stable callback URL for servers that do. Served ahead of the SDK's copy.
  router.use(
    '/.well-known/oauth-authorization-server',
    metadataHandler({ ...metadata, authorization_response_iss_parameter_supported: true }),
  );
  router.use('/authorize', withIssuer(issuer.href));
  router.use('/token', basicClientAuth);
  // The SDK's own parsers refuse compressed bodies. Parse first, so they find the work done.
  router.use('/register', express.json());
  router.use('/authorize', express.urlencoded({ extended: false }));
  const loginDeps: LoginDeps = { provider, passphrase, limiter, logger, issuer };
  // Room for the longest sealed request plus a passphrase.
  const form = express.urlencoded({ extended: false, limit: '32kb' });
  router.post('/login', form, loginHandler(loginDeps));
  router.use(
    mcpAuthRouter({
      provider,
      issuerUrl: issuer,
      resourceServerUrl: resource,
      resourceName: RESOURCE_NAME,
      authorizationOptions: { rateLimit: rateLimit(100) },
      tokenOptions: { rateLimit: rateLimit(100) },
      clientRegistrationOptions: { rateLimit: rateLimit(30), clientIdGeneration: false },
    }),
  );
  // Clients that ignore the WWW-Authenticate pointer probe the root path too.
  router.use(
    '/.well-known/oauth-protected-resource',
    metadataHandler({
      resource: resource.href,
      authorization_servers: [metadata.issuer],
      resource_name: RESOURCE_NAME,
    }),
  );

  return {
    router,
    provider,
    resourceMetadataUrl: new URL('/.well-known/oauth-protected-resource/mcp', issuer).href,
  };
}

/**
 * The SDK's /authorize sends error redirects without `iss`. RFC 9207 wants it on every response,
 * so add it to any redirect that lacks it.
 */
function withIssuer(issuer: string): RequestHandler {
  return (_req, res, next) => {
    const redirect = res.redirect.bind(res) as (status: number, url: string) => void;
    res.redirect = ((status: number, url: string) => {
      if (URL.canParse(url)) {
        const target = new URL(url);
        if (!target.searchParams.has('iss')) target.searchParams.set('iss', issuer);
        url = target.href;
      }
      redirect(status, url);
    }) as Response['redirect'];
    next();
  };
}

/**
 * Accept `client_secret_basic`-style client authentication at /token. Our clients are public, so
 * there is no secret to check, but some clients put the client_id in a Basic header rather than
 * the form body, where the SDK looks for it. Copy it across.
 */
const basicClientAuth: RequestHandler = (req, res, next) => {
  express.urlencoded({ extended: false, limit: '64kb' })(req, res, (error?: unknown) => {
    if (error !== undefined) {
      next(error);
      return;
    }
    const match = /^Basic[ \t]+([A-Za-z0-9+/]+={0,2})[ \t]*$/i.exec(
      req.headers.authorization ?? '',
    );
    const body: unknown = req.body;
    if (match?.[1] !== undefined && typeof body === 'object' && body !== null) {
      const decoded = Buffer.from(match[1], 'base64').toString('utf8');
      let clientId = '';
      try {
        clientId = decodeURIComponent(decoded.slice(0, Math.max(decoded.indexOf(':'), 0)));
      } catch {
        // Malformed escapes: leave the body alone and let the SDK reject the request.
      }
      const form = body as Record<string, unknown>;
      if (clientId !== '' && form.client_id === undefined) form.client_id = clientId;
    }
    next();
  });
};

interface LoginDeps {
  provider: HighwaysOAuthProvider;
  passphrase: Passphrase;
  limiter: FailedAuthLimiter;
  logger: Logger;
  issuer: URL;
}

/** Refuse while this IP is over its failed sign-in limit. True if the request was answered. */
function rateLimited(deps: LoginDeps, key: string, res: Response): boolean {
  const retryAfterMs = deps.limiter.retryAfterMs(key);
  if (retryAfterMs <= 0) return false;
  auditAuth(deps.logger, 'login_rate_limited', { ip: key });
  res.setHeader('Retry-After', String(Math.ceil(retryAfterMs / 1000)));
  sendMessagePage(res, 429, 'Too many attempts', 'Wait a few minutes, then try again.');
  return true;
}

/**
 * POST /login: check the passphrase and hand the client its code. A wrong passphrase shows the
 * form again (same sealed request) and counts against this IP's failed sign-in limit.
 */
function loginHandler(deps: LoginDeps): RequestHandler {
  const { provider, passphrase, limiter, logger } = deps;

  return (req: Request, res: Response) => {
    const key = clientKey(req);
    if (rateLimited(deps, key, res)) return;

    const form = SignInForm.safeParse(req.body);
    const request = form.success ? provider.openRequest(form.data.request) : undefined;
    if (!form.success || request === undefined) {
      limiter.recordFailure(key);
      auditAuth(logger, 'login_failed', { ip: key, step: 'request' });
      sendMessagePage(
        res,
        400,
        'Sign-in expired',
        'This sign-in page has expired. Go back to the app you were connecting and start again.',
      );
      return;
    }

    if (!passphrase.matches(form.data.passphrase)) {
      limiter.recordFailure(key);
      auditAuth(logger, 'login_failed', { ip: key, step: 'passphrase', client: request.cid });
      sendSignInPage(res, 401, {
        request: form.data.request,
        redirectUri: request.r,
        clientName: request.n,
        error: "That passphrase isn't right.",
      });
      return;
    }

    auditAuth(logger, 'login', { ip: key, client: request.cid });
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.redirect(
      303,
      provider.issueCode(request, { accountId: passphrase.fingerprint }, deps.issuer.href),
    );
  };
}
