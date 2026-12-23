/**
 * Static serving for the single-file dashboard (v0.10.0).
 *
 * The dashboard HTML (~1.6 MB) used to be rewritten on every request to
 * inject a fresh CSP nonce into its inline scripts, and was sent uncompressed
 * with no validator. Since the document never changes within a process, the
 * script CSP now pins the sha256 hashes of its inline scripts (computed once),
 * which makes the body static: it gets a strong ETag (304 on revalidation) and
 * is precompressed once per encoding (br/gzip) on first use.
 */

import { createHash } from 'node:crypto';
import { brotliCompress, gzip, constants as zlibConstants } from 'node:zlib';

type Encoding = 'br' | 'gzip' | 'identity';
// ArrayBuffer-backed so the bytes are a valid Response body under strict lib types.
type Bytes = Uint8Array<ArrayBuffer>;

interface DashboardAsset {
  readonly csp: string;
  readonly etagBase: string;
  readonly identity: Bytes;
  gzip?: Promise<Bytes>;
  gzipReady?: Bytes;
  br?: Promise<Bytes>;
  brReady?: Bytes;
}

/**
 * Text content of every inline (non-`src`) `<script>` element, normalised the
 * way the HTML parser presents it to CSP hashing (CR/CRLF become LF, NUL
 * becomes U+FFFD), so the hashes match what the browser computes.
 */
export function extractInlineScripts(html: string): string[] {
  const scripts: string[] = [];
  const lower = html.toLowerCase();
  let i = 0;
  while (i < html.length) {
    const open = lower.indexOf('<script', i);
    if (open === -1) break;
    const afterName = open + '<script'.length;
    const next = lower[afterName];
    if (next !== '>' && next !== '/' && next !== ' ' && next !== '\t' && next !== '\n' && next !== '\r' && next !== '\f') {
      i = afterName;
      continue;
    }
    // Find the end of the start tag, skipping '>' inside quoted attribute values.
    let quote: string | null = null;
    let tagEnd = -1;
    for (let j = afterName; j < html.length; j++) {
      const ch = html[j];
      if (quote) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '>') {
        tagEnd = j;
        break;
      }
    }
    if (tagEnd === -1) break;
    const attrs = lower.slice(afterName, tagEnd);
    const close = lower.indexOf('</script', tagEnd + 1);
    const bodyEnd = close === -1 ? html.length : close;
    if (!/(?:^|[\s/])src\s*=/.test(attrs)) {
      scripts.push(html.slice(tagEnd + 1, bodyEnd).replace(/\r\n?/g, '\n').replace(/\0/g, '\uFFFD'));
    }
    i = close === -1 ? html.length : close + '</script'.length;
  }
  return scripts;
}

/** CSP source expression (`'sha256-…'`) for one inline script's text. */
export function cspHashSource(scriptText: string): string {
  return `'sha256-${createHash('sha256').update(scriptText, 'utf8').digest('base64')}'`;
}

/**
 * Dashboard CSP. Scripts: only the hashed inline scripts of this document
 * (no 'unsafe-inline', no remote origins). Styles keep 'unsafe-inline' because
 * Lit injects component styles at runtime. Fonts/styles are same-origin only:
 * the dashboard ships no third-party assets.
 */
export function dashboardCSP(scriptHashSources: readonly string[]): string {
  return [
    `default-src 'self'`,
    `script-src ${scriptHashSources.length > 0 ? scriptHashSources.join(' ') : `'none'`}`,
    `style-src 'self' 'unsafe-inline'`,
    `style-src-elem 'self' 'unsafe-inline'`,
    `font-src 'self' data:`,
    `img-src 'self' data:`,
    `connect-src 'self' ws: wss:`,
    `object-src 'none'`,
    `base-uri 'self'`,
    `frame-ancestors 'none'`,
  ].join('; ');
}

let cached: { html: string; asset: DashboardAsset } | undefined;

function getAsset(html: string): DashboardAsset {
  if (cached && cached.html === html) return cached.asset;
  const identity = new TextEncoder().encode(html);
  const asset: DashboardAsset = {
    csp: dashboardCSP(extractInlineScripts(html).map(cspHashSource)),
    etagBase: createHash('sha256').update(identity).digest('base64url').slice(0, 27),
    identity,
  };
  cached = { html, asset };
  return asset;
}

function compressGzip(asset: DashboardAsset): Promise<Bytes> {
  asset.gzip ??= new Promise<Bytes>((resolve, reject) => {
    gzip(asset.identity, { level: 9 }, (err, out) => (err ? reject(err) : resolve(new Uint8Array(out))));
  }).then((out) => (asset.gzipReady = out));
  return asset.gzip;
}

