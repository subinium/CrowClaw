# CrowClaw design system

The dashboard is an operator console for a running agent. This guide covers
how it looks and behaves, and why. It is the long form of section 5 of
[design-philosophy.md](./design-philosophy.md).

**Sources of truth**

| What | Where |
| --- | --- |
| Tokens (color, type, space, radius, elevation, z-index, motion) | `packages/web/ui/src/styles.css` |
| Shared component CSS (controls, field, card, tag, tabs, kv, callout, code) | `packages/web/ui/src/lib/shared-styles.ts` |
| Components | `packages/web/ui/src/components/*` |
| Living style guide (every token and primitive, both themes) | `#design` in the running dashboard, or "Open design system" in the command palette (Cmd/Ctrl+K) |
| Guardrail tests | `tests/design-system.test.ts`, `tests/a11y.test.ts`, `tests/perf-budget.test.ts` |

If this document and `styles.css` disagree, the stylesheet wins. Fix the doc.

---

## 1. Principles

1. **Calm operator console.** Use neutral surfaces, thin borders and no
   gradients, glass or glow. The agent's output is the loud part of the
   screen, not the chrome. If a screen feels busy, remove decoration before
   you remove information.
2. **Dense but legible.** Body text is 13px, controls are 32px and the grid
   is 4px. Operators compare rows, so prefer tables and key-value lists to
   card grids when items share fields. Density never goes below the
   contrast targets in section 3.
3. **One accent.** Blue (`--accent`) means "you can act here": links,
   primary buttons, focus, the selected tab, the active nav item. Nothing
   decorative is blue. The brand red appears only in the logo.
4. **Status colors only for status.** Green, amber, red and cyan always
   mean success, warning, error and info. They always come with text or an
   icon, never color alone. Don't use them to make something "pop".
5. **Motion only for feedback.** Transitions confirm an action (hover,
   press, open, close) or show progress (spinner, skeleton shimmer, a
   running status dot). Nothing moves on its own to attract attention.
   Under `prefers-reduced-motion` every duration token drops to 0ms.

---

## 2. Tokens

Components reference tokens as `var(--token)` with **no fallback**. Every
token is defined on `:root`, and a fallback hides a typo. Raw values (hex,
rgba, px font sizes, z-index numbers, off-grid spacing) live only in
`styles.css`. The design-system test fails if they show up in a component.

### 2.1 Typography

Fonts are system stacks; there are no web fonts and no third-party font
requests. The sans stack lists Korean faces (Apple SD Gothic Neo, Malgun
Gothic, Noto Sans KR) before Inter, so Hangul renders in a native face on
every OS.

```
--font-sans: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Apple SD Gothic Neo',
             'Malgun Gothic', 'Noto Sans KR', Inter, sans-serif;
--font-mono: ui-monospace, 'SF Mono', 'JetBrains Mono', Menlo, Consolas, monospace;
```

| Token | px | Use |
| --- | --- | --- |
| `--text-2xs` | 10 | Uppercase caps labels, badges, counters. The floor: nothing smaller. |
| `--text-xs` | 11 | Secondary text: hints, metadata, table cells in dense lists, code. |
| `--text-sm` | 13 | **Default UI text**: body, inputs, buttons, nav. |
| `--text-base` | 14 | Chat message body and long-form reading. |
| `--text-lg` | 16 | Section headers, modal titles. |
| `--text-xl` | 22 | View titles. |
| `--text-2xl` | 28 | Page title on hidden or utility pages (`#design`). |
| `--text-3xl` | 36 | Onboarding hero only. |

