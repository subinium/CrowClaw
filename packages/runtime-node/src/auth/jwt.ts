/**
 * Minimal JWS (compact) verifier over WebCrypto with a JWKS cache. Used for
 * OIDC ID tokens and Cloudflare Access assertions. Zero dependencies and no
 * `node:*` imports so it can move to a shared package later.
 */

import { base64UrlDecode, base64UrlDecodeToString } from '@crowclaw/shared';

export type JwtAlgorithm = 'RS256' | 'RS384' | 'RS512' | 'PS256' | 'PS384' | 'PS512' | 'ES256' | 'ES384' | 'EdDSA';

export const DEFAULT_JWT_ALGORITHMS: readonly JwtAlgorithm[] = ['RS256', 'RS384', 'RS512', 'PS256', 'PS384', 'PS512', 'ES256', 'ES384', 'EdDSA'];

export interface JwtHeader {
  alg: string;
  kid?: string;
  typ?: string;
  [key: string]: unknown;
}

export interface JwtPayload {
  iss?: string;
  sub?: string;
  aud?: string | string[];
  exp?: number;
  nbf?: number;
  iat?: number;
  nonce?: string;
  azp?: string;
  [key: string]: unknown;
}

export interface Jwk {
  kty: string;
  kid?: string;
  alg?: string;
  use?: string;
  crv?: string;
  n?: string;
  e?: string;
  x?: string;
  y?: string;
  [key: string]: unknown;
}

export type JwtErrorCode =
  | 'malformed'
  | 'unsupported_alg'
  | 'unknown_key'
  | 'bad_signature'
  | 'issuer'
  | 'audience'
  | 'expired'
  | 'not_yet_valid'
  | 'issued_in_future'
  | 'azp';

export class JwtError extends Error {
  constructor(public readonly code: JwtErrorCode, message?: string) {
    super(message ?? code);
    this.name = 'JwtError';
  }
}

type ImportParams = RsaHashedImportParams | EcKeyImportParams | Algorithm;
type VerifyParams = AlgorithmIdentifier | RsaPssParams | EcdsaParams;

function algorithmParams(alg: JwtAlgorithm): { importParams: ImportParams; verifyParams: VerifyParams; kty: string; crv?: string } {
  switch (alg) {
    case 'RS256':
    case 'RS384':
    case 'RS512':
      return {
        importParams: { name: 'RSASSA-PKCS1-v1_5', hash: `SHA-${alg.slice(2)}` },
        verifyParams: { name: 'RSASSA-PKCS1-v1_5' },
        kty: 'RSA',
      };
    case 'PS256':
    case 'PS384':
    case 'PS512': {
      const bits = Number(alg.slice(2));
      return {
        importParams: { name: 'RSA-PSS', hash: `SHA-${bits}` },
        verifyParams: { name: 'RSA-PSS', saltLength: bits / 8 },
        kty: 'RSA',
      };
    }
    case 'ES256':
      return {
        importParams: { name: 'ECDSA', namedCurve: 'P-256' },
        verifyParams: { name: 'ECDSA', hash: 'SHA-256' },
        kty: 'EC',
        crv: 'P-256',
      };
    case 'ES384':
      return {
        importParams: { name: 'ECDSA', namedCurve: 'P-384' },
        verifyParams: { name: 'ECDSA', hash: 'SHA-384' },
        kty: 'EC',
        crv: 'P-384',
      };
    case 'EdDSA':
      return { importParams: { name: 'Ed25519' }, verifyParams: { name: 'Ed25519' }, kty: 'OKP', crv: 'Ed25519' };
  }
}

function isSupportedAlg(alg: string, allowed: readonly JwtAlgorithm[]): alg is JwtAlgorithm {
  return (allowed as readonly string[]).includes(alg);
}

