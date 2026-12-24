import { createHash, randomBytes } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { StaticNhSource } from '../../src/nh/store.js';
import { createApp } from '../../src/http/app.js';
import { createLogger } from '../../src/util/logger.js';
import { fakePostcodes } from '../fixtures.js';

const BASE = 'https://mcp.example.com';
const RESOURCE = `${BASE}/mcp`;
const CLAUDE = 'https://claude.ai/api/mcp/auth_callback';
const CHATGPT = 'https://chatgpt.com/connector_platform_oauth_redirect';
const MUSE = 'https://agent.meta.ai/api/hatch/oauth/callback';
const KEY = randomBytes(32).toString('base64');
const PASSPHRASE = 'correct horse battery staple';
const MCP_HEADERS = { Accept: 'application/json, text/event-stream' };

function setup(env: NodeJS.ProcessEnv = {}, clock = { now: Date.parse('2026-12-09T12:00:00Z') }) {
  const lines: string[] = [];
  const app = createApp(
    loadConfig({
      PUBLIC_URL: BASE,
      OAUTH_TOKEN_KEY: KEY,
      SIGN_IN_PASSPHRASE: PASSPHRASE,
      AUTH_FAILURE_LIMIT: '3',
      ...env,
    }),
    {
      logger: createLogger({ level: 'debug', sink: (line) => lines.push(line) }),
      fetch: fakePostcodes().fetch,
      now: () => clock.now,
      nh: new StaticNhSource({ closures_unplanned: { data: [], asOf: clock.now } }),
    },
  );
  return { app, lines, clock };
}

type Setup = ReturnType<typeof setup>;
type App = Setup['app'];