| Token | Value | Use |
| --- | --- | --- |
| `--weight-regular` | 400 | Body |
| `--weight-medium` | 500 | Buttons, nav, labels, table keys |
| `--weight-semibold` | 600 | Headings, emphasis, caps labels |
| `--weight-bold` | 700 | Rare; numbers in a hero stat |
| `--leading-none` | 1 | Icons, badges, single-line pills |
| `--leading-tight` | 1.25 | Headings |
| `--leading-snug` | 1.4 | Dense UI rows, callouts |
| `--leading-normal` | 1.5 | Body (set on `body`) |
| `--leading-relaxed` | 1.65 | Markdown and help text |
| `--tracking-tight` | -0.01em | Titles at `--text-xl` and above |
| `--tracking-caps` | 0.06em | Every uppercase label |

Uppercase is only for short caps labels (`.sec-h`, `.form-label`, table
headers). Never uppercase a sentence.

### 2.2 Spacing and sizing

The grid is 4px. The 2px and 6px stops exist for dense controls (badge
padding, icon gaps). Use `--sp-*` for every padding, margin and gap. A 1px
hairline border is the only raw length allowed in components.

| Token | px | Typical use |
| --- | --- | --- |
| `--sp-0-5` | 2 | Badge vertical padding |
| `--sp-1` | 4 | Icon-to-text gap in tight spots, label-to-control |
| `--sp-1-5` | 6 | Tag horizontal padding, form label spacing |
| `--sp-2` | 8 | Default gap between siblings, button groups |
| `--sp-3` | 12 | Control horizontal padding, compact card padding |
| `--sp-4` | 16 | Card padding (vertical), between fields |
| `--sp-5` | 24 | Card padding (horizontal), modal padding |
| `--sp-6` | 32 | Between sections inside a view |
| `--sp-8` | 48 | Between major blocks, empty-state padding |
| `--sp-10` / `--sp-12` | 64 / 96 | Page-level breathing room |

**Control heights.** Buttons, inputs and selects share three heights, so a
button next to an input lines up without tweaks.

| Token | px | Use |
| --- | --- | --- |
| `--control-sm` | 24 | Toolbars, table rows, card actions, filters |
| `--control-md` | 32 | Default |
| `--control-lg` | 40 | Auth and onboarding primary actions |

### 2.3 Radius

| Token | px | Use |
| --- | --- | --- |
| `--radius-xs` | 4 | Tags, inline code, small chips |
| `--radius-sm` | 6 | Buttons, inputs, callouts, code blocks |
| `--radius-md` | 8 | Cards |
| `--radius-lg` | 12 | Modals, popovers |
| `--radius-xl` | 16 | Large empty-state illustrations |
| `--radius-pill` | 999px | Toggles, counters, status pills |

### 2.4 Elevation

Surfaces step up by color, not by shadow: `--bg`, then `--surface-1`, then
`--surface-2`, with `--surface-inset` for recessed wells (code, logs).
Shadows are only for things that float above the page.

| Token | Use |
| --- | --- |
| `--shadow-sm` | Toggle thumbs, the selected segment in a segmented control |
| `--shadow-md` | Dropdowns, popovers |
| `--shadow-lg` | Modals, command palette, toasts |

### 2.5 Z-index

Pick the layer by role. Never write a z-index number in a component; for
"just below the drawer" use `calc(var(--z-drawer) - 1)`.

| Token | Value | Role |
| --- | --- | --- |
| `--z-raised` | 1 | Sticky headers inside a scroller |
| `--z-sticky` | 10 | Sticky banners, floating jump buttons |
| `--z-popover` | 200 | Menus, dropdowns, tooltips |
| `--z-drawer` | 300 | Side panels, mobile sidebar |
| `--z-modal` | 1000 | Dialogs and their backdrop |
| `--z-palette` | 1100 | Command palette |
| `--z-toast` | 1200 | Toasts (above everything interactive) |
| `--z-skip-link` | 1300 | Skip-to-content link |

### 2.6 Motion

| Token | Value | Use |
| --- | --- | --- |
| `--duration-fast` | 120ms | Hover, color and border changes |
| `--duration-normal` | 200ms | Open/close, toggle, slide |
| `--duration-slow` | 300ms | Large panels |
| `--ease-standard` | ease | Color and opacity |
| `--ease-spring` | cubic-bezier(0.22, 1, 0.36, 1) | Movement (transform) |

