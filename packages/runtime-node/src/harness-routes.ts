/**
 * Harness document routes (`/api/harness*`). Delegated from
 * route-handlers.ts by a single hook call; auth is enforced upstream because
 * `/api/harness` is listed in DANGEROUS_ROUTES (writes need the dashboard
 * token, or localhost dev mode like the other dashboard config routes).
 *
 *   GET    /api/harness            current document (ETag)
 *   PUT    /api/harness            full replace (If-Match optional)
 *   PATCH  /api/harness            { ops: [...] } move/toggle/set/add/remove
 *   POST   /api/harness/validate   validate a document, returns diff vs current
 *   GET    /api/harness/export     document as a file download
 *   POST   /api/harness/import     apply a document (?dryRun=1 returns the diff only)
 */

import type { ProviderAdapter } from '@crowclaw/core';
import type { RuntimeConfigStore } from './config-store.js';
import {
  applyHarnessDocument,
  applyHarnessOps,
  buildHarnessDocument,
  diffHarnessDocuments,
  validateHarnessDocument,
  type HarnessDeps,
  type HarnessDocument,
} from './harness.js';

export const HARNESS_ROUTE_PREFIX = '/api/harness';
const MAX_HARNESS_BODY_BYTES = 1024 * 1024;

export interface HarnessRouteSources {
  configStore: RuntimeConfigStore;
  skillRegistry: {
    resolveAll(): Array<{ skill: { manifest: { name: string; category?: string; always?: boolean } }; enabled: boolean }>;
    getDisplayTitle?(slug: string): string | undefined;
    toggleSkill?(slug: string, enabled: boolean): void;
  };
  tools: { list(): Array<{ name: string }> };
  toolsetPresets: Map<string, { name: string; description?: string; toolNames: string[] }>;
  provider: () => ProviderAdapter;
}

/** Adapt the route handler's runtime objects to the narrow HarnessDeps view. */
export function createHarnessDeps(sources: HarnessRouteSources): HarnessDeps {
  return {
    configStore: sources.configStore,
    listSkills: () => sources.skillRegistry.resolveAll().map(({ skill }) => ({
      slug: skill.manifest.name,
      name: sources.skillRegistry.getDisplayTitle?.(skill.manifest.name) ?? skill.manifest.name,
      source: skill.manifest.category ?? 'builtin',
      always: skill.manifest.always === true,
    })),
    listToolNames: () => sources.tools.list().map((t) => t.name),
    listBuiltInToolsets: () => [...sources.toolsetPresets.values()].map((t) => ({
      name: t.name,
      description: t.description,
      toolNames: [...t.toolNames],
    })),
    defaultPrimaryModel: () => {
      const provider = sources.provider() as ProviderAdapter & { getModel?: () => string };
      const model = typeof provider.getModel === 'function' ? provider.getModel() : undefined;
      return model || sources.configStore.getProviderConfig()?.primary?.model || null;
    },
    setSkillEnabled: (slug, enabled) => sources.skillRegistry.toggleSkill?.(slug, enabled),
  };
}

/** Weak revision tag so the studio can detect edits made elsewhere (409 on mismatch). */
export function harnessEtag(doc: HarnessDocument): string {
  const text = JSON.stringify(doc);
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `"h-${hash.toString(16)}"`;
}

function errorResponse(status: number, code: string, message: string, extra: Record<string, unknown> = {}): Response {
  return Response.json({ ok: false, error: { code, message }, ...extra }, { status });
}

async function readBody(request: Request): Promise<{ ok: true; value: unknown } | { ok: false; response: Response }> {
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > MAX_HARNESS_BODY_BYTES) {
    return { ok: false, response: errorResponse(413, 'BODY_TOO_LARGE', `Harness documents are limited to ${MAX_HARNESS_BODY_BYTES} bytes`) };
  }
  const text = await request.text();
  if (text.length > MAX_HARNESS_BODY_BYTES) {
    return { ok: false, response: errorResponse(413, 'BODY_TOO_LARGE', `Harness documents are limited to ${MAX_HARNESS_BODY_BYTES} bytes`) };
  }
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch (err: unknown) {
    return { ok: false, response: errorResponse(400, 'INVALID_JSON', `Body is not valid JSON: ${err instanceof Error ? err.message : String(err)}`) };
  }
}

