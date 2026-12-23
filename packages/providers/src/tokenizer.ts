/**
 * Lazy BPE token counting for OpenAI-compatible providers (v0.10.0).
 *
 * The `gpt-tokenizer` rank tables are large (cl100k_base ~1.1 MB, o200k_base
 * ~2.2 MB of JS) and used to be imported statically, so every process that
 * touched `@crowclaw/providers` (CLI, Node runtime, Worker isolate) paid for
 * parsing and evaluating both tables at startup. They are now loaded through
 * dynamic imports, one encoding at a time, only when something asks for them.
 *
 * `countTextTokens()` stays synchronous so `ProviderAdapter.countTokens()` keeps
 * its contract: it is exact once the encoding is loaded and falls back to a
 * calibrated heuristic before that (see `estimateTextTokens`).
 */

export type TokenizerEncoding = 'cl100k' | 'o200k';

type TokenCounter = (text: string) => number;

const ALL_ENCODINGS: readonly TokenizerEncoding[] = ['cl100k', 'o200k'];

// Count special-token literals (e.g. "<|endoftext|>") in user content as plain
// text, the way the API bills them. gpt-tokenizer's default throws instead,
// which used to make countTokens() blow up on such messages.
const PLAIN_TEXT = { disallowedSpecial: new Set<string>() };

const counters: Partial<Record<TokenizerEncoding, TokenCounter>> = {};
const inflight: Partial<Record<TokenizerEncoding, Promise<void>>> = {};
const warmed = new Set<TokenizerEncoding>();

function importEncoding(encoding: TokenizerEncoding): Promise<TokenCounter> {
  // Literal specifiers on purpose: bundlers (wrangler/esbuild) can still see
  // and include the tables, but defer evaluating them until first use.
  if (encoding === 'o200k') {
    return import('gpt-tokenizer/encoding/o200k_base').then((m) => (text: string) => m.encode(text, PLAIN_TEXT).length);
  }
  return import('gpt-tokenizer/encoding/cl100k_base').then((m) => (text: string) => m.encode(text, PLAIN_TEXT).length);
}

function loadEncoding(encoding: TokenizerEncoding): Promise<void> {
  if (counters[encoding]) return Promise.resolve();
  const pending = inflight[encoding];
  if (pending) return pending;
  const next = importEncoding(encoding).then(
    (counter) => {
      counters[encoding] = counter;
    },
    (err: unknown) => {
      // Allow an explicit preloadTokenizer() call to retry after a failure.
      delete inflight[encoding];
      throw err;
    },
  );
  inflight[encoding] = next;
  return next;
}

/**
 * Load the BPE table(s) for `encoding` (default: both). Resolves once
 * `countTextTokens()` / `OpenAICompatibleProvider.countTokens()` are exact for
 * that encoding; rejects if the table cannot be imported. Idempotent, so it
 * doubles as the readiness promise tests await before asserting exact counts.
 */
export function preloadTokenizer(encoding?: TokenizerEncoding | readonly TokenizerEncoding[]): Promise<void> {
  const list = encoding === undefined ? ALL_ENCODINGS : typeof encoding === 'string' ? [encoding] : encoding;
  return Promise.all(list.map(loadEncoding)).then(() => undefined);
}

/** True once `encoding` is loaded and token counts for it are exact. */
export function isTokenizerLoaded(encoding: TokenizerEncoding): boolean {
  return counters[encoding] !== undefined;
}

/**
 * Fire-and-forget preload. Attempted at most once per encoding per process so
 * a runtime that cannot load the table (e.g. a bundle that stubs it out) does
 * not retry on every call; failures leave the heuristic in place.
 */
export function warmTokenizer(encoding: TokenizerEncoding): void {
  if (counters[encoding] || warmed.has(encoding)) return;
  warmed.add(encoding);
  loadEncoding(encoding).catch(() => {
    // Heuristic counts remain in effect.
  });
}

/** Synchronous counter for `encoding`, or `undefined` while it is not loaded. */
export function getLoadedTokenCounter(encoding: TokenizerEncoding): TokenCounter | undefined {
  return counters[encoding];
}

// ---------------------------------------------------------------------------
// Heuristic estimate (used until the table is loaded)
// ---------------------------------------------------------------------------

/**
 * Per-encoding coefficients fitted against gpt-tokenizer@3.4.0 on ~2.3k text
 * samples (Markdown/prose, TypeScript, JSON, Korean, Japanese, Chinese,
 * Russian, Spanish/German/French, Arabic, Vietnamese, Greek, Hindi).
 *
 * Measured ratio estimate / exact, both encodings:
 * - texts of 50+ tokens: p5 0.93, median 1.04, p95 1.14 on the held-out
 *   third; worst cases over all samples 0.74 (base64-heavy JSON such as
 *   lockfile integrity hashes) and 1.36.
 * - texts under 50 tokens: p5..p95 absolute error -4..+5 tokens.
 * The fit penalises underestimates harder, so the median is slightly high:
 * an estimate that runs high compacts context a little early rather than
 * overflowing the window.
 */