Transition specific properties (`color`, `background`, `border-color`,
`transform`); never use `transition: all`. Reduced motion is handled
twice. `styles.css` sets the duration tokens to 0ms, and `baseStyles`
clamps animations inside every shadow root. Spinners, shimmer and pulse
freeze in place, so loading states must also carry text or `aria-busy`,
not motion alone.

---

## 3. Color

Dark is the default; light is opt-in with `data-theme="light"` on `<html>`
(header theme select, `toggle-theme` in the palette, or `#design`). Every
base color has a light value. Derived tokens (`--*-soft`, `--*-border`,
`--tint-*`, `--accent-soft`) are `color-mix()` of a base token, so they
follow the theme automatically. `color-scheme` is set per theme, so native
scrollbars, date pickers and form controls match.

### 3.1 Contrast targets

- **Text:** 4.5:1 against the surface it sits on (WCAG 1.4.3 AA).
- **Non-text UI:** 3:1 for control boundaries, focus rings, toggle tracks
  and icons that carry meaning (WCAG 1.4.11).
- Filled buttons use the `-strong` variants because white on `--accent`
  (dark theme) is only 3.2:1.

### 3.2 Palette

| Token | Dark | Light | Role |
| --- | --- | --- | --- |
| `--bg` | `#0a0a0f` | `#f7f8fb` | Page background |
| `--surface-1` | `#13131a` | `#ffffff` | Cards, inputs, sidebar |
| `--surface-2` | `#1c1c25` | `#eef1f6` | Raised or hovered surface, secondary button |
| `--surface-inset` | `#07070b` | `#f1f4f8` | Code blocks, logs, raw JSON |
| `--border` | `#2a2a35` | `#d8dee8` | Dividers, card borders (decorative) |
| `--border-strong` | `#3a3a48` | `#b8c1cf` | Emphasized dividers, secondary button border |
| `--control-border` | `#62626f` | `#7d8799` | Input, select and toggle boundary (3:1) |
| `--text` | `#f5f5f7` | `#111827` | Primary text |
| `--text-muted` | `#8b8b94` | `#4b5563` | Secondary text |
| `--text-faint` | `#80808a` | `#687082` | Tertiary labels, placeholders |
| `--accent` | `#5b8def` | `#255fd5` | Links, focus, selection |
| `--accent-strong` | `#3d6fd8` | `#255fd5` | Primary button fill |
| `--success` | `#30d158` | `#067647` | Success state |
| `--warn` | `#ffcc00` | `#b54708` | Warning state |
| `--error` | `#ff453a` | `#b42318` | Error state |
| `--error-strong` | `#d92d20` | `#b42318` | Danger button fill |
| `--info` | `#64d2ff` | `#026aa2` | Informational state |

Measured contrast (text on `--bg` unless noted):

| Pair | Dark | Light |
| --- | --- | --- |
| `--text` | 18.1 | 16.7 |
| `--text-muted` | 5.9 (5.0 on surface-2) | 7.1 (6.7 on surface-2) |
| `--text-faint` | 5.1 (4.7 on surface-1) | 4.7 (5.0 on surface-1) |
| `--accent` | 6.1 | 5.4 |
| `--on-accent` on `--accent-strong` | 4.7 | 5.7 |
| `--on-error` on `--error-strong` | 4.8 | 6.6 |
| `--success` / `--warn` / `--error` / `--info` | 9.8 / 13.1 / 5.8 / 11.5 | 5.4 / 5.1 / 6.2 / 5.5 |
| `--control-border` on `--surface-1` (non-text) | 3.1 | 3.6 |

`--text-faint` drops under 4.5:1 on `--surface-2`. Don't put it there.

