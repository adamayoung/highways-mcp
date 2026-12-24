import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Passphrase } from '../../src/auth/passphrase.js';
import { loadConfig } from '../../src/config.js';
import { createApp } from '../../src/http/app.js';
import { StaticNhSource } from '../../src/nh/store.js';
import { TokenSealer } from '../../src/oauth/sealer.js';
import type { ToolModule } from '../../src/tools/index.js';
import { createLogger } from '../../src/util/logger.js';
import { fakePostcodes, NOW } from '../fixtures.js';
import { audits, nhFeeds } from '../tools/harness.js';

const MODERN = '2026-07-28';
const PASSPHRASE = 'correct horse battery staple';
const PLACE = 'Testtown Secret Lane';

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.restoreAllMocks();
});

function setup(options: { env?: NodeJS.ProcessEnv; toolModules?: ToolModule[] } = {}) {
  const lines: string[] = [];
  const config = loadConfig({
    PUBLIC_URL: 'https://mcp.example.com',
    OAUTH_TOKEN_KEY: randomBytes(32).toString('base64'),
    SIGN_IN_PASSPHRASE: PASSPHRASE,
    ...options.env,
  });
  const app = createApp(config, {
    logger: createLogger({ level: 'debug', sink: (line) => lines.push(line) }),
    fetch: fakePostcodes().fetch,
    now: () => NOW,
    nh: new StaticNhSource(nhFeeds()),
    toolModules: options.toolModules,
  });
  const token = new TokenSealer(config.oauth.tokenKey).seal('access', {
    cid: 'client-fingerprint',
    n: 'Claude',
    exp: NOW / 1000 + 3600,
    sub: new Passphrase(PASSPHRASE, config.oauth.tokenKey).fingerprint,
  });
  const post = (body: unknown, headers: Record<string, string> = {}) =>
    request(app)
      .post('/mcp')
      .set({
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${token}`,
        ...headers,
      })
      .send(body as object);
  /** A hand-made 2026-07-28 request, with the headers that must repeat the body. */
  const modern = (
    method: string,
    params: Record<string, unknown> = {},
    headers: Record<string, string> = {},
  ) =>
    post(
      {
        jsonrpc: '2.0',
        id: 1,
        method,
        params: {
          ...params,
          _meta: {
            'io.modelcontextprotocol/protocolVersion': MODERN,
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      },
      {
        'MCP-Protocol-Version': MODERN,
        'Mcp-Method': method,
        ...(typeof params.name === 'string' ? { 'Mcp-Name': params.name } : {}),
        ...headers,
      },
    );
  return { app, lines, token, post, modern };
}

/** The SDK's own client, over real HTTP. */
async function connectOverHttp(s: ReturnType<typeof setup>, mode: 'auto' | 'legacy') {
  const listener = s.app.listen(0, '127.0.0.1');
  await new Promise((resolve) => listener.once('listening', resolve));
  const { port } = listener.address() as AddressInfo;
  const types: (string | null)[] = [];
  const client = new Client({ name: 'test', version: '0.0.0' }, { versionNegotiation: { mode } });
  cleanups.push(async () => {
    await client.close();
    listener.closeAllConnections();
    await new Promise((resolve) => listener.close(resolve));
  });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${s.token}` } },
      fetch: async (url, init) => {
        const res = await fetch(url, init);
        if (init?.method === 'POST' && res.status === 200)
          types.push(res.headers.get('content-type'));
        return res;
      },
    }),
  );
  return { client, types };
}

describe.each([
  { mode: 'auto', era: 'modern' },
  { mode: 'legacy', era: 'legacy' },
] as const)('/mcp for a $era client', ({ mode, era }) => {
  it('lists and calls tools in plain JSON, with one audit line and nothing on the console', async () => {
    const console_ = (['debug', 'log', 'info', 'warn', 'error'] as const).map((level) =>
      vi.spyOn(console, level),
    );
    const s = setup();
    const { client, types } = await connectOverHttp(s, mode);
    expect(client.getProtocolEra()).toBe(era);
    expect(client.getInstructions()).toContain('England');
    expect(client.getServerCapabilities()?.tools).toEqual({ listChanged: false });

    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain('route_check');
    for (const tool of tools) {
      expect(tool.inputSchema.type, tool.name).toBe('object');
      expect(tool.annotations?.readOnlyHint, tool.name).toBe(true);
    }

    const result = await client.callTool({ name: 'get_data_status', arguments: {} });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ nationalHighways: { configured: true } });

    expect(types.length).toBeGreaterThanOrEqual(3);
    for (const type of types) expect(type).toMatch(/^application\/json/);
    expect(audits(s.lines)).toMatchObject([
      {
        tool: 'get_data_status',
        outcome: 'ok',
        client: { id: 'client-fingerprint', name: 'Claude' },
      },
    ]);
    expect(s.lines.join('\n')).not.toContain(s.token);
    for (const spy of console_) expect(spy).not.toHaveBeenCalled();
  });

  it('counts calls against the account limit', async () => {
    const s = setup({ env: { READ_CALLS_PER_MINUTE: '1' } });
    const { client } = await connectOverHttp(s, mode);
    const call = () => client.callTool({ name: 'get_data_status', arguments: {} });
    expect((await call()).isError).not.toBe(true);
    expect((await call()).isError).toBe(true);
    expect(audits(s.lines).map((a) => a.errorClass)).toEqual([undefined, 'rate_limited']);
  });
});

