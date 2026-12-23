/**
 * v0.10.0 — static dashboard serving.
 *
 * The dashboard document is no longer rewritten per request with a CSP nonce.
 * Its script CSP pins sha256 hashes of the inline scripts, which makes the
 * body static: strong ETag + 304 revalidation and cached br/gzip variants.
 */

import { createHash } from 'node:crypto';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { JSDOM } from 'jsdom';
import { beforeAll, describe, expect, it } from 'vitest';
import { DASHBOARD_HTML } from '../packages/web/src/index.js';
import {
  acceptedEncodings,
  dashboardCSP,
  extractInlineScripts,
  serveDashboardHtml,
} from '../packages/runtime-node/src/dashboard-asset.js';

type Runtime = { fetch(request: Request): Promise<Response> };

function cspDirectives(csp: string): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const part of csp.split(';')) {
    const [name, ...values] = part.trim().split(/\s+/);
    if (name) map.set(name, values);
  }
  return map;
}

function sha256Source(text: string): string {
  return `'sha256-${createHash('sha256').update(text, 'utf8').digest('base64')}'`;
}

async function bodyBytes(res: Response): Promise<Buffer> {
  return Buffer.from(await res.arrayBuffer());
}

describe('dashboard serving through the Node runtime', () => {
  let runtime: Runtime;

  beforeAll(async () => {
    const { createNodeRuntime } = await import('../packages/runtime-node/src/index.js');
    runtime = createNodeRuntime({ configStorePath: null });
  });

  it('serves the document unmodified with a hash-based script CSP that matches every inline script', async () => {
    const res = await runtime.fetch(new Request('http://localhost/dashboard'));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-encoding')).toBeNull();
    expect(await res.text()).toBe(DASHBOARD_HTML);

    const csp = cspDirectives(res.headers.get('content-security-policy') ?? '');
    const scriptSrc = csp.get('script-src') ?? [];
    expect(scriptSrc.length).toBeGreaterThan(0);
    // Strict: only hash sources, no inline/nonce/remote escape hatches.
    for (const source of scriptSrc) expect(source).toMatch(/^'sha256-[A-Za-z0-9+/]+=*'$/);

    // Hash what the browser's HTML parser sees (independent of the server's extractor).
    const dom = new JSDOM(DASHBOARD_HTML);
    const inline = [...dom.window.document.querySelectorAll('script:not([src])')].map((s) => s.textContent ?? '');
    expect(inline.length).toBeGreaterThan(0);
    expect(new Set(scriptSrc)).toEqual(new Set(inline.map(sha256Source)));
  });

  it('allows no external script, style or font origins', async () => {
    const res = await runtime.fetch(new Request('http://localhost/'));
    const header = res.headers.get('content-security-policy') ?? '';
    expect(header).not.toMatch(/https?:\/\//);
    expect(header).not.toContain('cdnjs.cloudflare.com');
    expect(header).not.toContain('fonts.googleapis.com');
    expect(header).not.toContain('fonts.gstatic.com');
    const csp = cspDirectives(header);
    expect(csp.get('script-src')).not.toContain("'unsafe-inline'");
    expect(csp.get('script-src')).not.toContain("'unsafe-eval'");
    for (const directive of ['style-src', 'style-src-elem', 'font-src']) {
      for (const source of csp.get(directive) ?? []) {
        expect(["'self'", "'unsafe-inline'", 'data:']).toContain(source);
      }
    }
    // Security headers still present.
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
  });

  it('returns a strong ETag and 304 on If-None-Match', async () => {
    const first = await runtime.fetch(new Request('http://localhost/dashboard'));
    const etag = first.headers.get('etag');
    expect(etag).toMatch(/^"[A-Za-z0-9_-]+"$/);
    expect(first.headers.get('cache-control')).toBe('no-cache');

    const again = await runtime.fetch(new Request('http://localhost/'));
    expect(again.headers.get('etag')).toBe(etag);

    const revalidated = await runtime.fetch(new Request('http://localhost/dashboard', { headers: { 'if-none-match': etag! } }));
    expect(revalidated.status).toBe(304);
    expect((await bodyBytes(revalidated)).byteLength).toBe(0);
    expect(revalidated.headers.get('etag')).toBe(etag);
    expect(revalidated.headers.get('content-security-policy')).toBe(first.headers.get('content-security-policy'));

    const weak = await runtime.fetch(new Request('http://localhost/dashboard', { headers: { 'if-none-match': `"stale", W/${etag}` } }));
    expect(weak.status).toBe(304);

    const stale = await runtime.fetch(new Request('http://localhost/dashboard', { headers: { 'if-none-match': '"stale"' } }));
    expect(stale.status).toBe(200);
  });

  it('serves gzip when accepted, with Vary and an encoding-specific ETag', async () => {
    const res = await runtime.fetch(new Request('http://localhost/dashboard', { headers: { 'accept-encoding': 'gzip, deflate' } }));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-encoding')).toBe('gzip');
    expect(res.headers.get('vary')).toBe('Accept-Encoding');
    const body = await bodyBytes(res);
    expect(Number(res.headers.get('content-length'))).toBe(body.byteLength);
    expect(body.byteLength).toBeLessThan(Buffer.byteLength(DASHBOARD_HTML) / 2);
    expect(gunzipSync(body).toString('utf8')).toBe(DASHBOARD_HTML);

    const identity = await runtime.fetch(new Request('http://localhost/dashboard'));
    expect(res.headers.get('etag')).not.toBe(identity.headers.get('etag'));
    // Either variant's ETag revalidates.
    const revalidated = await runtime.fetch(new Request('http://localhost/dashboard', {
      headers: { 'accept-encoding': 'gzip', 'if-none-match': identity.headers.get('etag')! },
    }));
    expect(revalidated.status).toBe(304);
    expect(revalidated.headers.get('etag')).toBe(res.headers.get('etag'));
  });
});

describe('dashboard-asset helpers', () => {
  const html = [
    '<!DOCTYPE html><html><head>',
    '<script type="module" data-x="a>b">console.log("one");\r\nwindow.x = 1;</script>',
    '<script src="/remote.js"></script>',
    '<SCRIPT>console.log(\'two\')</SCRIPT>',
    '<scripts-not-a-tag></scripts-not-a-tag>',
    '</head><body>' + 'lorem ipsum dolor sit amet '.repeat(200) + '</body></html>',
  ].join('\n');

  it('extracts inline scripts the way the HTML parser presents them', () => {
    expect(extractInlineScripts(html)).toEqual(['console.log("one");\nwindow.x = 1;', "console.log('two')"]);
    const dom = new JSDOM(html);
    const parsed = [...dom.window.document.querySelectorAll('script:not([src])')].map((s) => s.textContent);
    expect(extractInlineScripts(html)).toEqual(parsed);
  });

  it('builds a CSP from hash sources and falls back to none', () => {
    expect(dashboardCSP([])).toContain("script-src 'none'");
    expect(dashboardCSP(["'sha256-abc='"])).toContain("script-src 'sha256-abc='");
  });

  it('parses Accept-Encoding with q-values and wildcards', () => {
    expect([...acceptedEncodings('gzip, deflate, br, zstd')]).toEqual(expect.arrayContaining(['gzip', 'br']));
    expect(acceptedEncodings('gzip;q=0, br;q=0.5').has('gzip')).toBe(false);
    expect(acceptedEncodings('gzip;q=0, br;q=0.5').has('br')).toBe(true);
    expect(acceptedEncodings('*').has('br')).toBe(true);
    expect(acceptedEncodings(null).size).toBe(0);
  });

  it('negotiates br, preferring a ready brotli body over gzip', async () => {
    const brOnly = await serveDashboardHtml(new Request('http://x/', { headers: { 'accept-encoding': 'br' } }), html);
    expect(brOnly.headers.get('content-encoding')).toBe('br');
    expect(brotliDecompressSync(await bodyBytes(brOnly)).toString('utf8')).toBe(html);

    // Brotli is now cached, so a browser-style header gets br, not gzip.
    const browser = await serveDashboardHtml(new Request('http://x/', { headers: { 'accept-encoding': 'gzip, deflate, br' } }), html);
    expect(browser.headers.get('content-encoding')).toBe('br');
    expect(browser.headers.get('etag')).toBe(brOnly.headers.get('etag'));

    const refused = await serveDashboardHtml(new Request('http://x/', { headers: { 'accept-encoding': 'br;q=0, gzip;q=0' } }), html);
    expect(refused.headers.get('content-encoding')).toBeNull();
    expect(await refused.text()).toBe(html);
  });
});
