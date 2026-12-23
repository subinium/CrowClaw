import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { evaluateCsrf } from '../packages/shared/src/index.js';
import { createNodeRuntime, markNodeUpgrade, takeNodeUpgradeDecision } from '../packages/runtime-node/src/index.js';
import { analyzeRequestNetwork, narrowCallerScope, isOwnerOnlyRoute } from '../packages/runtime-node/src/auth/index.js';

const ENV_KEYS = ['CROWCLAW_DASHBOARD_TOKEN', 'CROWCLAW_ALLOWED_ORIGINS', 'CROWCLAW_SESSION_SECRET'];
const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
});
afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type Runtime = ReturnType<typeof createNodeRuntime>;

function makeRuntime(hostname = '127.0.0.1'): Runtime {
  return createNodeRuntime({ hostname, configStorePath: null, auditLogPath: null });
}

function call(runtime: Runtime, path: string, init: { method?: string; headers?: Record<string, string>; body?: unknown } = {}): Promise<Response> {
  return runtime.fetch(new Request(`http://localhost:3117${path}`, {
    method: init.method ?? 'GET',
    headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  }));
}

async function sessionCookie(runtime: Runtime, roles: Array<'owner' | 'operator' | 'viewer'>, provider: 'oidc' | 'token' = 'oidc'): Promise<string> {
  const issued = await runtime.auth.sessions.issue({ subject: `${roles[0]}-user`, provider, roles, email: `${roles[0]}@example.com` });
  return `crowclaw_session=${issued!.token}`;
}

describe('CSRF evaluation matrix (shared)', () => {
  const hosts = ['localhost:3117'];
  const cases: Array<[string, Record<string, string>, boolean, boolean]> = [
    ['matching Origin', { origin: 'http://localhost:3117' }, true, true],
    ['foreign Origin', { origin: 'https://evil.example' }, true, false],
    ['Origin: null', { origin: 'null' }, true, false],
    ['Sec-Fetch-Site same-origin', { 'sec-fetch-site': 'same-origin' }, true, true],
    ['Sec-Fetch-Site none', { 'sec-fetch-site': 'none' }, true, true],
    ['Sec-Fetch-Site cross-site', { 'sec-fetch-site': 'cross-site' }, true, false],
    ['Sec-Fetch-Site same-site', { 'sec-fetch-site': 'same-site' }, true, false],
    ['no headers, strict', {}, true, false],
    ['no headers, lenient', {}, false, true],
    ['foreign Origin, lenient', { origin: 'https://evil.example' }, false, false],
  ];
  it.each(cases)('%s', (_label, headers, strict, expected) => {
    expect(evaluateCsrf(new Headers(headers), { expectedHosts: hosts, strict }).ok).toBe(expected);
  });

  it('honors allowed origins and ignores default ports', () => {
    expect(evaluateCsrf(new Headers({ origin: 'https://app.example.com' }), { expectedHosts: [], allowedOrigins: ['https://app.example.com'], strict: true }).ok).toBe(true);
    expect(evaluateCsrf(new Headers({ origin: 'https://claw.example.com' }), { expectedHosts: ['claw.example.com:443'], strict: true }).ok).toBe(true);
  });
});

