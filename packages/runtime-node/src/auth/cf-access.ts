/**
 * Cloudflare Access (opt-in via CROWCLAW_CF_ACCESS_TEAM_DOMAIN + _AUD).
 *
 * Access injects a signed `Cf-Access-Jwt-Assertion` header on every request
 * that passed its policy. We verify it against the team's JWKS, issuer and
 * application AUD, so the header cannot be forged by a caller that reaches
 * the origin directly.
 */

import { envList } from './config.js';
import { parseRole, type Identity } from './identity.js';
import { JwksCache, JwtError, verifyJwt, type FetchLike } from './jwt.js';

export interface CfAccessSettings {
  issuer: string;
  certsUrl: string;
  audience: string;
  ownerEmails: string[];
  defaultRole: 'operator' | 'viewer';
}

export type CfAccessSettingsResult =
  | { enabled: true; settings: CfAccessSettings }
  | { enabled: false; reason: string | null };

/** Accepts `team`, `team.cloudflareaccess.com` or `https://team.cloudflareaccess.com`. */
export function normalizeTeamDomain(value: string): string | null {
  let host = value.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  if (!host) return null;
  if (!host.includes('.')) host = `${host}.cloudflareaccess.com`;
  if (!/^[a-z0-9.-]+$/.test(host)) return null;
  return `https://${host}`;
}

export function readCfAccessSettings(env: Record<string, string | undefined>): CfAccessSettingsResult {
  const team = env.CROWCLAW_CF_ACCESS_TEAM_DOMAIN?.trim();
  if (!team) return { enabled: false, reason: null };
  const issuer = normalizeTeamDomain(team);
  if (!issuer) return { enabled: false, reason: 'CROWCLAW_CF_ACCESS_TEAM_DOMAIN is not a valid hostname' };
  const audience = env.CROWCLAW_CF_ACCESS_AUD?.trim();
  if (!audience) {
    return { enabled: false, reason: 'CROWCLAW_CF_ACCESS_AUD (the Access application AUD tag) is required' };
  }
  return {
    enabled: true,
    settings: {
      issuer,
      certsUrl: `${issuer}/cdn-cgi/access/certs`,
      audience,
      ownerEmails: envList(env.CROWCLAW_CF_ACCESS_OWNER_EMAILS),
      defaultRole: parseRole(env.CROWCLAW_CF_ACCESS_DEFAULT_ROLE, 'operator') === 'viewer' ? 'viewer' : 'operator',
    },
  };
}

export type CfAccessResult = { ok: true; identity: Identity; exp: number } | { ok: false; code: string };

export class CfAccessVerifier {
  private readonly jwks: JwksCache;
  private readonly cache = new Map<string, { identity: Identity; exp: number }>();

  constructor(readonly settings: CfAccessSettings, private readonly deps: { fetch?: () => FetchLike; now?: () => number; jwksRefetchCooldownMs?: number } = {}) {
    this.jwks = new JwksCache({
      url: settings.certsUrl,
      fetch: deps.fetch,
      now: deps.now,
      refetchCooldownMs: deps.jwksRefetchCooldownMs,
    });
  }

  private nowSeconds(): number {
    return Math.floor((this.deps.now ? this.deps.now() : Date.now()) / 1000);
  }

  async verify(assertion: string): Promise<CfAccessResult> {
    const now = this.nowSeconds();
    const cached = this.cache.get(assertion);
    if (cached && cached.exp > now) return { ok: true, identity: cached.identity, exp: cached.exp };
    try {
      const { payload } = await verifyJwt(assertion, {
        getKey: (kid, alg) => this.jwks.getKey(kid, alg),
        algorithms: ['RS256'],
        issuer: this.settings.issuer,
        audience: this.settings.audience,
        nowSeconds: now,
        clockSkewSeconds: 60,
      });
      const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
      // Service tokens carry `common_name` (the client id) instead of an email.
      const commonName = typeof payload.common_name === 'string' ? payload.common_name : '';
      const subject = email || commonName || (typeof payload.sub === 'string' ? payload.sub : '');
      if (!subject) return { ok: false, code: 'missing_subject' };
      const owner = email !== '' && this.settings.ownerEmails.includes(email);
      const identity: Identity = {
        subject,
        ...(email ? { email, displayName: email } : { displayName: commonName || subject }),
        provider: 'cf-access',
        roles: [owner ? 'owner' : this.settings.defaultRole],
      };
      const exp = typeof payload.exp === 'number' ? payload.exp : now + 60;
      if (this.cache.size > 500) this.cache.clear();
      this.cache.set(assertion, { identity, exp });
      return { ok: true, identity, exp };
    } catch (err) {
      return { ok: false, code: err instanceof JwtError ? err.code : 'verify_failed' };
    }
  }
}