function jwkMatchesAlg(jwk: Jwk, alg: JwtAlgorithm): boolean {
  const params = algorithmParams(alg);
  if (jwk.kty !== params.kty) return false;
  if (params.crv && jwk.crv !== params.crv) return false;
  if (jwk.alg && jwk.alg !== alg) return false;
  if (jwk.use && jwk.use !== 'sig') return false;
  return true;
}

async function importJwk(jwk: Jwk, alg: JwtAlgorithm): Promise<CryptoKey> {
  const { importParams } = algorithmParams(alg);
  const { kty, n, e, crv, x, y } = jwk;
  const cleaned: JsonWebKey = { kty, ...(n ? { n } : {}), ...(e ? { e } : {}), ...(crv ? { crv } : {}), ...(x ? { x } : {}), ...(y ? { y } : {}) };
  return crypto.subtle.importKey('jwk', cleaned, importParams, false, ['verify']);
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface JwksCacheOptions {
  url: string;
  fetch?: () => FetchLike;
  now?: () => number;
  /** How long a fetched key set is trusted before a routine refresh. */
  ttlMs?: number;
  /** Minimum gap between refetches triggered by an unknown `kid`. */
  refetchCooldownMs?: number;
  timeoutMs?: number;
}

/**
 * Caches a JWKS document. An unknown `kid` triggers a refetch (handles IdP
 * key rotation) but at most once per cooldown window, so a flood of tokens
 * with random kids cannot turn into a flood of outbound requests.
 */
export class JwksCache {
  private keys: Jwk[] = [];
  private fetchedAt = 0;
  private lastAttemptAt = Number.NEGATIVE_INFINITY;
  private inflight: Promise<void> | null = null;
  private readonly imported = new Map<string, Promise<CryptoKey>>();
  fetchCount = 0;

  constructor(private readonly options: JwksCacheOptions) {}

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private async refresh(): Promise<void> {
    if (this.inflight) return this.inflight;
    this.lastAttemptAt = this.now();
    this.inflight = (async () => {
      const fetcher = this.options.fetch ? this.options.fetch() : (globalThis.fetch as FetchLike);
      this.fetchCount += 1;
      const res = await fetcher(this.options.url, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000),
      });
      if (!res.ok) throw new Error(`JWKS fetch failed: HTTP ${res.status}`);
      const body = (await res.json()) as { keys?: unknown };
      if (!Array.isArray(body.keys)) throw new Error('JWKS document has no keys array');
      this.keys = body.keys.filter((k): k is Jwk => !!k && typeof k === 'object' && typeof (k as Jwk).kty === 'string');
      this.fetchedAt = this.now();
      this.imported.clear();
    })().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private find(kid: string | undefined, alg: JwtAlgorithm): Jwk | null {
    const candidates = this.keys.filter((k) => jwkMatchesAlg(k, alg));
    if (kid !== undefined) return candidates.find((k) => k.kid === kid) ?? null;
    return candidates.length === 1 ? candidates[0]! : null;
  }

  async getKey(kid: string | undefined, alg: JwtAlgorithm): Promise<CryptoKey | null> {
    const ttl = this.options.ttlMs ?? 60 * 60 * 1000;
    const cooldown = this.options.refetchCooldownMs ?? 30_000;
    const canAttempt = (): boolean => this.now() - this.lastAttemptAt >= cooldown;
    const stale = this.fetchedAt === 0 || this.now() - this.fetchedAt > ttl;
    if (stale && (this.inflight || canAttempt())) {
      // A failed refresh keeps serving the previous key set, if any.
      try { await this.refresh(); } catch { /* fall through to cached keys */ }
    }
    let jwk = this.find(kid, alg);
    if (!jwk && (this.inflight || canAttempt())) {
      try { await this.refresh(); } catch { return null; }
      jwk = this.find(kid, alg);
    }
    if (!jwk) return null;
    const cacheKey = `${jwk.kid ?? ''}:${alg}:${jwk.n ?? jwk.x ?? ''}`;
    let pending = this.imported.get(cacheKey);
    if (!pending) {
      pending = importJwk(jwk, alg).catch((err: unknown) => {
        this.imported.delete(cacheKey);
        throw err;
      });
      this.imported.set(cacheKey, pending);
    }
    return pending;
  }
}

