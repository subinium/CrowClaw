/**
 * OpenID Connect authorization-code flow with PKCE (S256), zero-dependency:
 * fetch + WebCrypto only. The flow state (state, nonce, PKCE verifier,
 * redirect URI) travels in a short-lived signed cookie, so no server-side
 * storage is needed beyond a small replay set.
 */

import { base64UrlEncode, constantTimeEqual, randomToken, serializeCookie, sha256 } from '@crowclaw/shared';
import { emailDomain, envList, isAcceptableEndpoint } from './config.js';
import { parseRole, type AuthRole, type Identity } from './identity.js';
import { JwksCache, JwtError, verifyJwt, type FetchLike } from './jwt.js';
import type { SessionManager } from './session.js';

export const OIDC_FLOW_COOKIE = 'crowclaw_oidc';
export const OIDC_FLOW_COOKIE_SECURE = '__Host-crowclaw_oidc';
export const OIDC_CALLBACK_PATH = '/api/auth/sso/callback';
export const OIDC_START_PATH = '/api/auth/sso/start';
const FLOW_TTL_SECONDS = 600;
const DISCOVERY_TTL_MS = 60 * 60 * 1000;
const CLOCK_SKEW_SECONDS = 60;

export interface OidcSettings {
  issuer: string;
  clientId: string;
  clientSecret?: string;
  redirectUrl?: string;
  scopes: string;
  allowedEmails: string[];
  allowedDomains: string[];
  ownerEmails: string[];
  defaultRole: Exclude<AuthRole, 'owner'>;
  providerName: string;
}

export type OidcSettingsResult =
  | { enabled: true; settings: OidcSettings }
  | { enabled: false; reason: string | null };

/**
 * Reads CROWCLAW_OIDC_* settings. Secure default: OIDC stays disabled
 * unless at least one allow rule (emails, domains or owner emails) is set,
 * because "any account at this IdP" is almost never what an operator means.
 */
export function readOidcSettings(env: Record<string, string | undefined>, clientSecret?: string): OidcSettingsResult {
  const issuer = env.CROWCLAW_OIDC_ISSUER?.trim();
  const clientId = env.CROWCLAW_OIDC_CLIENT_ID?.trim();
  if (!issuer && !clientId) return { enabled: false, reason: null };
  if (!issuer || !clientId) {
    return { enabled: false, reason: 'CROWCLAW_OIDC_ISSUER and CROWCLAW_OIDC_CLIENT_ID are both required' };
  }
  if (!isAcceptableEndpoint(issuer)) {
    return { enabled: false, reason: 'CROWCLAW_OIDC_ISSUER must be an https URL' };
  }
  const allowedEmails = envList(env.CROWCLAW_OIDC_ALLOWED_EMAILS);
  const allowedDomains = envList(env.CROWCLAW_OIDC_ALLOWED_DOMAINS).map((d) => d.replace(/^@/, ''));
  const ownerEmails = envList(env.CROWCLAW_OIDC_OWNER_EMAILS);
  if (allowedEmails.length === 0 && allowedDomains.length === 0 && ownerEmails.length === 0) {
    return {
      enabled: false,
      reason: 'refusing to enable OIDC without an allow rule: set CROWCLAW_OIDC_ALLOWED_EMAILS, CROWCLAW_OIDC_ALLOWED_DOMAINS or CROWCLAW_OIDC_OWNER_EMAILS',
    };
  }
  const redirectUrl = env.CROWCLAW_OIDC_REDIRECT_URL?.trim() || undefined;
  if (redirectUrl && !/^https?:\/\//i.test(redirectUrl)) {
    return { enabled: false, reason: 'CROWCLAW_OIDC_REDIRECT_URL must be an absolute http(s) URL' };
  }
  const defaultRole = parseRole(env.CROWCLAW_OIDC_DEFAULT_ROLE, 'operator') === 'viewer' ? 'viewer' : 'operator';
  return {
    enabled: true,
    settings: {
      issuer,
      clientId,
      ...(clientSecret ? { clientSecret } : {}),
      ...(redirectUrl ? { redirectUrl } : {}),
      scopes: env.CROWCLAW_OIDC_SCOPES?.trim() || 'openid email profile',
      allowedEmails,
      allowedDomains,
      ownerEmails,
      defaultRole,
      providerName: env.CROWCLAW_OIDC_PROVIDER_NAME?.trim().slice(0, 60) || 'SSO',
    },
  };
}

interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  token_endpoint_auth_methods_supported?: string[];
}

interface FlowState extends Record<string, unknown> {
  s: string;
  n: string;
  v: string;
  r: string;
}