describe('/mcp over the 2026-07-28 protocol', () => {
  it('ends a subscription at once: the tools never change', async () => {
    const s = setup();
    const res = await s.modern('subscriptions/listen', {
      notifications: { toolsListChanged: true },
    });
    expect(res.status).toBe(200);
    expect(res.text).toContain('"result"');
  });

  it('needs a token before anything else', async () => {
    const s = setup();
    const res = await s.modern('tools/list', {}, { Authorization: 'Bearer nope' });
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toContain('resource_metadata=');
  });

  it('refuses headers that disagree with the body, without logging what the client sent', async () => {
    const s = setup();
    const res = await s.modern(
      'tools/call',
      { name: 'get_incidents', arguments: { place: PLACE } },
      { 'Mcp-Name': PLACE },
    );
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe(-32020);
    const logs = s.lines.join('\n');
    expect(logs).toContain('mcp request refused');
    expect(logs).not.toContain(PLACE);
  });

  it('names the versions it speaks when asked for another', async () => {
    const s = setup();
    const res = await s.post(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/list',
        params: {
          _meta: {
            'io.modelcontextprotocol/protocolVersion': '2099-01-01',
            'io.modelcontextprotocol/clientCapabilities': {},
          },
        },
      },
      { 'MCP-Protocol-Version': '2099-01-01', 'Mcp-Method': 'tools/list' },
    );
    expect(res.status).toBe(400);
    expect(res.body.error.data.supported).toEqual([MODERN]);
  });
});

describe('/mcp errors', () => {
  it('answers GET and DELETE with 405', async () => {
    const s = setup();
    for (const res of [await request(s.app).get('/mcp'), await request(s.app).delete('/mcp')]) {
      expect(res.status).toBe(405);
      expect(res.headers.allow).toBe('POST');
    }
  });

  it('answers bodies that are not JSON', async () => {
    const s = setup();
    const send = (type: string, body: string) =>
      request(s.app)
        .post('/mcp')
        .set({
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${s.token}`,
          'Content-Type': type,
        })
        .send(body);
    expect((await send('text/plain', 'hello')).status).toBe(415);
    expect((await send('application/json', '{"a":')).status).toBe(400);
    expect((await send('application/json', '')).status).toBe(400);
    expect((await send('application/json', `"${'x'.repeat(1_100_000)}"`)).status).toBe(413);
  });

  it('answers a Host header that is not one, without logging the query string', async () => {
    const s = setup();
    for (const host of ['a b', 'u:p@x']) {
      const res = await request(s.app)
        .post(`/mcp?q=${encodeURIComponent('SECRETPLACE')}`)
        .set({
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${s.token}`,
          Host: host,
        })
        .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
      expect(res.status, host).toBe(400);
    }
    expect(s.lines.join('\n')).not.toContain('SECRETPLACE');
  });

  it('audits a tool that throws', async () => {
    const broken: ToolModule = {
      name: 'broken',
      register: (server) => {
        server.registerTool('broken', { description: 'Throws' }, () => {
          throw new Error('boom');
        });
      },
    };
    const s = setup({ toolModules: [broken] });
    const { client } = await connectOverHttp(s, 'auto');
    expect((await client.callTool({ name: 'broken' })).isError).toBe(true);
    expect(audits(s.lines)).toMatchObject([{ tool: 'broken', errorClass: 'internal' }]);
  });

  it('never logs the arguments of a malformed message', async () => {
    const s = setup();
    await s.post({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: PLACE });
    await s.post({ id: 1, params: { arguments: { place: PLACE } } });
    expect(s.lines.join('\n')).not.toContain(PLACE);
  });
});