interface HeuristicCoefficients {
  /** Latin word length (letters) that still counts as a single token. */
  readonly wordChars: number;
  /** Letters per extra token beyond `wordChars`. */
  readonly extraCharsPerToken: number;
  /** Extra tokens per accented/extended Latin letter. */
  readonly extendedLatin: number;
  /** Tokens per letter for scripts BPE splits more finely. */
  readonly hangul: number;
  readonly han: number;
  readonly kana: number;
  readonly cyrillic: number;
  readonly arabicHebrew: number;
  readonly otherLetter: number;
  /** Tokens for a leading punctuation char glued to a word (e.g. "(foo"). */
  readonly leadingPunct: number;
  /** Extra tokens per char in a punctuation run beyond the first. */
  readonly punctRun: number;
}

const COEFFICIENTS: Record<TokenizerEncoding, HeuristicCoefficients> = {
  cl100k: {
    wordChars: 8.59,
    extraCharsPerToken: 7.02,
    extendedLatin: 1.09,
    hangul: 1.08,
    han: 1.08,
    kana: 1.01,
    cyrillic: 0.43,
    arabicHebrew: 0.83,
    otherLetter: 0.89,
    leadingPunct: 0.3,
    punctRun: 0.07,
  },
  o200k: {
    wordChars: 10.49,
    extraCharsPerToken: 4.76,
    extendedLatin: 0,
    hangul: 0.63,
    han: 0.76,
    kana: 0.71,
    cyrillic: 0.24,
    arabicHebrew: 0.3,
    otherLetter: 0.29,
    leadingPunct: 0.32,
    punctRun: 0.07,
  },
};

// Approximation of the cl100k/o200k pre-tokenizer split: contractions, words
// (with one optional leading non-letter), 1-3 digit groups, punctuation runs,
// newline runs and whitespace runs.
const PIECE_RE = /'(?:[sdmt]|ll|ve|re)|[^\r\n\p{L}\p{N}]?\p{L}+|\p{N}{1,3}| ?[^\s\p{L}\p{N}]+[\r\n]*|\s*[\r\n]+|\s+(?!\S)|\s+/gu;
const HAS_LETTER_RE = /\p{L}/u;
const DIGITS_RE = /^\p{N}+$/u;
const WHITESPACE_RE = /^\s+$/;

function estimateLetterPiece(piece: string, c: HeuristicCoefficients): number {
  let latin = 0;
  let tokens = 0;
  let first = true;
  for (const ch of piece) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp < 0x80) {
      const lower = cp | 0x20;
      if (lower >= 0x61 && lower <= 0x7a) latin++;
      else if (first) tokens += c.leadingPunct;
    } else if ((cp >= 0xac00 && cp <= 0xd7af) || (cp >= 0x1100 && cp <= 0x11ff) || (cp >= 0x3130 && cp <= 0x318f)) {
      tokens += c.hangul;
    } else if ((cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0x3400 && cp <= 0x4dbf) || (cp >= 0xf900 && cp <= 0xfaff) || cp >= 0x20000) {
      tokens += c.han;
    } else if (cp >= 0x3040 && cp <= 0x30ff) {
      tokens += c.kana;
    } else if (cp >= 0x0400 && cp <= 0x04ff) {
      tokens += c.cyrillic;
    } else if (cp >= 0x0590 && cp <= 0x06ff) {
      tokens += c.arabicHebrew;
    } else if ((cp >= 0xc0 && cp <= 0x24f) || (cp >= 0x1e00 && cp <= 0x1eff)) {
      latin++;
      tokens += c.extendedLatin;
    } else {
      tokens += c.otherLetter;
    }
    first = false;
  }
  if (latin > 0) {
    tokens += latin <= c.wordChars ? 1 : 1 + (latin - c.wordChars) / c.extraCharsPerToken;
  }
  return tokens;
}

/** Unrounded heuristic estimate, so per-message sums round only once. */
export function estimateTextTokensRaw(text: string, encoding: TokenizerEncoding): number {
  if (!text) return 0;
  const c = COEFFICIENTS[encoding];
  let tokens = 0;
  for (const match of text.matchAll(PIECE_RE)) {
    const piece = match[0];
    if (HAS_LETTER_RE.test(piece)) {
      tokens += estimateLetterPiece(piece, c);
    } else if (DIGITS_RE.test(piece) || WHITESPACE_RE.test(piece)) {
      tokens += 1;
    } else {
      // Punctuation runs: one token plus a small per-char tail.
      const len = piece.charCodeAt(0) === 0x20 ? piece.length - 1 : piece.length;
      tokens += 1 + Math.max(0, len - 1) * c.punctRun;
    }
  }
  return tokens;
}

/** Heuristic token estimate for `text` (see `COEFFICIENTS` for error bounds). */
export function estimateTextTokens(text: string, encoding: TokenizerEncoding): number {
  return Math.ceil(estimateTextTokensRaw(text, encoding));
}

/**
 * Token count for `text`: exact when `encoding` is loaded, otherwise the
 * heuristic estimate. Never triggers a load on its own.
 */
export function countTextTokens(text: string, encoding: TokenizerEncoding): number {
  if (!text) return 0;
  const counter = counters[encoding];
  return counter ? counter(text) : estimateTextTokens(text, encoding);
}

/**
 * Cloudflare Workers advertise themselves via `navigator.userAgent`; Node 21+
 * also defines `navigator`, but with a "Node.js/x" agent string.
 */
export function isCloudflareWorkersRuntime(): boolean {
  const nav = (globalThis as { navigator?: { userAgent?: unknown } }).navigator;
  return nav?.userAgent === 'Cloudflare-Workers';
}
