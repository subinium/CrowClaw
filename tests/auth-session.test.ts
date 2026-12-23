import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  SessionRevocationList,
  constantTimeEqual,
  createSessionClaims,
  deriveSessionKey,
  parseSessionTtl,
  refreshSessionClaims,
  shouldRefreshSession,
  signSessionToken,
  verifySessionToken,
} from '../packages/shared/src/index.js';
import { timingSafeEqual } from '../packages/runtime-node/src/route-handlers.js';
import { createNodeRuntime } from '../packages/runtime-node/src/index.js';
import { AuthService, analyzeRequestNetwork } from '../packages/runtime-node/src/auth/index.js';
import { applySetCookies, cookieHeader } from './stubs/mock-idp.js';

const ENV_KEYS = ['CROWCLAW_DASHBOARD_TOKEN', 'CROWCLAW_SESSION_SECRET', 'CROWCLAW_SESSION_TTL', 'CROWCLAW_TRUSTED_PROXIES'];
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
});

describe('constant-time comparison', () => {
  it('handles same-JS-length strings with different UTF-8 byte lengths without throwing', () => {
    // 'aé' and 'ab' are both 2 UTF-16 units but 3 vs 2 bytes: the old
    // Buffer-based helper threw RangeError from crypto.timingSafeEqual.
    expect(() => timingSafeEqual('aé', 'ab')).not.toThrow();
    expect(timingSafeEqual('aé', 'ab')).toBe(false);
    expect(timingSafeEqual('토큰', '토큰')).toBe(true);
    expect(timingSafeEqual('토큰', '토큼')).toBe(false);
    expect(constantTimeEqual('', '')).toBe(true);
    expect(constantTimeEqual('abc', 'abcd')).toBe(false);
    expect(constantTimeEqual(new Uint8Array([1, 2]), new Uint8Array([1, 2]))).toBe(true);
  });
});

describe('session token v2 (shared helpers)', () => {
  it('signs, verifies and rejects tampering', async () => {
    const key = (await deriveSessionKey({ dashboardToken: 'tok' }))!;
    const claims = createSessionClaims({ sub: 'u1', prov: 'oidc', roles: ['operator'], email: 'u1@example.com', ttlSeconds: 3600 });
    const token = await signSessionToken(claims, key);
    expect(token.startsWith('v2.')).toBe(true);
    const ok = await verifySessionToken(token, key);
    expect(ok).toMatchObject({ ok: true, claims: { sub: 'u1', roles: ['operator'], email: 'u1@example.com' } });

    const [, payload, sig] = token.split('.');
    const forgedPayload = Buffer.from(JSON.stringify({ ...claims, roles: ['owner'] })).toString('base64url');
    expect(await verifySessionToken(`v2.${forgedPayload}.${sig}`, key)).toEqual({ ok: false, reason: 'signature' });
    expect(await verifySessionToken(`v2.${payload}.${sig!.slice(0, -2)}AA`, key)).toMatchObject({ ok: false });
    expect(await verifySessionToken('garbage', key)).toEqual({ ok: false, reason: 'malformed' });

    const otherKey = (await deriveSessionKey({ dashboardToken: 'rotated' }))!;
    expect(await verifySessionToken(token, otherKey)).toEqual({ ok: false, reason: 'signature' });
  });

  it('expires at exp', async () => {
    const key = (await deriveSessionKey({ sessionSecret: 's' }))!;
    const claims = createSessionClaims({ sub: 'u', prov: 'oidc', roles: ['viewer'], ttlSeconds: 120, nowSeconds: 1_000 });
    const token = await signSessionToken(claims, key);
    expect((await verifySessionToken(token, key, { nowSeconds: 1_119 })).ok).toBe(true);
    expect(await verifySessionToken(token, key, { nowSeconds: 1_120 })).toEqual({ ok: false, reason: 'expired' });
  });

  it('refreshes past half-life, keeps the sid, and respects the absolute cap', () => {
    const claims = createSessionClaims({ sub: 'u', prov: 'oidc', roles: ['owner'], ttlSeconds: 1_000, nowSeconds: 0 });
    expect(shouldRefreshSession(claims, 499)).toBe(false);
    expect(shouldRefreshSession(claims, 500)).toBe(true);
    const next = refreshSessionClaims(claims, 600, 1_000)!;
    expect(next.sid).toBe(claims.sid);
    expect(next.exp).toBe(1_600);
    expect(next.at).toBe(0);
    // 30 days after sign-in nothing extends further.
    const late = { ...claims, iat: 30 * 86_400 - 400, exp: 30 * 86_400 + 600 };
    expect(refreshSessionClaims(late, 30 * 86_400, 1_000)).toBeNull();
  });

  it('parses CROWCLAW_SESSION_TTL', () => {
    expect(parseSessionTtl(undefined)).toBe(7 * 86_400);
    expect(parseSessionTtl('3600')).toBe(3600);
    expect(parseSessionTtl('12h')).toBe(43_200);
    expect(parseSessionTtl('2d')).toBe(172_800);
    expect(parseSessionTtl('5')).toBe(7 * 86_400);
    expect(parseSessionTtl('soon')).toBe(7 * 86_400);
  });

  it('revocation list forgets entries after their expiry', () => {
    const list = new SessionRevocationList();
    list.revoke('sid-1', 100);
    expect(list.isRevoked('sid-1', 99)).toBe(true);
    expect(list.isRevoked('sid-1', 100)).toBe(false);
    expect(list.size).toBe(0);
  });
});

