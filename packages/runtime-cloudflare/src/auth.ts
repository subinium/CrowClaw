/**
 * Dashboard auth for the Worker. Mirrors the Node runtime's token flow with
 * the shared session cookie v2 helpers (WebCrypto only). SSO and identity
 * proxies are Node-only today, so every Worker session is the token owner.
 *
 * Revocation and rate limits are per isolate: Workers can run many isolates,
 * so a revoked session can stay valid elsewhere until it expires. Rotate
 * CROWCLAW_SESSION_SECRET (or the dashboard token) to revoke everywhere.
 */

import {
  LEGACY_AUTH_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  SESSION_COOKIE_NAME_SECURE,
  SessionRevocationList,
  clearCookie,
  constantTimeEqual,
  createSessionClaims,
  dashboardTokenFingerprint,
  deriveLegacyCookieValue,
  deriveSessionKey,
  evaluateCsrf,
  parseAllowedOrigins,
  parseCookies,
  parseSessionTtl,
  refreshSessionClaims,
  serializeCookie,
  sessionCookieName,
  shouldRefreshSession,
  signSessionToken,
  verifySessionToken,
  type SessionClaims,
} from '@crowclaw/shared';

export interface WorkerAuthEnv {
  CROWCLAW_DASHBOARD_TOKEN?: string;
  CROWCLAW_SESSION_SECRET?: string;
  CROWCLAW_SESSION_TTL?: string;
  CROWCLAW_ALLOWED_ORIGINS?: string;
}

type WorkerAuthVia = 'bearer' | 'session' | 'legacy-cookie';

interface WorkerAuth {
  via: WorkerAuthVia | null;
  claims?: SessionClaims;
}

const revocations = new SessionRevocationList();
const verifyAttempts = new Map<string, number[]>();
const TOKEN_IDENTITY = { subject: 'dashboard-token', displayName: 'Dashboard token', provider: 'token' as const, roles: ['owner' as const] };
const METHODS_WITH_TOKEN = { token: true, oidc: false, tailscale: false, cfAccess: false };

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/** Sliding-window limiter local to this isolate. */
export function allowVerifyAttempt(key: string, limit: number, windowMs = 60_000, now = Date.now()): boolean {
  const recent = (verifyAttempts.get(key) ?? []).filter((t) => t > now - windowMs);
  if (recent.length >= limit) {
    verifyAttempts.set(key, recent);
    return false;
  }
  recent.push(now);
  verifyAttempts.set(key, recent);
  if (verifyAttempts.size > 10_000) {
    const oldest = verifyAttempts.keys().next().value;
    if (oldest !== undefined) verifyAttempts.delete(oldest);
  }
  return true;
}

export function resetWorkerAuthStateForTests(): void {
  verifyAttempts.clear();
}

function isSecure(url: URL): boolean {
  return url.protocol === 'https:';
}

function json(body: unknown, status = 200, cookies: string[] = []): Response {
  const headers = new Headers({ 'content-type': 'application/json', 'cache-control': 'no-store' });
  for (const cookie of cookies) headers.append('Set-Cookie', cookie);
  return new Response(JSON.stringify(body), { status, headers });
}

async function sessionKey(env: WorkerAuthEnv): Promise<Uint8Array | null> {
  return deriveSessionKey({
    sessionSecret: env.CROWCLAW_SESSION_SECRET || undefined,
    dashboardToken: env.CROWCLAW_DASHBOARD_TOKEN || undefined,
  });
}

async function verifySession(token: string, env: WorkerAuthEnv): Promise<SessionClaims | null> {
  const key = await sessionKey(env);
  const dashToken = env.CROWCLAW_DASHBOARD_TOKEN;
  if (!key || !dashToken) return null;
  const result = await verifySessionToken(token, key);
  if (!result.ok) return null;
  const claims = result.claims;
  if (revocations.isRevoked(claims.sid)) return null;
  if (claims.prov !== 'token' || !claims.tkh) return null;
  if (!constantTimeEqual(claims.tkh, await dashboardTokenFingerprint(dashToken))) return null;
  return claims;
}

