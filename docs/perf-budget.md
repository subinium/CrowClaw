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
| v0.10.0 | 804,931 B | 188,520 B | 84 B |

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