describe('CSRF enforcement on the runtime', () => {
  it('cookie-authenticated unsafe requests need a same-origin proof', async () => {
    process.env.CROWCLAW_DASHBOARD_TOKEN = 'csrf-token';
    const runtime = makeRuntime();
    const cookie = await sessionCookie(runtime, ['owner']);
    const post = (headers: Record<string, string>) => call(runtime, '/api/sessions', { method: 'POST', headers: { cookie, ...headers }, body: {} });

    const evil = await post({ origin: 'https://evil.example' });
    expect(evil.status).toBe(403);
    expect(await evil.json()).toMatchObject({ code: 'CSRF_REJECTED', reason: 'origin_mismatch' });
    expect((await post({})).status).toBe(403);
    expect((await post({ 'sec-fetch-site': 'cross-site' })).status).toBe(403);

    expect((await post({ origin: 'http://localhost:3117' })).status).not.toBe(403);
    expect((await post({ 'sec-fetch-site': 'same-origin' })).status).not.toBe(403);
    // GET is never CSRF-checked.
    expect((await call(runtime, '/api/sessions', { headers: { cookie, origin: 'https://evil.example' } })).status).toBe(200);
  });

  it('Bearer requests are exempt', async () => {
    process.env.CROWCLAW_DASHBOARD_TOKEN = 'csrf-token';
    const runtime = makeRuntime();
    const res = await call(runtime, '/api/sessions', {
      method: 'POST',
      headers: { authorization: 'Bearer csrf-token', origin: 'https://evil.example' },
      body: {},
    });
    expect(res.status).not.toBe(403);
  });

  it('CROWCLAW_ALLOWED_ORIGINS admits an extra origin', async () => {
    process.env.CROWCLAW_DASHBOARD_TOKEN = 'csrf-token';
    process.env.CROWCLAW_ALLOWED_ORIGINS = 'https://ops.example.com';
    const runtime = makeRuntime();
    const cookie = await sessionCookie(runtime, ['owner']);
    const res = await call(runtime, '/api/sessions', { method: 'POST', headers: { cookie, origin: 'https://ops.example.com' }, body: {} });
    expect(res.status).not.toBe(403);
  });

  it('protects the tokenless local operator from cross-site pages but not from local CLI calls', async () => {
    const runtime = makeRuntime();
    const evil = await call(runtime, '/api/sessions', { method: 'POST', headers: { origin: 'https://evil.example' }, body: {} });
    expect(evil.status).toBe(403);
    const cli = await call(runtime, '/api/sessions', { method: 'POST', body: {} });
    expect(cli.status).not.toBe(403);
  });

  it('webhook routes are not subject to CSRF', async () => {
    const runtime = makeRuntime();
    // Signature-authenticated routes answer with their own verdict (here the
    // deny-by-default "no secret configured"), never with a CSRF rejection.
    for (const path of ['/webhooks/generic', '/api/gateway/webhook']) {
      const res = await call(runtime, path, { method: 'POST', headers: { origin: 'https://evil.example' }, body: { text: 'hi' } });
      const body = await res.json() as { code?: string };
      expect(body.code).not.toBe('CSRF_REJECTED');
    }
  });
});