export type OidcErrorCode =
  | 'sso_disabled'
  | 'idp_error'
  | 'missing_code'
  | 'state_mismatch'
  | 'discovery_failed'
  | 'exchange_failed'
  | 'invalid_id_token'
  | 'nonce_mismatch'
  | 'email_not_verified'
  | 'not_allowed';

export type OidcCallbackResult = { ok: true; identity: Identity } | { ok: false; code: OidcErrorCode; detail?: string };

export interface OidcClientDeps {
  sessions: SessionManager;
  fetch?: () => FetchLike;
  /** Milliseconds clock. */
  now?: () => number;
  jwksRefetchCooldownMs?: number;
}

export function flowCookieName(secure: boolean): string {
  return secure ? OIDC_FLOW_COOKIE_SECURE : OIDC_FLOW_COOKIE;
}

export class OidcClient {
  private discoveryCache: { value: Discovery; at: number } | null = null;
  private jwks: JwksCache | null = null;
  private readonly usedStates = new Map<string, number>();

  constructor(readonly settings: OidcSettings, private readonly deps: OidcClientDeps) {}

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private fetcher(): FetchLike {
    return this.deps.fetch ? this.deps.fetch() : (globalThis.fetch as FetchLike);
  }

  async discovery(): Promise<Discovery> {
    if (this.discoveryCache && this.now() - this.discoveryCache.at < DISCOVERY_TTL_MS) {
      return this.discoveryCache.value;
    }
    const url = `${this.settings.issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`;
    const res = await this.fetcher()(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`discovery HTTP ${res.status}`);
    const doc = (await res.json()) as Partial<Discovery>;
    const normalize = (v: string): string => v.replace(/\/+$/, '');
    if (typeof doc.issuer !== 'string' || normalize(doc.issuer) !== normalize(this.settings.issuer)) {
      throw new Error('discovery issuer does not match CROWCLAW_OIDC_ISSUER');
    }
    if (!isAcceptableEndpoint(doc.authorization_endpoint) || !isAcceptableEndpoint(doc.token_endpoint) || !isAcceptableEndpoint(doc.jwks_uri)) {
      throw new Error('discovery document is missing https endpoints');
    }
    const value = doc as Discovery;
    if (!this.jwks || this.discoveryCache?.value.jwks_uri !== value.jwks_uri) {
      this.jwks = new JwksCache({
        url: value.jwks_uri,
        fetch: () => this.fetcher(),
        now: () => this.now(),
        refetchCooldownMs: this.deps.jwksRefetchCooldownMs,
      });
    }
    this.discoveryCache = { value, at: this.now() };
    return value;
  }

  /** Builds the authorization redirect and the signed flow cookie. */
  async start(input: { redirectUri: string; secure: boolean }): Promise<{ location: string; cookie: string }> {
    const disc = await this.discovery();
    const state = randomToken(24);
    const nonce = randomToken(24);
    const verifier = randomToken(32);
    const challenge = base64UrlEncode(await sha256(verifier));
    const flow: FlowState = { s: state, n: nonce, v: verifier, r: input.redirectUri };
    const signed = await this.deps.sessions.signValue('oidc-flow', flow, FLOW_TTL_SECONDS);
    if (!signed) throw new Error('session key unavailable');
    const auth = new URL(disc.authorization_endpoint);
    auth.searchParams.set('response_type', 'code');
    auth.searchParams.set('client_id', this.settings.clientId);
    auth.searchParams.set('redirect_uri', input.redirectUri);
    auth.searchParams.set('scope', this.settings.scopes);
    auth.searchParams.set('state', state);
    auth.searchParams.set('nonce', nonce);
    auth.searchParams.set('code_challenge', challenge);
    auth.searchParams.set('code_challenge_method', 'S256');
    // SameSite=Lax: the IdP returns via a top-level cross-site GET, which Lax allows.
    const cookie = serializeCookie(flowCookieName(input.secure), signed, {
      maxAge: FLOW_TTL_SECONDS,
      secure: input.secure,
      httpOnly: true,
      sameSite: 'Lax',
    });
    return { location: auth.toString(), cookie };
  }

  private markStateUsed(state: string): boolean {
    const nowSec = Math.floor(this.now() / 1000);
    for (const [s, exp] of this.usedStates) {
      if (exp <= nowSec) this.usedStates.delete(s);
    }
    if (this.usedStates.has(state)) return false;
    if (this.usedStates.size > 10_000) {
      const oldest = this.usedStates.keys().next().value;
      if (oldest !== undefined) this.usedStates.delete(oldest);
    }
    this.usedStates.set(state, nowSec + FLOW_TTL_SECONDS);
    return true;
  }

