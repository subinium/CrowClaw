/**
 * Dashboard weight budget. DASHBOARD_HTML is the entire SPA (JS, CSS,
 * markup) inlined into one string, and the runtime serves it on every cold
 * load, so its gzip size is the number that matters.
 *
 * Budget = size measured after the v0.10.0 slimming (system fonts, curated
 * highlight.js) + ~15% headroom. See docs/perf-budget.md, "Dashboard". If a
 * change needs more, raise the budget in the same PR and say why there.
 *
 * Note: this reads the committed packages/web/src/generated.ts. If it fails
 * right after a UI change, run `node scripts/build-dashboard.mjs` first;
 * a stale bundle measures the old code.
 */
import { gzipSync } from 'node:zlib';
import { describe, it, expect } from 'vitest';
import { DASHBOARD_HTML } from '../packages/web/src/index.js';

/** Measured 188,439 B gzip (803,102 B raw) on 2026-12-23. */
const DASHBOARD_GZIP_BUDGET_BYTES = 217_000;
const DASHBOARD_RAW_BUDGET_BYTES = 925_000;

describe('dashboard perf budget', () => {
  it(`gzip(DASHBOARD_HTML) stays under ${DASHBOARD_GZIP_BUDGET_BYTES} bytes`, () => {
    const gz = gzipSync(DASHBOARD_HTML).length;
    expect(
      gz,
      `dashboard is ${gz} B gzip; budget ${DASHBOARD_GZIP_BUDGET_BYTES} B (rebuild with node scripts/build-dashboard.mjs if stale)`,
    ).toBeLessThan(DASHBOARD_GZIP_BUDGET_BYTES);
  });

  it(`raw DASHBOARD_HTML stays under ${DASHBOARD_RAW_BUDGET_BYTES} bytes`, () => {
    const raw = Buffer.byteLength(DASHBOARD_HTML, 'utf8');
    expect(raw, `dashboard is ${raw} B raw; budget ${DASHBOARD_RAW_BUDGET_BYTES} B`).toBeLessThan(
      DASHBOARD_RAW_BUDGET_BYTES,
    );
  });

  it('does not load web fonts from a third-party origin', () => {
    expect(DASHBOARD_HTML).not.toContain('fonts.googleapis.com');
    expect(DASHBOARD_HTML).not.toContain('fonts.gstatic.com');
  });
});
