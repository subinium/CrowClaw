import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createNodeRuntime } from '../packages/runtime-node/src/index.js';
import { AuthService, readOidcSettings, verifyJwt, JwksCache, JwtError } from '../packages/runtime-node/src/auth/index.js';
import { analyzeRequestNetwork } from '../packages/runtime-node/src/auth/network.js';
import { MockIdp, applySetCookies, cookieHeader, generateMockKey, signJwt, type MockKey } from './stubs/mock-idp.js';

const OIDC_ENV_KEYS = [
  'CROWCLAW_DASHBOARD_TOKEN',
  'CROWCLAW_SESSION_SECRET',
  'CROWCLAW_OIDC_ISSUER',
  'CROWCLAW_OIDC_CLIENT_ID',
  'CROWCLAW_OIDC_CLIENT_SECRET',
  'CROWCLAW_OIDC_REDIRECT_URL',
  'CROWCLAW_OIDC_ALLOWED_EMAILS',
  'CROWCLAW_OIDC_ALLOWED_DOMAINS',
  'CROWCLAW_OIDC_OWNER_EMAILS',
  'CROWCLAW_OIDC_DEFAULT_ROLE',
  'CROWCLAW_OIDC_PROVIDER_NAME',
];

let rsaKey: MockKey;
let ecKey: MockKey;
let rotatedKey: MockKey;

beforeAll(async () => {
  rsaKey = await generateMockKey('rsa-1', 'RS256');
  ecKey = await generateMockKey('ec-1', 'ES256');
  rotatedKey = await generateMockKey('rsa-2', 'RS256');
});