export async function resolveWorkerAuth(request: Request, env: WorkerAuthEnv): Promise<WorkerAuth> {
  const dashToken = env.CROWCLAW_DASHBOARD_TOKEN;
  if (!dashToken) return { via: null };
  const bearer = request.headers.get('authorization');
  if (bearer?.startsWith('Bearer ') && constantTimeEqual(bearer.slice(7).trim(), dashToken)) return { via: 'bearer' };
  const cookies = parseCookies(request.headers.get('cookie'));
  for (const name of [SESSION_COOKIE_NAME_SECURE, SESSION_COOKIE_NAME]) {
    const value = cookies.get(name);
    if (!value) continue;
    const claims = await verifySession(value, env);
    if (claims) return { via: 'session', claims };
  }
  const legacy = cookies.get(LEGACY_AUTH_COOKIE_NAME);
  if (legacy && constantTimeEqual(legacy, await deriveLegacyCookieValue(dashToken))) return { via: 'legacy-cookie' };
  return { via: null };
}

async function issueSessionCookies(env: WorkerAuthEnv, url: URL, cookies: Map<string, string>): Promise<{ cookies: string[]; claims: SessionClaims } | null> {
  const key = await sessionKey(env);
  const dashToken = env.CROWCLAW_DASHBOARD_TOKEN;
  if (!key || !dashToken) return null;
  const ttl = parseSessionTtl(env.CROWCLAW_SESSION_TTL);
  const claims = createSessionClaims({
    sub: TOKEN_IDENTITY.subject,
    prov: 'token',
    roles: ['owner'],
    name: TOKEN_IDENTITY.displayName,
    ttlSeconds: ttl,
    tkh: await dashboardTokenFingerprint(dashToken),
  });
  return { cookies: sessionCookies(await signSessionToken(claims, key), claims, url, cookies), claims };
}

function sessionCookies(token: string, claims: SessionClaims, url: URL, present: Map<string, string>): string[] {
  const secure = isSecure(url);
  const out: string[] = [];
  if (present.has(LEGACY_AUTH_COOKIE_NAME)) out.push(clearCookie(LEGACY_AUTH_COOKIE_NAME, secure));
  out.push(serializeCookie(sessionCookieName(secure), token, { maxAge: claims.exp - nowSeconds(), secure, httpOnly: true, sameSite: 'Lax' }));
  return out;
}

function statusBody(auth: WorkerAuth, claims?: SessionClaims): Record<string, unknown> {
  const exp = claims ?? auth.claims;
  return {
    authenticated: auth.via !== null,
    ...(auth.via ? { identity: TOKEN_IDENTITY } : {}),
    methods: METHODS_WITH_TOKEN,
    ...(exp ? { expiresAt: new Date(exp.exp * 1000).toISOString() } : {}),
  };
}