function compressBrotli(asset: DashboardAsset): Promise<Bytes> {
  // Quality 11 takes a few seconds for 1.6 MB, but runs once, off the event
  // loop (libuv thread pool), and saves ~20% over gzip on every later load.
  asset.br ??= new Promise<Bytes>((resolve, reject) => {
    brotliCompress(asset.identity, {
      params: {
        [zlibConstants.BROTLI_PARAM_QUALITY]: 11,
        [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
        [zlibConstants.BROTLI_PARAM_SIZE_HINT]: asset.identity.byteLength,
      },
    }, (err, out) => (err ? reject(err) : resolve(new Uint8Array(out))));
  }).then((out) => (asset.brReady = out));
  return asset.br;
}

/** Parse Accept-Encoding into the codings the client accepts (q > 0). */
export function acceptedEncodings(header: string | null): Set<string> {
  const accepted = new Set<string>();
  if (!header) return accepted;
  for (const part of header.split(',')) {
    const [rawName, ...params] = part.trim().split(';');
    const name = rawName?.trim().toLowerCase();
    if (!name) continue;
    const q = params.map((p) => p.trim().toLowerCase()).find((p) => p.startsWith('q='));
    if (q !== undefined && !(Number(q.slice(2)) > 0)) continue;
    accepted.add(name);
  }
  if (accepted.has('*')) {
    accepted.add('br');
    accepted.add('gzip');
  }
  return accepted;
}

function etagFor(asset: DashboardAsset, encoding: Encoding): string {
  // Strong validators must differ per content-coding (RFC 9110 8.8.3).
  return encoding === 'identity' ? `"${asset.etagBase}"` : `"${asset.etagBase}-${encoding}"`;
}

function matchesIfNoneMatch(header: string | null, asset: DashboardAsset): boolean {
  if (!header) return false;
  const known = new Set([etagFor(asset, 'identity'), etagFor(asset, 'gzip'), etagFor(asset, 'br')]);
  return header.split(',').some((tag) => {
    const t = tag.trim().replace(/^W\//, '');
    return t === '*' || known.has(t);
  });
}

async function pickEncoding(asset: DashboardAsset, accepted: Set<string>): Promise<{ encoding: Encoding; body: Bytes }> {
  if (accepted.has('br')) {
    if (asset.brReady) return { encoding: 'br', body: asset.brReady };
    // Kick off brotli in the background; serve gzip meanwhile if possible.
    const br = compressBrotli(asset);
    br.catch(() => {
      // Fall back to gzip/identity on later requests.
      asset.br = undefined;
    });
    if (!accepted.has('gzip')) {
      try {
        return { encoding: 'br', body: await br };
      } catch {
        return { encoding: 'identity', body: asset.identity };
      }
    }
  }
  if (accepted.has('gzip')) {
    try {
      return { encoding: 'gzip', body: await compressGzip(asset) };
    } catch {
      asset.gzip = undefined;
    }
  }
  return { encoding: 'identity', body: asset.identity };
}

/**
 * Serve the dashboard document with hash-based CSP, a strong ETag
 * (If-None-Match -> 304) and br/gzip negotiated from Accept-Encoding.
 */
export async function serveDashboardHtml(
  request: Request,
  html: string,
  extraHeaders: Record<string, string> = {},
): Promise<Response> {
  const asset = getAsset(html);
  const accepted = acceptedEncodings(request.headers.get('accept-encoding'));
  const baseHeaders: Record<string, string> = {
    'content-type': 'text/html; charset=utf-8',
    'Content-Security-Policy': asset.csp,
    'cache-control': 'no-cache',
    vary: 'Accept-Encoding',
    ...extraHeaders,
  };

  if (matchesIfNoneMatch(request.headers.get('if-none-match'), asset)) {
    const encoding: Encoding = accepted.has('br') && asset.brReady ? 'br' : accepted.has('gzip') ? 'gzip' : 'identity';
    return new Response(null, { status: 304, headers: { ...baseHeaders, etag: etagFor(asset, encoding) } });
  }

  const { encoding, body } = await pickEncoding(asset, accepted);
  const headers: Record<string, string> = {
    ...baseHeaders,
    etag: etagFor(asset, encoding),
    'content-length': String(body.byteLength),
  };
  if (encoding !== 'identity') headers['content-encoding'] = encoding;
  return new Response(body, { status: 200, headers });
}
