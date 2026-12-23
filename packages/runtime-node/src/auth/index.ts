/**
 * Request authentication for the Node runtime: resolves one Identity per
 * request (bearer token, session cookie v2, legacy cookie, Cloudflare Access,
 * Tailscale, or the local operator) and serves the /api/auth/* routes.
 * Authorization (roles, CSRF, fail-close) is applied by the route middleware.
 */

import {
  LEGACY_AUTH_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  SESSION_COOKIE_NAME_SECURE,
  clearCookie,
  constantTimeEqual,
  deriveLegacyCookieValue,
  parseAllowedOrigins,
  parseCookies,
  parseSessionTtl,
  type SessionClaims,
} from '@crowclaw/shared';
import { CfAccessVerifier, readCfAccessSettings } from './cf-access.js';
import { liveProcessEnv, type EnvSource } from './config.js';
import { checkCsrf } from './csrf.js';
import { publicIdentity, type AuthVia, type Identity } from './identity.js';
import type { FetchLike } from './jwt.js';
import { analyzeRequestNetwork, type RequestNetwork } from './network.js';
import { OIDC_CALLBACK_PATH, OIDC_START_PATH, OidcClient, flowCookieName, readOidcSettings } from './oidc.js';
import { SessionManager, type IssuedSession } from './session.js';
import { TailscaleIdentityResolver, readTailscaleSettings, type TailscaleWhois } from './tailscale-identity.js';

export * from './identity.js';
export * from './network.js';
export { checkCsrf, checkWebSocketOrigin, isCsrfExemptPath } from './csrf.js';
export { SessionManager, type IssuedSession } from './session.js';
export { JwksCache, JwtError, verifyJwt, decodeJwt, type FetchLike, type Jwk, type JwtAlgorithm } from './jwt.js';
export { OidcClient, readOidcSettings, OIDC_CALLBACK_PATH, OIDC_START_PATH, type OidcSettings } from './oidc.js';
export { CfAccessVerifier, readCfAccessSettings, normalizeTeamDomain, type CfAccessSettings } from './cf-access.js';
export {
  TailscaleIdentityResolver,
  readTailscaleSettings,
  decodeMimeWord,
  type TailscaleWhois,
  type TailscaleWhoisResult,
} from './tailscale-identity.js';

export interface AuthLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface AuthServiceOptions {
  getDashboardToken: () => string | undefined;
  /** Resolved CROWCLAW_SESSION_SECRET (secret chain). Defaults to the raw env value. */
  getSessionSecret?: () => string | undefined;
  /** Resolved CROWCLAW_OIDC_CLIENT_SECRET (secret chain). Defaults to the raw env value. */
  getOidcClientSecret?: () => string | undefined;
  getPublicUrl?: () => string | null | undefined;
  env?: EnvSource;
  fetch?: () => FetchLike;
  /** Milliseconds clock, injectable for tests. */
  now?: () => number;
  whois?: TailscaleWhois;
  log?: AuthLogger;
  jwksRefetchCooldownMs?: number;
  /** Called with the session id after sign-out revokes it (close its sockets, etc.). */
  onSessionRevoked?: (sid: string) => void;
}

export interface ResolvedAuth {
  identity: Identity | null;
  via: AuthVia | null;
  session?: SessionClaims;
}

export interface AuthMethods {
  token: boolean;
  oidc: boolean;
  tailscale: boolean;
  cfAccess: boolean;
}

export interface AuthRouteContext {
  net: RequestNetwork;
  /** Capped JSON body reader from the route layer. */
  readJson: (request: Request) => Promise<{ ok: true; value: unknown } | { ok: false; response: Response }>;
}

const TOKEN_IDENTITY: Identity = { subject: 'dashboard-token', displayName: 'Dashboard token', provider: 'token', roles: ['owner'] };
const LOCAL_IDENTITY: Identity = { subject: 'local', displayName: 'Local operator', provider: 'local', roles: ['owner'] };

function json(body: unknown, init: { status?: number; cookies?: string[] } = {}): Response {
  const headers = new Headers({ 'content-type': 'application/json', 'cache-control': 'no-store' });
  for (const cookie of init.cookies ?? []) headers.append('Set-Cookie', cookie);
  return new Response(JSON.stringify(body), { status: init.status ?? 200, headers });
}

function redirect(location: string, cookies: string[] = []): Response {
  const headers = new Headers({ location, 'cache-control': 'no-store' });
  for (const cookie of cookies) headers.append('Set-Cookie', cookie);
  return new Response(null, { status: 302, headers });
}

function bearerFrom(request: Request): string | null {
  const header = request.headers.get('authorization');
  return header?.startsWith('Bearer ') ? header.slice(7).trim() : null;
}