  async callback(url: URL, cookies: Map<string, string>): Promise<OidcCallbackResult> {
    const idpError = url.searchParams.get('error');
    if (idpError) return { ok: false, code: 'idp_error', detail: idpError.slice(0, 100) };
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');
    if (!code || !state) return { ok: false, code: 'missing_code' };

    const rawFlow = cookies.get(OIDC_FLOW_COOKIE_SECURE) ?? cookies.get(OIDC_FLOW_COOKIE);
    const flow = await this.deps.sessions.verifyValue<FlowState>('oidc-flow', rawFlow);
    if (!flow || typeof flow.s !== 'string' || !constantTimeEqual(flow.s, state)) {
      return { ok: false, code: 'state_mismatch' };
    }
    if (!this.markStateUsed(flow.s)) return { ok: false, code: 'state_mismatch', detail: 'state replayed' };

    let disc: Discovery;
    try {
      disc = await this.discovery();
    } catch (err) {
      return { ok: false, code: 'discovery_failed', detail: err instanceof Error ? err.message : String(err) };
    }

    let idToken: string;
    try {
      idToken = await this.exchange(disc, code, flow);
    } catch (err) {
      return { ok: false, code: 'exchange_failed', detail: err instanceof Error ? err.message : String(err) };
    }

    let payload: Record<string, unknown>;
    try {
      const verified = await verifyJwt(idToken, {
        getKey: (kid, alg) => this.jwks!.getKey(kid, alg),
        issuer: disc.issuer,
        audience: this.settings.clientId,
        authorizedParty: this.settings.clientId,
        nowSeconds: Math.floor(this.now() / 1000),
        clockSkewSeconds: CLOCK_SKEW_SECONDS,
      });
      payload = verified.payload;
    } catch (err) {
      return { ok: false, code: 'invalid_id_token', detail: err instanceof JwtError ? err.code : String(err) };
    }
    if (typeof payload.nonce !== 'string' || !constantTimeEqual(payload.nonce, flow.n)) {
      return { ok: false, code: 'nonce_mismatch' };
    }
    if (typeof payload.sub !== 'string' || !payload.sub) {
      return { ok: false, code: 'invalid_id_token', detail: 'missing sub' };
    }
    return this.mapIdentity(payload);
  }

  private async exchange(disc: Discovery, code: string, flow: FlowState): Promise<string> {
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: flow.r,
      client_id: this.settings.clientId,
      code_verifier: flow.v,
    });
    const headers: Record<string, string> = {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
    };
    const secret = this.settings.clientSecret;
    if (secret) {
      const methods = disc.token_endpoint_auth_methods_supported ?? ['client_secret_basic'];
      if (methods.includes('client_secret_basic')) {
        const basic = `${encodeURIComponent(this.settings.clientId)}:${encodeURIComponent(secret)}`;
        headers.authorization = `Basic ${btoa(basic)}`;
      } else {
        body.set('client_secret', secret);
      }
    }
    const res = await this.fetcher()(disc.token_endpoint, {
      method: 'POST',
      headers,
      body: body.toString(),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`token endpoint HTTP ${res.status}`);
    const json = (await res.json()) as { id_token?: unknown };
    if (typeof json.id_token !== 'string') throw new Error('token response has no id_token');
    return json.id_token;
  }

  /** Applies email_verified, allow rules and role mapping. */
  mapIdentity(payload: Record<string, unknown>): OidcCallbackResult {
    const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
    if (!email) return { ok: false, code: 'not_allowed', detail: 'ID token has no email claim' };
    const verified = payload.email_verified === true || payload.email_verified === 'true';
    if (!verified) return { ok: false, code: 'email_not_verified' };
    const { allowedEmails, allowedDomains, ownerEmails } = this.settings;
    const isOwner = ownerEmails.includes(email);
    const allowed = isOwner || allowedEmails.includes(email) || allowedDomains.includes(emailDomain(email));
    if (!allowed) return { ok: false, code: 'not_allowed' };
    const name = typeof payload.name === 'string' && payload.name.trim()
      ? payload.name.trim()
      : typeof payload.preferred_username === 'string' && payload.preferred_username.trim()
        ? payload.preferred_username.trim()
        : email;
    return {
      ok: true,
      identity: {
        subject: String(payload.sub),
        displayName: name,
        email,
        provider: 'oidc',
        roles: [isOwner ? 'owner' : this.settings.defaultRole],
      },
    };
  }
}
