/**
 * API client for CrowClaw dashboard.
 *
 * Authentication is handled entirely by the server-issued HttpOnly session
 * cookie (`crowclaw_session`, or `__Host-crowclaw_session` over https). The
 * raw dashboard token is never stored in the browser (sessionStorage /
 * localStorage) or sent on every request, because:
 *   - HttpOnly cookies survive XSS that reaches JS-accessible storage
 *   - Tokens in Authorization headers or query strings leak into logs,
 *     proxies, and Referer headers
 */

import { getCurrentLocale } from './i18n.js';
import type { TranslationKey } from './i18n.js';

export const getAuthToken = (): null => null;

export const setAuthToken = (_token: string | null): void => {
  // Intentionally a no-op. Server owns auth state via HttpOnly cookie.
};

/**
 * Sign out: the server revokes the session and expires every auth cookie.
 * Failures are swallowed because the UI state transition must continue
 * regardless of the network response.
 */
export const logout = async (): Promise<void> => {
  try {
    await fetch(`${location.origin}/api/auth/logout`, {
      method: 'POST',
      credentials: 'same-origin',
    });
  } catch {
    /* best-effort logout */
  }
};

/** Fire-and-forget variant kept for existing callers. */
export const clearAuthToken = (): void => {
  void logout();
};

export interface ApiOptions extends RequestInit {
  /** Skip JSON parsing and return raw Response */
  raw?: boolean;
}

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly statusText: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/**
 * In-flight GETs keyed by locale + path. Views mounted at startup ask for the
 * same resources (tools, personas, provider config, status) at the same
 * moment; they share one request instead of each spending rate-limit budget.
 * Only concurrent calls are merged: nothing is cached after the response.
 */
const inflightGets = new Map<string, Promise<unknown>>();

export const api = async <T = unknown>(path: string, options?: ApiOptions): Promise<T> => {
  const method = (options?.method ?? 'GET').toUpperCase();
  const coalesce = method === 'GET' && !options?.raw && !options?.signal && options?.body == null && options?.headers == null;
  if (!coalesce) return request<T>(path, options);
  const key = `${getCurrentLocale()} ${path}`;
  const pending = inflightGets.get(key);
  // Joiners get their own copy so one caller mutating the result can't
  // affect another.
  if (pending) return structuredClone(await pending) as T;
  const promise = request<T>(path, options).finally(() => inflightGets.delete(key));
  inflightGets.set(key, promise);
  return promise;
};

const request = async <T>(path: string, options?: ApiOptions): Promise<T> => {
  const { raw, ...fetchOpts } = options ?? {};
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'x-crowclaw-locale': getCurrentLocale(),
    ...(fetchOpts.headers as Record<string, string>),
  };

  const response = await fetch(`${location.origin}${path}`, {
    ...fetchOpts,
    headers,
    credentials: 'same-origin',
  });

  if (response.status === 401) {
    document.dispatchEvent(new CustomEvent('crowclaw:auth-required'));
    throw new ApiError('Unauthorized', 401, response.statusText);
  }

  if (!response.ok) {
    let errorMessage = `HTTP ${response.status} ${response.statusText}`;
    try {
      const body = await response.json();
      // Standard envelope is `{ error: { code, message } }`. Some legacy routes
      // still emit `{ error: 'string' }`, so fall back to that. Reading the
      // structured shape first avoids rendering '[object Object]' in the UI.
      if (body?.error) {
        if (typeof body.error === 'object' && typeof body.error.message === 'string') {
          errorMessage = body.error.message;
        } else if (typeof body.error === 'string') {
          errorMessage = body.error;
        }
      }
    } catch {
      // Response is not JSON — use status text
    }
    throw new ApiError(errorMessage, response.status, response.statusText);
  }

  if (raw) {
    return response as unknown as T;
  }

  return response.json() as Promise<T>;
};

export type AuthRole = 'owner' | 'operator' | 'viewer';
export type AuthProviderName = 'token' | 'oidc' | 'tailscale' | 'cf-access' | 'local';

export interface AuthIdentity {
  subject: string;
  displayName?: string;
  email?: string;
  provider: AuthProviderName;
  roles: AuthRole[];
}

export interface AuthMethods {
  token: boolean;
  oidc: boolean;
  tailscale: boolean;
  cfAccess: boolean;
}

export interface AuthStatus {
  authenticated: boolean;
  identity?: AuthIdentity;
  methods: AuthMethods;
  sso?: { providerName: string; startUrl: string };
  expiresAt?: string;
}

export const SSO_START_PATH = '/api/auth/sso/start';
export const AUTH_ERROR_PARAM = 'auth_error';

/** Older runtimes answer `{ authenticated }` only (or `{ ok }` on Workers); assume token auth. */
const FALLBACK_METHODS: AuthMethods = { token: true, oidc: false, tailscale: false, cfAccess: false };

