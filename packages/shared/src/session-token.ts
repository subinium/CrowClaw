/**
 * Session cookie v2: a compact HMAC-SHA256 signed token shared by the Node
 * runtime and the Cloudflare Worker (WebCrypto only, no `node:*`).
 *
 * Format: `v2.<base64url(JSON claims)>.<base64url(HMAC(key, "v2." + payload))>`
 */

import {
  base64UrlDecodeToString,
  base64UrlEncode,
  base64UrlDecode,
  constantTimeEqual,
  hmacSha256,
  hmacSha256Hex,
  randomToken,
} from './crypto.js';

export type AuthRole = 'owner' | 'operator' | 'viewer';
export type AuthProvider = 'token' | 'oidc' | 'tailscale' | 'cf-access' | 'local';

export const AUTH_ROLES: readonly AuthRole[] = ['owner', 'operator', 'viewer'];

export interface SessionClaims {
  v: 2;
  sid: string;
  sub: string;
  prov: AuthProvider;
  roles: AuthRole[];
  name?: string;
  email?: string;
  /** Issued-at, seconds since epoch. Moves forward on sliding refresh. */
  iat: number;
  /** Expiry, seconds since epoch. */
  exp: number;
  /** Original sign-in time (seconds); bounds sliding refresh. */
  at: number;
  /** Fingerprint of the dashboard token for `prov: 'token'` sessions. */
  tkh?: string;
}

export const SESSION_COOKIE_NAME = 'crowclaw_session';
export const SESSION_COOKIE_NAME_SECURE = '__Host-crowclaw_session';
export const LEGACY_AUTH_COOKIE_NAME = 'crowclaw_auth';
export const DEFAULT_SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
/** Sliding refresh never extends a session past this long after sign-in (or the TTL, if longer). */
export const SESSION_ABSOLUTE_LIFETIME_SECONDS = 30 * 24 * 60 * 60;
const MAX_TOKEN_LENGTH = 4096;

export function sessionCookieName(secure: boolean): string {
  return secure ? SESSION_COOKIE_NAME_SECURE : SESSION_COOKIE_NAME;
}

/**
 * Parses `CROWCLAW_SESSION_TTL`. Accepts plain seconds or a number with an
 * s/m/h/d suffix. Falls back to 7 days on anything unparsable or < 60s.
 */
export function parseSessionTtl(value: string | undefined): number {
  if (!value) return DEFAULT_SESSION_TTL_SECONDS;
  const match = value.trim().match(/^(\d+)\s*([smhd]?)$/i);
  if (!match) return DEFAULT_SESSION_TTL_SECONDS;
  const n = Number(match[1]);
  const unit = (match[2] ?? '').toLowerCase();
  const multiplier = unit === 'd' ? 86_400 : unit === 'h' ? 3_600 : unit === 'm' ? 60 : 1;
  const seconds = n * multiplier;
  return Number.isFinite(seconds) && seconds >= 60 ? seconds : DEFAULT_SESSION_TTL_SECONDS;
}

/**
 * Derives the session signing key. An explicit CROWCLAW_SESSION_SECRET wins;
 * otherwise the key is derived from the dashboard token, so rotating the
 * token invalidates every outstanding session. Returns null when neither is
 * configured (sessions cannot be issued).
 */
export async function deriveSessionKey(input: { sessionSecret?: string; dashboardToken?: string }): Promise<Uint8Array | null> {
  if (input.sessionSecret) return hmacSha256(input.sessionSecret, 'crowclaw:session-key:v2:secret');
  if (input.dashboardToken) return hmacSha256(input.dashboardToken, 'crowclaw:session-key:v2:token');
  return null;
}

/** Short fingerprint binding a token-provider session to the current dashboard token. */
export async function dashboardTokenFingerprint(dashboardToken: string): Promise<string> {
  return (await hmacSha256Hex(dashboardToken, 'crowclaw:session-token-fingerprint')).slice(0, 16);
}

/** Legacy v1 cookie value: hex HMAC(token, "crowclaw:cookie"). Accepted for one release. */
export async function deriveLegacyCookieValue(dashboardToken: string): Promise<string> {
  return hmacSha256Hex(dashboardToken, 'crowclaw:cookie');
}

function isRole(value: unknown): value is AuthRole {
  return value === 'owner' || value === 'operator' || value === 'viewer';
}

