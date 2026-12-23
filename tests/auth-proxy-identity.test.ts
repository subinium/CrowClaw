import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createNodeRuntime } from '../packages/runtime-node/src/index.js';
import {
  CfAccessVerifier,
  decodeMimeWord,
  normalizeTeamDomain,
  readCfAccessSettings,
  type TailscaleWhois,
} from '../packages/runtime-node/src/auth/index.js';
import { generateMockKey, signJwt, type MockKey } from './stubs/mock-idp.js';

const ENV_KEYS = [
  'CROWCLAW_DASHBOARD_TOKEN',
  'CROWCLAW_AUTH_TAILSCALE',
  'CROWCLAW_TAILSCALE_ALLOWED_LOGINS',
  'CROWCLAW_TAILSCALE_OWNER_LOGINS',
  'CROWCLAW_TAILSCALE_DEFAULT_ROLE',
  'CROWCLAW_CF_ACCESS_TEAM_DOMAIN',
  'CROWCLAW_CF_ACCESS_AUD',
  'CROWCLAW_CF_ACCESS_OWNER_EMAILS',
];
const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  process.env.CROWCLAW_DASHBOARD_TOKEN = 'proxy-identity-token';
});
afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  vi.unstubAllGlobals();
});

type Runtime = ReturnType<typeof createNodeRuntime>;

async function me(runtime: Runtime, headers: Record<string, string>, url = 'http://localhost:3117/api/auth/me'): Promise<{ status: number; identity?: { provider: string; subject: string; roles: string[]; displayName?: string } }> {
  const res = await runtime.fetch(new Request(url, { headers }));
  if (res.status !== 200) return { status: res.status };
  const body = await res.json() as { identity: { provider: string; subject: string; roles: string[]; displayName?: string } };
  return { status: 200, identity: body.identity };
}

const SERVE = { 'x-crowclaw-remote-addr': '127.0.0.1', 'x-forwarded-for': '100.101.102.103', 'tailscale-user-login': 'alice@example.com', 'tailscale-user-name': 'Alice' };

describe('Tailscale serve identity headers', () => {
  it('are ignored unless CROWCLAW_AUTH_TAILSCALE=1', async () => {
    const runtime = createNodeRuntime({ hostname: '127.0.0.1', configStorePath: null, auditLogPath: null });
    expect((await me(runtime, SERVE)).status).toBe(401);
  });

  it('are honored from a loopback peer, mapping owners and defaulting to operator', async () => {
    process.env.CROWCLAW_AUTH_TAILSCALE = '1';
    process.env.CROWCLAW_TAILSCALE_OWNER_LOGINS = 'owner@example.com';
    const runtime = createNodeRuntime({ hostname: '127.0.0.1', configStorePath: null, auditLogPath: null });
    const alice = await me(runtime, SERVE);
    expect(alice).toMatchObject({ status: 200, identity: { provider: 'tailscale', subject: 'alice@example.com', roles: ['operator'], displayName: 'Alice' } });
    const owner = await me(runtime, { ...SERVE, 'tailscale-user-login': 'Owner@Example.com' });
    expect(owner.identity?.roles).toEqual(['owner']);
  });

  it('honor CROWCLAW_TAILSCALE_DEFAULT_ROLE=viewer and the allow-list', async () => {
    process.env.CROWCLAW_AUTH_TAILSCALE = 'true';
    process.env.CROWCLAW_TAILSCALE_DEFAULT_ROLE = 'viewer';
    process.env.CROWCLAW_TAILSCALE_ALLOWED_LOGINS = 'alice@example.com';
    const runtime = createNodeRuntime({ hostname: '127.0.0.1', configStorePath: null, auditLogPath: null });
    expect((await me(runtime, SERVE)).identity?.roles).toEqual(['viewer']);
    expect((await me(runtime, { ...SERVE, 'tailscale-user-login': 'bob@example.com' })).status).toBe(401);
  });

  it.each([
    ['a non-loopback peer', { ...SERVE, 'x-crowclaw-remote-addr': '100.64.0.9' }],
    ['an in-process caller (no socket peer)', (({ 'x-crowclaw-remote-addr': _drop, ...rest }) => rest)(SERVE)],
    ['a Funnel request', { ...SERVE, 'tailscale-funnel-request': '?1' }],
  ])('are never trusted from %s', async (_label, headers) => {
    process.env.CROWCLAW_AUTH_TAILSCALE = '1';
    const runtime = createNodeRuntime({ hostname: '127.0.0.1', configStorePath: null, auditLogPath: null });
    expect((await me(runtime, headers as Record<string, string>)).status).toBe(401);
  });

  it('a Funnel request never gets local privileges either', async () => {
    delete process.env.CROWCLAW_DASHBOARD_TOKEN;
    process.env.CROWCLAW_AUTH_TAILSCALE = '1';
    const runtime = createNodeRuntime({ hostname: '127.0.0.1', configStorePath: null, auditLogPath: null });
    const res = await runtime.fetch(new Request('http://localhost:3117/api/sessions', {
      headers: { 'x-crowclaw-remote-addr': '127.0.0.1', 'tailscale-funnel-request': '?1' },
    }));
    expect(res.status).toBe(401);
  });

  it('decodes RFC 2047 encoded display names', () => {
    expect(decodeMimeWord('=?utf-8?q?Ren=C3=A9_Dupont?=')).toBe('René Dupont');
    expect(decodeMimeWord('=?utf-8?b?7ZWc6riA?=')).toBe('한글');
    expect(decodeMimeWord('Plain Name')).toBe('Plain Name');
  });
});

