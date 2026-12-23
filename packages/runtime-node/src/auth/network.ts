/**
 * Network facts about a request that the auth layer relies on. The Node host
 * adapters set `x-crowclaw-remote-addr` from the socket (stripping any
 * client-supplied value). In-process callers (tests, CLI `runtime.fetch`)
 * omit it and are treated as the local operator.
 */

/** Headers that mean a proxy (or a client pretending to be one) sits in front. */
const PROXY_HEADERS = [
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'forwarded',
  'x-real-ip',
  'tailscale-user-login',
  'tailscale-user-name',
  'tailscale-user-profile-pic',
  'tailscale-funnel-request',
  'cf-access-jwt-assertion',
  'cf-connecting-ip',
  'cf-ray',
  'true-client-ip',
];

export function normalizeAddress(ip: string): string {
  const noZone = ip.split('%')[0] ?? ip;
  const unbracketed = noZone.replace(/^\[(.*)\]$/, '$1');
  const mapped = unbracketed.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  return (mapped ? mapped[1]! : unbracketed).toLowerCase();
}

export function isLoopbackAddress(ip: string): boolean {
  const addr = normalizeAddress(ip);
  return addr === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(addr);
}

/** Loopback IPs plus the `localhost` name family (RFC 6761). */
export function isLoopbackHostname(hostname: string): boolean {
  const host = normalizeAddress(hostname);
  return host === 'localhost' || host.endsWith('.localhost') || isLoopbackAddress(host);
}

/** Splits a Host header value into hostname (brackets removed) and port. */
export function splitHostHeader(value: string): { hostname: string; port: string | null } {
  const trimmed = value.trim().toLowerCase();
  const v6 = trimmed.match(/^\[([^\]]+)\](?::(\d+))?$/);
  if (v6) return { hostname: v6[1]!, port: v6[2] ?? null };
  const idx = trimmed.lastIndexOf(':');
  if (idx > -1 && trimmed.indexOf(':') === idx) {
    return { hostname: trimmed.slice(0, idx), port: trimmed.slice(idx + 1) || null };
  }
  return { hostname: trimmed, port: null };
}

export function hasProxyHeaders(headers: Headers): boolean {
  return PROXY_HEADERS.some((name) => headers.has(name));
}

export interface RequestNetwork {
  /** The runtime is bound to a loopback interface. */
  bindIsLoopback: boolean;
  /** Socket peer from the host adapter; null for in-process requests. */
  peer: string | null;
  /** Peer is loopback (in-process requests count as loopback). */
  peerIsLoopback: boolean;
  /** Forwarding / identity-proxy headers are present. */
  proxied: boolean;
  /**
   * The caller is the local operator: loopback bind, loopback peer, not
   * proxied, and (when present) a loopback Host header so DNS-rebinding
   * pages cannot borrow local privileges.
   */
  local: boolean;
  /** Effective scheme is https (URL or a trusted X-Forwarded-Proto). */
  secure: boolean;
  /** host[:port] values a same-origin browser request may carry in Origin. */
  expectedHosts: string[];
}

export interface AnalyzeNetworkOptions {
  bindHostname: string;
  /** Existing trusted-proxy decision for a peer address (trustProxy + CROWCLAW_TRUSTED_PROXIES). */
  isTrustedProxy?: (peer: string) => boolean;
  /** Extra hosts that count as local / same-origin (public URL, allowed origins). */
  extraHosts?: string[];
}

export function analyzeRequestNetwork(request: Request, url: URL, options: AnalyzeNetworkOptions): RequestNetwork {
  const headers = request.headers;
  const rawPeer = headers.get('x-crowclaw-remote-addr');
  const peer = rawPeer ? normalizeAddress(rawPeer) : null;
  const peerIsLoopback = peer === null || isLoopbackAddress(peer);
  const bindIsLoopback = isLoopbackHostname(options.bindHostname);
  const proxied = hasProxyHeaders(headers);
  // Forwarded metadata is honored from loopback reverse proxies (tailscale
  // serve, a local Caddy) and from explicitly trusted proxies.
  const trustForwarded = peerIsLoopback || (peer !== null && options.isTrustedProxy?.(peer) === true);

  const forwardedProto = headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
  const secure = url.protocol === 'https:' || (trustForwarded && forwardedProto === 'https');

  const extraHosts = (options.extraHosts ?? []).map((h) => h.toLowerCase());
  const hostHeader = headers.get('host');
  const expectedHosts = new Set<string>([url.host.toLowerCase(), ...extraHosts]);
  if (hostHeader) expectedHosts.add(hostHeader.trim().toLowerCase());
  if (trustForwarded) {
    const forwardedHost = headers.get('x-forwarded-host')?.split(',')[0]?.trim().toLowerCase();
    if (forwardedHost) expectedHosts.add(forwardedHost);
  }

  let hostIsLocal = true;
  if (hostHeader) {
    const { hostname } = splitHostHeader(hostHeader);
    hostIsLocal = isLoopbackHostname(hostname)
      || extraHosts.some((h) => splitHostHeader(h).hostname === hostname);
  }

  return {
    bindIsLoopback,
    peer,
    peerIsLoopback,
    proxied,
    local: bindIsLoopback && peerIsLoopback && !proxied && hostIsLocal,
    secure,
    expectedHosts: [...expectedHosts],
  };
}