function isProvider(value: unknown): value is AuthProvider {
  return value === 'token' || value === 'oidc' || value === 'tailscale' || value === 'cf-access' || value === 'local';
}

export function createSessionClaims(input: {
  sub: string;
  prov: AuthProvider;
  roles: AuthRole[];
  name?: string;
  email?: string;
  ttlSeconds?: number;
  nowSeconds?: number;
  tkh?: string;
}): SessionClaims {
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  const ttl = input.ttlSeconds ?? DEFAULT_SESSION_TTL_SECONDS;
  return {
    v: 2,
    sid: randomToken(18),
    sub: input.sub,
    prov: input.prov,
    roles: [...new Set(input.roles)],
    ...(input.name ? { name: input.name.slice(0, 200) } : {}),
    ...(input.email ? { email: input.email.slice(0, 320) } : {}),
    iat: now,
    exp: now + ttl,
    at: now,
    ...(input.tkh ? { tkh: input.tkh } : {}),
  };
}

export async function signSessionToken(claims: SessionClaims, key: Uint8Array): Promise<string> {
  const payload = base64UrlEncode(JSON.stringify(claims));
  const signingInput = `v2.${payload}`;
  const signature = base64UrlEncode(await hmacSha256(key, signingInput));
  return `${signingInput}.${signature}`;
}

export type SessionVerifyFailure = 'malformed' | 'signature' | 'expired' | 'claims';
export type SessionVerifyResult =
  | { ok: true; claims: SessionClaims }
  | { ok: false; reason: SessionVerifyFailure };

export async function verifySessionToken(
  token: string,
  key: Uint8Array,
  options: { nowSeconds?: number } = {},
): Promise<SessionVerifyResult> {
  if (!token || token.length > MAX_TOKEN_LENGTH) return { ok: false, reason: 'malformed' };
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v2' || !parts[1] || !parts[2]) return { ok: false, reason: 'malformed' };
  let providedSignature: Uint8Array;
  try {
    providedSignature = base64UrlDecode(parts[2]);
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  const expected = await hmacSha256(key, `v2.${parts[1]}`);
  if (!constantTimeEqual(expected, providedSignature)) return { ok: false, reason: 'signature' };
  let raw: unknown;
  try {
    raw = JSON.parse(base64UrlDecodeToString(parts[1]));
  } catch {
    return { ok: false, reason: 'malformed' };
  }
  const claims = raw as Partial<SessionClaims>;
  if (
    !claims || typeof claims !== 'object'
    || claims.v !== 2
    || typeof claims.sid !== 'string' || !claims.sid
    || typeof claims.sub !== 'string' || !claims.sub
    || !isProvider(claims.prov)
    || !Array.isArray(claims.roles) || claims.roles.length === 0 || !claims.roles.every(isRole)
    || typeof claims.iat !== 'number' || typeof claims.exp !== 'number' || typeof claims.at !== 'number'
  ) {
    return { ok: false, reason: 'claims' };
  }
  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (claims.exp <= now) return { ok: false, reason: 'expired' };
  return { ok: true, claims: claims as SessionClaims };
}

/** True once a session has passed half of its lifetime and may be re-issued. */
export function shouldRefreshSession(claims: SessionClaims, nowSeconds: number): boolean {
  const lifetime = claims.exp - claims.iat;
  if (lifetime <= 0) return false;
  return nowSeconds - claims.iat >= lifetime / 2;
}

/**
 * Returns refreshed claims (same sid, so revocation still applies) or null
 * when the absolute lifetime cap leaves no room to extend.
 */
export function refreshSessionClaims(claims: SessionClaims, nowSeconds: number, ttlSeconds: number): SessionClaims | null {
  const absoluteEnd = claims.at + Math.max(SESSION_ABSOLUTE_LIFETIME_SECONDS, ttlSeconds);
  const exp = Math.min(nowSeconds + ttlSeconds, absoluteEnd);
  if (exp <= claims.exp) return null;
  return { ...claims, iat: nowSeconds, exp };
}

/**
 * In-memory sid denylist. Entries live until the session's own expiry, so
 * memory is bounded by sign-outs within one TTL window. Process-local: a
 * restart forgets revocations (rotate the session key to revoke everything).
 */
export class SessionRevocationList {
  private readonly revoked = new Map<string, number>();

  constructor(private readonly maxEntries = 10_000) {}

  revoke(sid: string, expSeconds: number): void {
    this.revoked.set(sid, expSeconds);
    if (this.revoked.size > this.maxEntries) this.prune(Math.floor(Date.now() / 1000));
    while (this.revoked.size > this.maxEntries) {
      const oldest = this.revoked.keys().next().value;
      if (oldest === undefined) break;
      this.revoked.delete(oldest);
    }
  }

  isRevoked(sid: string, nowSeconds = Math.floor(Date.now() / 1000)): boolean {
    const exp = this.revoked.get(sid);
    if (exp === undefined) return false;
    if (exp <= nowSeconds) {
      this.revoked.delete(sid);
      return false;
    }
    return true;
  }

  prune(nowSeconds: number): void {
    for (const [sid, exp] of this.revoked) {
      if (exp <= nowSeconds) this.revoked.delete(sid);
    }
  }

  get size(): number {
    return this.revoked.size;
  }
}

// ---------------------------------------------------------------------------
// Cookie helpers
// ---------------------------------------------------------------------------

export function parseCookies(header: string | null | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (name && !out.has(name)) out.set(name, value);
  }
  return out;
}