describe('Tailscale whois hook (direct tailnet bind)', () => {
  it('identifies the peer node via the injected LocalAPI lookup', async () => {
    process.env.CROWCLAW_AUTH_TAILSCALE = '1';
    const whois: TailscaleWhois = vi.fn(async (addr: string) => (addr === '100.64.0.9' ? { login: 'alice@example.com', displayName: 'Alice' } : null));
    const runtime = createNodeRuntime({ hostname: '100.64.0.1', configStorePath: null, auditLogPath: null, authWhois: whois } as Parameters<typeof createNodeRuntime>[0]);
    const direct = { 'x-crowclaw-remote-addr': '100.64.0.9', host: '100.64.0.1:3117' };
    expect(await me(runtime, direct, 'http://100.64.0.1:3117/api/auth/me')).toMatchObject({ status: 200, identity: { provider: 'tailscale', subject: 'alice@example.com' } });
    expect((await me(runtime, { ...direct, 'x-crowclaw-remote-addr': '100.64.0.10' }, 'http://100.64.0.1:3117/api/auth/me')).status).toBe(401);
    // Cached per peer.
    await me(runtime, direct, 'http://100.64.0.1:3117/api/auth/me');
    expect((whois as ReturnType<typeof vi.fn>).mock.calls.filter(([a]) => a === '100.64.0.9')).toHaveLength(1);
  });

  it('can be wired after construction and refuses tagged nodes', async () => {
    process.env.CROWCLAW_AUTH_TAILSCALE = '1';
    const runtime = createNodeRuntime({ hostname: '100.64.0.1', configStorePath: null, auditLogPath: null });
    runtime.auth.setWhois(async () => ({ login: 'tagged-devices', tags: ['tag:server'] }));
    expect((await me(runtime, { 'x-crowclaw-remote-addr': '100.64.0.20' }, 'http://100.64.0.1:3117/api/auth/me')).status).toBe(401);
  });
});