export interface VerifyJwtOptions {
  getKey: (kid: string | undefined, alg: JwtAlgorithm) => Promise<CryptoKey | null>;
  algorithms?: readonly JwtAlgorithm[];
  issuer?: string;
  audience?: string;
  /** When set, `azp` must equal it if present, and is required for multi-audience tokens. */
  authorizedParty?: string;
  nowSeconds?: number;
  clockSkewSeconds?: number;
  /** Require `exp` (default true). */
  requireExp?: boolean;
}

export function decodeJwt(token: string): { header: JwtHeader; payload: JwtPayload; signingInput: string; signature: Uint8Array } {
  if (typeof token !== 'string' || token.length > 16_384) throw new JwtError('malformed');
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) throw new JwtError('malformed');
  try {
    const header = JSON.parse(base64UrlDecodeToString(parts[0])) as JwtHeader;
    const payload = JSON.parse(base64UrlDecodeToString(parts[1])) as JwtPayload;
    if (!header || typeof header !== 'object' || typeof header.alg !== 'string') throw new Error('bad header');
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('bad payload');
    return { header, payload, signingInput: `${parts[0]}.${parts[1]}`, signature: base64UrlDecode(parts[2]) };
  } catch (err) {
    if (err instanceof JwtError) throw err;
    throw new JwtError('malformed');
  }
}

export async function verifyJwt(token: string, options: VerifyJwtOptions): Promise<{ header: JwtHeader; payload: JwtPayload }> {
  const { header, payload, signingInput, signature } = decodeJwt(token);
  const allowed = options.algorithms ?? DEFAULT_JWT_ALGORITHMS;
  // Rejects `none` and every HMAC alg: a public JWKS must never act as an HMAC secret.
  if (!isSupportedAlg(header.alg, allowed)) throw new JwtError('unsupported_alg', `unsupported alg ${header.alg}`);
  const alg = header.alg;
  const kid = typeof header.kid === 'string' ? header.kid : undefined;
  let key: CryptoKey | null = null;
  try {
    key = await options.getKey(kid, alg);
  } catch {
    key = null;
  }
  if (!key) throw new JwtError('unknown_key', `no key for kid ${kid ?? '(none)'}`);
  const { verifyParams } = algorithmParams(alg);
  let valid = false;
  try {
    valid = await crypto.subtle.verify(verifyParams, key, signature as Uint8Array<ArrayBuffer>, new TextEncoder().encode(signingInput));
  } catch {
    valid = false;
  }
  if (!valid) throw new JwtError('bad_signature');

  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const skew = options.clockSkewSeconds ?? 60;
  if (options.issuer !== undefined && payload.iss !== options.issuer) throw new JwtError('issuer');
  if (options.audience !== undefined) {
    const aud = Array.isArray(payload.aud) ? payload.aud : payload.aud !== undefined ? [payload.aud] : [];
    if (!aud.includes(options.audience)) throw new JwtError('audience');
    if (options.authorizedParty !== undefined) {
      if (payload.azp !== undefined && payload.azp !== options.authorizedParty) throw new JwtError('azp');
      if (aud.length > 1 && payload.azp === undefined) throw new JwtError('azp');
    }
  }
  if (typeof payload.exp !== 'number') {
    if (options.requireExp !== false) throw new JwtError('expired', 'missing exp');
  } else if (payload.exp + skew <= now) {
    throw new JwtError('expired');
  }
  if (typeof payload.nbf === 'number' && payload.nbf - skew > now) throw new JwtError('not_yet_valid');
  if (typeof payload.iat === 'number' && payload.iat - skew > now) throw new JwtError('issued_in_future');
  return { header, payload };
}
