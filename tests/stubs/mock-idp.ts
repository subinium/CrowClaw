/**
 * In-process OpenID Provider for auth tests: discovery, JWKS, token endpoint
 * and an `authorize()` helper that plays the browser + login page. Keys are
 * generated with WebCrypto (RSA RS256 and EC ES256).
 */

import { base64UrlEncode, sha256 } from '../../packages/shared/src/crypto.js';

export type MockAlg = 'RS256' | 'ES256';

export interface MockKey {
  kid: string;
  alg: MockAlg;
  privateKey: CryptoKey;
  publicJwk: JsonWebKey & { kid: string; alg: string; use: string };
}

export async function generateMockKey(kid: string, alg: MockAlg): Promise<MockKey> {
  const pair = alg === 'RS256'
    ? await crypto.subtle.generateKey(
      { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
      true,
      ['sign', 'verify'],
    )
    : await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  return { kid, alg, privateKey: pair.privateKey, publicJwk: { ...jwk, kid, alg, use: 'sig' } };
}

export async function signJwt(key: MockKey, payload: Record<string, unknown>, headerOverrides: Record<string, unknown> = {}): Promise<string> {
  const header = { alg: key.alg, kid: key.kid, typ: 'JWT', ...headerOverrides };
  const signingInput = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(JSON.stringify(payload))}`;
  const params = key.alg === 'RS256' ? { name: 'RSASSA-PKCS1-v1_5' } : { name: 'ECDSA', hash: 'SHA-256' };
  const signature = await crypto.subtle.sign(params, key.privateKey, new TextEncoder().encode(signingInput));
  return `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`;
}

interface PendingCode {
  nonce: string;
  challenge: string;
  redirectUri: string;
  claims: Record<string, unknown>;
}

export interface MockIdpOptions {
  issuer?: string;
  clientId?: string;
  clientSecret?: string;
  keys: MockKey[];
  now?: () => number;
}

export class MockIdp {
  readonly issuer: string;
  readonly clientId: string;
  readonly clientSecret?: string;
  keys: MockKey[];
  /** Key used to sign the next ID token. */
  signingKid: string;
  readonly requests: string[] = [];
  readonly tokenRequests: Array<{ body: URLSearchParams; authorization: string | null }> = [];
  private readonly codes = new Map<string, PendingCode>();
  private readonly now: () => number;

  constructor(options: MockIdpOptions) {
    this.issuer = options.issuer ?? 'https://idp.test';
    this.clientId = options.clientId ?? 'crowclaw-client';
    this.clientSecret = options.clientSecret;
    this.keys = options.keys;
    this.signingKid = options.keys[0]!.kid;
    this.now = options.now ?? Date.now;
  }

  count(suffix: string): number {
    return this.requests.filter((url) => url.endsWith(suffix)).length;
  }

  /** Simulates the user signing in at the IdP; returns the callback URL. */
  authorize(location: string, claims: Record<string, unknown> = {}, overrides: { state?: string } = {}): string {
    const url = new URL(location);
    const code = `code-${Math.random().toString(36).slice(2)}`;
    const redirectUri = url.searchParams.get('redirect_uri')!;
    this.codes.set(code, {
      nonce: url.searchParams.get('nonce')!,
      challenge: url.searchParams.get('code_challenge')!,
      redirectUri,
      claims,
    });
    const callback = new URL(redirectUri);
    callback.searchParams.set('code', code);
    callback.searchParams.set('state', overrides.state ?? url.searchParams.get('state')!);
    return callback.toString();
  }

  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    this.requests.push(url);
    if (url === `${this.issuer}/.well-known/openid-configuration`) {
      return Response.json({
        issuer: this.issuer,
        authorization_endpoint: `${this.issuer}/authorize`,
        token_endpoint: `${this.issuer}/token`,
        jwks_uri: `${this.issuer}/jwks`,
        token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
      });
    }
    if (url === `${this.issuer}/jwks`) {
      return Response.json({ keys: this.keys.map((k) => k.publicJwk) });
    }
    if (url === `${this.issuer}/token` && init?.method === 'POST') {
      const body = new URLSearchParams(String(init.body));
      const headers = new Headers(init.headers);
      this.tokenRequests.push({ body, authorization: headers.get('authorization') });
      const pending = this.codes.get(body.get('code') ?? '');
      if (!pending) return Response.json({ error: 'invalid_grant' }, { status: 400 });
      this.codes.delete(body.get('code')!);
      const verifier = body.get('code_verifier') ?? '';
      if (base64UrlEncode(await sha256(verifier)) !== pending.challenge) {
        return Response.json({ error: 'invalid_grant', error_description: 'pkce' }, { status: 400 });
      }
      if (body.get('redirect_uri') !== pending.redirectUri) {
        return Response.json({ error: 'invalid_grant', error_description: 'redirect_uri' }, { status: 400 });
      }
      const key = this.keys.find((k) => k.kid === this.signingKid)!;
      const nowSec = Math.floor(this.now() / 1000);
      const idToken = await signJwt(key, {
        iss: this.issuer,
        aud: this.clientId,
        sub: 'user-123',
        email: 'alice@example.com',
        email_verified: true,
        name: 'Alice Example',
        nonce: pending.nonce,
        iat: nowSec,
        exp: nowSec + 300,
        ...pending.claims,
      });
      return Response.json({ access_token: 'at', token_type: 'Bearer', id_token: idToken });
    }
    return new Response('not found', { status: 404 });
  };
}

/** Collects every Set-Cookie into a `name=value` map (Max-Age=0 removes). */
export function applySetCookies(jar: Map<string, string>, response: Response): Map<string, string> {
  for (const raw of response.headers.getSetCookie()) {
    const [pair, ...attrs] = raw.split(';');
    const idx = pair!.indexOf('=');
    const name = pair!.slice(0, idx).trim();
    const value = pair!.slice(idx + 1).trim();
    if (attrs.some((a) => a.trim().toLowerCase() === 'max-age=0')) jar.delete(name);
    else jar.set(name, value);
  }
  return jar;
}

export function cookieHeader(jar: Map<string, string>): string {
  return [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
}
