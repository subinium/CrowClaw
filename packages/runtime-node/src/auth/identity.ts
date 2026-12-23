import type { AuthProvider, AuthRole } from '@crowclaw/shared';

export type { AuthProvider, AuthRole };

export interface Identity {
  subject: string;
  displayName?: string;
  email?: string;
  provider: AuthProvider;
  roles: AuthRole[];
}

export type GatewayCallerScope = 'pairing' | 'operator' | 'owner';

/** How the request's identity was established. Drives CSRF strictness. */
export type AuthVia = 'bearer' | 'session' | 'legacy-cookie' | 'cf-access' | 'tailscale' | 'local';

const ROLE_RANK: Record<AuthRole, number> = { viewer: 0, operator: 1, owner: 2 };
const SCOPE_RANK: Record<GatewayCallerScope, number> = { pairing: 0, operator: 1, owner: 2 };

export function highestRole(roles: readonly AuthRole[]): AuthRole {
  let best: AuthRole = 'viewer';
  for (const role of roles) {
    if (ROLE_RANK[role] > ROLE_RANK[best]) best = role;
  }
  return best;
}

/** True when the identity holds `role` or a stronger one. */
export function hasRole(identity: Identity | null | undefined, role: AuthRole): boolean {
  if (!identity) return false;
  return ROLE_RANK[highestRole(identity.roles)] >= ROLE_RANK[role];
}

export function parseRole(value: string | undefined, fallback: AuthRole): AuthRole {
  const v = value?.trim().toLowerCase();
  return v === 'owner' || v === 'operator' || v === 'viewer' ? v : fallback;
}

export function callerScopeForIdentity(identity: Identity): GatewayCallerScope {
  const role = highestRole(identity.roles);
  return role === 'owner' ? 'owner' : role === 'operator' ? 'operator' : 'pairing';
}

export function parseCallerScopeHeader(value: string | null): GatewayCallerScope | null {
  return value === 'pairing' || value === 'operator' || value === 'owner' ? value : null;
}

/**
 * The self-asserted `x-crowclaw-caller-scope` header may only narrow the
 * scope derived from the authenticated identity, never widen it.
 */
export function narrowCallerScope(base: GatewayCallerScope, requested: GatewayCallerScope | null): GatewayCallerScope {
  if (!requested) return base;
  return SCOPE_RANK[requested] < SCOPE_RANK[base] ? requested : base;
}

export function isReadOnlyMethod(method: string): boolean {
  return method === 'GET' || method === 'HEAD';
}

/**
 * Routes whose mutation changes the security posture of the deployment
 * (credentials, providers, plugins, MCP servers, policies, remote access).
 * Operators can run the agent and its tools; only owners reconfigure it.
 */
export function isOwnerOnlyRoute(pathname: string, method: string): boolean {
  if (isReadOnlyMethod(method)) return false;
  return (
    pathname === '/api/mcp/connect'
    || pathname === '/api/mcp/disconnect'
    || pathname.startsWith('/api/mcp/servers')
    || pathname.startsWith('/api/plugins/')
    || pathname === '/api/providers/config'
    || pathname.startsWith('/api/config/')
    || pathname.startsWith('/api/security/')
    || pathname === '/api/gateway/pairing/approve'
    || pathname === '/api/gateway/telegram/webhook'
    || /^\/api\/gateway\/[^/]+\/(config|policy)$/.test(pathname)
    || /^\/api\/gateway\/[^/]+\/secret\/rotate$/.test(pathname)
  );
}

export type RoleDecision = { ok: true } | { ok: false; status: 403; error: string };

/**
 * Role gate applied after authentication. `dangerous` is the runtime's
 * dangerous-route classification (terminal, workspace mutation, ...).
 */
export function authorizeRole(identity: Identity, pathname: string, method: string, dangerous: boolean): RoleDecision {
  const role = highestRole(identity.roles);
  if (role === 'viewer') {
    if (!isReadOnlyMethod(method) || dangerous) {
      return { ok: false, status: 403, error: 'Forbidden: viewer role is read-only' };
    }
    return { ok: true };
  }
  if (role === 'operator' && isOwnerOnlyRoute(pathname, method)) {
    return { ok: false, status: 403, error: 'Forbidden: owner role required' };
  }
  return { ok: true };
}

/** Public projection returned by /api/auth/check and /api/auth/me. */
export function publicIdentity(identity: Identity): Identity {
  return {
    subject: identity.subject,
    provider: identity.provider,
    roles: [...identity.roles],
    ...(identity.displayName ? { displayName: identity.displayName } : {}),
    ...(identity.email ? { email: identity.email } : {}),
  };
}
