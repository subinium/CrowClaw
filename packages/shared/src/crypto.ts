/**
 * Runtime-agnostic crypto helpers (WebCrypto + TextEncoder only) shared by
 * the Node runtime, the Cloudflare Worker and the gateway adapters. Nothing
 * here may import `node:*`: the same module is bundled into Workers.
 */

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export type BytesLike = string | Uint8Array | ArrayBuffer;

export function toBytes(value: BytesLike): Uint8Array<ArrayBuffer> {
  if (typeof value === 'string') return encoder.encode(value);
  if (value instanceof Uint8Array) {
    // WebCrypto typings reject SharedArrayBuffer-backed views; copy those.
    return value.buffer instanceof ArrayBuffer ? (value as Uint8Array<ArrayBuffer>) : new Uint8Array(value);
  }
  return new Uint8Array(value);
}

/**
 * Constant-time equality over the UTF-8 bytes of both inputs.
 *
 * Compares byte lengths (not JS string lengths, which count UTF-16 code
 * units) and always walks the longer input, so multibyte input can neither
 * throw nor short-circuit. Lengths are not secret; contents are.
 */
export function constantTimeEqual(a: BytesLike, b: BytesLike): boolean {
  const left = toBytes(a);
  const right = toBytes(b);
  const length = Math.max(left.length, right.length);
  let diff = left.length ^ right.length;
  for (let i = 0; i < length; i += 1) {
    diff |= (left[i] ?? 0) ^ (right[i] ?? 0);
  }
  return diff === 0;
}

export function bytesToHex(bytes: Uint8Array | ArrayBuffer): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = '';
  for (const byte of view) out += byte.toString(16).padStart(2, '0');
  return out;
}

export function base64UrlEncode(input: BytesLike): string {
  const bytes = toBytes(input);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Decodes base64url (padding optional). Throws on malformed input. */
export function base64UrlDecode(input: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(input)) {
    throw new Error('invalid base64url');
  }
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (input.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

export function base64UrlDecodeToString(input: string): string {
  return decoder.decode(base64UrlDecode(input));
}

export function randomBytes(length: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(length);
  crypto.getRandomValues(out);
  return out;
}

/** Random URL-safe token with `bytes` bytes of entropy. */
export function randomToken(bytes = 32): string {
  return base64UrlEncode(randomBytes(bytes));
}

export async function sha256(data: BytesLike): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', toBytes(data)));
}

const hmacKeyCache = new Map<string, Promise<CryptoKey>>();
const HMAC_KEY_CACHE_LIMIT = 64;

async function importHmacKey(key: BytesLike): Promise<CryptoKey> {
  // Cache by key material so per-request session checks do not re-import.
  const cacheKey = bytesToHex(toBytes(key));
  let pending = hmacKeyCache.get(cacheKey);
  if (!pending) {
    pending = crypto.subtle.importKey('raw', toBytes(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    if (hmacKeyCache.size >= HMAC_KEY_CACHE_LIMIT) {
      const oldest = hmacKeyCache.keys().next().value;
      if (oldest !== undefined) hmacKeyCache.delete(oldest);
    }
    hmacKeyCache.set(cacheKey, pending);
  }
  return pending;
}

export async function hmacSha256(key: BytesLike, data: BytesLike): Promise<Uint8Array> {
  const cryptoKey = await importHmacKey(key);
  return new Uint8Array(await crypto.subtle.sign('HMAC', cryptoKey, toBytes(data)));
}

export async function hmacSha256Hex(key: BytesLike, data: BytesLike): Promise<string> {
  return bytesToHex(await hmacSha256(key, data));
}
