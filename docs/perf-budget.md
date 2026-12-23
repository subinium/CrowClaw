# Performance budget (v0.8.1)

## Targets
- **Initial JS bundle** ≤ 250 KB gzipped.
- **First contentful paint** < 1.5s on 4× CPU throttled.
- **Time-to-interactive** < 3s on 4× CPU throttled.
- **Streaming render** ≤ 60 frames/sec regardless of chunk arrival rate.
- **Idle network** ≤ 1 request/minute (no background polling).

## Dashboard bundle

The whole SPA (Lit, marked, DOMPurify, highlight.js, every view, all CSS)
is inlined by vite-plugin-singlefile into one HTML string,
`DASHBOARD_HTML` (`packages/web/src/generated.ts`). The runtime serves it
on every cold load, so its gzip size is the dashboard budget.

**Budget:** `gzip(DASHBOARD_HTML) < 217,000 B`, raw under 925,000 B,
and no third-party font origins. `tests/perf-budget.test.ts` enforces
this. The budget is the v0.10.0 measurement plus about 15%. Raise it in the
same PR that needs more, and say why.

| | Raw | Gzip | `dist/generated.d.ts` |
| --- | ---: | ---: | ---: |
| v0.9.0 | 1,612,422 B | 459,488 B | 1,757,015 B |
| v0.10.0 | 803,102 B | 188,439 B | 84 B |

Where the savings came from:
- **highlight.js core plus 15 grammars** (`ui/src/lib/highlight.ts`):
  javascript, typescript, json, bash, shell, python, go, rust, yaml, xml,
  css, sql, diff, markdown and plaintext, with their aliases and a few
  extras (scss, toml, postgres, ...). The old code imported the full
  `highlight.js` entry. Its dynamic `import()` did not split anything,
  because vite-plugin-singlefile inlines dynamic imports, so all ~190
  grammars shipped on every load. This was most of the win.
- **No Google Fonts.** System stacks cover Latin, Hangul and mono. This
  drops two third-party origins (fonts.googleapis.com, fonts.gstatic.com)
  and their render-blocking stylesheet. The runtime CSP can drop them too.
- **`export const DASHBOARD_HTML: string`.** Without the annotation, tsc
  emitted the whole page as a string-literal type into `generated.d.ts`.

The UI libraries are `devDependencies` of `@crowclaw/web`. They are
inlined at build time, and nothing resolves them at runtime.

### Inspecting the bundle

`node scripts/build-dashboard.mjs` prints the raw and gzip size of
`ui/dist/index.html`. For a per-module breakdown, run a one-off Vite build
with a `generateBundle` hook that sums `chunk.modules[id].renderedLength`
by package. As of v0.10.0 the largest contributors, pre-minification, are
the settings, chat and connect views (100-120 KB each), highlight.js
grammars (78 KB), marked (58 KB), @lit-labs/virtualizer (46 KB),
DOMPurify (46 KB) and the hljs core (38 KB).

After any UI change, rebuild before running the budget test. The test
reads the committed `generated.ts`, so a stale bundle measures old code.

## Rules enforced in v0.8.1 (#250)
- `lit-virtualizer` on session list / memory list / feedback log — long
  lists now render only the visible window.
- Stream delta batching — multiple SSE chunks coalesce into a single
  `requestAnimationFrame` flush so the assistant doesn't repaint per
  token.
- `highlight.js` highlighting is deferred until a code block mounts.
  (The v0.8.1 note claimed the library itself was lazy-fetched; it was
  not, because the single-file build inlines dynamic imports. See
  "Dashboard bundle" above for the v0.10.0 fix.)
- Status-pill polling dropped — was one `/api/diagnostics` request every
  30s; now event-driven (`system:status_changed`) plus on-popover-open
  refresh.

## Out of scope for v0.8.1
- Server-side rendering (the dashboard is a single-page Lit app).
- Sub-1s TTI on cold cache (would need code-splitting per route).
- Mobile performance budget — the dashboard is desktop-first by design.

## Runtime and bundle (v0.10.0)

Server-side budget: how much the CLI, the Node runtime and the Worker load
before doing useful work, and what the dashboard costs on the wire.

