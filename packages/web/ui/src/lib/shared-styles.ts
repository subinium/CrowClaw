/**
 * Shared Lit styles. Spread into `static styles` arrays.
 *
 * Every component renders in Shadow DOM, so document-level rules in
 * styles.css never reach its markup; only inherited custom properties do.
 * These blocks are the shadow-root equivalents of the design-system
 * primitives documented in docs/design-system.md (live at #design).
 * Buttons are the <crowclaw-button> component, not a class.
 */
import { css } from 'lit';

/**
 * Focus ring + reduced motion for a shadow root. Include first in every
 * component. `:where()` keeps specificity at zero so a component can still
 * restyle focus, but it must then provide its own `:focus-visible` cue.
 */
export const baseStyles = css`
  /* UA link blue is unreadable on dark surfaces; shadow roots don't inherit
     the document's link rule. */
  :where(a[href]) {
    color: var(--accent);
    text-decoration: none;
  }
  :where(a[href]:hover) {
    text-decoration: underline;
  }

  :where(a[href], button, input, select, textarea, summary, [tabindex],
    [role='button'], [role='tab'], [role='switch'], [role='menuitem'],
    [role='option']):focus-visible {
    outline: var(--focus-ring);
    outline-offset: var(--focus-ring-offset);
  }

  @media (prefers-reduced-motion: reduce) {
    *,
    *::before,
    *::after {
      animation-duration: 0.01ms !important;
      animation-iteration-count: 1 !important;
      scroll-behavior: auto !important;
      transition-duration: 0.01ms !important;
    }
  }
`;

/**
 * Text controls: input, select, textarea. Class names are `.form-input`
 * (input + textarea, also accepted on select), `.form-select`, and `.srch`
 * (full-width search box with bottom spacing). `.sm` drops to the small
 * control height.
 */
export const controlStyles = css`
  .form-input,
  .form-select,
  .srch {
    display: block;
    box-sizing: border-box;
    width: 100%;
    height: var(--control-md);
    padding: 0 var(--sp-3);
    border: 1px solid var(--control-border);
    border-radius: var(--radius-sm);
    background: var(--surface-1);
    color: var(--text);
    font-family: var(--font-sans);
    font-size: var(--text-sm);
    line-height: var(--leading-normal);
    transition:
      border-color var(--duration-fast) var(--ease-standard),
      background var(--duration-fast) var(--ease-standard);
  }

  .srch {
    margin-bottom: var(--sp-4);
  }

  .form-input.sm,
  .form-select.sm {
    height: var(--control-sm);
    padding: 0 var(--sp-2);
    font-size: var(--text-xs);
  }

  textarea.form-input {
    height: auto;
    min-height: calc(var(--control-md) * 2.5);
    padding: var(--sp-2) var(--sp-3);
    resize: vertical;
  }

  select.form-input,
  .form-select {
    appearance: none;
    padding-right: var(--sp-6);
    cursor: pointer;
    /* Chevron drawn with gradients so it can follow the text token. */
    background-image:
      linear-gradient(45deg, transparent 50%, var(--text-muted) 50%),
      linear-gradient(135deg, var(--text-muted) 50%, transparent 50%);
    background-position:
      calc(100% - 15px) 50%,
      calc(100% - 11px) 50%;
    background-size: 4px 4px;
    background-repeat: no-repeat;
  }

  .form-input::placeholder,
  .srch::placeholder {
    color: var(--text-faint);
  }

  .form-input:hover:not(:disabled):not(:focus),
  .form-select:hover:not(:disabled):not(:focus),
  .srch:hover:not(:focus) {
    border-color: var(--text-faint);
  }

  /* 1px border + 1px outline reads as a 2px ring and survives forced colors. */
  .form-input:focus,
  .form-select:focus,
  .srch:focus {
    border-color: var(--accent);
    outline: 1px solid var(--accent);
    outline-offset: 0;
  }

  .form-input:disabled,
  .form-select:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .form-input[readonly] {
    background: var(--surface-2);
  }

  .form-input[aria-invalid='true'],
  .form-select[aria-invalid='true'] {
    border-color: var(--error);
  }

  .form-input[aria-invalid='true']:focus {
    outline-color: var(--error);
  }

  input[type='checkbox'],
  input[type='radio'] {
    accent-color: var(--accent);
  }
`;

