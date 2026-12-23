/**
 * Tailscale identity (opt-in via CROWCLAW_AUTH_TAILSCALE=1).
 *
 * Two sources:
 *  - `tailscale serve` identity headers (Tailscale-User-Login / -Name),
 *    trusted only when the TCP peer is loopback (tailscaled proxies from
 *    127.0.0.1) and the request is not a Funnel request (Funnel traffic comes
 *    from the public internet and carries no tailnet identity).
 *  - An injected `whois(remoteAddr)` lookup (tailscaled LocalAPI) for direct
 *    binds on the tailnet address, where the peer IP itself identifies the node.
 */

import { envFlag, envList } from './config.js';
import { parseRole, type Identity } from './identity.js';
import type { RequestNetwork } from './network.js';

export interface TailscaleWhoisResult {
  login: string;
  displayName?: string;
  tags?: string[];
}

export type TailscaleWhois = (remoteAddr: string) => Promise<TailscaleWhoisResult | null>;

export interface TailscaleSettings {
  enabled: boolean;
  allowedLogins: string[];
  ownerLogins: string[];
  defaultRole: 'operator' | 'viewer';
}

export function readTailscaleSettings(env: Record<string, string | undefined>): TailscaleSettings {
  return {
    enabled: envFlag(env.CROWCLAW_AUTH_TAILSCALE),
    allowedLogins: envList(env.CROWCLAW_TAILSCALE_ALLOWED_LOGINS),
    ownerLogins: envList(env.CROWCLAW_TAILSCALE_OWNER_LOGINS),
    defaultRole: parseRole(env.CROWCLAW_TAILSCALE_DEFAULT_ROLE, 'operator') === 'viewer' ? 'viewer' : 'operator',
  };
}

/** Decodes RFC 2047 `=?utf-8?q?...?=` / `=?utf-8?b?...?=` words tailscaled uses for non-ASCII names. */
export function decodeMimeWord(value: string): string {
  return value.replace(/=\?utf-8\?([qb])\?([^?]*)\?=/gi, (_match, enc: string, text: string) => {
    try {
      if (enc.toLowerCase() === 'b') {
        const bin = atob(text);
        return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
      }
      const bytes: number[] = [];
      const src = text.replace(/_/g, ' ');
      for (let i = 0; i < src.length; i += 1) {
        if (src[i] === '=' && /^[0-9a-f]{2}$/i.test(src.slice(i + 1, i + 3))) {
          bytes.push(parseInt(src.slice(i + 1, i + 3), 16));
          i += 2;
        } else {
          bytes.push(src.charCodeAt(i) & 0xff);
        }
      }
      return new TextDecoder().decode(Uint8Array.from(bytes));
    } catch {
      return text;
    }
  });
}

function sanitizeLogin(value: string | null | undefined): string | null {
  const login = value?.trim().toLowerCase();
  if (!login || login.length > 320 || /[\s<>]/.test(login)) return null;
  return login;
}

function toIdentity(login: string, displayName: string | undefined, settings: TailscaleSettings): Identity | null {
  if (settings.allowedLogins.length > 0 && !settings.allowedLogins.includes(login) && !settings.ownerLogins.includes(login)) {
    return null;
  }
  const owner = settings.ownerLogins.includes(login);
  return {
    subject: login,
    ...(displayName ? { displayName: displayName.slice(0, 200) } : {}),
    ...(login.includes('@') ? { email: login } : {}),
    provider: 'tailscale',
    roles: [owner ? 'owner' : settings.defaultRole],
  };
}

export class TailscaleIdentityResolver {
  private whoisFn: TailscaleWhois | null;
  private readonly now: () => number;
  private readonly whoisCache = new Map<string, { at: number; value: TailscaleWhoisResult | null }>();

  constructor(options: { whois?: TailscaleWhois; now?: () => number } = {}) {
    this.whoisFn = options.whois ?? null;
    this.now = options.now ?? Date.now;
  }

  setWhois(fn: TailscaleWhois | null): void {
    this.whoisFn = fn;
    this.whoisCache.clear();
  }

  hasWhois(): boolean {
    return this.whoisFn !== null;
  }

  async resolve(request: Request, net: RequestNetwork, settings: TailscaleSettings): Promise<Identity | null> {
    if (!settings.enabled) return null;
    const headers = request.headers;
    // Funnel requests are public-internet traffic: never trust identity on them.
    if (headers.has('tailscale-funnel-request')) return null;

    const headerLogin = headers.get('tailscale-user-login');
    if (headerLogin !== null) {
      // Only tailscaled's local proxy may assert identity; require a real
      // loopback socket peer (in-process callers carry no peer address).
      if (net.peer === null || !net.peerIsLoopback) return null;
      const login = sanitizeLogin(headerLogin);
      if (!login) return null;
      const name = headers.get('tailscale-user-name');
      return toIdentity(login, name ? decodeMimeWord(name).trim() : undefined, settings);
    }

    // Direct tailnet bind: identify the peer node via LocalAPI whois.
    if (!this.whoisFn || net.peer === null || net.peerIsLoopback || net.proxied) return null;
    const result = await this.lookup(net.peer);
    if (!result) return null;
    // Tagged nodes are machines, not people.
    if (result.tags && result.tags.length > 0) return null;
    const login = sanitizeLogin(result.login);
    if (!login || login === 'tagged-devices') return null;
    return toIdentity(login, result.displayName, settings);
  }

  private async lookup(peer: string): Promise<TailscaleWhoisResult | null> {
    const cached = this.whoisCache.get(peer);
    if (cached && this.now() - cached.at < 60_000) return cached.value;
    let value: TailscaleWhoisResult | null = null;
    try {
      value = await this.whoisFn!(peer);
    } catch {
      value = null;
    }
    if (this.whoisCache.size > 1_000) this.whoisCache.clear();
    this.whoisCache.set(peer, { at: this.now(), value });
    return value;
  }
}
