import {
  LEGACY_AUTH_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  SESSION_COOKIE_NAME_SECURE,
  SessionRevocationList,
  base64UrlDecode,
  base64UrlDecodeToString,
  base64UrlEncode,
  clearCookie,
  constantTimeEqual,
  createSessionClaims,
  dashboardTokenFingerprint,
  deriveSessionKey,
  hmacSha256,
  refreshSessionClaims,
  serializeCookie,
  sessionCookieName,
  shouldRefreshSession,
  signSessionToken,
  verifySessionToken,
  type SessionClaims,
} from '@crowclaw/shared';
import type { Identity } from './identity.js';

export interface SessionManagerOptions {
  getSessionSecret: () => string | undefined;
  getDashboardToken: () => string | undefined;
  getTtlSeconds: () => number;
  /** Milliseconds clock, injectable for tests. */
  now?: () => number;
}

export interface IssuedSession {
  token: string;
  claims: SessionClaims;
}

export class SessionManager {
  readonly revocations = new SessionRevocationList();
  private cachedKeyFor: string | null = null;
  private cachedKey: Promise<Uint8Array | null> = Promise.resolve(null);

  constructor(private readonly options: SessionManagerOptions) {}

  nowSeconds(): number {
    return Math.floor((this.options.now ? this.options.now() : Date.now()) / 1000);
  }

  ttlSeconds(): number {
    return this.options.getTtlSeconds();
  }

  /** Session signing key; re-derived whenever the secret or dashboard token changes. */
  key(): Promise<Uint8Array | null> {
    const sessionSecret = this.options.getSessionSecret() || undefined;
    const dashboardToken = this.options.getDashboardToken() || undefined;
    const cacheId = `${sessionSecret ? 's' : '-'}\u0000${sessionSecret ?? ''}\u0000${dashboardToken ?? ''}`;
    if (cacheId !== this.cachedKeyFor) {
      this.cachedKeyFor = cacheId;
      this.cachedKey = deriveSessionKey({ sessionSecret, dashboardToken });
    }
    return this.cachedKey;
  }

  async canIssue(): Promise<boolean> {
    return (await this.key()) !== null;
  }

  async issue(identity: Identity): Promise<IssuedSession | null> {
    const key = await this.key();
    if (!key) return null;
    const dashboardToken = this.options.getDashboardToken();
    const claims = createSessionClaims({
      sub: identity.subject,
      prov: identity.provider,
      roles: identity.roles,
      name: identity.displayName,
      email: identity.email,
      ttlSeconds: this.ttlSeconds(),
      nowSeconds: this.nowSeconds(),
      ...(identity.provider === 'token' && dashboardToken ? { tkh: await dashboardTokenFingerprint(dashboardToken) } : {}),
    });
    return { token: await signSessionToken(claims, key), claims };
  }

  async verify(token: string): Promise<SessionClaims | null> {
    const key = await this.key();
    if (!key) return null;
    const now = this.nowSeconds();
    const result = await verifySessionToken(token, key, { nowSeconds: now });
    if (!result.ok) return null;
    const claims = result.claims;
    if (this.revocations.isRevoked(claims.sid, now)) return null;
    if (claims.prov === 'token') {
      // Token sessions die with the token even when CROWCLAW_SESSION_SECRET
      // keeps the signing key stable across rotations.
      const dashboardToken = this.options.getDashboardToken();
      if (!dashboardToken || !claims.tkh) return null;
      if (!constantTimeEqual(claims.tkh, await dashboardTokenFingerprint(dashboardToken))) return null;
    }
    if (claims.prov === 'local') return null;
    return claims;
  }

  revoke(claims: SessionClaims): void {
    this.revocations.revoke(claims.sid, claims.exp);
  }

  /** Re-signs a session past its half-life; null when no refresh is due or possible. */
  async refreshIfDue(claims: SessionClaims): Promise<IssuedSession | null> {
    const now = this.nowSeconds();
    if (!shouldRefreshSession(claims, now)) return null;
    const next = refreshSessionClaims(claims, now, this.ttlSeconds());
    if (!next) return null;
    const key = await this.key();
    if (!key) return null;
    return { token: await signSessionToken(next, key), claims: next };
  }

  sessionCookie(issued: IssuedSession, secure: boolean): string {
    return serializeCookie(sessionCookieName(secure), issued.token, {
      maxAge: issued.claims.exp - this.nowSeconds(),
      secure,
      httpOnly: true,
      sameSite: 'Lax',
    });
  }

  /**
   * Set-Cookie values that expire every auth cookie the request carried
   * (both v2 names and the legacy v1 cookie). The current-scheme v2 name is
   * always cleared and placed last, so a host adapter that keeps only the
   * final Set-Cookie still drops the active session.
   */
  clearCookies(present: Map<string, string>, secure: boolean): string[] {
    const active = sessionCookieName(secure);
    const out: string[] = [];
    for (const name of [LEGACY_AUTH_COOKIE_NAME, SESSION_COOKIE_NAME, SESSION_COOKIE_NAME_SECURE]) {
      if (name !== active && present.has(name)) out.push(clearCookie(name, secure));
    }
    out.push(clearCookie(active, secure));
    return out;
  }

  // -------------------------------------------------------------------------
  // Purpose-bound signed values (OIDC flow state). Same key family as the
  // session, domain-separated by `purpose`.
  // -------------------------------------------------------------------------

  private async purposeKey(purpose: string): Promise<Uint8Array | null> {
    const key = await this.key();
    return key ? hmacSha256(key, `crowclaw:purpose:${purpose}`) : null;
  }

  async signValue(purpose: string, payload: Record<string, unknown>, ttlSeconds: number): Promise<string | null> {
    const key = await this.purposeKey(purpose);
    if (!key) return null;
    const body = base64UrlEncode(JSON.stringify({ ...payload, exp: this.nowSeconds() + ttlSeconds }));
    return `${body}.${base64UrlEncode(await hmacSha256(key, body))}`;
  }

  async verifyValue<T extends Record<string, unknown>>(purpose: string, value: string | undefined): Promise<T | null> {
    if (!value || value.length > 4096) return null;
    const key = await this.purposeKey(purpose);
    if (!key) return null;
    const [body, sig, extra] = value.split('.');
    if (!body || !sig || extra !== undefined) return null;
    let provided: Uint8Array;
    try {
      provided = base64UrlDecode(sig);
    } catch {
      return null;
    }
    if (!constantTimeEqual(await hmacSha256(key, body), provided)) return null;
    try {
      const parsed = JSON.parse(base64UrlDecodeToString(body)) as T & { exp?: unknown };
      if (typeof parsed.exp !== 'number' || parsed.exp <= this.nowSeconds()) return null;
      return parsed;
    } catch {
      return null;
    }
  }
}