/** Field layout: label + control + hint/error. Includes controlStyles. */
export const formStyles = css`
  ${controlStyles}

  .form-group {
    margin-bottom: var(--sp-4);
  }
  .form-label {
    display: block;
    margin-bottom: var(--sp-1-5);
    font-size: var(--text-xs);
    font-weight: var(--weight-semibold);
    color: var(--text-muted);
    text-transform: uppercase;
    letter-spacing: var(--tracking-caps);
  }
  .form-hint,
  .form-error {
    margin-top: var(--sp-1);
    font-size: var(--text-xs);
    line-height: var(--leading-snug);
    color: var(--text-muted);
  }
  .form-error {
    color: var(--error);
  }
  .form-row {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
    gap: var(--sp-4);
  }
  .form-actions {
    display: flex;
    justify-content: flex-end;
    gap: var(--sp-2);
    margin-top: var(--sp-4);
  }
  fieldset.plain {
    border: none;
    padding: 0;
    margin: 0;
    min-width: 0;
  }
`;

/** Card styles */
export const cardStyles = css`
  .card {
    background: var(--surface-1);
    border: 1px solid var(--border);
    padding: var(--sp-4) var(--sp-5);
    border-radius: var(--radius-md);
    transition:
      border-color var(--duration-normal) var(--ease-spring),
      background var(--duration-normal) var(--ease-spring);
  }
  .card.interactive:hover {
    border-color: var(--border-strong);
    background: var(--surface-2);
  }
  .card.flush {
    padding: 0;
  }
  .card.compact {
    padding: var(--sp-3);
  }
`;

/**
 * Segmented control: a small group of mutually exclusive options rendered as
 * one control. Mark the selected option with `aria-checked='true'` (radio
 * group) or `aria-pressed='true'` (toggle-button group).
 */
export const segmentedStyles = css`
  .segmented {
    display: inline-flex;
    padding: var(--sp-0-5);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface-1);
  }
  .segmented button {
    height: var(--control-sm);
    padding: 0 var(--sp-3);
    border: none;
    border-radius: var(--radius-xs);
    background: transparent;
    color: var(--text-muted);
    font: inherit;
    font-size: var(--text-xs);
    font-weight: var(--weight-medium);
    cursor: pointer;
  }
  .segmented button:hover { color: var(--text); }
  .segmented button[aria-checked='true'],
  .segmented button[aria-pressed='true'] {
    background: var(--surface-2);
    color: var(--text);
    box-shadow: var(--shadow-sm);
  }
`;

/** Tags / badges: compact, mono, status tone via modifier class. */
export const tagStyles = css`
  .tag {
    display: inline-flex;
    align-items: center;
    gap: var(--sp-1);
    padding: var(--sp-0-5) var(--sp-1-5);
    background: var(--surface-1);
    border: 1px solid var(--border);
    font-size: var(--text-2xs);
    font-weight: var(--weight-medium);
    font-family: var(--font-mono);
    line-height: var(--leading-tight);
    color: var(--text-muted);
    border-radius: var(--radius-xs);
    white-space: nowrap;
  }
  .tag.pill { border-radius: var(--radius-pill); }
  .tag.ok { color: var(--success); background: var(--success-soft); border-color: var(--success-border); }
  .tag.er { color: var(--error); background: var(--error-soft); border-color: var(--error-border); }
  .tag.wn { color: var(--warn); background: var(--warn-soft); border-color: var(--warn-border); }
  .tag.in { color: var(--info); background: var(--info-soft); border-color: var(--info-border); }
  .tag.ac { color: var(--accent); background: var(--accent-soft); border-color: var(--accent-border); }
`;

/** Inline empty state (prefer <crowclaw-empty> for full-surface empties). */
export const emptyStyles = css`
  .empty {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    padding: var(--sp-8) 0;
    gap: var(--sp-2);
    text-align: center;
  }
  .empty-title {
    font-size: var(--text-base);
    font-weight: var(--weight-semibold);
    color: var(--text);
  }
  .empty-subtitle {
    font-size: var(--text-xs);
    color: var(--text-muted);
  }
`;