function localRequest(path: string, init: RequestInit & { headers?: Record<string, string> } = {}): Request {
  return new Request(`http://localhost${path}`, { ...init, headers: { 'content-type': 'application/json', ...(init.headers ?? {}) } });
}

async function login(runtime: ReturnType<typeof createNodeRuntime>, token: string, headers: Record<string, string> = {}): Promise<Response> {
  return runtime.fetch(localRequest('/api/auth/verify', { method: 'POST', body: JSON.stringify({ token }), headers }));
}

describe('session cookie v2 through the runtime', () => {
  it('logout revokes the session server-side and clears cookies', async () => {
    process.env.CROWCLAW_DASHBOARD_TOKEN = 'session-token-1';
    const runtime = createNodeRuntime({ hostname: '127.0.0.1', configStorePath: null, auditLogPath: null });
    const jar = applySetCookies(new Map(), await login(runtime, 'session-token-1'));
    const stolen = cookieHeader(jar);
    expect((await runtime.fetch(localRequest('/api/system/status', { headers: { cookie: stolen } }))).status).toBe(200);

    const logout = await runtime.fetch(localRequest('/api/auth/logout', {
      method: 'POST',
      headers: { cookie: stolen, origin: 'http://localhost' },
    }));
    expect(logout.status).toBe(200);
    const cleared = logout.headers.getSetCookie();
    expect(cleared.at(-1)).toMatch(/^crowclaw_session=; Path=\/; Max-Age=0/);

    // A copy of the cookie kept elsewhere no longer works.
    expect((await runtime.fetch(localRequest('/api/system/status', { headers: { cookie: stolen } }))).status).toBe(401);
    const check = await (await runtime.fetch(localRequest('/api/auth/check', { headers: { cookie: stolen } }))).json() as { authenticated: boolean };
    expect(check.authenticated).toBe(false);
  });

  it('logout clears both v2 names and the legacy cookie when present', async () => {
    process.env.CROWCLAW_DASHBOARD_TOKEN = 'session-token-2';
    const runtime = createNodeRuntime({ hostname: '127.0.0.1', configStorePath: null, auditLogPath: null });
    const res = await runtime.fetch(localRequest('/api/auth/logout', {
      method: 'POST',
      headers: { cookie: 'crowclaw_auth=x; __Host-crowclaw_session=y; crowclaw_session=z', origin: 'http://localhost' },
    }));
    const names = res.headers.getSetCookie().map((c) => c.split('=')[0]);
    expect(names).toEqual(['crowclaw_auth', '__Host-crowclaw_session', 'crowclaw_session']);
    expect(res.headers.getSetCookie()[1]).toContain('Secure');
  });

  it('rejects a cross-site logout (CSRF)', async () => {
    process.env.CROWCLAW_DASHBOARD_TOKEN = 'session-token-3';
    const runtime = createNodeRuntime({ hostname: '127.0.0.1', configStorePath: null, auditLogPath: null });
    const jar = applySetCookies(new Map(), await login(runtime, 'session-token-3'));
    const res = await runtime.fetch(localRequest('/api/auth/logout', {
      method: 'POST',
      headers: { cookie: cookieHeader(jar), origin: 'https://evil.example' },
    }));
    expect(res.status).toBe(403);
    expect((await runtime.fetch(localRequest('/api/system/status', { headers: { cookie: cookieHeader(jar) } }))).status).toBe(200);
  });

  it('accepts the legacy crowclaw_auth cookie and upgrades it on /api/auth/check', async () => {
    process.env.CROWCLAW_DASHBOARD_TOKEN = 'legacy-token';
    const runtime = createNodeRuntime({ hostname: '127.0.0.1', configStorePath: null, auditLogPath: null });
    const { createHmac } = await import('node:crypto');
    const legacy = createHmac('sha256', 'legacy-token').update('crowclaw:cookie').digest('hex');
    const cookie = `crowclaw_auth=${legacy}`;

    expect((await runtime.fetch(localRequest('/api/system/status', { headers: { cookie } }))).status).toBe(200);

    const check = await runtime.fetch(localRequest('/api/auth/check', { headers: { cookie } }));
    const body = await check.json() as { authenticated: boolean; identity: { provider: string; roles: string[] }; expiresAt: string };
    expect(body).toMatchObject({ authenticated: true, identity: { provider: 'token', roles: ['owner'] } });
    expect(body.expiresAt).toBeTruthy();
    const setCookies = check.headers.getSetCookie();
    expect(setCookies[0]).toMatch(/^crowclaw_auth=; Path=\/; Max-Age=0/);
    expect(setCookies.at(-1)).toMatch(/^crowclaw_session=v2\./);

    // A wrong legacy value is still rejected.
    expect((await runtime.fetch(localRequest('/api/system/status', { headers: { cookie: 'crowclaw_auth=deadbeef' } }))).status).toBe(401);
  });

  it('/api/auth/check returns the full shape', async () => {
    process.env.CROWCLAW_DASHBOARD_TOKEN = 'shape-token';
    const runtime = createNodeRuntime({ hostname: '127.0.0.1', configStorePath: null, auditLogPath: null });
    const anon = await (await runtime.fetch(localRequest('/api/auth/check'))).json() as Record<string, unknown>;
    expect(anon).toEqual({ authenticated: false, methods: { token: true, oidc: false, tailscale: false, cfAccess: false } });
    const bearer = await (await runtime.fetch(localRequest('/api/auth/check', { headers: { authorization: 'Bearer shape-token' } }))).json() as Record<string, unknown>;
    expect(bearer).toMatchObject({ authenticated: true, identity: { provider: 'token', roles: ['owner'] } });
    expect((await runtime.fetch(localRequest('/api/auth/me'))).status).toBe(401);
  });

  it('marks the cookie Secure (__Host-) only for https requests, never because of the bind host', async () => {
    process.env.CROWCLAW_DASHBOARD_TOKEN = 'secure-token';
    // Direct tailnet bind over plain http: Secure would make browsers drop the cookie.
    const tailnet = createNodeRuntime({ hostname: '100.64.0.1', configStorePath: null, auditLogPath: null });
    const plain = await tailnet.fetch(new Request('http://100.64.0.1:3117/api/auth/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-crowclaw-remote-addr': '100.64.0.7', host: '100.64.0.1:3117' },
      body: JSON.stringify({ token: 'secure-token' }),
    }));
    const plainCookie = plain.headers.getSetCookie().at(-1)!;
    expect(plainCookie).toMatch(/^crowclaw_session=/);
    expect(plainCookie).not.toContain('Secure');

    // An untrusted peer cannot claim https via X-Forwarded-Proto.
    const spoofed = await tailnet.fetch(new Request('http://100.64.0.1:3117/api/auth/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-crowclaw-remote-addr': '100.64.0.7', 'x-forwarded-proto': 'https' },
      body: JSON.stringify({ token: 'secure-token' }),
    }));
    expect(spoofed.headers.getSetCookie().at(-1)).not.toContain('Secure');

    // A loopback reverse proxy (tailscale serve, local Caddy) terminating TLS.
    const local = createNodeRuntime({ hostname: '127.0.0.1', configStorePath: null, auditLogPath: null });
    const proxied = await login(local, 'secure-token', { 'x-crowclaw-remote-addr': '127.0.0.1', 'x-forwarded-proto': 'https' });
    const proxiedCookie = proxied.headers.getSetCookie().at(-1)!;
    expect(proxiedCookie).toMatch(/^__Host-crowclaw_session=v2\./);
    expect(proxiedCookie).toContain('Secure');

    // An explicitly trusted proxy on another host.
    process.env.CROWCLAW_TRUSTED_PROXIES = '10.0.0.0/8';
    const lan = createNodeRuntime({ hostname: '0.0.0.0', trustProxy: true, configStorePath: null, auditLogPath: null });
    const viaProxy = await lan.fetch(new Request('http://claw.example.com/api/auth/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-crowclaw-remote-addr': '10.1.2.3', 'x-forwarded-proto': 'https' },
      body: JSON.stringify({ token: 'secure-token' }),
    }));
    expect(viaProxy.headers.getSetCookie().at(-1)).toMatch(/^__Host-crowclaw_session=.*Secure/);
  });
});