**Derived tokens.** `--{success,warn,error,info}-soft` are 10% mixes for
backgrounds (tags, callouts, banners), and `-border` is 30% for their
edges. Put the full-strength status color on the text, never the soft one.
`--tint-subtle/hover/strong` are 3/6/10% mixes of `--text` for hover and
pressed rows; they darken in light theme and lighten in dark theme.

**Syntax colors** (`--syntax-keyword`, `-string`, `-number`, `-function`,
`-type`, `-comment`) are only for code blocks. They are a separate family
so a red string in code is never confused with an error. All of them clear
4.5:1 on `--surface-inset` in both themes.

### 3.3 Focus ring

```
--focus-ring: 2px solid var(--accent);
--focus-ring-offset: 2px;
```

- Every interactive element shows the ring on `:focus-visible`: links,
  buttons, inputs, selects, textareas, summary, `[tabindex]`, and
  `role=button|tab|switch|menuitem|option`. `baseStyles` applies it inside
  every shadow root through `:where()`, so it has zero specificity and
  components can refine it.
- Text inputs keep their own focus style, `border-color: var(--accent)`
  plus a 1px accent outline at 0 offset, because a 2px outset ring on a
  full-width input clips against scroll containers.
- Tabs and nav rows use a negative offset (`calc(var(--focus-ring-offset) *
  -1)`) so the ring stays inside the row.
- **Never** write `outline: none` without a visible replacement in the same
  rule set. The design-system test checks the shared rules; review the rest.

---

## 4. Components

Every component's `static styles` starts with `baseStyles` (focus ring,
link color, reduced motion). Then it adds the shared blocks it needs from
`lib/shared-styles.ts`, then local CSS. Shadow DOM means global CSS does
not reach components; only inherited custom properties do.

### Button: `<crowclaw-button>`

Variants: `primary`, `secondary`, `ghost`, `danger`. Sizes: `sm` (24),
`md` (32), `lg` (40). Supports `loading` (shows a spinner and disables the
button), `disabled`, `type`, `aria-label`, `aria-pressed` and an `icon`
slot. With `aria-pressed="true"` a `secondary` or `ghost` button becomes a
toggle button and shows the accent tint (the harness studio's "Edit" and
"Pin" buttons).

- **Do:** start labels with a verb ("Save changes", "Run now"). Use `sm`
  inside cards, table rows and toolbars and `md` in forms. Give one
  `primary` per region and put it last in the footer. Put icons in
  `slot="icon"`. Give icon-only buttons an `aria-label`.
- **Don't:** style a raw `<button class="btn">` (the old `.btn` styles are
  gone and render unstyled). Don't use `danger` for anything that isn't
  destructive and confirmed. Don't put two primaries side by side.

### Input, select, textarea

Use the shared classes `.form-input`, `.form-select` (`select.form-input`
also works) and `textarea.form-input`. Add `.sm` for the 24px height. They
come from `controlStyles` (included in `formStyles`).

- Boundary `--control-border` (3:1), background `--surface-1`, text
  `--text-sm`, placeholder `--text-faint`.
- States: hover, focus (accent border plus outline), `disabled`,
  `readonly`, `aria-invalid="true"` (error border).
- **Do:** always pair with a visible `<label for>`, or with `aria-label`
  when the context is obvious (a search box with a search icon).
- **Don't:** set `outline: none` or invent per-view input heights.

### Field: label, control, hint or error

```html
<div class="form-group">
  <label class="form-label" for="cron">Schedule</label>
  <input id="cron" class="form-input" aria-invalid="true" aria-describedby="cron-err" />
  <div class="form-error" id="cron-err">Use cron syntax, e.g. */5 * * * *</div>
</div>
```

`.form-label` is a caps label. Use `.form-hint` for help (muted) and
`.form-error` for validation (error color; reference it with
`aria-describedby`). Use `.form-row` for side-by-side fields (auto-fit,
200px minimum) and `.form-actions` for the right-aligned button row.

