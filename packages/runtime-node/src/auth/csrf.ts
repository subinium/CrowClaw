/**
 * CSRF guard for ambient credentials. Bearer requests are exempt (a browser
 * cannot attach them cross-site); cookie, proxy-identity and loopback
 * requests with unsafe methods must prove they are same-origin.
 */

import { evaluateCsrf, parseAllowedOrigins, type CsrfDecision } from '@crowclaw/shared';
import type { AuthVia } from './identity.js';
import type { RequestNetwork } from './network.js';

const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** Routes that authenticate with their own signatures or are cross-site by design. */
export function isCsrfExemptPath(pathname: string): boolean {
  return pathname.startsWith('/webhooks/')
    || pathname === '/api/gateway/webhook'
    || pathname === '/api/auth/sso/callback';
}

export function checkCsrf(
  request: Request,
  pathname: string,
  via: AuthVia | null,
  net: RequestNetwork,
  allowedOriginsEnv: string | undefined,
): CsrfDecision {
  if (!UNSAFE_METHODS.has(request.method)) return { ok: true };
  if (via === null || via === 'bearer') return { ok: true };
  if (isCsrfExemptPath(pathname)) return { ok: true };
  return evaluateCsrf(request.headers, {
    expectedHosts: net.expectedHosts,
    allowedOrigins: parseAllowedOrigins(allowedOriginsEnv),
    // Local in-process / CLI callers send neither Origin nor Sec-Fetch-*;
    // browsers always send one, so only contrary evidence blocks them.
    strict: via !== 'local',
  });
}

/**
 * WebSocket handshakes are GETs, so the unsafe-method rule above does not
 * cover them. Browsers always send Origin on a handshake; when present it
 * must be ours unless the caller authenticated with a Bearer token.
 */
export function checkWebSocketOrigin(
  request: Request,
  via: AuthVia | null,
  net: RequestNetwork,
  allowedOriginsEnv: string | undefined,
): CsrfDecision {
  if (via === 'bearer') return { ok: true };
  if (request.headers.get('origin') === null) return { ok: true };
  return evaluateCsrf(request.headers, {
    expectedHosts: net.expectedHosts,
    allowedOrigins: parseAllowedOrigins(allowedOriginsEnv),
    strict: false,
  });
}