describe('AuthService session semantics', () => {
  function service(state: { token?: string; secret?: string; now: number }): AuthService {
    return new AuthService({
      getDashboardToken: () => state.token,
      getSessionSecret: () => state.secret,
      env: () => ({ CROWCLAW_SESSION_TTL: '1000' }),
      now: () => state.now,
    });
  }

  function req(cookie: string): { request: Request; url: URL } {
    const url = new URL('http://localhost/api/sessions');
    return { request: new Request(url, { headers: { cookie } }), url };
  }

  it('rotating the dashboard token invalidates sessions derived from it', async () => {
    const state: { token?: string; secret?: string; now: number } = { token: 'token-a', now: Date.now() };
    const auth = service(state);
    const issued = (await auth.sessions.issue({ subject: 't', provider: 'token', roles: ['owner'] }))!;
    expect(await auth.sessions.verify(issued.token)).not.toBeNull();
    state.token = 'token-b';
    expect(await auth.sessions.verify(issued.token)).toBeNull();
  });

  it('with CROWCLAW_SESSION_SECRET, token rotation still kills token sessions but not SSO sessions', async () => {
    const state: { token?: string; secret?: string; now: number } = { token: 'token-a', secret: 'stable-secret', now: Date.now() };
    const auth = service(state);
    const tokenSession = (await auth.sessions.issue({ subject: 't', provider: 'token', roles: ['owner'] }))!;
    const ssoSession = (await auth.sessions.issue({ subject: 'u', provider: 'oidc', roles: ['operator'], email: 'u@example.com' }))!;
    state.token = 'token-b';
    expect(await auth.sessions.verify(tokenSession.token)).toBeNull();
    expect(await auth.sessions.verify(ssoSession.token)).not.toBeNull();
    state.secret = 'new-secret';
    expect(await auth.sessions.verify(ssoSession.token)).toBeNull();
  });

  it('attaches a sliding refresh cookie past half-life and keeps revocation working', async () => {
    const state = { token: 'token-a', now: 1_000_000_000_000 };
    const auth = service(state);
    const issued = (await auth.sessions.issue({ subject: 'u', provider: 'oidc', roles: ['operator'] }))!;

    // Before half-life: no refresh.
    state.now += 400_000;
    let { request, url } = req(`crowclaw_session=${issued.token}`);
    let net = analyzeRequestNetwork(request, url, { bindHostname: '127.0.0.1' });
    expect((await auth.resolve(request, net)).identity).not.toBeNull();
    expect(auth.decorateResponse(request, Response.json({})).headers.getSetCookie()).toEqual([]);

    // Past half-life: a re-signed cookie rides on the next response.
    state.now += 200_000;
    ({ request, url } = req(`crowclaw_session=${issued.token}`));
    net = analyzeRequestNetwork(request, url, { bindHostname: '127.0.0.1' });
    const resolved = await auth.resolve(request, net);
    expect(resolved.session!.exp).toBe(Math.floor(state.now / 1000) + 1000);
    const refreshed = auth.decorateResponse(request, Response.json({})).headers.getSetCookie();
    expect(refreshed).toHaveLength(1);
    expect(refreshed[0]).toMatch(/^crowclaw_session=v2\..*Max-Age=1000/);

    // Revoking the original sid also kills the refreshed token.
    const newToken = refreshed[0]!.split(';')[0]!.split('=')[1]!;
    auth.sessions.revoke(resolved.session!);
    expect(await auth.sessions.verify(newToken)).toBeNull();
    expect(await auth.sessions.verify(issued.token)).toBeNull();
  });

  it('never issues sessions without a key', async () => {
    const auth = service({ now: Date.now() });
    expect(await auth.sessions.issue({ subject: 'u', provider: 'oidc', roles: ['owner'] })).toBeNull();
  });
});
