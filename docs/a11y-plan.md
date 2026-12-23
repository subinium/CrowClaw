# Accessibility plan

Target: WCAG 2.2 AA for the dashboard in both themes. Design rules live in
[design-system.md](./design-system.md) (sections 3.1 and 3.3); this file
tracks what has landed and what is still open.

## Landed

### v0.8.1
- `--text-muted` raised to 4.5:1 (#249).
- `aria-live="polite"` on streaming assistant text; toasts in a
  labelled live region (errors assertive, everything else polite).
- Skip-to-content link and `<html lang>`, kept in sync with the locale.
- Icon-only button label audit.
- `@axe-core/playwright` dependency and the `tests/a11y.test.ts`
  source-level baseline.

### v0.10.0 (design system)
- **Contrast in both themes.** Every color token has a light-theme value.
  Measured ratios are in design-system.md 3.2. Filled buttons use
  `--accent-strong` and `--error-strong`, because white on the dark-theme
  `--accent` was 3.2:1. `--text-faint` was raised to 4.5:1 on `--bg` and
  `--surface-1`. The chat empty state no longer fades text to 50% opacity.
- **Non-text contrast (1.4.11).** Inputs, selects and toggle tracks use
  `--control-border` (3:1 or better against their surface).
- **Focus visible (2.4.7).** `baseStyles` is the first style in every
  shadow root and gives a zero-specificity 2px `--focus-ring` to links,
  buttons, form controls, `summary`, `[tabindex]` and ARIA widget roles.
  Inputs that had `outline: none` (chat composer, session rename and
  search, fork and steer textareas, checkpoint save) now show an accent
  border and outline on focus. Search wrappers in the palette and
  shortcut help show an accent underline on `:focus-within`.
- **Keyboard tabs (2.1.1).** Settings sections and identity sub-tabs are
  one WAI-ARIA tablist each, with a roving tabindex and Arrow, Home and
  End keys (`lib/tabs.ts`).
- **Dialogs (2.4.3, 2.1.2).** `<crowclaw-modal>` has `role="dialog"`,
  `aria-modal`, a labelled `<h2>` title, a focus trap, Escape, initial
  focus and focus restore. The pairing modal and persona preview moved onto
  it. `<crowclaw-button>` delegates focus, so dialogs can focus it.
- **Keyboard help works.** The `?` sheet was mounted closed and read a data
  shape that `lib/keyboard.ts` never exported, so it always rendered
  nothing. It now opens on mount and maps `SHORTCUTS` correctly.
- **Navigation.** Sidebar items are real links with `aria-current="page"`
  and translated labels. The nav landmark is labelled "Primary".
- **Icons.** `<crowclaw-icon>` is `aria-hidden` unless given a `label`.
  It used to announce raw names like "x" and "chevron-down".
- **Loading.** Settings and onboarding lists use skeletons
  (`role="status"`, `aria-busy`) instead of bare "Loading..." text.
- **Reduced motion (2.3.3).** Duration tokens drop to 0ms, and animations
  are clamped in every shadow root.

## Gap

Vitest runs in a `node` environment, so it cannot render the Lit
dashboard in-process. `tests/a11y.test.ts` and `tests/design-system.test.ts`
check source wiring; they cannot catch a violation that only appears at
render time.

## Follow-ups
1. Playwright plus axe against the built dashboard (`packages/web/ui/dist`)
   with mocked `/api/*`. Cover `#chat`, `#connect`, `#automate`, each
   `#settings` tab, `#design` in both themes, the inspector rail open and
   closed, the command palette, and the keyboard help. Lock violations to
   `[]` and gate the merge on it. `#design` is the cheapest single page to
   start with because it renders every primitive.
2. Move the remaining ad-hoc overlays onto `<crowclaw-modal>`:
   `fork-modal`, the automate form overlay and the chat search and rename
   overlays. Each currently does its own focus handling.
3. Roving tabindex for the inspector rail tabs and the chat session list.
4. A visible "copied" announcement for code-block Copy buttons (the label
   changes, but nothing announces it).

## Out of scope
- Screen-reader walkthroughs (NVDA, VoiceOver).
- Mobile assistive-tech testing (the dashboard is desktop-first).
- A color-blind palette swap. Status never relies on color alone, which
  covers the AA requirement.