export class AuthService {
  readonly sessions: SessionManager;
  readonly tailscale: TailscaleIdentityResolver;
  private readonly envSource: EnvSource;
  private readonly resolved = new WeakMap<Request, Promise<ResolvedAuth>>();
  private readonly pendingCookies = new WeakMap<Request, string>();
  private readonly loggedReasons = new Set<string>();
  private oidcCache: { signature: string; client: OidcClient | null } | null = null;
  private cfCache: { signature: string; verifier: CfAccessVerifier | null } | null = null;
  private legacyCache: { token: string; value: Promise<string> } | null = null;

  constructor(private readonly options: AuthServiceOptions) {
    this.envSource = options.env ?? liveProcessEnv;
    this.sessions = new SessionManager({
      // A provided getter is authoritative: falling back to the raw env value
      // after a failed secret-chain lookup would sign sessions with the literal
      // reference string (e.g. "op://..."), which is not secret.
      getSessionSecret: options.getSessionSecret ?? (() => this.env().CROWCLAW_SESSION_SECRET?.trim() || undefined),
      getDashboardToken: options.getDashboardToken,
      getTtlSeconds: () => parseSessionTtl(this.env().CROWCLAW_SESSION_TTL),
      now: options.now,
    });
    this.tailscale = new TailscaleIdentityResolver({ whois: options.whois, now: options.now });
  }

  env(): Record<string, string | undefined> {
    return this.envSource();
  }

  setWhois(fn: TailscaleWhois | null): void {
    this.tailscale.setWhois(fn);
  }

  private logOnce(key: string, message: string, meta?: Record<string, unknown>): void {
    if (this.loggedReasons.has(key)) return;
    this.loggedReasons.add(key);
    this.options.log?.warn(message, { component: 'auth', ...meta });
  }

  /** OIDC client for the current env, or null (reason logged once). */
  async oidc(): Promise<OidcClient | null> {
    const env = this.env();
    const clientSecret = this.options.getOidcClientSecret
      ? this.options.getOidcClientSecret()
      : env.CROWCLAW_OIDC_CLIENT_SECRET?.trim() || undefined;
    const result = readOidcSettings(env, clientSecret);
    if (!result.enabled) {
      if (result.reason) this.logOnce(`oidc:${result.reason}`, `OIDC SSO disabled: ${result.reason}`);
      return null;
    }
    if (!(await this.sessions.canIssue())) {
      this.logOnce('oidc:no-key', 'OIDC SSO disabled: set CROWCLAW_SESSION_SECRET or CROWCLAW_DASHBOARD_TOKEN so sessions can be signed');
      return null;
    }
    const signature = JSON.stringify(result.settings);
    if (this.oidcCache?.signature !== signature) {
      this.oidcCache = {
        signature,
        client: new OidcClient(result.settings, {
          sessions: this.sessions,
          fetch: this.options.fetch,
          now: this.options.now,
          jwksRefetchCooldownMs: this.options.jwksRefetchCooldownMs,
        }),
      };
      this.options.log?.info('OIDC SSO enabled', { component: 'auth', issuer: result.settings.issuer });
    }
    return this.oidcCache.client;
  }

  cfAccess(): CfAccessVerifier | null {
    const result = readCfAccessSettings(this.env());
    if (!result.enabled) {
      if (result.reason) this.logOnce(`cf:${result.reason}`, `Cloudflare Access identity disabled: ${result.reason}`);
      return null;
    }
    const signature = JSON.stringify(result.settings);
    if (this.cfCache?.signature !== signature) {
      this.cfCache = {
        signature,
        verifier: new CfAccessVerifier(result.settings, {
          fetch: this.options.fetch,
          now: this.options.now,
          jwksRefetchCooldownMs: this.options.jwksRefetchCooldownMs,
        }),
      };
    }
    return this.cfCache.verifier;
  }

  async methods(): Promise<AuthMethods> {
    return {
      token: Boolean(this.options.getDashboardToken()),
      oidc: (await this.oidc()) !== null,
      tailscale: readTailscaleSettings(this.env()).enabled,
      cfAccess: this.cfAccess() !== null,
    };
  }