export interface CookieOptions {
  maxAge?: number;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
  path?: string;
}

export function serializeCookie(name: string, value: string, options: CookieOptions = {}): string {
  const parts = [`${name}=${value}`];
  parts.push(`Path=${options.path ?? '/'}`);
  if (options.maxAge !== undefined) parts.push(`Max-Age=${Math.max(0, Math.floor(options.maxAge))}`);
  if (options.httpOnly !== false) parts.push('HttpOnly');
  parts.push(`SameSite=${options.sameSite ?? 'Lax'}`);
  if (options.secure) parts.push('Secure');
  return parts.join('; ');
}

/** Set-Cookie value that expires `name`. `__Host-` cookies must be cleared with Secure. */
export function clearCookie(name: string, secure: boolean): string {
  return serializeCookie(name, '', { maxAge: 0, secure: secure || name.startsWith('__Host-'), sameSite: 'Lax' });
}

// ---------------------------------------------------------------------------
// CSRF (Origin / Sec-Fetch-Site)
// ---------------------------------------------------------------------------

export type CsrfDecision = { ok: true } | { ok: false; reason: 'origin_mismatch' | 'null_origin' | 'cross_site' | 'missing_origin' };

function normalizeOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return `${url.protocol}//${url.host}`.toLowerCase();
  } catch {
    return null;
  }
}

function stripDefaultPort(host: string): string {
  return host.replace(/:(80|443)$/, '');
}

export function parseAllowedOrigins(value: string | undefined): string[] {
  if (!value) return [];
  return value.split(',').map((entry) => normalizeOrigin(entry.trim())).filter((entry): entry is string => entry !== null);
}

/**
 * Decides whether an ambient-credential (cookie, proxy identity, loopback)
 * request with an unsafe method may proceed.
 *
 * - An Origin header must match one of `expectedHosts` (host[:port]) or an
 *   entry of `allowedOrigins` (full origin).
 * - Without Origin, Sec-Fetch-Site must be `same-origin` or `none`.
 * - With neither header, `strict` rejects (browsers always send one of them
 *   on unsafe requests); non-strict allows (non-browser local clients).
 */
export function evaluateCsrf(
  headers: Headers,
  options: { expectedHosts: string[]; allowedOrigins?: string[]; strict: boolean },
): CsrfDecision {
  const origin = headers.get('origin');
  if (origin !== null) {
    if (origin === 'null') return { ok: false, reason: 'null_origin' };
    const normalized = normalizeOrigin(origin);
    if (!normalized) return { ok: false, reason: 'origin_mismatch' };
    if (options.allowedOrigins?.includes(normalized)) return { ok: true };
    const host = stripDefaultPort(normalized.replace(/^https?:\/\//, ''));
    const expected = options.expectedHosts.map((h) => stripDefaultPort(h.toLowerCase()));
    return expected.includes(host) ? { ok: true } : { ok: false, reason: 'origin_mismatch' };
  }
  const site = headers.get('sec-fetch-site');
  if (site !== null) {
    return site === 'same-origin' || site === 'none' ? { ok: true } : { ok: false, reason: 'cross_site' };
  }
  return options.strict ? { ok: false, reason: 'missing_origin' } : { ok: true };
}