const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  for (const key of OIDC_ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
});
afterEach(() => {
  for (const key of OIDC_ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  vi.unstubAllGlobals();
});

function configureOidc(extra: Record<string, string> = {}): void {
  Object.assign(process.env, {
    CROWCLAW_DASHBOARD_TOKEN: 'oidc-test-dashboard-token',
    CROWCLAW_OIDC_ISSUER: 'https://idp.test',
    CROWCLAW_OIDC_CLIENT_ID: 'crowclaw-client',
    CROWCLAW_OIDC_CLIENT_SECRET: 'client-secret-value',
    CROWCLAW_OIDC_ALLOWED_DOMAINS: 'example.com',
    CROWCLAW_OIDC_OWNER_EMAILS: 'owner@example.com',
    CROWCLAW_OIDC_PROVIDER_NAME: 'Example SSO',
    ...extra,
  });
}

const BASE = 'http://localhost:3117';

async function runFlow(
  runtime: ReturnType<typeof createNodeRuntime>,
  idp: MockIdp,
  claims: Record<string, unknown> = {},
  options: { tamperState?: boolean } = {},
): Promise<{ callback: Response; jar: Map<string, string> }> {
  const jar = new Map<string, string>();
  const start = await runtime.fetch(new Request(`${BASE}/api/auth/sso/start`, { headers: { host: 'localhost:3117' } }));
  expect(start.status).toBe(302);
  applySetCookies(jar, start);
  const callbackUrl = idp.authorize(start.headers.get('location')!, claims, options.tamperState ? { state: 'forged-state' } : {});
  const callback = await runtime.fetch(new Request(callbackUrl, { headers: { host: 'localhost:3117', cookie: cookieHeader(jar) } }));
  applySetCookies(jar, callback);
  return { callback, jar };
}

describe('OIDC settings', () => {
  it('refuses to enable without an allow rule', () => {
    const result = readOidcSettings({ CROWCLAW_OIDC_ISSUER: 'https://idp.test', CROWCLAW_OIDC_CLIENT_ID: 'x' });
    expect(result.enabled).toBe(false);
    expect(result.enabled === false && result.reason).toMatch(/allow rule/);
  });

  it('is silent when not configured at all', () => {
    expect(readOidcSettings({})).toEqual({ enabled: false, reason: null });
  });

  it('rejects a plain-http non-loopback issuer', () => {
    const result = readOidcSettings({
      CROWCLAW_OIDC_ISSUER: 'http://idp.example.com',
      CROWCLAW_OIDC_CLIENT_ID: 'x',
      CROWCLAW_OIDC_ALLOWED_DOMAINS: 'example.com',
    });
    expect(result.enabled).toBe(false);
  });

  it('defaults scopes, provider name and role', () => {
    const result = readOidcSettings({
      CROWCLAW_OIDC_ISSUER: 'https://idp.test',
      CROWCLAW_OIDC_CLIENT_ID: 'x',
      CROWCLAW_OIDC_ALLOWED_EMAILS: 'A@Example.com',
      CROWCLAW_OIDC_DEFAULT_ROLE: 'owner',
    });
    expect(result.enabled).toBe(true);
    if (!result.enabled) return;
    expect(result.settings.scopes).toBe('openid email profile');
    expect(result.settings.providerName).toBe('SSO');
    expect(result.settings.allowedEmails).toEqual(['a@example.com']);
    // DEFAULT_ROLE cannot grant owner.
    expect(result.settings.defaultRole).toBe('operator');
  });

  it('/api/auth/check reports oidc disabled (and logs why) without allow rules', async () => {
    process.env.CROWCLAW_DASHBOARD_TOKEN = 'tok';
    process.env.CROWCLAW_OIDC_ISSUER = 'https://idp.test';
    process.env.CROWCLAW_OIDC_CLIENT_ID = 'crowclaw-client';
    const runtime = createNodeRuntime({ hostname: '127.0.0.1', configStorePath: null, auditLogPath: null });
    const warn = vi.spyOn(runtime.log, 'warn');
    const res = await runtime.fetch(new Request(`${BASE}/api/auth/check`));
    const body = await res.json() as { methods: { oidc: boolean; token: boolean }; sso?: unknown };
    expect(body.methods).toMatchObject({ oidc: false, token: true });
    expect(body.sso).toBeUndefined();
    expect(warn.mock.calls.some(([msg]) => String(msg).includes('allow rule'))).toBe(true);
    const start = await runtime.fetch(new Request(`${BASE}/api/auth/sso/start`));
    expect(start.status).toBe(302);
    expect(start.headers.get('location')).toBe('/?auth_error=sso_disabled');
  });
});

describe('OIDC end-to-end against a mock IdP', () => {
  it('runs start -> callback -> session with PKCE, state and nonce (RS256)', async () => {
    configureOidc();
    const idp = new MockIdp({ keys: [rsaKey, ecKey], clientSecret: 'client-secret-value' });
    vi.stubGlobal('fetch', idp.fetch);
    const runtime = createNodeRuntime({ hostname: '127.0.0.1', configStorePath: null, auditLogPath: null });

    const check = await runtime.fetch(new Request(`${BASE}/api/auth/check`));
    const checkBody = await check.json() as { authenticated: boolean; methods: Record<string, boolean>; sso: { providerName: string; startUrl: string } };
    expect(checkBody.authenticated).toBe(false);
    expect(checkBody.methods.oidc).toBe(true);
    expect(checkBody.sso).toEqual({ providerName: 'Example SSO', startUrl: '/api/auth/sso/start' });

    const start = await runtime.fetch(new Request(`${BASE}/api/auth/sso/start`, { headers: { host: 'localhost:3117' } }));
    const location = new URL(start.headers.get('location')!);
    expect(location.origin + location.pathname).toBe('https://idp.test/authorize');
    expect(location.searchParams.get('response_type')).toBe('code');
    expect(location.searchParams.get('code_challenge_method')).toBe('S256');
    expect(location.searchParams.get('redirect_uri')).toBe('http://localhost:3117/api/auth/sso/callback');
    expect(location.searchParams.get('scope')).toBe('openid email profile');
    expect(location.searchParams.get('state')).toBeTruthy();
    expect(location.searchParams.get('nonce')).toBeTruthy();
    const flowCookie = start.headers.getSetCookie()[0]!;
    expect(flowCookie).toMatch(/^crowclaw_oidc=/);
    expect(flowCookie).toContain('HttpOnly');
    expect(flowCookie).toContain('SameSite=Lax');

    const { callback, jar } = await runFlow(runtime, idp, { email: 'owner@example.com', name: 'Olivia Owner' });
    expect(callback.status).toBe(302);
    expect(callback.headers.get('location')).toBe('/');
    expect(jar.has('crowclaw_session')).toBe(true);
    expect(jar.has('crowclaw_oidc')).toBe(false);
    // Confidential client: secret sent with client_secret_basic, verifier sent.
    const tokenReq = idp.tokenRequests.at(-1)!;
    expect(tokenReq.authorization).toBe(`Basic ${btoa('crowclaw-client:client-secret-value')}`);
    expect(tokenReq.body.get('code_verifier')).toBeTruthy();

    const me = await runtime.fetch(new Request(`${BASE}/api/auth/me`, { headers: { cookie: cookieHeader(jar) } }));
    expect(me.status).toBe(200);
    const meBody = await me.json() as { identity: { provider: string; email: string; roles: string[]; displayName: string }; expiresAt: string };
    expect(meBody.identity).toMatchObject({ provider: 'oidc', email: 'owner@example.com', roles: ['owner'], displayName: 'Olivia Owner' });
    expect(Date.parse(meBody.expiresAt)).toBeGreaterThan(Date.now());

    // The OIDC session authenticates the API like any other credential.
    const status = await runtime.fetch(new Request(`${BASE}/api/system/status`, { headers: { cookie: cookieHeader(jar) } }));
    expect(status.status).toBe(200);
  });

  it('accepts ES256-signed ID tokens', async () => {
    configureOidc();
    const idp = new MockIdp({ keys: [rsaKey, ecKey] });
    idp.signingKid = 'ec-1';
    vi.stubGlobal('fetch', idp.fetch);
    const runtime = createNodeRuntime({ hostname: '127.0.0.1', configStorePath: null, auditLogPath: null });
    const { callback, jar } = await runFlow(runtime, idp);
    expect(callback.headers.get('location')).toBe('/');
    expect(jar.has('crowclaw_session')).toBe(true);
  });

  it('maps non-owner allowed users to operator, or viewer with CROWCLAW_OIDC_DEFAULT_ROLE', async () => {
    configureOidc();
    const idp = new MockIdp({ keys: [rsaKey] });
    vi.stubGlobal('fetch', idp.fetch);
    let runtime = createNodeRuntime({ hostname: '127.0.0.1', configStorePath: null, auditLogPath: null });
    let { jar } = await runFlow(runtime, idp, { email: 'bob@example.com' });
    let me = await (await runtime.fetch(new Request(`${BASE}/api/auth/me`, { headers: { cookie: cookieHeader(jar) } }))).json() as { identity: { roles: string[] } };
    expect(me.identity.roles).toEqual(['operator']);

    process.env.CROWCLAW_OIDC_DEFAULT_ROLE = 'viewer';
    runtime = createNodeRuntime({ hostname: '127.0.0.1', configStorePath: null, auditLogPath: null });
    ({ jar } = await runFlow(runtime, idp, { email: 'carol@example.com' }));
    me = await (await runtime.fetch(new Request(`${BASE}/api/auth/me`, { headers: { cookie: cookieHeader(jar) } }))).json() as { identity: { roles: string[] } };
    expect(me.identity.roles).toEqual(['viewer']);
  });

  it('rejects users outside the allow rules', async () => {
    configureOidc();
    const idp = new MockIdp({ keys: [rsaKey] });
    vi.stubGlobal('fetch', idp.fetch);
    const runtime = createNodeRuntime({ hostname: '127.0.0.1', configStorePath: null, auditLogPath: null });
    const { callback, jar } = await runFlow(runtime, idp, { email: 'mallory@evil.example' });
    expect(callback.headers.get('location')).toBe('/?auth_error=not_allowed');
    expect(jar.has('crowclaw_session')).toBe(false);
  });

  it('requires email_verified when email rules apply', async () => {
    configureOidc();
    const idp = new MockIdp({ keys: [rsaKey] });
    vi.stubGlobal('fetch', idp.fetch);
    const runtime = createNodeRuntime({ hostname: '127.0.0.1', configStorePath: null, auditLogPath: null });
    const { callback } = await runFlow(runtime, idp, { email: 'bob@example.com', email_verified: false });
    expect(callback.headers.get('location')).toBe('/?auth_error=email_not_verified');
  });

  it('rejects a state mismatch without contacting the token endpoint', async () => {
    configureOidc();
    const idp = new MockIdp({ keys: [rsaKey] });
    vi.stubGlobal('fetch', idp.fetch);
    const runtime = createNodeRuntime({ hostname: '127.0.0.1', configStorePath: null, auditLogPath: null });
    const { callback, jar } = await runFlow(runtime, idp, {}, { tamperState: true });
    expect(callback.headers.get('location')).toBe('/?auth_error=state_mismatch');
    expect(idp.tokenRequests).toHaveLength(0);
    expect(jar.has('crowclaw_session')).toBe(false);
  });

  it('rejects a callback without the flow cookie', async () => {
    configureOidc();
    const idp = new MockIdp({ keys: [rsaKey] });
    vi.stubGlobal('fetch', idp.fetch);
    const runtime = createNodeRuntime({ hostname: '127.0.0.1', configStorePath: null, auditLogPath: null });
    const start = await runtime.fetch(new Request(`${BASE}/api/auth/sso/start`));
    const callbackUrl = idp.authorize(start.headers.get('location')!);
    const callback = await runtime.fetch(new Request(callbackUrl));
    expect(callback.headers.get('location')).toBe('/?auth_error=state_mismatch');
  });

  it('rejects a replayed callback (state is single-use)', async () => {
    configureOidc();
    const idp = new MockIdp({ keys: [rsaKey] });
    vi.stubGlobal('fetch', idp.fetch);
    const runtime = createNodeRuntime({ hostname: '127.0.0.1', configStorePath: null, auditLogPath: null });
    const jar = new Map<string, string>();
    const start = await runtime.fetch(new Request(`${BASE}/api/auth/sso/start`));
    applySetCookies(jar, start);
    const callbackUrl = idp.authorize(start.headers.get('location')!);
    const flowCookie = cookieHeader(jar);
    const first = await runtime.fetch(new Request(callbackUrl, { headers: { cookie: flowCookie } }));
    expect(first.headers.get('location')).toBe('/');
    const replay = await runtime.fetch(new Request(callbackUrl, { headers: { cookie: flowCookie } }));
    expect(replay.headers.get('location')).toBe('/?auth_error=state_mismatch');
  });

  it('rejects a nonce mismatch', async () => {
    configureOidc();
    const idp = new MockIdp({ keys: [rsaKey] });
    vi.stubGlobal('fetch', idp.fetch);
    const runtime = createNodeRuntime({ hostname: '127.0.0.1', configStorePath: null, auditLogPath: null });
    const { callback } = await runFlow(runtime, idp, { nonce: 'attacker-nonce' });
    expect(callback.headers.get('location')).toBe('/?auth_error=nonce_mismatch');
  });

  it.each([
    ['wrong issuer', { iss: 'https://evil.test' }],
    ['wrong audience', { aud: 'other-client' }],
    ['expired', { exp: Math.floor(Date.now() / 1000) - 3600, iat: Math.floor(Date.now() / 1000) - 7200 }],
    ['not yet valid', { nbf: Math.floor(Date.now() / 1000) + 3600 }],
    ['foreign azp', { aud: ['crowclaw-client', 'other'], azp: 'other' }],
    ['multi-audience without azp', { aud: ['crowclaw-client', 'other'] }],
  ])('rejects an ID token with %s', async (_label, claims) => {
    configureOidc();
    const idp = new MockIdp({ keys: [rsaKey] });
    vi.stubGlobal('fetch', idp.fetch);
    const runtime = createNodeRuntime({ hostname: '127.0.0.1', configStorePath: null, auditLogPath: null });
    const { callback, jar } = await runFlow(runtime, idp, claims);
    expect(callback.headers.get('location')).toBe('/?auth_error=invalid_id_token');
    expect(jar.has('crowclaw_session')).toBe(false);
  });

  it('surfaces IdP errors as auth_error=idp_error', async () => {
    configureOidc();
    const idp = new MockIdp({ keys: [rsaKey] });
    vi.stubGlobal('fetch', idp.fetch);
    const runtime = createNodeRuntime({ hostname: '127.0.0.1', configStorePath: null, auditLogPath: null });
    const res = await runtime.fetch(new Request(`${BASE}/api/auth/sso/callback?error=access_denied&state=x`));
    expect(res.headers.get('location')).toBe('/?auth_error=idp_error');
  });

  it('honors CROWCLAW_OIDC_REDIRECT_URL and uses __Host- cookies behind an https proxy', async () => {
    configureOidc({ CROWCLAW_OIDC_REDIRECT_URL: 'https://claw.example.com/api/auth/sso/callback' });
    const idp = new MockIdp({ keys: [rsaKey] });
    vi.stubGlobal('fetch', idp.fetch);
    const runtime = createNodeRuntime({ hostname: '127.0.0.1', configStorePath: null, auditLogPath: null });
    const proxied = { 'x-crowclaw-remote-addr': '127.0.0.1', 'x-forwarded-proto': 'https', host: 'claw.example.com' };
    const start = await runtime.fetch(new Request(`${BASE}/api/auth/sso/start`, { headers: proxied }));
    const location = new URL(start.headers.get('location')!);
    expect(location.searchParams.get('redirect_uri')).toBe('https://claw.example.com/api/auth/sso/callback');
    const flowCookie = start.headers.getSetCookie()[0]!;
    expect(flowCookie).toMatch(/^__Host-crowclaw_oidc=/);
    expect(flowCookie).toContain('Secure');
    const jar = applySetCookies(new Map(), start);
    const callbackUrl = new URL(idp.authorize(start.headers.get('location')!));
    const callback = await runtime.fetch(new Request(`${BASE}${callbackUrl.pathname}${callbackUrl.search}`, {
      headers: { ...proxied, cookie: cookieHeader(jar) },
    }));
    expect(callback.headers.get('location')).toBe('/');
    const sessionCookie = callback.headers.getSetCookie().at(-1)!;
    expect(sessionCookie).toMatch(/^__Host-crowclaw_session=v2\./);
    expect(sessionCookie).toContain('Secure');
    expect(sessionCookie).toContain('Path=/');
    expect(sessionCookie).not.toContain('Domain=');
  });

  it('SSO routes are reachable unauthenticated and exempt from CSRF', async () => {
    configureOidc();
    const idp = new MockIdp({ keys: [rsaKey] });
    vi.stubGlobal('fetch', idp.fetch);
    const runtime = createNodeRuntime({ hostname: '127.0.0.1', configStorePath: null, auditLogPath: null });
    const start = await runtime.fetch(new Request(`${BASE}/api/auth/sso/start`, {
      headers: { origin: 'https://idp.test', 'sec-fetch-site': 'cross-site' },
    }));
    expect(start.status).toBe(302);
    const jar = applySetCookies(new Map(), start);
    const callback = await runtime.fetch(new Request(idp.authorize(start.headers.get('location')!), {
      headers: { cookie: cookieHeader(jar), 'sec-fetch-site': 'cross-site' },
    }));
    expect(callback.headers.get('location')).toBe('/');
  });
});

describe('JWKS key rotation', () => {
  function makeService(idp: MockIdp, clock: { now: number }): AuthService {
    return new AuthService({
      getDashboardToken: () => 'svc-token',
      env: () => ({
        CROWCLAW_OIDC_ISSUER: 'https://idp.test',
        CROWCLAW_OIDC_CLIENT_ID: 'crowclaw-client',
        CROWCLAW_OIDC_ALLOWED_DOMAINS: 'example.com',
      }),
      fetch: () => idp.fetch,
      now: () => clock.now,
      jwksRefetchCooldownMs: 30_000,
    });
  }

  async function signIn(service: AuthService, idp: MockIdp): Promise<string | null> {
    const url = new URL(`${BASE}/api/auth/sso/start`);
    const req = new Request(url);
    const net = analyzeRequestNetwork(req, url, { bindHostname: '127.0.0.1' });
    const start = await service.handleAuthRoute(req, url, { net, readJson: async () => ({ ok: true, value: {} }) });
    const jar = applySetCookies(new Map(), start!);
    const cbUrl = new URL(idp.authorize(start!.headers.get('location')!));
    const cbReq = new Request(cbUrl, { headers: { cookie: cookieHeader(jar) } });
    const cb = await service.handleAuthRoute(cbReq, cbUrl, { net, readJson: async () => ({ ok: true, value: {} }) });
    return cb!.headers.get('location');
  }

  it('refetches JWKS on an unknown kid, at most once per cooldown', async () => {
    const clock = { now: Date.now() };
    const idp = new MockIdp({ keys: [rsaKey], now: () => clock.now });
    const service = makeService(idp, clock);

    expect(await signIn(service, idp)).toBe('/');
    expect(idp.count('/jwks')).toBe(1);

    // IdP rotates to a new key inside the cooldown window: no refetch yet.
    idp.keys = [rsaKey, rotatedKey];
    idp.signingKid = 'rsa-2';
    clock.now += 5_000;
    expect(await signIn(service, idp)).toBe('/?auth_error=invalid_id_token');
    expect(idp.count('/jwks')).toBe(1);

    // After the cooldown an unknown kid triggers exactly one refetch.
    clock.now += 30_000;
    expect(await signIn(service, idp)).toBe('/');
    expect(idp.count('/jwks')).toBe(2);
    expect(await signIn(service, idp)).toBe('/');
    expect(idp.count('/jwks')).toBe(2);
  });
});

describe('verifyJwt', () => {
  const issuer = 'https://idp.test';
  const keyLookup = (key: MockKey) => async () => {
    const imported = await crypto.subtle.importKey(
      'jwk',
      key.publicJwk,
      key.alg === 'RS256' ? { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' } : { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    );
    return imported;
  };

  it('rejects alg=none and HMAC algorithms', async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = await signJwt(rsaKey, { iss: issuer, exp: now + 60 });
    const [, payload] = token.split('.');
    const noneHeader = btoa(JSON.stringify({ alg: 'none' })).replace(/=+$/, '');
    await expect(verifyJwt(`${noneHeader}.${payload}.`, { getKey: keyLookup(rsaKey) })).rejects.toBeInstanceOf(JwtError);
    const hsHeader = btoa(JSON.stringify({ alg: 'HS256', kid: 'rsa-1' })).replace(/=+$/, '');
    await expect(verifyJwt(`${hsHeader}.${payload}.c2ln`, { getKey: keyLookup(rsaKey) })).rejects.toMatchObject({ code: 'unsupported_alg' });
  });

  it('rejects a tampered payload', async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = await signJwt(rsaKey, { iss: issuer, sub: 'a', exp: now + 60 });
    const [h, , s] = token.split('.');
    const forged = btoa(JSON.stringify({ iss: issuer, sub: 'admin', exp: now + 60 })).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    await expect(verifyJwt(`${h}.${forged}.${s}`, { getKey: keyLookup(rsaKey) })).rejects.toMatchObject({ code: 'bad_signature' });
  });

  it('allows clock skew within 60s', async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = await signJwt(ecKey, { iss: issuer, exp: now - 30, nbf: now + 30 });
    await expect(verifyJwt(token, { getKey: keyLookup(ecKey), issuer, nowSeconds: now })).resolves.toBeTruthy();
  });

  it('JwksCache picks the single matching key when kid is absent', async () => {
    const cache = new JwksCache({ url: 'https://idp.test/jwks', fetch: () => async () => Response.json({ keys: [rsaKey.publicJwk, ecKey.publicJwk] }) });
    expect(await cache.getKey(undefined, 'ES256')).toBeTruthy();
    expect(await cache.getKey('nope', 'RS256')).toBeNull();
  });
});