### Card

`.card` is `--surface-1` with a `--border` edge, `--radius-md` and
`--sp-4`/`--sp-5` padding. Cards are static by default. Use
`.card.interactive` only when the whole card is clickable (it adds hover
and needs `tabindex="0"` plus a keyboard handler, or should be an `<a>`).
Use `.compact` for tighter padding and `.flush` for no padding (kv lists,
tables).

- **Don't:** add hover lift or shadow to a card you can't click.

### Section header

`.section-header` (`--text-lg`, semibold, bottom border) names a region of
a view. `.sec-h` is the smaller caps label for sub-groups. `.subhead` and
`.hint` hold one line of muted explanation under a header. Every view uses
the same pair, so sections scan the same way everywhere.

### Tabs

Markup is WAI-ARIA tabs. Use `role="tablist"` with an `aria-label`, one
`role="tab"` button per tab with `aria-selected`, `aria-controls` and a
roving `tabindex` (0 on the selected tab, -1 on the rest), and a
`role="tabpanel"` with `aria-labelledby`. Wire
`@keydown=${onTablistKeydown}` from `lib/tabs.ts` on the tablist: arrow
keys, Home and End move focus and activate. Styles come from `tabStyles`.

- **Don't:** build tabs from `<div @click>`, or put two tablists for one
  panel (the settings rows share one tablist).

### Segmented control

`.segmented` from `segmentedStyles` groups two to four mutually exclusive
options into one control (theme picker on `#design`, Studio/Raw in the
harness). Mark the selected option with `aria-checked="true"` inside a
`role="radiogroup"`, or `aria-pressed="true"` for a toggle-button group.

- **Don't:** use it for navigation between panels; that is tabs.

### Tag / badge

`.tag` is 2xs mono with `--radius-xs`. Tones: `.ok`, `.wn`, `.er`, `.in`
(status), `.ac` (accent, for "selected" or "community"), `.pill` (counter).
The tag text says the state ("enabled", "denied"); the color only
reinforces it.

### Toggle: `<crowclaw-toggle>`

A `role="switch"` with a visible label. The track is `--control-border`
when off and `--accent-strong` when on, with an `--on-accent` thumb. It
emits `change` with `detail: boolean`. Use it for settings that apply
immediately; use a checkbox inside forms that have a Save button. The one
exception is an item's on/off state inside a draft editor that shows an
unsaved-changes indicator (the harness studio's skill, MCP and prompt
section rows). When the label is not visible, such as in a list row, pass
`aria-label` so the switch still has a name.

### Modal: `<crowclaw-modal>`

Use `open`, `title`, `size` (`sm` 400px, `md` 560px, `lg` 720px), a default
slot for the body, and `slot="footer"` for actions. It is controlled: it
emits `close` (Escape, backdrop, close button) and the host sets
`open = false`. It handles `role="dialog"`, `aria-modal`, the labelled
title, the focus trap, initial focus (first focusable in the body) and
focus restore on close.

- **Do:** use it for decisions that block (confirm delete, preview before
  switching). Put Cancel before the primary or danger action.
- **Don't:** build another fixed overlay. Persona preview and pairing were
  migrated; fork and checkpoint panels are follow-ups.

### Toast: `showToast(message, type)`

Types are `success`, `error` and `info`. Toasts confirm the outcome of an
action the user just took ("Settings saved") and stack at `--z-toast`. They
live in an `aria-live` region.

- **Don't:** use a toast for something the user must act on (use a callout
  or modal), or for background events nobody triggered.

### Callout

`.callout` plus `.er`, `.wn`, `.ok` or `.in` is a persistent inline message
inside a view: a failed load, a conflict, a note about scope. Add
`role="alert"` for errors that appear after an action.

### Empty state: `<crowclaw-empty>`