function checkIfMatch(request: Request, current: HarnessDocument): Response | null {
  const expected = request.headers.get('if-match');
  if (!expected || expected === '*') return null;
  if (expected !== harnessEtag(current)) {
    return errorResponse(409, 'HARNESS_CONFLICT', 'The harness changed since it was loaded; reload and re-apply your edits');
  }
  return null;
}

async function validateAndApply(input: unknown, deps: HarnessDeps, current: HarnessDocument, opts: { dryRun?: boolean } = {}): Promise<Response> {
  const result = validateHarnessDocument(input, deps, current);
  if (!result.valid || !result.document) {
    return errorResponse(400, 'HARNESS_INVALID', result.errors[0] ? `${result.errors[0].path}: ${result.errors[0].message}` : 'Invalid harness document', {
      errors: result.errors,
      warnings: result.warnings,
    });
  }
  const diff = diffHarnessDocuments(current, result.document);
  if (opts.dryRun) {
    return Response.json({ ok: true, dryRun: true, diff, warnings: result.warnings, document: result.document });
  }
  await applyHarnessDocument(result.document, deps);
  const document = buildHarnessDocument(deps);
  return Response.json(
    { ok: true, document, diff, warnings: result.warnings },
    { headers: { etag: harnessEtag(document) } },
  );
}

/** Returns a Response for harness paths, or null so the caller keeps routing. */
export async function handleHarnessRoutes(request: Request, url: URL, deps: HarnessDeps): Promise<Response | null> {
  const path = url.pathname;
  if (path !== HARNESS_ROUTE_PREFIX && !path.startsWith(`${HARNESS_ROUTE_PREFIX}/`)) return null;
  const method = request.method;

  if (path === HARNESS_ROUTE_PREFIX) {
    if (method === 'GET') {
      const document = buildHarnessDocument(deps);
      return Response.json(document, { headers: { etag: harnessEtag(document) } });
    }
    if (method === 'PUT') {
      const body = await readBody(request);
      if (!body.ok) return body.response;
      const current = buildHarnessDocument(deps);
      return checkIfMatch(request, current) ?? validateAndApply(body.value, deps, current);
    }
    if (method === 'PATCH') {
      const body = await readBody(request);
      if (!body.ok) return body.response;
      const current = buildHarnessDocument(deps);
      const conflict = checkIfMatch(request, current);
      if (conflict) return conflict;
      const ops = (body.value as { ops?: unknown } | null)?.ops;
      const patched = applyHarnessOps(current, ops);
      if (!patched.ok) {
        return errorResponse(400, 'HARNESS_PATCH_INVALID', patched.errors[0] ? `${patched.errors[0].path}: ${patched.errors[0].message}` : 'Invalid ops', {
          errors: patched.errors,
          warnings: [],
        });
      }
      return validateAndApply(patched.document, deps, current);
    }
    return errorResponse(405, 'METHOD_NOT_ALLOWED', `${method} is not supported on ${path}`);
  }

  if (path === `${HARNESS_ROUTE_PREFIX}/validate` && method === 'POST') {
    const body = await readBody(request);
    if (!body.ok) return body.response;
    const current = buildHarnessDocument(deps);
    const result = validateHarnessDocument(body.value, deps, current);
    return Response.json({
      valid: result.valid,
      errors: result.errors,
      warnings: result.warnings,
      ...(result.document ? { diff: diffHarnessDocuments(current, result.document), document: result.document } : {}),
    });
  }

  if (path === `${HARNESS_ROUTE_PREFIX}/export` && method === 'GET') {
    const document = buildHarnessDocument(deps);
    const stamp = new Date().toISOString().slice(0, 10);
    return new Response(`${JSON.stringify(document, null, 2)}\n`, {
      status: 200,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'content-disposition': `attachment; filename="crowclaw-harness-${stamp}.json"`,
        etag: harnessEtag(document),
      },
    });
  }

  if (path === `${HARNESS_ROUTE_PREFIX}/import` && method === 'POST') {
    const body = await readBody(request);
    if (!body.ok) return body.response;
    const dryRunParam = url.searchParams.get('dryRun');
    const dryRun = dryRunParam === '1' || dryRunParam === 'true';
    const current = buildHarnessDocument(deps);
    return validateAndApply(body.value, deps, current, { dryRun });
  }

  return errorResponse(404, 'NOT_FOUND', `No harness route for ${method} ${path}`);
}