### Measurements

Before = v0.9.0, after = v0.10.0. Import times are the median of 15
interleaved runs of `await import(...)` in a fresh `node` process, from
`dist`; the CLI is wall time of the whole process.

| What | Before | After |
| --- | --- | --- |
| `import('@crowclaw/providers')` | 201 ms | 23 ms |
| `import('@crowclaw/runtime-node')` | 318 ms | 98 ms |
| `node packages/cli/dist/index.js --help` | 102 ms | 61 ms |
| Worker bundle (`wrangler deploy --dry-run`) | 5099 KiB / 1743 KiB gzip | 5086 KiB / 1740 KiB gzip |
| Worker bundle, tokenizer stub aliased (opt-in) | - | 1106 KiB / 219 KiB gzip |
| Dashboard `GET /` body, browser | 1,612,455 B, every request | 359,899 B br (458,215 B gzip) |
| Dashboard revalidation | full body | 304, empty body |

### Rules

- **Lazy BPE tables.** `@crowclaw/providers` imports the gpt-tokenizer
  tables (cl100k ~1.1 MB, o200k ~2.2 MB of JS) only through
  `preloadTokenizer()` / dynamic import, one encoding at a time.
  `countTokens()` stays synchronous: exact once loaded, a calibrated
  heuristic before (estimate / exact p5..p95 0.93..1.14 for 50+ token texts,
  worst observed 0.74..1.36; under 50 tokens, -4..+5 tokens). Node starts the
  load when an OpenAI-compatible provider is constructed; Workers on the first
  `countTokens()` call. Tests asserting exact counts `await preloadTokenizer()`.
- **No eager optional subsystems in runtime-node.** The embedded MCP/ACP
  servers (`@crowclaw/mcp-server`, `@crowclaw/acp`) load on the first
  `/api/mcp/server*` or `/api/acp/*` request; the code-bridge routes
  (`@crowclaw/sandbox-executor`, child-process bridge) on the first
  `/api/code/*`, `/api/node/exec` or `/api/python/exec` request.
  `tests/runtime-node-lazy-load.test.ts` checks the startup module graph.
- **Lean CLI bin.** `packages/cli/dist/index.js` (the bin) must not
  statically import command modules or package barrels it does not need for
  every command. The package entry is `dist/lib.js`, which re-exports the
  bin's exports plus the command modules. `--help` loads one file.
- **Static dashboard.** The dashboard CSP pins sha256 hashes of the inline
  scripts (computed once per process) instead of a per-request nonce, so the
  document is served as-is with a strong per-encoding ETag
  (`Cache-Control: no-cache`, `If-None-Match` -> 304) and br (quality 11,
  compressed once off the event loop) or gzip chosen by `Accept-Encoding`
  with `Vary: Accept-Encoding`. The CSP allows no third-party script, style
  or font origins.
- **Declared dependencies.** `tests/package-deps.test.ts` fails when a
  package imports another without declaring it, declares an unused
  `@crowclaw/*` dependency, or lacks the matching tsconfig reference.
  Packages verified free of import-time side effects set
  `"sideEffects": false` so the Worker bundler can drop unused modules.

### Worker bundle

esbuild (wrangler) inlines dynamic imports, so the tokenizer tables stay in
the Worker bundle (78% of it); since v0.10.0 they are evaluated on first use
instead of at isolate startup. To ship the Worker without them, alias both
encodings to the stub in `wrangler.jsonc`; the lazy load then rejects and
`countTokens()` keeps using the estimate:

```jsonc
"alias": {
  "gpt-tokenizer/encoding/cl100k_base": "./packages/providers/src/tokenizer-unavailable.ts",
  "gpt-tokenizer/encoding/o200k_base": "./packages/providers/src/tokenizer-unavailable.ts"
}
```

### Measuring

```bash
npm run build
# import time (repeat ~10x, take the median)
node --input-type=module -e "const t=performance.now(); await import('@crowclaw/runtime-node'); console.log(performance.now()-t)"
# CLI startup
time node packages/cli/dist/index.js --help
# Worker bundle size (never deploys)
npx wrangler deploy --dry-run --outdir /tmp/crowclaw-worker
```
