export interface DurableObjectIdLike {
  toString(): string;
}

export interface DurableObjectStateLike {
  id: DurableObjectIdLike;
}

export interface DurableObjectStubLike {
  fetch(request: Request): Promise<Response>;
}

export interface DurableObjectNamespaceLike {
  idFromName(name: string): DurableObjectIdLike;
  get(id: DurableObjectIdLike): DurableObjectStubLike;
}

export interface D1StatementLike {
  first?<T>(): Promise<T | null>;
  all?<T>(): Promise<{ results: T[] }>;
  run?(): Promise<unknown>;
  bind(...values: unknown[]): {
    first<T>(): Promise<T | null>;
    all?<T>(): Promise<{ results: T[] }>;
    run(): Promise<unknown>;
  };
}

export interface D1DatabaseLike {
  prepare(query: string): D1StatementLike;
}

export interface R2ObjectLike {
  text(): Promise<string>;
}

export interface R2BucketLike {
  put(key: string, value: string, options?: Record<string, unknown>): Promise<unknown>;
  get(key: string): Promise<R2ObjectLike | null>;
}

// Node-only helpers (writeSecretAtomic) live at '@crowclaw/shared/node'.
export * from './jsonrpc.js';
export {
  constantTimeEqual,
  toBytes,
  bytesToHex,
  base64UrlEncode,
  base64UrlDecode,
  base64UrlDecodeToString,
  randomBytes,
  randomToken,
  sha256,
  hmacSha256,
  hmacSha256Hex,
  type BytesLike,
} from './crypto.js';
export {
  AUTH_ROLES,
  SESSION_COOKIE_NAME,
  SESSION_COOKIE_NAME_SECURE,
  LEGACY_AUTH_COOKIE_NAME,
  DEFAULT_SESSION_TTL_SECONDS,
  SESSION_ABSOLUTE_LIFETIME_SECONDS,
  SessionRevocationList,
  sessionCookieName,
  parseSessionTtl,
  deriveSessionKey,
  dashboardTokenFingerprint,
  deriveLegacyCookieValue,
  createSessionClaims,
  signSessionToken,
  verifySessionToken,
  shouldRefreshSession,
  refreshSessionClaims,
  parseCookies,
  serializeCookie,
  clearCookie,
  parseAllowedOrigins,
  evaluateCsrf,
  type AuthRole,
  type AuthProvider,
  type SessionClaims,
  type SessionVerifyFailure,
  type SessionVerifyResult,
  type CookieOptions,
  type CsrfDecision,
} from './session-token.js';

export * from './kernel.js';