describe('localhost bypass requires a genuinely local caller', () => {
  const bypassPath = '/api/sessions';

  it('allows the read-only bypass for in-process and loopback socket callers', async () => {
    process.env.CROWCLAW_DASHBOARD_TOKEN = 'bypass-token';
    const runtime = makeRuntime();
    expect((await call(runtime, bypassPath)).status).toBe(200);
    expect((await call(runtime, bypassPath, { headers: { 'x-crowclaw-remote-addr': '127.0.0.1', host: 'localhost:3117' } })).status).toBe(200);
    expect((await call(runtime, bypassPath, { headers: { 'x-crowclaw-remote-addr': '::ffff:127.0.0.1', host: '127.0.0.1:3117' } })).status).toBe(200);
  });

  it.each([
    ['X-Forwarded-For (reverse proxy)', { 'x-crowclaw-remote-addr': '127.0.0.1', 'x-forwarded-for': '203.0.113.9' }],
    ['Forwarded', { 'x-crowclaw-remote-addr': '127.0.0.1', forwarded: 'for=203.0.113.9' }],
    ['X-Real-IP', { 'x-crowclaw-remote-addr': '127.0.0.1', 'x-real-ip': '203.0.113.9' }],
    ['tailscale serve identity', { 'x-crowclaw-remote-addr': '127.0.0.1', 'tailscale-user-login': 'alice@example.com' }],
    ['tailscale funnel', { 'x-crowclaw-remote-addr': '127.0.0.1', 'tailscale-funnel-request': '?1' }],
    ['Cloudflare tunnel', { 'x-crowclaw-remote-addr': '127.0.0.1', 'cf-connecting-ip': '203.0.113.9' }],
    ['Cloudflare Access', { 'x-crowclaw-remote-addr': '127.0.0.1', 'cf-access-jwt-assertion': 'x.y.z' }],
    ['non-loopback peer', { 'x-crowclaw-remote-addr': '192.168.1.50' }],
    ['DNS-rebinding Host', { 'x-crowclaw-remote-addr': '127.0.0.1', host: 'rebind.evil.example:3117' }],
  ])('denies the bypass when %s', async (_label, headers) => {
    process.env.CROWCLAW_DASHBOARD_TOKEN = 'bypass-token';
    const runtime = makeRuntime();
    expect((await call(runtime, bypassPath, { headers })).status).toBe(401);
  });

  it('no-token mode: proxied or remote callers get nothing, including dangerous GETs', async () => {
    const runtime = makeRuntime();
    expect((await call(runtime, '/api/terminal/processes')).status).toBe(200);
    const proxied = { 'x-crowclaw-remote-addr': '127.0.0.1', 'x-forwarded-for': '203.0.113.9' };
    expect((await call(runtime, '/api/terminal/processes', { headers: proxied })).status).toBe(401);
    expect((await call(runtime, bypassPath, { headers: proxied })).status).toBe(401);
    expect((await call(runtime, '/api/system/status', { headers: { 'x-crowclaw-remote-addr': '10.0.0.4' } })).status).toBe(401);
    const check = await (await call(runtime, '/api/auth/check', { headers: proxied })).json() as { authenticated: boolean };
    expect(check.authenticated).toBe(false);
    const verify = await call(runtime, '/api/auth/verify', { method: 'POST', headers: proxied, body: { token: '' } });
    expect(verify.status).toBe(500);
  });

  it('no-token mode keeps today\'s in-process behavior', async () => {
    const runtime = makeRuntime();
    const check = await (await call(runtime, '/api/auth/check')).json() as { authenticated: boolean; identity: { provider: string } };
    expect(check).toMatchObject({ authenticated: true, identity: { provider: 'local' } });
    // Execution routes stay locked for the tokenless local operator.
    expect((await call(runtime, '/api/terminal/exec', { method: 'POST', body: { command: 'whoami' } })).status).toBe(401);
  });

  it('analyzeRequestNetwork treats in-process requests as local and proxies as remote', () => {
    const url = new URL('http://localhost/api/x');
    expect(analyzeRequestNetwork(new Request(url), url, { bindHostname: '127.0.0.1' }).local).toBe(true);
    expect(analyzeRequestNetwork(new Request(url), url, { bindHostname: '0.0.0.0' }).local).toBe(false);
    const proxied = new Request(url, { headers: { 'x-forwarded-host': 'claw.example.com' } });
    expect(analyzeRequestNetwork(proxied, url, { bindHostname: '127.0.0.1' }).local).toBe(false);
  });
});