/** Grid layout */
export const gridStyles = css`
  .grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(270px, 1fr));
    gap: var(--sp-3);
  }
`;

/**
 * Section structure. `.section-header` titles a block inside a view;
 * `.sec-h` is the small uppercase overline for sub-groups.
 */
export const sectionStyles = css`
  .section-block {
    margin-bottom: var(--sp-6);
  }
  .section-header {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    font-size: var(--text-lg);
    font-weight: var(--weight-semibold);
    line-height: var(--leading-tight);
    color: var(--text);
    padding-bottom: var(--sp-2);
    border-bottom: 1px solid var(--border);
    margin-bottom: var(--sp-4);
  }
  .section-header .spacer { flex: 1; }
  .sec-h {
    font-size: var(--text-xs);
    font-weight: var(--weight-semibold);
    text-transform: uppercase;
    letter-spacing: var(--tracking-caps);
    color: var(--text-muted);
    margin-bottom: var(--sp-2);
  }
  .subhead {
    display: flex;
    align-items: center;
    gap: var(--sp-2);
    font-size: var(--text-sm);
    font-weight: var(--weight-semibold);
    color: var(--text);
    margin-bottom: var(--sp-1);
  }
  .hint {
    font-size: var(--text-xs);
    color: var(--text-muted);
    line-height: var(--leading-normal);
    margin: 0 0 var(--sp-3);
  }
`;

/**
 * Tabs. Render `<button role="tab" class="tab">` inside `.tabs[role=tablist]`
 * and wire keyboard support with `onTablistKeydown` from lib/tabs.ts.
 */
export const tabStyles = css`
  .tabs {
    display: flex;
    gap: 0;
    border-bottom: 1px solid var(--border);
    margin-bottom: var(--sp-4);
  }
  .tab {
    appearance: none;
    background: none;
    border: none;
    border-bottom: 2px solid transparent;
    margin-bottom: -1px;
    padding: var(--sp-2) var(--sp-4);
    font-family: inherit;
    font-size: var(--text-xs);
    font-weight: var(--weight-medium);
    color: var(--text-muted);
    cursor: pointer;
    white-space: nowrap;
    transition:
      color var(--duration-fast) var(--ease-standard),
      border-color var(--duration-fast) var(--ease-standard);
  }
  .tab:hover {
    color: var(--text);
  }
  .tab.active,
  .tab[aria-selected='true'] {
    color: var(--accent);
    border-bottom-color: var(--accent);
  }
  .tab:focus-visible {
    outline: var(--focus-ring);
    outline-offset: calc(var(--focus-ring-offset) * -1);
    border-radius: var(--radius-xs);
  }
`;

/** Key-value rows */
export const kvStyles = css`
  .kv {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: var(--sp-3);
    padding: var(--sp-2) var(--sp-4);
    font-size: var(--text-sm);
    border-bottom: 1px solid var(--border);
  }
  .kv:last-child { border-bottom: none; }
  .kv-k { color: var(--text-muted); font-weight: var(--weight-medium); }
  .kv-v { color: var(--text); font-family: var(--font-mono); font-size: var(--text-xs); text-align: right; }
`;

/** Inline callouts for errors, warnings and notes inside a view. */
export const calloutStyles = css`
  .callout {
    display: flex;
    align-items: flex-start;
    gap: var(--sp-2);
    padding: var(--sp-2) var(--sp-3);
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface-2);
    font-size: var(--text-xs);
    line-height: var(--leading-snug);
    color: var(--text);
  }
  .callout.er { background: var(--error-soft); border-color: var(--error-border); }
  .callout.wn { background: var(--warn-soft); border-color: var(--warn-border); }
  .callout.ok { background: var(--success-soft); border-color: var(--success-border); }
  .callout.in { background: var(--info-soft); border-color: var(--info-border); }
`;

