import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import {
  allowVerifyAttempt,
  checkDashboardAuth,
  handleWorkerAuthRoute,
  resetWorkerAuthStateForTests,
} from '../packages/runtime-cloudflare/src/auth.js';

vi.mock('@cloudflare/sandbox', () => ({
  Sandbox: class Sandbox {},
  proxyToSandbox: vi.fn(async () => null),
  getSandbox: vi.fn(() => ({ exec: vi.fn() })),
}));

const env = { CROWCLAW_DASHBOARD_TOKEN: 'worker-token' };
const BASE = 'https://claw.example.workers.dev';

function req(path: string, init: { method?: string; headers?: Record<string, string>; body?: unknown } = {}): [Request, URL] {
  const url = new URL(`${BASE}${path}`);
  return [new Request(url, {
    method: init.method ?? 'GET',
    headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  }), url];
}

async function login(): Promise<string> {
  const [r, u] = req('/api/auth/verify', { method: 'POST', body: { token: 'worker-token' }, headers: { 'cf-connecting-ip': '198.51.100.1' } });
  const res = (await handleWorkerAuthRoute(r, env, u))!;
  const cookie = res.headers.getSetCookie().at(-1)!;
  return cookie.split(';')[0]!;
}

beforeEach(() => resetWorkerAuthStateForTests());

describe('Cloudflare worker auth', () => {
  it('verify issues a __Host- v2 session cookie over https', async () => {
    const [r, u] = req('/api/auth/verify', { method: 'POST', body: { token: 'worker-token' } });
    const res = (await handleWorkerAuthRoute(r, env, u))!;
    expect(await res.json()).toMatchObject({ ok: true });
    const cookie = res.headers.getSetCookie().at(-1)!;
    expect(cookie).toMatch(/^__Host-crowclaw_session=v2\..*Path=\/; Max-Age=\d+; HttpOnly; SameSite=Lax; Secure$/);
  });

  it('/api/auth/check returns `authenticated` (the field the UI reads)', async () => {
    const cookie = await login();
    const [r, u] = req('/api/auth/check', { headers: { cookie } });
    const body = await (await handleWorkerAuthRoute(r, env, u))!.json() as Record<string, unknown>;
    expect(body).toMatchObject({
      authenticated: true,
      identity: { provider: 'token', roles: ['owner'] },
      methods: { token: true, oidc: false, tailscale: false, cfAccess: false },
    });
    expect(body.expiresAt).toBeTruthy();
    const [anon, anonUrl] = req('/api/auth/check');
    expect(await (await handleWorkerAuthRoute(anon, env, anonUrl))!.json()).toMatchObject({ authenticated: false });
  });

  it('upgrades the legacy cookie on /api/auth/check', async () => {
    const legacy = createHmac('sha256', 'worker-token').update('crowclaw:cookie').digest('hex');
    const [r, u] = req('/api/auth/check', { headers: { cookie: `crowclaw_auth=${legacy}` } });
    const res = (await handleWorkerAuthRoute(r, env, u))!;
    expect(await res.json()).toMatchObject({ authenticated: true });
    const cookies = res.headers.getSetCookie();
    expect(cookies[0]).toMatch(/^crowclaw_auth=; Path=\/; Max-Age=0/);
    expect(cookies.at(-1)).toMatch(/^__Host-crowclaw_session=v2\./);
  });

  it('gate accepts Bearer and session cookie, rejects anonymous and cross-site cookie POSTs', async () => {
    const cookie = await login();
    const [bearer, bu] = req('/api/sessions', { headers: { authorization: 'Bearer worker-token' } });
    expect(await checkDashboardAuth(bearer, env, bu)).toBeNull();
    const [withCookie, cu] = req('/api/sessions', { headers: { cookie } });
    expect(await checkDashboardAuth(withCookie, env, cu)).toBeNull();
    const [anon, au] = req('/api/sessions');
    expect((await checkDashboardAuth(anon, env, au))!.status).toBe(401);
    const [csrf, xu] = req('/api/sessions', { method: 'POST', headers: { cookie, origin: 'https://evil.example' }, body: {} });
    expect((await checkDashboardAuth(csrf, env, xu))!.status).toBe(403);
    const [same, su] = req('/api/sessions', { method: 'POST', headers: { cookie, origin: BASE }, body: {} });
    expect(await checkDashboardAuth(same, env, su)).toBeNull();
  });

  it('logout revokes the session in this isolate and clears the cookie', async () => {
    const cookie = await login();
    const [out, ou] = req('/api/auth/logout', { method: 'POST', headers: { cookie, origin: BASE } });
    const res = (await handleWorkerAuthRoute(out, env, ou))!;
    expect(res.headers.getSetCookie().at(-1)).toMatch(/^__Host-crowclaw_session=; Path=\/; Max-Age=0/);
    const [after, au] = req('/api/sessions', { headers: { cookie } });
    expect((await checkDashboardAuth(after, env, au))!.status).toBe(401);
  });

  it('rotating the dashboard token invalidates sessions', async () => {
    const cookie = await login();
    const [r, u] = req('/api/sessions', { headers: { cookie } });
    expect((await checkDashboardAuth(r, { CROWCLAW_DASHBOARD_TOKEN: 'rotated' }, u))!.status).toBe(401);
  });

  it('rate-limits verify per IP', async () => {
    for (let i = 0; i < 10; i += 1) {
      const [r, u] = req('/api/auth/verify', { method: 'POST', body: { token: 'wrong' }, headers: { 'cf-connecting-ip': '203.0.113.7' } });
      expect((await handleWorkerAuthRoute(r, env, u))!.status).toBe(200);
    }
    const [r, u] = req('/api/auth/verify', { method: 'POST', body: { token: 'worker-token' }, headers: { 'cf-connecting-ip': '203.0.113.7' } });
    expect((await handleWorkerAuthRoute(r, env, u))!.status).toBe(429);
    expect(allowVerifyAttempt('other', 1, 60_000, 0)).toBe(true);
    expect(allowVerifyAttempt('other', 1, 60_000, 1)).toBe(false);
    expect(allowVerifyAttempt('other', 1, 60_000, 60_001)).toBe(true);
  });
});