describe('role model', () => {
  it('viewer: GET/HEAD only on /api/*, no dangerous routes', async () => {
    process.env.CROWCLAW_DASHBOARD_TOKEN = 'role-token';
    const runtime = makeRuntime();
    const cookie = await sessionCookie(runtime, ['viewer']);
    const same = { cookie, origin: 'http://localhost:3117' };
    expect((await call(runtime, '/api/sessions', { headers: same })).status).toBe(200);
    expect((await call(runtime, '/api/system/status', { headers: same })).status).toBe(200);
    const post = await call(runtime, '/api/sessions', { method: 'POST', headers: same, body: {} });
    expect(post.status).toBe(403);
    expect(await post.json()).toMatchObject({ error: 'Forbidden: viewer role is read-only' });
    expect((await call(runtime, '/api/terminal/processes', { headers: same })).status).toBe(403);
    // Sign-out stays available to every role.
    expect((await call(runtime, '/api/auth/logout', { method: 'POST', headers: same })).status).toBe(200);
  });

  it('operator: can use the agent, cannot reconfigure security-sensitive surfaces', async () => {
    process.env.CROWCLAW_DASHBOARD_TOKEN = 'role-token';
    const runtime = makeRuntime();
    const cookie = await sessionCookie(runtime, ['operator']);
    const same = { cookie, origin: 'http://localhost:3117' };
    expect((await call(runtime, '/api/sessions', { method: 'POST', headers: same, body: {} })).status).not.toBe(403);
    const policy = await call(runtime, '/api/security/policy', { method: 'POST', headers: same, body: { scanCommands: false } });
    expect(policy.status).toBe(403);
    expect(await policy.json()).toMatchObject({ error: 'Forbidden: owner role required' });
    expect((await call(runtime, '/api/gateway/telegram/config', { method: 'POST', headers: same, body: { token: 'x' } })).status).toBe(403);
  });

  it('owner session can reconfigure', async () => {
    process.env.CROWCLAW_DASHBOARD_TOKEN = 'role-token';
    const runtime = makeRuntime();
    const cookie = await sessionCookie(runtime, ['owner']);
    const res = await call(runtime, '/api/security/policy', { method: 'POST', headers: { cookie, origin: 'http://localhost:3117' }, body: { scanCommands: true } });
    expect(res.status).toBe(200);
  });

  it('classifies owner-only mutations', () => {
    expect(isOwnerOnlyRoute('/api/providers/config', 'POST')).toBe(true);
    expect(isOwnerOnlyRoute('/api/providers/config', 'GET')).toBe(false);
    expect(isOwnerOnlyRoute('/api/gateway/slack/secret/rotate', 'POST')).toBe(true);
    expect(isOwnerOnlyRoute('/api/sessions', 'POST')).toBe(false);
  });
});

describe('x-crowclaw-caller-scope can only narrow', () => {
  it('narrowCallerScope never widens', () => {
    expect(narrowCallerScope('pairing', 'owner')).toBe('pairing');
    expect(narrowCallerScope('operator', 'owner')).toBe('operator');
    expect(narrowCallerScope('owner', 'pairing')).toBe('pairing');
    expect(narrowCallerScope('owner', null)).toBe('owner');
  });

  it('an owner token narrowed to pairing cannot rotate owner secrets', async () => {
    process.env.CROWCLAW_DASHBOARD_TOKEN = 'scope-token';
    const runtime = makeRuntime();
    const res = await call(runtime, '/api/gateway/slack/secret/rotate', {
      method: 'POST',
      headers: { authorization: 'Bearer scope-token', 'x-crowclaw-caller-scope': 'pairing' },
      body: {},
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ callerScope: 'pairing', targetScope: 'owner' });
  });

  it('an anonymous caller asserting owner scope is still unauthenticated', async () => {
    process.env.CROWCLAW_DASHBOARD_TOKEN = 'scope-token';
    const runtime = makeRuntime();
    const res = await call(runtime, '/api/gateway/slack/secret/rotate', {
      method: 'POST',
      headers: { 'x-crowclaw-caller-scope': 'owner' },
      body: {},
    });
    expect(res.status).toBe(401);
  });
});

describe('embedded MCP owner gating follows the resolved identity', () => {
  const toolNames = async (res: Response) => ((await res.json()) as { tools: Array<{ name: string }> }).tools.map((t) => t.name);

  it('owner sessions see owner-only tools; operators and narrowed owners do not', async () => {
    process.env.CROWCLAW_DASHBOARD_TOKEN = 'mcp-token';
    const runtime = makeRuntime();
    const owner = await sessionCookie(runtime, ['owner']);
    const operator = await sessionCookie(runtime, ['operator']);
    expect(await toolNames(await call(runtime, '/api/mcp/server/tools', { headers: { cookie: owner } }))).toContain('crowclaw.chat');
    expect(await toolNames(await call(runtime, '/api/mcp/server/tools', { headers: { cookie: operator } }))).not.toContain('crowclaw.chat');
    expect(await toolNames(await call(runtime, '/api/mcp/server/tools', {
      headers: { authorization: 'Bearer mcp-token', 'x-crowclaw-caller-scope': 'operator' },
    }))).not.toContain('crowclaw.chat');
  });

  it('ignores a client-supplied _meta.token', async () => {
    process.env.CROWCLAW_DASHBOARD_TOKEN = 'mcp-token';
    const runtime = makeRuntime();
    const operator = await sessionCookie(runtime, ['operator']);
    const res = await call(runtime, '/api/mcp/server/request', {
      method: 'POST',
      headers: { cookie: operator, origin: 'http://localhost:3117' },
      body: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'crowclaw.chat', arguments: { sessionId: 's', message: 'hi' } },
        _meta: { token: 'mcp-token' },
      },
    });
    const body = await res.json() as { error?: { message: string }; result?: unknown };
    expect(body.error).toBeTruthy();
    expect(body.result).toBeUndefined();
  });
});