Takes `icon`, `title`, `description` and an optional `cta-label` with
`cta-href` or `cta-event`. The title says what is missing ("No scheduled
jobs"); the description says how it gets filled; the CTA does it.

- **Don't:** show "0 results" or a blank panel. Don't fade the empty state
  with opacity (it fails contrast).

### Loading: skeletons

Use `<crowclaw-skeleton-list rows>` for lists and
`<crowclaw-skeleton-card lines>` for cards. They are `role="status"` with
`aria-busy`. Lists and panels never show bare "Loading..." text. Inline
progress inside a control uses the button's `loading` state.

### Status dot and status pill

`<crowclaw-status-dot status="running|ok|warn|error|idle|paused">` always
sits next to a text label. `pulse` is only for `running`.
`<crowclaw-status-pill>` is the live header summary; don't reuse it as a
generic badge (use `.tag`).

### Key-value and tables

Use `.kv` rows (`.kv-k` muted label, `.kv-v` mono value) for the fields of
one object, inside `.card.flush`. Use a table for many objects with shared
columns: caps headers in `--text-faint`, a 1px `--border` between rows, and
mono for ids, counts and durations. Wrap wide tables in `.scroll-x`.

### Code block

Markdown fences render as `.md-code-block`: a header with the language and
a Copy button, then `pre > code.hljs` on `--surface-inset`. Highlighting
uses the curated highlight.js build in `lib/highlight.ts` (15 grammars plus
aliases). Unknown languages render plain. Styles come from `codeStyles`.

---

## 5. Content

- **Sentence case** everywhere: buttons, titles, tabs, menu items ("Open
  design system", not "Open Design System"). Product names and identifiers
  keep their case (MCP, OpenAI, `web.search`).
- **Say what happened, then what to do.** "Could not reach the runtime.
  Retrying in 5s." Don't blame the user, and don't write "Oops".
- **Korean copy.** Every string in `i18n/translations.ts` has an `en` and a
  `ko` entry. Korean uses plain declarative endings for labels and status
  (연결됨, 오류). Use polite -세요 / -합니다 forms for instructions and
  descriptions. Keep technical nouns in English when that is what
  operators type (MCP, API key, cron). Korean runs about 30% shorter but
  taller, so don't size containers to the English string.
- **Numbers.** Group thousands (`48,210`). Sizes take a space before the
  unit (`188 KB`); durations don't (`4.2s`, `120ms`). Put numbers in mono
  when they line up in columns.
- **Dates and times.** Absolute timestamps use ISO-like `2026-12-23 09:41`
  in the user's local time. Use relative time ("3m ago") for recency in
  lists, with the absolute time in a `title` tooltip.
- **No emojis** in UI copy, code or commits.

### Icons

`<crowclaw-icon name size>`: 24px grid, 1.5 stroke, round caps and joins,
`currentColor`. Sizes are 12 (chevrons and close glyphs inside `sm`
controls), 14 (inline with `--text-xs`/`--text-sm`) and 16 (nav, `md`
buttons). Icons are decorative (`aria-hidden`) unless `label` is set; for
an icon-only button, label the button, not the icon. Add new glyphs to
`ICON_PATHS` instead of inlining SVG in views.

---

## 6. Changing the system

1. **New token:** add it to both theme blocks in `styles.css` (dark in
   `:root`, light in `:root[data-theme='light']`) unless it is derived with
   `color-mix()`. Check contrast against the surfaces it will sit on. Add
   it to the right list in `views/design-view.ts` and to section 2 or 3
   here.
2. **New shared pattern:** add a block to `lib/shared-styles.ts` once two
   views need it. Render it in `#design` in every state.
3. **New nav surface:** add one entry to `NAV_ITEMS` (`components/sidebar.ts`)
   and one to `SHELL_VIEWS` / `ROUTABLE_VIEWS` (`app.ts`), plus `nav.*`
   strings in both locales.
4. Check `#design` in both themes and with reduced motion before opening
   the PR.