describe('Cloudflare Access', () => {
  let accessKey: MockKey;
  let otherKey: MockKey;
  beforeAll(async () => {
    accessKey = await generateMockKey('cf-1', 'RS256');
    otherKey = await generateMockKey('cf-x', 'RS256');
  });

  const team = 'https://myteam.cloudflareaccess.com';
  const aud = 'aud-tag-123';
  const certs = () => async (url: string) => {
    if (url === `${team}/cdn-cgi/access/certs`) return Response.json({ keys: [accessKey.publicJwk] });
    return new Response('nope', { status: 404 });
  };
  const verifier = () => new CfAccessVerifier(
    { issuer: team, certsUrl: `${team}/cdn-cgi/access/certs`, audience: aud, ownerEmails: ['owner@example.com'], defaultRole: 'operator' },
    { fetch: certs },
  );
  const now = () => Math.floor(Date.now() / 1000);

  it('normalizes team domains and requires an AUD', () => {
    expect(normalizeTeamDomain('myteam')).toBe(team);
    expect(normalizeTeamDomain('myteam.cloudflareaccess.com')).toBe(team);
    expect(normalizeTeamDomain('https://myteam.cloudflareaccess.com/')).toBe(team);
    expect(readCfAccessSettings({ CROWCLAW_CF_ACCESS_TEAM_DOMAIN: 'myteam' })).toMatchObject({ enabled: false, reason: expect.stringContaining('AUD') });
    expect(readCfAccessSettings({})).toEqual({ enabled: false, reason: null });
  });

  it('verifies a valid assertion and maps roles', async () => {
    const token = await signJwt(accessKey, { iss: team, aud: [aud], email: 'owner@example.com', sub: 'u1', exp: now() + 300, iat: now() });
    const result = await verifier().verify(token);
    expect(result).toMatchObject({ ok: true, identity: { provider: 'cf-access', email: 'owner@example.com', roles: ['owner'] } });
    const op = await signJwt(accessKey, { iss: team, aud: [aud], email: 'dev@example.com', sub: 'u2', exp: now() + 300 });
    expect(await verifier().verify(op)).toMatchObject({ ok: true, identity: { roles: ['operator'] } });
  });

  it.each([
    ['wrong audience', { aud: ['other-app'] }, undefined],
    ['wrong issuer', { iss: 'https://evil.cloudflareaccess.com' }, undefined],
    ['expired', { exp: Math.floor(Date.now() / 1000) - 600 }, undefined],
    ['unknown signing key', {}, 'other'],
  ])('rejects an assertion with %s', async (_label, overrides, keyChoice) => {
    const key = keyChoice === 'other' ? otherKey : accessKey;
    const token = await signJwt(key, { iss: team, aud: [aud], email: 'dev@example.com', exp: now() + 300, ...overrides });
    expect((await verifier().verify(token)).ok).toBe(false);
  });

  it('authenticates API calls through the runtime when enabled', async () => {
    process.env.CROWCLAW_CF_ACCESS_TEAM_DOMAIN = 'myteam';
    process.env.CROWCLAW_CF_ACCESS_AUD = aud;
    vi.stubGlobal('fetch', certs());
    const runtime = createNodeRuntime({ hostname: '127.0.0.1', configStorePath: null, auditLogPath: null });
    const token = await signJwt(accessKey, { iss: team, aud: [aud], email: 'dev@example.com', sub: 'u2', exp: now() + 300 });
    const headers = { 'x-crowclaw-remote-addr': '127.0.0.1', 'cf-connecting-ip': '203.0.113.5', 'cf-access-jwt-assertion': token };
    expect(await me(runtime, headers)).toMatchObject({ status: 200, identity: { provider: 'cf-access', roles: ['operator'] } });
    const check = await (await runtime.fetch(new Request('http://localhost:3117/api/auth/check'))).json() as { methods: { cfAccess: boolean } };
    expect(check.methods.cfAccess).toBe(true);
    // A forged assertion is not an identity (and the proxy headers block the local bypass).
    const forged = await signJwt(otherKey, { iss: team, aud: [aud], email: 'owner@example.com', exp: now() + 300 });
    expect((await me(runtime, { ...headers, 'cf-access-jwt-assertion': forged })).status).toBe(401);
  });
});