  private extraHosts(): string[] {
    const hosts: string[] = [];
    const publicUrl = this.options.getPublicUrl?.();
    if (publicUrl) {
      try {
        hosts.push(new URL(publicUrl).host);
      } catch { /* ignore malformed public URL */ }
    }
    for (const origin of parseAllowedOrigins(this.env().CROWCLAW_ALLOWED_ORIGINS)) {
      hosts.push(origin.replace(/^https?:\/\//, ''));
    }
    return hosts;
  }

  analyze(request: Request, url: URL, options: { bindHostname: string; isTrustedProxy?: (peer: string) => boolean }): RequestNetwork {
    return analyzeRequestNetwork(request, url, { ...options, extraHosts: this.extraHosts() });
  }

  private legacyCookieValue(dashToken: string): Promise<string> {
    if (this.legacyCache?.token !== dashToken) {
      this.legacyCache = { token: dashToken, value: deriveLegacyCookieValue(dashToken) };
    }
    return this.legacyCache.value;
  }

  /** Resolves (once per Request object) who is calling. */
  resolve(request: Request, net: RequestNetwork): Promise<ResolvedAuth> {
    let pending = this.resolved.get(request);
    if (!pending) {
      pending = this.resolveUncached(request, net);
      this.resolved.set(request, pending);
    }
    return pending;
  }

  private async resolveUncached(request: Request, net: RequestNetwork): Promise<ResolvedAuth> {
    const dashToken = this.options.getDashboardToken();
    const bearer = bearerFrom(request);
    if (dashToken && bearer !== null && constantTimeEqual(bearer, dashToken)) {
      return { identity: TOKEN_IDENTITY, via: 'bearer' };
    }

    const cookies = parseCookies(request.headers.get('cookie'));
    for (const name of [SESSION_COOKIE_NAME_SECURE, SESSION_COOKIE_NAME]) {
      const value = cookies.get(name);
      if (!value) continue;
      const claims = await this.sessions.verify(value);
      if (!claims) continue;
      const refreshed = await this.sessions.refreshIfDue(claims);
      if (refreshed) this.pendingCookies.set(request, this.sessions.sessionCookie(refreshed, net.secure));
      return {
        identity: {
          subject: claims.sub,
          provider: claims.prov,
          roles: claims.roles,
          ...(claims.name ? { displayName: claims.name } : {}),
          ...(claims.email ? { email: claims.email } : {}),
        },
        via: 'session',
        session: refreshed?.claims ?? claims,
      };
    }

    const legacy = cookies.get(LEGACY_AUTH_COOKIE_NAME);
    if (dashToken && legacy && constantTimeEqual(legacy, await this.legacyCookieValue(dashToken))) {
      return { identity: TOKEN_IDENTITY, via: 'legacy-cookie' };
    }

    const assertion = request.headers.get('cf-access-jwt-assertion');
    if (assertion) {
      const verifier = this.cfAccess();
      if (verifier) {
        const result = await verifier.verify(assertion);
        if (result.ok) return { identity: result.identity, via: 'cf-access' };
      }
    }

    const tailscaleIdentity = await this.tailscale.resolve(request, net, readTailscaleSettings(this.env()));
    if (tailscaleIdentity) return { identity: tailscaleIdentity, via: 'tailscale' };

    if (!dashToken && net.local) return { identity: LOCAL_IDENTITY, via: 'local' };
    return { identity: null, via: null };
  }

  /** Attaches a pending sliding-refresh cookie to a finished response. */
  decorateResponse(request: Request, response: Response): Response {
    const cookie = this.pendingCookies.get(request);
    if (!cookie || response.status === 101) return response;
    this.pendingCookies.delete(request);
    try {
      response.headers.append('Set-Cookie', cookie);
    } catch {
      // Immutable headers (proxied fetch responses): the next request refreshes.
    }
    return response;
  }

  private async issueCookies(identity: Identity, net: RequestNetwork, cookies: Map<string, string>, extraFirst: string[] = []): Promise<{ cookies: string[]; issued: IssuedSession | null }> {
    const issued = await this.sessions.issue(identity);
    const out = [...extraFirst];
    if (cookies.has(LEGACY_AUTH_COOKIE_NAME)) out.push(clearCookie(LEGACY_AUTH_COOKIE_NAME, net.secure));
    // The session cookie goes last so adapters that keep one Set-Cookie keep it.
    if (issued) out.push(this.sessions.sessionCookie(issued, net.secure));
    return { cookies: out, issued };
  }

  private statusBody(resolved: ResolvedAuth, methods: AuthMethods, oidc: OidcClient | null, session?: SessionClaims): Record<string, unknown> {
    const claims = session ?? resolved.session;
    return {
      authenticated: resolved.identity !== null,
      ...(resolved.identity ? { identity: publicIdentity(resolved.identity) } : {}),
      methods,
      ...(oidc ? { sso: { providerName: oidc.settings.providerName, startUrl: OIDC_START_PATH } } : {}),
      ...(claims ? { expiresAt: new Date(claims.exp * 1000).toISOString() } : {}),
    };
  }

  private requestOrigin(request: Request, url: URL, net: RequestNetwork): string {
    const host = request.headers.get('host') ?? url.host;
    return `${net.secure ? 'https' : 'http'}://${host}`;
  }

  private redirectUri(request: Request, url: URL, net: RequestNetwork, oidc: OidcClient): string {
    if (oidc.settings.redirectUrl) return oidc.settings.redirectUrl;
    const publicUrl = this.options.getPublicUrl?.();
    const base = publicUrl ? publicUrl.replace(/\/+$/, '') : this.requestOrigin(request, url, net);
    return `${base}${OIDC_CALLBACK_PATH}`;
  }

  /**
   * Serves /api/auth/*. Returns null for paths it does not own. Rate limits
   * for verify / SSO are applied by the caller before this runs.
   */
  async handleAuthRoute(request: Request, url: URL, ctx: AuthRouteContext): Promise<Response | null> {
    const { net } = ctx;
    const path = url.pathname;
    const method = request.method;
    if (!path.startsWith('/api/auth/')) return null;
    const dashToken = this.options.getDashboardToken();
    const cookies = parseCookies(request.headers.get('cookie'));

    if (method === 'POST' && path === '/api/auth/verify') {
      if (!dashToken) {
        if (net.local) return json({ ok: true, bypass: true });
        return json({ error: 'CROWCLAW_DASHBOARD_TOKEN is required when binding to non-localhost or behind a proxy' }, { status: 500 });
      }
      const parsed = await ctx.readJson(request);
      if (!parsed.ok) return parsed.response;
      const body = (parsed.value ?? {}) as { token?: unknown };
      const token = typeof body.token === 'string' ? body.token : '';
      if (!constantTimeEqual(token, dashToken)) return json({ ok: false });
      const { cookies: setCookies, issued } = await this.issueCookies(TOKEN_IDENTITY, net, cookies);
      return json({ ok: true, ...(issued ? { expiresAt: new Date(issued.claims.exp * 1000).toISOString() } : {}) }, { cookies: setCookies });
    }

    if (method === 'POST' && path === '/api/auth/logout') {
      const resolved = await this.resolve(request, net);
      const csrf = checkCsrf(request, path, resolved.via, net, this.env().CROWCLAW_ALLOWED_ORIGINS);
      if (!csrf.ok) return json({ error: 'CSRF check failed', code: 'CSRF_REJECTED', reason: csrf.reason }, { status: 403 });
      if (resolved.session) {
        this.sessions.revoke(resolved.session);
        try {
          this.options.onSessionRevoked?.(resolved.session.sid);
        } catch {
          // Sign-out must succeed even if a listener throws.
        }
      }
      // Never re-set a refreshed session on the response that signs out.
      this.pendingCookies.delete(request);
      return json({ ok: true }, { cookies: this.sessions.clearCookies(cookies, net.secure) });
    }

    if (method === 'GET' && (path === '/api/auth/check' || path === '/api/auth/me')) {
      const resolved = await this.resolve(request, net);
      if (path === '/api/auth/me' && !resolved.identity) return json({ error: 'Unauthorized' }, { status: 401 });
      const [methods, oidc] = await Promise.all([this.methods(), this.oidc()]);
      if (resolved.via === 'legacy-cookie' && resolved.identity) {
        // One-release migration: swap the static v1 cookie for a v2 session.
        const { cookies: setCookies, issued } = await this.issueCookies(resolved.identity, net, cookies);
        return json(this.statusBody(resolved, methods, oidc, issued?.claims), { cookies: setCookies });
      }
      return json(this.statusBody(resolved, methods, oidc));
    }

    if (method === 'GET' && path === OIDC_START_PATH) {
      const oidc = await this.oidc();
      if (!oidc) return redirect('/?auth_error=sso_disabled');
      try {
        const { location, cookie } = await oidc.start({ redirectUri: this.redirectUri(request, url, net, oidc), secure: net.secure });
        return redirect(location, [cookie]);
      } catch (err) {
        this.options.log?.warn('OIDC start failed', { component: 'auth', error: err instanceof Error ? err.message : String(err) });
        return redirect('/?auth_error=discovery_failed');
      }
    }

    if (method === 'GET' && path === OIDC_CALLBACK_PATH) {
      const clearFlow = clearCookie(flowCookieName(net.secure), net.secure);
      const oidc = await this.oidc();
      if (!oidc) return redirect('/?auth_error=sso_disabled', [clearFlow]);
      const result = await oidc.callback(url, cookies);
      if (!result.ok) {
        this.options.log?.warn('OIDC sign-in rejected', { component: 'auth', code: result.code, detail: result.detail });
        return redirect(`/?auth_error=${encodeURIComponent(result.code)}`, [clearFlow]);
      }
      const { cookies: setCookies } = await this.issueCookies(result.identity, net, cookies, [clearFlow]);
      this.options.log?.info('OIDC sign-in', { component: 'auth', subject: result.identity.subject, role: result.identity.roles[0] });
      return redirect('/', setCookies);
    }

    return null;
  }
}

export function createAuthService(options: AuthServiceOptions): AuthService {
  return new AuthService(options);
}