export const normalizeAuthStatus = (raw: unknown): AuthStatus => {
  const body = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const authenticated = body.authenticated === true || (body.authenticated === undefined && body.ok === true);
  const m = (body.methods && typeof body.methods === 'object' ? body.methods : null) as Partial<AuthMethods> | null;
  const methods: AuthMethods = m
    ? { token: m.token === true, oidc: m.oidc === true, tailscale: m.tailscale === true, cfAccess: m.cfAccess === true }
    : { ...FALLBACK_METHODS };
  const status: AuthStatus = { authenticated, methods };
  const identity = body.identity as AuthIdentity | undefined;
  if (identity && typeof identity.subject === 'string' && Array.isArray(identity.roles)) status.identity = identity;
  const sso = body.sso as AuthStatus['sso'] | undefined;
  if (methods.oidc && sso && typeof sso.providerName === 'string') {
    // Only follow same-origin start URLs.
    const startUrl = typeof sso.startUrl === 'string' && sso.startUrl.startsWith('/') && !sso.startUrl.startsWith('//')
      ? sso.startUrl
      : SSO_START_PATH;
    status.sso = { providerName: sso.providerName, startUrl };
  }
  if (typeof body.expiresAt === 'string') status.expiresAt = body.expiresAt;
  return status;
};

/** Current auth status. Never throws: network failures read as signed out. */
export const fetchAuthStatus = async (): Promise<AuthStatus> => {
  try {
    return normalizeAuthStatus(await api<unknown>('/api/auth/check', { method: 'GET' }));
  } catch {
    return { authenticated: false, methods: { ...FALLBACK_METHODS } };
  }
};

/**
 * Check if user is authenticated via cookie.
 */
export const checkAuth = async (): Promise<boolean> => (await fetchAuthStatus()).authenticated;

/**
 * Verify token and obtain auth. On success the server issues an HttpOnly
 * cookie and we throw the raw token away immediately.
 */
export const verifyToken = async (token: string): Promise<boolean> => {
  try {
    const data = await api<{ ok: boolean }>('/api/auth/verify', {
      method: 'POST',
      body: JSON.stringify({ token }),
    });
    return data.ok === true;
  } catch {
    return false;
  }
};

/**
 * Reads `?auth_error=<code>` left by the SSO callback redirect and returns
 * the URL without it, so a reload does not show the error again.
 */
export const takeAuthErrorFromUrl = (href: string): { code: string | null; cleanUrl: string | null } => {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return { code: null, cleanUrl: null };
  }
  const raw = url.searchParams.get(AUTH_ERROR_PARAM);
  if (raw === null) return { code: null, cleanUrl: null };
  url.searchParams.delete(AUTH_ERROR_PARAM);
  const code = /^[a-z_]{1,40}$/.test(raw) ? raw : 'unknown';
  return { code, cleanUrl: `${url.pathname}${url.search}${url.hash}` };
};

const AUTH_ERROR_KEYS: Record<string, TranslationKey> = {
  not_allowed: 'auth.error.notAllowed',
  email_not_verified: 'auth.error.emailNotVerified',
  state_mismatch: 'auth.error.stateMismatch',
  nonce_mismatch: 'auth.error.stateMismatch',
  sso_disabled: 'auth.error.ssoDisabled',
  rate_limited: 'auth.error.rateLimited',
  idp_error: 'auth.error.idpError',
};

/** Maps an `auth_error` code to a translation key (unknown codes get a generic message). */
export const authErrorKey = (code: string): TranslationKey => AUTH_ERROR_KEYS[code] ?? 'auth.error.generic';

export const identityLabel = (identity: AuthIdentity): string =>
  identity.displayName?.trim() || identity.email || identity.subject;

/** Up to two initials for the header chip. */
export const identityInitials = (identity: AuthIdentity): string => {
  const label = identityLabel(identity).replace(/@.*$/, '');
  const words = label.split(/[\s._-]+/).filter(Boolean);
  const letters = words.length >= 2 ? `${words[0]![0]}${words[1]![0]}` : label.slice(0, 2);
  return letters.toUpperCase() || '?';
};

export const providerLabelKey = (provider: AuthProviderName): TranslationKey => {
  switch (provider) {
    case 'oidc': return 'auth.provider.oidc';
    case 'tailscale': return 'auth.provider.tailscale';
    case 'cf-access': return 'auth.provider.cfAccess';
    case 'local': return 'auth.provider.local';
    default: return 'auth.provider.token';
  }
};

export const roleLabelKey = (role: AuthRole): TranslationKey =>
  role === 'owner' ? 'auth.role.owner' : role === 'operator' ? 'auth.role.operator' : 'auth.role.viewer';