/** Handles /api/auth/verify, /check, /me and /logout. Null for other paths. */
export async function handleWorkerAuthRoute(request: Request, env: WorkerAuthEnv, url: URL): Promise<Response | null> {
  const path = url.pathname;
  const cookies = parseCookies(request.headers.get('cookie'));

  if (request.method === 'POST' && path === '/api/auth/verify') {
    const ip = request.headers.get('cf-connecting-ip') ?? 'unknown';
    if (!allowVerifyAttempt(`ip:${ip}`, 10) || !allowVerifyAttempt('__global__', 60)) {
      return new Response(JSON.stringify({ error: 'Too many authentication attempts. Limit: 10 per minute.' }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'Retry-After': '60' },
      });
    }
    const dashToken = env.CROWCLAW_DASHBOARD_TOKEN;
    if (!dashToken) return json({ error: 'CROWCLAW_DASHBOARD_TOKEN is required' }, 500);
    const body = (await request.json().catch(() => ({}))) as { token?: unknown };
    if (typeof body.token !== 'string' || !constantTimeEqual(body.token, dashToken)) return json({ ok: false });
    const issued = await issueSessionCookies(env, url, cookies);
    return json({ ok: true, ...(issued ? { expiresAt: new Date(issued.claims.exp * 1000).toISOString() } : {}) }, 200, issued?.cookies ?? []);
  }

  if (request.method === 'GET' && (path === '/api/auth/check' || path === '/api/auth/me')) {
    if (!env.CROWCLAW_DASHBOARD_TOKEN) {
      if (path === '/api/auth/me') return json({ error: 'Unauthorized' }, 401);
      return json({ authenticated: false, methods: { ...METHODS_WITH_TOKEN, token: false }, reason: 'no-token-configured' });
    }
    const auth = await resolveWorkerAuth(request, env);
    if (path === '/api/auth/me' && !auth.via) return json({ error: 'Unauthorized' }, 401);
    if (auth.via === 'legacy-cookie') {
      const issued = await issueSessionCookies(env, url, cookies);
      return json(statusBody(auth, issued?.claims), 200, issued?.cookies ?? []);
    }
    if (auth.via === 'session' && auth.claims && shouldRefreshSession(auth.claims, nowSeconds())) {
      const next = refreshSessionClaims(auth.claims, nowSeconds(), parseSessionTtl(env.CROWCLAW_SESSION_TTL));
      const key = await sessionKey(env);
      if (next && key) {
        return json(statusBody(auth, next), 200, sessionCookies(await signSessionToken(next, key), next, url, cookies));
      }
    }
    return json(statusBody(auth));
  }

  if (request.method === 'POST' && path === '/api/auth/logout') {
    const auth = await resolveWorkerAuth(request, env);
    if (auth.via === 'session' || auth.via === 'legacy-cookie') {
      const csrf = evaluateCsrf(request.headers, {
        expectedHosts: [url.host],
        allowedOrigins: parseAllowedOrigins(env.CROWCLAW_ALLOWED_ORIGINS),
        strict: true,
      });
      if (!csrf.ok) return json({ error: 'CSRF check failed', code: 'CSRF_REJECTED', reason: csrf.reason }, 403);
    }
    if (auth.claims) revocations.revoke(auth.claims.sid, auth.claims.exp);
    const secure = isSecure(url);
    const active = sessionCookieName(secure);
    const clears = [LEGACY_AUTH_COOKIE_NAME, SESSION_COOKIE_NAME, SESSION_COOKIE_NAME_SECURE]
      .filter((name) => name !== active && cookies.has(name))
      .map((name) => clearCookie(name, secure));
    clears.push(clearCookie(active, secure));
    return json({ ok: true }, 200, clears);
  }

  return null;
}

/**
 * Gate for /api/* and /ws (public: /health, /webhooks/*, /api/auth/*).
 * Cookie-authenticated unsafe requests must also pass the Origin check.
 * Returns a Response on reject, or null to continue.
 */
export async function checkDashboardAuth(request: Request, env: WorkerAuthEnv, url: URL): Promise<Response | null> {
  if (url.pathname === '/health') return null;
  if (url.pathname.startsWith('/webhooks/')) return null;
  if (url.pathname.startsWith('/api/auth/')) return null;
  if (!url.pathname.startsWith('/api/') && url.pathname !== '/ws') return null;

  if (!env.CROWCLAW_DASHBOARD_TOKEN) {
    return Response.json({ error: 'CROWCLAW_DASHBOARD_TOKEN is required on Cloudflare deployments.' }, { status: 500 });
  }
  const auth = await resolveWorkerAuth(request, env);
  if (!auth.via) return Response.json({ error: 'Unauthorized' }, { status: 401 });
  if (auth.via !== 'bearer') {
    const unsafe = request.method === 'POST' || request.method === 'PUT' || request.method === 'PATCH' || request.method === 'DELETE';
    const isWs = url.pathname === '/ws';
    if (unsafe || (isWs && request.headers.get('origin') !== null)) {
      const csrf = evaluateCsrf(request.headers, {
        expectedHosts: [url.host],
        allowedOrigins: parseAllowedOrigins(env.CROWCLAW_ALLOWED_ORIGINS),
        strict: !isWs,
      });
      if (!csrf.ok) return Response.json({ error: 'CSRF check failed', code: 'CSRF_REJECTED', reason: csrf.reason }, { status: 403 });
    }
  }
  return null;
}
