/**
 * <crowclaw-sortable-list> — generic, accessible reorder list.
 *
 * - Pointer Events drag (mouse, touch, pen) from a drag handle; HTML5 DnD is
 *   avoided because it does not fire on touch screens.
 * - Keyboard: Space/Enter grabs, ArrowUp/ArrowDown (Home/End) move, Space/Enter
 *   drops, Escape cancels. Every step is announced through an aria-live region.
 * - Emits `reorder` with { from, to, keys } (keys = new order). The list never
 *   mutates `items`; the parent applies the move and passes new items back.
 *
 * Items render through `renderItem` into light DOM so the host view's styles
 * apply to them; the list's own styles use the `csl-` prefix.
 */
import { LitElement, html, nothing, type PropertyValues } from 'lit';
import { customElement, property, state } from 'lit/decorators.js';
import { repeat } from 'lit/directives/repeat.js';

// ---------------------------------------------------------------------------
// Pure logic (exported for tests)
// ---------------------------------------------------------------------------

/** Return a copy of `list` with the entry at `from` moved to `to`. */
export function moveItem<T>(list: readonly T[], from: number, to: number): T[] {
  const next = [...list];
  if (from < 0 || from >= next.length) return next;
  const target = Math.max(0, Math.min(next.length - 1, to));
  const [item] = next.splice(from, 1);
  next.splice(target, 0, item as T);
  return next;
}

/**
 * Index the dragged entry would land on, given the vertical midpoints of every
 * entry (in original order) and the dragged entry's current center.
 */
export function computeDropIndex(midpoints: readonly number[], from: number, center: number): number {
  let index = from;
  for (let i = from + 1; i < midpoints.length; i += 1) {
    if (center > midpoints[i]!) index = i;
  }
  for (let i = from - 1; i >= 0; i -= 1) {
    if (center < midpoints[i]!) index = i;
  }
  return index;
}

export interface KeyboardReorderState {
  /** Index (in original order) of the grabbed entry, or null when idle. */
  origin: number | null;
  /** Current position of the grabbed entry while moving. */
  position: number;
}

export type KeyboardReorderAction =
  | { type: 'none' }
  | { type: 'grab'; position: number }
  | { type: 'move'; from: number; to: number }
  | { type: 'drop'; from: number; to: number }
  | { type: 'cancel'; from: number };

export const IDLE_KEYBOARD_STATE: KeyboardReorderState = { origin: null, position: 0 };

/** Keyboard reorder state machine: one key press in, next state + action out. */
export function keyboardReorder(
  state: KeyboardReorderState,
  key: string,
  focusedIndex: number,
  total: number,
): { state: KeyboardReorderState; action: KeyboardReorderAction } {
  const grabbed = state.origin !== null;
  if (key === ' ' || key === 'Enter') {
    if (!grabbed) {
      return { state: { origin: focusedIndex, position: focusedIndex }, action: { type: 'grab', position: focusedIndex } };
    }
    return { state: IDLE_KEYBOARD_STATE, action: { type: 'drop', from: state.origin!, to: state.position } };
  }
  if (!grabbed) return { state, action: { type: 'none' } };
  if (key === 'Escape') {
    return { state: IDLE_KEYBOARD_STATE, action: { type: 'cancel', from: state.origin! } };
  }
  let next = state.position;
  if (key === 'ArrowUp') next = Math.max(0, state.position - 1);
  else if (key === 'ArrowDown') next = Math.min(total - 1, state.position + 1);
  else if (key === 'Home') next = 0;
  else if (key === 'End') next = total - 1;
  else return { state, action: { type: 'none' } };
  if (next === state.position) return { state, action: { type: 'none' } };
  return { state: { origin: state.origin, position: next }, action: { type: 'move', from: state.position, to: next } };
}

export interface SortableListStrings {
  handle: string;
  help: string;
  grabbed: string;
  moved: string;
  dropped: string;
  cancelled: string;
}

export const DEFAULT_SORTABLE_STRINGS: SortableListStrings = {
  handle: 'Reorder {item}',
  help: 'Press Space or Enter to pick up. Use the arrow keys to move, Space or Enter to drop, Escape to cancel.',
  grabbed: 'Picked up {item}. Position {position} of {total}.',
  moved: 'Moved {item} to position {position} of {total}',
  dropped: 'Dropped {item} at position {position} of {total}',
  cancelled: 'Reorder cancelled. {item} returned to position {position} of {total}',
};