function pkce() {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

async function register(app: App, redirectUris = [CLAUDE]) {
  return request(app).post('/register').send({
    redirect_uris: redirectUris,
    client_name: 'Claude',
    token_endpoint_auth_method: 'none',
  });
}

function authorizeQuery(
  clientId: string,
  challenge: string,
  overrides: Record<string, string> = {},
) {
  return {
    response_type: 'code',
    client_id: clientId,
    redirect_uri: CLAUDE,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state: 'xyz',
    resource: RESOURCE,
    ...overrides,
  };
}

function hidden(html: string, name: string): string {
  const value = new RegExp(`name="${name}" value="([^"]+)"`).exec(html)?.[1];
  if (value === undefined) throw new Error(`no ${name} field`);
  return value;
}

async function start(s: Setup, overrides: Record<string, string> = {}) {
  const client = (await register(s.app)).body.client_id as string;
  const { verifier, challenge } = pkce();
  const page = await request(s.app)
    .get('/authorize')
    .query(authorizeQuery(client, challenge, overrides));
  return { client, verifier, page, request: hidden(page.text, 'request') };
}

function login(s: Setup, sealed: string, passphrase: string) {
  return request(s.app).post('/login').type('form').send({ request: sealed, passphrase });
}

async function signIn(s: Setup, passphrase = PASSPHRASE) {
  const started = await start(s);
  const back = await login(s, started.request, passphrase);
  const code = new URL(back.headers.location as string).searchParams.get('code');
  const res = await request(s.app).post('/token').type('form').send({
    grant_type: 'authorization_code',
    client_id: started.client,
    code,
    code_verifier: started.verifier,
    redirect_uri: CLAUDE,
    resource: RESOURCE,
  });
  return { ...started, back, code, res };
}

const rpc = (method: string, params: Record<string, unknown> = {}) => ({
  jsonrpc: '2.0',
  id: 1,
  method,
  params,
});

describe('OAuth sign-in with the passphrase', () => {
  it('shows a passphrase form', async () => {
    const s = setup();
    const { page } = await start(s);
    expect(page.status).toBe(200);
    expect(page.text).toContain('name="passphrase"');
    expect(page.text).toContain('claude.ai');
    expect(page.headers['content-security-policy']).toContain(
      "form-action 'self' https://claude.ai",
    );
  });

  it('signs in, lists the tools and logs no secrets', async () => {
    const s = setup();
    const { back, res } = await signIn(s);
    expect(back.status).toBe(303);
    const location = new URL(back.headers.location as string);
    expect(location.origin + location.pathname).toBe(CLAUDE);
    expect(location.searchParams.get('state')).toBe('xyz');
    expect(location.searchParams.get('iss')).toBe(`${BASE}/`);
    expect(res.status).toBe(200);

    const mcp = await request(s.app)
      .post('/mcp')
      .set(MCP_HEADERS)
      .set('Authorization', `Bearer ${res.body.access_token as string}`)
      .send(rpc('tools/list'));
    expect(mcp.status).toBe(200);
    const names = (mcp.body.result.tools as { name: string }[]).map((t) => t.name);
    expect(names).toEqual([
      'route_check',
      'get_travel_time',
      'get_incidents',
      'get_planned_closures',
      'get_signs',
      'get_data_status',
    ]);

    const logs = s.lines.join('\n');
    for (const secret of [PASSPHRASE, KEY, res.body.access_token, res.body.refresh_token]) {
      expect(logs).not.toContain(secret);
    }
    expect(logs).toContain('"event":"login"');
  });

  it('shows the form again on a wrong passphrase and counts the failure', async () => {
    const s = setup();
    const started = await start(s);
    const res = await login(s, started.request, 'wrong passphrase!!');
    expect(res.status).toBe(401);
    expect(res.text).toContain('That passphrase isn&#39;t right.');
    expect(res.text).toContain(started.request);
    expect(s.lines.join('\n')).not.toContain('wrong passphrase!!');
  });

  it('rate limits an IP after repeated wrong passphrases, even with the right one', async () => {
    const s = setup();
    const started = await start(s);
    for (let i = 0; i < 3; i++) await login(s, started.request, `nope ${i} nope nope`);
    const res = await login(s, started.request, PASSPHRASE);
    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBeDefined();
  });

  it('returns a long state unchanged, also after a wrong passphrase', async () => {
    const s = setup();
    const state = 'a"b+/='.repeat(700);
    const started = await start(s, { state });
    const again = await login(s, started.request, 'wrong passphrase!!');
    expect(again.status).toBe(401);
    const back = await login(s, hidden(again.text, 'request'), PASSPHRASE);
    expect(back.status).toBe(303);
    expect(new URL(back.headers.location as string).searchParams.get('state')).toBe(state);
  });

  it('refuses a state too long to seal, rather than cutting it', async () => {
    const s = setup();
    const client = (await register(s.app)).body.client_id as string;
    const state = 'x'.repeat(13_000);
    const res = await request(s.app)
      .get('/authorize')
      .query(authorizeQuery(client, pkce().challenge, { state }));
    expect(res.status).toBe(302);
    const location = new URL(res.headers.location as string);
    expect(location.searchParams.get('error')).toBe('invalid_request');
    expect(location.searchParams.get('iss')).toBe(`${BASE}/`);
    expect(location.searchParams.get('state')).toBe(state);
  });

  it('refuses a forged or expired sign-in form', async () => {
    const s = setup();
    expect((await login(s, 'forged', PASSPHRASE)).status).toBe(400);
    const started = await start(s);
    s.clock.now += 16 * 60_000;
    expect((await login(s, started.request, PASSPHRASE)).status).toBe(400);
  });

  it('signs everyone out when the passphrase changes', async () => {
    const s = setup();
    const { res } = await signIn(s);
    const other = setup({ SIGN_IN_PASSPHRASE: 'a different passphrase' }, s.clock);
    const mcp = await request(other.app)
      .post('/mcp')
      .set(MCP_HEADERS)
      .set('Authorization', `Bearer ${res.body.access_token as string}`)
      .send(rpc('tools/list'));
    expect(mcp.status).toBe(401);
    expect(mcp.headers['www-authenticate']).toContain('invalid_token');
  });

  it('refreshes tokens, and a refresh re-checks the passphrase', async () => {
    const s = setup();
    const { client, res } = await signIn(s);
    const refresh = (app: App) =>
      request(app).post('/token').type('form').send({
        grant_type: 'refresh_token',
        client_id: client,
        refresh_token: res.body.refresh_token,
        resource: RESOURCE,
      });
    expect((await refresh(s.app)).status).toBe(200);
    const other = setup({ SIGN_IN_PASSPHRASE: 'a different passphrase' }, s.clock);
    const refused = await refresh(other.app);
    expect(refused.status).toBe(400);
    expect(refused.body.error).toBe('invalid_grant');
  });

  it('challenges /mcp without a token', async () => {
    const s = setup();
    const res = await request(s.app).post('/mcp').set(MCP_HEADERS).send(rpc('tools/list'));
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toContain('resource_metadata=');
  });
});

describe('Other OAuth clients (ChatGPT, Muse)', () => {
  it('advertises RFC 9207 iss, so ChatGPT uses its stable callback', async () => {
    const s = setup();
    const res = await request(s.app).get('/.well-known/oauth-authorization-server');
    expect(res.status).toBe(200);
    expect(res.body.authorization_response_iss_parameter_supported).toBe(true);
    expect(res.body.registration_endpoint).toBe(`${BASE}/register`);
  });

  it("registers ChatGPT's callback out of the box, and lookalikes never", async () => {
    const s = setup();
    expect((await register(s.app, [CHATGPT])).status).toBe(201);
    expect((await register(s.app, ['https://chatgpt.com/connector/oauth/abc_123-X'])).status).toBe(
      201,
    );
    for (const uri of [
      'https://chatgpt.com/connector/oauth/abc/../evil',
      'https://chatgpt.com/connector/oauth/',
      'https://chatgpt.com.evil.example/connector_platform_oauth_redirect',
      'http://chatgpt.com/connector_platform_oauth_redirect',
      MUSE,
    ]) {
      expect((await register(s.app, [uri])).status, uri).toBe(400);
    }
    expect(s.lines.some((l) => l.includes('oauth register rejected') && l.includes(MUSE))).toBe(
      true,
    );
  });

  it('registers a client that compresses its request', async () => {
    const s = setup();
    const send = (encoding: string, body: Buffer) =>
      request(s.app)
        .post('/register')
        .set({ 'Content-Type': 'application/json', 'Content-Encoding': encoding })
        .serialize((b: unknown) => b as string)
        .send(body);
    const body = gzipSync(JSON.stringify({ redirect_uris: [CLAUDE], client_name: 'Claude' }));
    expect((await send('gzip', body)).status).toBe(201);
    expect((await send('nonsense', body)).status).toBe(415);
  });

  it('registers an extra callback once it is in OAUTH_REDIRECT_URIS, exactly', async () => {
    const s = setup({ OAUTH_REDIRECT_URIS: MUSE });
    expect((await register(s.app, [MUSE])).status).toBe(201);
    expect((await register(s.app, [`${MUSE}2`])).status).toBe(400);
  });

  it('takes the client_id from a Basic header (client_secret_basic clients)', async () => {
    const s = setup();
    const started = await start(s);
    const back = await login(s, started.request, PASSPHRASE);
    const code = new URL(back.headers.location as string).searchParams.get('code');
    const res = await request(s.app)
      .post('/token')
      .type('form')
      .set('Authorization', `Basic ${Buffer.from(`${started.client}:unused`).toString('base64')}`)
      .send({ grant_type: 'authorization_code', code, code_verifier: started.verifier });
    expect(res.status).toBe(200);
  });
});

describe('health', () => {
  it('answers /healthz without auth', async () => {
    const s = setup();
    const res = await request(s.app).get('/healthz');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
  });

  it('fails /healthz/data once the data is over 20 minutes old', async () => {
    const s = setup();
    expect((await request(s.app).get('/healthz/data')).status).toBe(200);
    s.clock.now += 30 * 60_000;
    const res = await request(s.app).get('/healthz/data');
    expect(res.status).toBe(503);
    expect(res.body.status).toBe('stale');
    // Liveness is unaffected, so App Service doesn't recycle the instance.
    expect((await request(s.app).get('/healthz')).status).toBe(200);
  });

  it('fails /healthz/data without a National Highways key', async () => {
    const lines: string[] = [];
    const app = createApp(
      loadConfig({ PUBLIC_URL: BASE, OAUTH_TOKEN_KEY: KEY, SIGN_IN_PASSPHRASE: PASSPHRASE }),
      {
        logger: createLogger({ level: 'debug', sink: (line) => lines.push(line) }),
        fetch: fakePostcodes().fetch,
      },
    );
    const res = await request(app).get('/healthz/data');
    expect(res.status).toBe(503);
    expect(res.body.status).toBe('not_configured');
  });
});
