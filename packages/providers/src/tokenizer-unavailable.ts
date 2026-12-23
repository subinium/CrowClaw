/**
 * Stand-in for the gpt-tokenizer encoding modules in bundles that choose to
 * ship without the BPE tables (v0.10.0). Alias
 * `gpt-tokenizer/encoding/cl100k_base` and `gpt-tokenizer/encoding/o200k_base`
 * to this file (e.g. wrangler.jsonc "alias") and the lazy import in
 * ./tokenizer.ts rejects, so token counts stay on the calibrated estimate.
 * See docs/perf-budget.md ("Runtime and bundle").
 */
throw new Error('gpt-tokenizer tables are not included in this bundle; token counts use the heuristic estimate');

export {};