export function formatSortableMessage(template: string, vars: { item: string; position?: number; total?: number }): string {
  return template
    .replaceAll('{item}', vars.item)
    .replaceAll('{position}', String(vars.position ?? ''))
    .replaceAll('{total}', String(vars.total ?? ''));
}

export interface ReorderDetail {
  from: number;
  to: number;
  keys: string[];
}

// ---------------------------------------------------------------------------
// Element
// ---------------------------------------------------------------------------

const DRAG_THRESHOLD_PX = 4;
const AUTO_SCROLL_EDGE_PX = 48;
const AUTO_SCROLL_MAX_STEP = 14;
let instanceCounter = 0;

interface PointerDrag {
  pointerId: number;
  from: number;
  startY: number;
  startListTop: number;
  started: boolean;
  /** Offsets (relative to the list) captured at pointerdown. */
  tops: number[];
  heights: number[];
  gap: number;
  over: number;
  lastClientY: number;
  scroller: HTMLElement | null;
  raf: number;
}

@customElement('crowclaw-sortable-list')
export class CrowClawSortableList extends LitElement {
  @property({ attribute: false }) items: unknown[] = [];
  @property({ attribute: false }) keyFn: (item: unknown, index: number) => string = (_item, index) => String(index);
  @property({ attribute: false }) renderItem: (item: unknown, index: number) => unknown = (item) => String(item);
  /** Human label for an entry, used in announcements and the handle label. */
  @property({ attribute: false }) labelFn: (item: unknown) => string = (item) => String(item);
  @property({ attribute: false }) strings: SortableListStrings = DEFAULT_SORTABLE_STRINGS;
  @property({ type: String }) label = '';
  @property({ type: Boolean, reflect: true }) disabled = false;

  @state() private keyboard: KeyboardReorderState = IDLE_KEYBOARD_STATE;
  @state() private announcement = '';
  @state() private dragIndex: number | null = null;
  @state() private overIndex: number | null = null;
  @state() private dragOffset = 0;

  private readonly uid = `csl-${++instanceCounter}`;
  private drag: PointerDrag | null = null;
  private refocusKey: string | null = null;

  /** Light DOM so the host view styles the rendered entries. */
  protected override createRenderRoot(): HTMLElement {
    return this;
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    this.endPointerDrag(false);
  }

  /** Entry order to render: a live preview while a keyboard move is in progress. */
  private get displayOrder(): number[] {
    const order = this.items.map((_, i) => i);
    if (this.keyboard.origin === null) return order;
    return moveItem(order, this.keyboard.origin, this.keyboard.position);
  }

  private announce(template: string, index: number, position: number): void {
    const item = this.items[index];
    const message = formatSortableMessage(template, {
      item: item === undefined ? '' : this.labelFn(item),
      position: position + 1,
      total: this.items.length,
    });
    // Re-set even when identical so screen readers repeat the message.
    this.announcement = '';
    queueMicrotask(() => { this.announcement = message; });
  }

  private emitReorder(from: number, to: number): void {
    if (from === to) return;
    const keys = moveItem(this.items.map((item, i) => this.keyFn(item, i)), from, to);
    this.dispatchEvent(new CustomEvent<ReorderDetail>('reorder', {
      detail: { from, to, keys },
      bubbles: true,
      composed: true,
    }));
  }

  // --- keyboard ---------------------------------------------------------

  private onHandleKeydown(event: KeyboardEvent, displayIndex: number): void {
    if (this.disabled || this.drag) return;
    const { state, action } = keyboardReorder(this.keyboard, event.key, this.displayOrder[displayIndex] ?? displayIndex, this.items.length);
    if (action.type === 'none') return;
    event.preventDefault();
    event.stopPropagation();
    // Original index of the grabbed entry (before this key press).
    const origin = this.keyboard.origin ?? 0;
    this.keyboard = state;
    switch (action.type) {
      case 'grab':
        this.refocusKey = this.keyFn(this.items[action.position], action.position);
        this.announce(this.strings.grabbed, action.position, action.position);
        break;
      case 'move':
        this.refocusKey = this.keyFn(this.items[origin], origin);
        this.announce(this.strings.moved, origin, action.to);
        break;
      case 'drop':
        this.refocusKey = this.keyFn(this.items[action.from], action.from);
        this.announce(this.strings.dropped, action.from, action.to);
        this.emitReorder(action.from, action.to);
        break;
      case 'cancel':
        this.refocusKey = this.keyFn(this.items[action.from], action.from);
        this.announce(this.strings.cancelled, action.from, action.from);
        break;
    }
  }