/**
 * Small utilities for one-off text tone and layout so templates don't need
 * inline style="" attributes. Keep this list short; anything used by one
 * component belongs in that component's styles.
 */
export const utilityStyles = css`
  .text-muted { color: var(--text-muted); }
  .text-faint { color: var(--text-faint); }
  .text-success { color: var(--success); }
  .text-error { color: var(--error); }
  .text-warn { color: var(--warn); }
  .text-accent { color: var(--accent); }
  .text-xs { font-size: var(--text-xs); }
  .text-sm { font-size: var(--text-sm); }
  .mono { font-family: var(--font-mono); font-size: var(--text-xs); }
  .strong { font-weight: var(--weight-semibold); }
  .nowrap { white-space: nowrap; }
  .scroll-x { overflow-x: auto; }
  .row { display: flex; align-items: center; gap: var(--sp-2); }
  .row.wrap { flex-wrap: wrap; }
  .row.end { justify-content: flex-end; }
  .row.between { justify-content: space-between; }
  .stack { display: flex; flex-direction: column; gap: var(--sp-2); }
  .grow { flex: 1; min-width: 0; }
  .mt-0 { margin-top: 0; }
  .mt-2 { margin-top: var(--sp-2); }
  .mt-3 { margin-top: var(--sp-3); }
  .mt-5 { margin-top: var(--sp-5); }
  .mb-0 { margin-bottom: 0; }
  .mb-2 { margin-bottom: var(--sp-2); }
  .mb-3 { margin-bottom: var(--sp-3); }
  .ml-2 { margin-left: var(--sp-2); }
  .mb-5 { margin-bottom: var(--sp-5); }
  .visually-hidden {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip: rect(0 0 0 0);
    white-space: nowrap;
  }
`;

/**
 * Code blocks emitted by lib/markdown.ts (header with language + copy
 * button, then pre > code.hljs) and highlight.js token colors. Syntax
 * colors are their own token family so status colors keep their meaning.
 */
export const codeStyles = css`
  .md-code-block {
    margin: var(--sp-2) 0;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface-inset);
    overflow: hidden;
  }
  .md-code-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-2);
    padding: var(--sp-1) var(--sp-1) var(--sp-1) var(--sp-3);
    border-bottom: 1px solid var(--border);
  }
  .md-code-lang {
    font-family: var(--font-mono);
    font-size: var(--text-2xs);
    color: var(--text-muted);
    text-transform: lowercase;
  }
  .md-code-copy {
    height: var(--control-sm);
    padding: 0 var(--sp-2);
    border: 1px solid transparent;
    border-radius: var(--radius-xs);
    background: transparent;
    color: var(--text-muted);
    font-family: inherit;
    font-size: var(--text-2xs);
    cursor: pointer;
  }
  .md-code-copy:hover {
    color: var(--text);
    background: var(--tint-hover);
  }
  pre.md-pre {
    margin: 0;
    padding: var(--sp-3);
    overflow-x: auto;
    font-family: var(--font-mono);
    font-size: var(--text-xs);
    line-height: var(--leading-normal);
    color: var(--text);
  }

  .hljs-keyword,
  .hljs-selector-tag,
  .hljs-literal,
  .hljs-doctag { color: var(--syntax-keyword); }
  .hljs-string,
  .hljs-regexp,
  .hljs-addition,
  .hljs-template-string { color: var(--syntax-string); }
  .hljs-number,
  .hljs-symbol,
  .hljs-bullet,
  .hljs-variable.constant_ { color: var(--syntax-number); }
  .hljs-title,
  .hljs-title.function_,
  .hljs-built_in,
  .hljs-name,
  .hljs-section { color: var(--syntax-function); }
  .hljs-type,
  .hljs-title.class_,
  .hljs-attr,
  .hljs-attribute,
  .hljs-selector-class,
  .hljs-selector-id { color: var(--syntax-type); }
  .hljs-comment,
  .hljs-quote,
  .hljs-meta { color: var(--syntax-comment); font-style: italic; }
  .hljs-deletion { color: var(--error); }
  .hljs-emphasis { font-style: italic; }
  .hljs-strong { font-weight: var(--weight-semibold); }
`;