describe('WebSocket auth', () => {
  // Exercises the Node host path: the route handler authorizes the upgrade
  // and records the decision; the host would then finish the handshake.
  async function upgrade(runtime: Runtime, headers: Record<string, string>): Promise<{ status: number; privileged: boolean | undefined }> {
    const request = new Request('http://localhost:3117/ws', { headers: { upgrade: 'websocket', ...headers } });
    markNodeUpgrade(request);
    const res = await runtime.fetch(request);
    return { status: res.status, privileged: takeNodeUpgradeDecision(request)?.privileged };
  }

  it('privileged for owner/operator sessions, not for viewers', async () => {
    process.env.CROWCLAW_DASHBOARD_TOKEN = 'ws-token';
    const runtime = makeRuntime();
    expect((await upgrade(runtime, { cookie: await sessionCookie(runtime, ['operator']) })).privileged).toBe(true);
    vi.restoreAllMocks();
    expect((await upgrade(runtime, { cookie: await sessionCookie(runtime, ['viewer']) })).privileged).toBe(false);
  });

  it('rejects unauthenticated and cross-origin handshakes', async () => {
    process.env.CROWCLAW_DASHBOARD_TOKEN = 'ws-token';
    const runtime = makeRuntime();
    expect((await upgrade(runtime, {})).status).toBe(401);
    vi.restoreAllMocks();
    const cross = await upgrade(runtime, { cookie: await sessionCookie(runtime, ['owner']), origin: 'https://evil.example' });
    expect(cross.status).toBe(403);
    expect(cross.privileged).toBeUndefined();
  });

  it('records the dashboard session on the socket and closes it on sign-out', async () => {
    process.env.CROWCLAW_DASHBOARD_TOKEN = 'ws-token';
    const runtime = makeRuntime();
    const cookie = await sessionCookie(runtime, ['operator']);
    const request = new Request('http://localhost:3117/ws', { headers: { upgrade: 'websocket', cookie } });
    markNodeUpgrade(request);
    await runtime.fetch(request);
    const decision = takeNodeUpgradeDecision(request);
    expect(decision?.authSid).toBeTruthy();

    const closed: Array<[number | undefined, string | undefined]> = [];
    const socket = {
      readyState: 1,
      bufferedAmount: 0,
      send: () => {},
      close: (code?: number, reason?: string) => { closed.push([code, reason]); },
      addEventListener: () => {},
      on: () => {},
    };
    runtime.wsManager.addConnection(socket as never, true, { authSid: decision!.authSid });
    const logout = await call(runtime, '/api/auth/logout', { method: 'POST', headers: { cookie, origin: 'http://localhost:3117' } });
    expect(logout.status).toBe(200);
    expect(closed).toEqual([[1008, 'session ended']]);
  });

  it('no-token: local callers are privileged, proxied callers are refused', async () => {
    const runtime = makeRuntime();
    expect((await upgrade(runtime, { origin: 'http://localhost:3117' })).privileged).toBe(true);
    vi.restoreAllMocks();
    const proxied = await upgrade(runtime, { 'x-crowclaw-remote-addr': '127.0.0.1', 'x-forwarded-for': '203.0.113.9' });
    expect(proxied.status).toBe(401);
    expect(proxied.privileged).toBeUndefined();
  });
});