  protected override updated(changed: PropertyValues): void {
    super.updated(changed);
    if (this.refocusKey !== null) {
      const key = this.refocusKey;
      this.refocusKey = null;
      const handle = [...this.querySelectorAll<HTMLButtonElement>(':scope > .csl-list > .csl-item > .csl-handle')]
        .find((el) => el.dataset.key === key);
      if (handle && handle !== document.activeElement) handle.focus();
    }
  }

  private onHandleBlur(): void {
    // Leaving the list mid-move cancels rather than committing a half-done move.
    if (this.keyboard.origin === null) return;
    queueMicrotask(() => {
      if (this.keyboard.origin === null) return;
      const active = (this.getRootNode() as Document | ShadowRoot).activeElement;
      if (active && this.contains(active)) return;
      const from = this.keyboard.origin;
      this.keyboard = IDLE_KEYBOARD_STATE;
      this.announce(this.strings.cancelled, from, from);
    });
  }

  // --- pointer ----------------------------------------------------------

  private onPointerDown(event: PointerEvent, index: number): void {
    if (this.disabled || event.button !== 0 || this.keyboard.origin !== null) return;
    const list = this.querySelector<HTMLElement>(':scope > .csl-list');
    if (!list) return;
    const entries = [...list.querySelectorAll<HTMLElement>(':scope > .csl-item')];
    const listRect = list.getBoundingClientRect();
    const rects = entries.map((el) => el.getBoundingClientRect());
    const tops = rects.map((r) => r.top - listRect.top);
    const heights = rects.map((r) => r.height);
    const gap = rects.length > 1 ? Math.max(0, rects[1]!.top - rects[0]!.bottom) : 0;
    (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
    this.drag = {
      pointerId: event.pointerId,
      from: index,
      startY: event.clientY,
      startListTop: listRect.top,
      started: false,
      tops,
      heights,
      gap,
      over: index,
      lastClientY: event.clientY,
      scroller: findScrollParent(this),
      raf: 0,
    };
    window.addEventListener('keydown', this.onDragKeydown, true);
  }

  private onPointerMove(event: PointerEvent): void {
    const drag = this.drag;
    if (!drag || event.pointerId !== drag.pointerId) return;
    drag.lastClientY = event.clientY;
    if (!drag.started) {
      if (Math.abs(event.clientY - drag.startY) < DRAG_THRESHOLD_PX) return;
      drag.started = true;
      this.dragIndex = drag.from;
      this.announce(this.strings.grabbed, drag.from, drag.from);
    }
    event.preventDefault();
    this.updateDragPosition();
    this.ensureAutoScroll();
  }

  private updateDragPosition(): void {
    const drag = this.drag;
    const list = this.querySelector<HTMLElement>(':scope > .csl-list');
    if (!drag || !list) return;
    const listTop = list.getBoundingClientRect().top;
    // Pointer movement in list coordinates, so auto-scrolling keeps it accurate.
    const offset = (drag.lastClientY - listTop) - (drag.startY - drag.startListTop);
    const midpoints = drag.tops.map((top, i) => top + drag.heights[i]! / 2);
    const center = midpoints[drag.from]! + offset;
    const over = computeDropIndex(midpoints, drag.from, center);
    if (over !== drag.over) {
      drag.over = over;
      this.announce(this.strings.moved, drag.from, over);
    }
    this.dragOffset = offset;
    this.overIndex = over;
  }

  private ensureAutoScroll(): void {
    const drag = this.drag;
    if (!drag || drag.raf || !drag.scroller) return;
    const step = () => {
      const current = this.drag;
      if (!current || !current.started || !current.scroller) return;
      const rect = current.scroller.getBoundingClientRect();
      let delta = 0;
      if (current.lastClientY < rect.top + AUTO_SCROLL_EDGE_PX) {
        delta = -Math.ceil(AUTO_SCROLL_MAX_STEP * (1 - Math.max(0, current.lastClientY - rect.top) / AUTO_SCROLL_EDGE_PX));
      } else if (current.lastClientY > rect.bottom - AUTO_SCROLL_EDGE_PX) {
        delta = Math.ceil(AUTO_SCROLL_MAX_STEP * (1 - Math.max(0, rect.bottom - current.lastClientY) / AUTO_SCROLL_EDGE_PX));
      }
      if (delta === 0) {
        current.raf = 0;
        return;
      }
      current.scroller.scrollTop += delta;
      this.updateDragPosition();
      current.raf = requestAnimationFrame(step);
    };
    drag.raf = requestAnimationFrame(step);
  }

  private onPointerUp(event: PointerEvent): void {
    const drag = this.drag;
    if (!drag || event.pointerId !== drag.pointerId) return;
    this.endPointerDrag(drag.started);
  }

  private onPointerCancel(event: PointerEvent): void {
    if (this.drag && event.pointerId === this.drag.pointerId) this.endPointerDrag(false);
  }

  private readonly onDragKeydown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape' && this.drag) {
      event.preventDefault();
      event.stopPropagation();
      this.endPointerDrag(false);
    }
  };

  private endPointerDrag(commit: boolean): void {
    const drag = this.drag;
    if (!drag) return;
    this.drag = null;
    if (drag.raf) cancelAnimationFrame(drag.raf);
    window.removeEventListener('keydown', this.onDragKeydown, true);
    if (drag.started) {
      if (commit && drag.over !== drag.from) {
        this.announce(this.strings.dropped, drag.from, drag.over);
        this.emitReorder(drag.from, drag.over);
      } else {
        this.announce(this.strings.cancelled, drag.from, drag.from);
      }
    }
    this.dragIndex = null;
    this.overIndex = null;
    this.dragOffset = 0;
  }

  /** Visual shift for entries between the drag origin and the drop target. */
  private shiftFor(index: number): number {
    const drag = this.drag;
    if (!drag || !drag.started || this.dragIndex === null || this.overIndex === null || index === this.dragIndex) return 0;
    const size = drag.heights[this.dragIndex]! + drag.gap;
    if (this.dragIndex < this.overIndex && index > this.dragIndex && index <= this.overIndex) return -size;
    if (this.dragIndex > this.overIndex && index < this.dragIndex && index >= this.overIndex) return size;
    return 0;
  }

  private indicatorTop(): number | null {
    const drag = this.drag;
    if (!drag || !drag.started || this.overIndex === null || this.dragIndex === null || this.overIndex === this.dragIndex) return null;
    const over = this.overIndex;
    const draggedSize = drag.heights[this.dragIndex]! + drag.gap;
    // The landing slot starts where the target entry starts, adjusted for the
    // space the dragged entry vacates when moving downwards.
    const top = this.dragIndex < over ? drag.tops[over]! + drag.heights[over]! + drag.gap - draggedSize : drag.tops[over]!;
    return top - drag.gap / 2;
  }

  override render() {
    const order = this.displayOrder;
    const total = this.items.length;
    const indicator = this.indicatorTop();
    const helpId = `${this.uid}-help`;
    return html`
      <style>
        crowclaw-sortable-list { display: block; }
        .csl-list { position: relative; list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: var(--sp-2); }
        .csl-item {
          position: relative; display: flex; align-items: stretch; gap: var(--sp-2);
          background: var(--surface-1); border: 1px solid var(--border); border-radius: var(--radius-md);
          transition: transform var(--duration-fast) var(--ease-spring), box-shadow var(--duration-fast) var(--ease-spring), border-color var(--duration-fast) var(--ease-spring);
        }
        .csl-item.csl-grabbed { border-color: var(--accent); background: var(--accent-soft); }
        .csl-item.csl-dragging { z-index: calc(var(--z-raised) + 1); transition: none; box-shadow: var(--shadow-md); border-color: var(--border-strong); background: var(--surface-2); }
        .csl-handle {
          flex: 0 0 auto; display: inline-flex; align-items: center; justify-content: center;
          width: calc(var(--control-sm) + var(--sp-1)); min-height: calc(var(--control-md) + var(--sp-1)); padding: 0; border: none; background: transparent;
          color: var(--text-muted); cursor: grab; border-radius: var(--radius-sm); touch-action: none;
        }
        .csl-handle:hover { color: var(--text); background: var(--surface-2); }
        .csl-handle:focus-visible { outline: var(--focus-ring); outline-offset: calc(var(--focus-ring-offset) * -1); }
        .csl-handle[aria-pressed='true'] { color: var(--accent); cursor: grabbing; }
        crowclaw-sortable-list[disabled] .csl-handle { cursor: not-allowed; opacity: 0.4; }
        .csl-body { flex: 1 1 auto; min-width: 0; padding: var(--sp-2) var(--sp-3) var(--sp-2) 0; color: var(--text); }
        .csl-indicator {
          position: absolute; left: var(--sp-1); right: var(--sp-1); height: 2px; margin-top: -1px;
          background: var(--accent); border-radius: var(--radius-sm); pointer-events: none; z-index: calc(var(--z-raised) + 2);
        }
        .csl-sr { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }
        @media (prefers-reduced-motion: reduce) {
          .csl-item { transition: none; }
        }
      </style>
      <span id=${helpId} class="csl-sr">${this.strings.help}</span>
      <ul class="csl-list" role="list" aria-label=${this.label || nothing}>
        ${repeat(
          order,
          (index) => this.keyFn(this.items[index], index),
          (index, displayIndex) => {
            const item = this.items[index];
            const key = this.keyFn(item, index);
            const label = this.labelFn(item);
            const grabbed = this.keyboard.origin === index;
            const dragging = this.dragIndex === index;
            const offset = dragging ? this.dragOffset : this.shiftFor(index);
            return html`
              <li
                class="csl-item ${grabbed ? 'csl-grabbed' : ''} ${dragging ? 'csl-dragging' : ''}"
                data-key=${key}
                style=${offset ? `transform: translateY(${offset}px)` : ''}
              >
                <button
                  type="button"
                  class="csl-handle"
                  data-key=${key}
                  aria-label=${formatSortableMessage(this.strings.handle, { item: label, position: displayIndex + 1, total })}
                  aria-describedby=${helpId}
                  aria-roledescription="sortable"
                  aria-pressed=${grabbed || dragging ? 'true' : 'false'}
                  ?disabled=${this.disabled}
                  @keydown=${(e: KeyboardEvent) => this.onHandleKeydown(e, displayIndex)}
                  @blur=${() => this.onHandleBlur()}
                  @pointerdown=${(e: PointerEvent) => this.onPointerDown(e, index)}
                  @pointermove=${(e: PointerEvent) => this.onPointerMove(e)}
                  @pointerup=${(e: PointerEvent) => this.onPointerUp(e)}
                  @pointercancel=${(e: PointerEvent) => this.onPointerCancel(e)}
                >
                  <svg width="12" height="16" viewBox="0 0 12 16" aria-hidden="true" fill="currentColor">
                    <circle cx="3" cy="3" r="1.5"/><circle cx="9" cy="3" r="1.5"/>
                    <circle cx="3" cy="8" r="1.5"/><circle cx="9" cy="8" r="1.5"/>
                    <circle cx="3" cy="13" r="1.5"/><circle cx="9" cy="13" r="1.5"/>
                  </svg>
                </button>
                <div class="csl-body">${this.renderItem(item, index)}</div>
              </li>
            `;
          },
        )}
        ${indicator !== null ? html`<li class="csl-indicator" aria-hidden="true" style="top: ${indicator}px"></li>` : nothing}
      </ul>
      <div class="csl-sr" aria-live="assertive" aria-atomic="true">${this.announcement}</div>
    `;
  }
}

/** Nearest scrollable ancestor, crossing shadow roots. */
function findScrollParent(start: Element): HTMLElement | null {
  let node: Node | null = start.parentNode;
  while (node) {
    if (node instanceof HTMLElement) {
      const style = getComputedStyle(node);
      if (/(auto|scroll)/.test(style.overflowY) && node.scrollHeight > node.clientHeight) return node;
    }
    node = node instanceof ShadowRoot ? node.host : node.parentNode;
  }
  return document.scrollingElement instanceof HTMLElement ? document.scrollingElement : null;
}

declare global {
  interface HTMLElementTagNameMap {
    'crowclaw-sortable-list': CrowClawSortableList;
  }
}
