// @vitest-environment jsdom
//
// <crowclaw-sortable-list>: pure reorder logic, the keyboard state machine,
// and a mounted keyboard flow (grab, move, drop, cancel) with aria-live output.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CrowClawSortableList,
  DEFAULT_SORTABLE_STRINGS,
  IDLE_KEYBOARD_STATE,
  computeDropIndex,
  formatSortableMessage,
  keyboardReorder,
  moveItem,
  type ReorderDetail,
} from '../packages/web/ui/src/components/sortable-list.js';

describe('moveItem', () => {
  it('moves forward and backward without mutating the input', () => {
    const list = ['a', 'b', 'c', 'd'];
    expect(moveItem(list, 0, 2)).toEqual(['b', 'c', 'a', 'd']);
    expect(moveItem(list, 3, 1)).toEqual(['a', 'd', 'b', 'c']);
    expect(list).toEqual(['a', 'b', 'c', 'd']);
  });

  it('clamps the target and ignores an out-of-range source', () => {
    expect(moveItem(['a', 'b', 'c'], 0, 99)).toEqual(['b', 'c', 'a']);
    expect(moveItem(['a', 'b', 'c'], 2, -5)).toEqual(['c', 'a', 'b']);
    expect(moveItem(['a', 'b'], 5, 0)).toEqual(['a', 'b']);
  });
});

describe('computeDropIndex', () => {
  // Three 40px rows with midpoints at 20, 60, 100.
  const midpoints = [20, 60, 100];

  it('stays put until the center crosses a neighbour midpoint', () => {
    expect(computeDropIndex(midpoints, 0, 20)).toBe(0);
    expect(computeDropIndex(midpoints, 0, 59)).toBe(0);
    expect(computeDropIndex(midpoints, 0, 61)).toBe(1);
    expect(computeDropIndex(midpoints, 0, 140)).toBe(2);
  });

  it('moves upwards past midpoints above the origin', () => {
    expect(computeDropIndex(midpoints, 2, 59)).toBe(1);
    expect(computeDropIndex(midpoints, 2, -10)).toBe(0);
  });
});

describe('keyboardReorder', () => {
  it('grabs, moves and drops with Space/Enter and arrows', () => {
    let step = keyboardReorder(IDLE_KEYBOARD_STATE, ' ', 1, 4);
    expect(step.action).toEqual({ type: 'grab', position: 1 });
    step = keyboardReorder(step.state, 'ArrowDown', 1, 4);
    expect(step.action).toEqual({ type: 'move', from: 1, to: 2 });
    step = keyboardReorder(step.state, 'ArrowDown', 1, 4);
    expect(step.action).toEqual({ type: 'move', from: 2, to: 3 });
    // Already at the bottom: nothing happens.
    step = keyboardReorder(step.state, 'ArrowDown', 1, 4);
    expect(step.action).toEqual({ type: 'none' });
    step = keyboardReorder(step.state, 'Enter', 1, 4);
    expect(step.action).toEqual({ type: 'drop', from: 1, to: 3 });
    expect(step.state.origin).toBeNull();
  });

  it('cancels with Escape and ignores arrows while idle', () => {
    expect(keyboardReorder(IDLE_KEYBOARD_STATE, 'ArrowDown', 0, 3).action).toEqual({ type: 'none' });
    expect(keyboardReorder(IDLE_KEYBOARD_STATE, 'Escape', 0, 3).action).toEqual({ type: 'none' });
    let step = keyboardReorder(IDLE_KEYBOARD_STATE, 'Enter', 2, 3);
    step = keyboardReorder(step.state, 'Home', 2, 3);
    expect(step.action).toEqual({ type: 'move', from: 2, to: 0 });
    step = keyboardReorder(step.state, 'Escape', 2, 3);
    expect(step.action).toEqual({ type: 'cancel', from: 2 });
    expect(step.state).toEqual(IDLE_KEYBOARD_STATE);
  });
});

describe('formatSortableMessage', () => {
  it('fills item, position and total', () => {
    expect(formatSortableMessage(DEFAULT_SORTABLE_STRINGS.moved, { item: 'X', position: 3, total: 7 }))
      .toBe('Moved X to position 3 of 7');
  });
});

describe('<crowclaw-sortable-list> keyboard flow', () => {
  const items = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta'];
  let el: CrowClawSortableList | null = null;

  afterEach(() => {
    el?.remove();
    el = null;
  });

  async function mount(): Promise<CrowClawSortableList> {
    const node = document.createElement('crowclaw-sortable-list') as CrowClawSortableList;
    node.items = items;
    node.keyFn = (item) => String(item);
    node.labelFn = (item) => String(item);
    node.renderItem = (item) => String(item);
    node.label = 'Greek letters';
    document.body.appendChild(node);
    await node.updateComplete;
    el = node;
    return node;
  }

  const handles = (node: HTMLElement) => [...node.querySelectorAll<HTMLButtonElement>('.csl-handle')];
  const live = (node: HTMLElement) => node.querySelector('[aria-live]')?.textContent?.trim() ?? '';
  const settle = async (node: CrowClawSortableList) => {
    await Promise.resolve();
    await node.updateComplete;
  };
  const press = async (node: CrowClawSortableList, key: string) => {
    const target = (document.activeElement as HTMLElement | null) ?? handles(node)[0]!;
    target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
    await settle(node);
  };

  it('renders a labelled list with one accessible handle per item', async () => {
    const node = await mount();
    expect(node.querySelector('ul')?.getAttribute('aria-label')).toBe('Greek letters');
    expect(handles(node)).toHaveLength(7);
    expect(handles(node)[2]!.getAttribute('aria-label')).toBe('Reorder gamma');
    expect(handles(node)[0]!.getAttribute('aria-describedby')).toBeTruthy();
  });

  it('grabs, moves with arrows, announces, and emits reorder on drop', async () => {
    const node = await mount();
    const events: ReorderDetail[] = [];
    node.addEventListener('reorder', (e) => events.push((e as CustomEvent<ReorderDetail>).detail));
    handles(node)[0]!.focus();

    await press(node, ' ');
    expect(live(node)).toBe('Picked up alpha. Position 1 of 7.');
    expect(handles(node)[0]!.getAttribute('aria-pressed')).toBe('true');

    await press(node, 'ArrowDown');
    await press(node, 'ArrowDown');
    expect(live(node)).toBe('Moved alpha to position 3 of 7');
    // Live preview: alpha is now rendered third.
    expect([...node.querySelectorAll('.csl-item')].map((li) => li.getAttribute('data-key')).slice(0, 3))
      .toEqual(['beta', 'gamma', 'alpha']);
    expect(document.activeElement?.getAttribute('data-key')).toBe('alpha');

    await press(node, 'Enter');
    expect(events).toEqual([{ from: 0, to: 2, keys: ['beta', 'gamma', 'alpha', 'delta', 'epsilon', 'zeta', 'eta'] }]);
    expect(live(node)).toBe('Dropped alpha at position 3 of 7');
  });

  it('cancels with Escape without emitting', async () => {
    const node = await mount();
    const events: ReorderDetail[] = [];
    node.addEventListener('reorder', (e) => events.push((e as CustomEvent<ReorderDetail>).detail));
    handles(node)[3]!.focus();

    await press(node, 'Enter');
    await press(node, 'ArrowUp');
    await press(node, 'Escape');
    expect(events).toEqual([]);
    expect(live(node)).toBe('Reorder cancelled. delta returned to position 4 of 7');
    expect([...node.querySelectorAll('.csl-item')].map((li) => li.getAttribute('data-key'))).toEqual(items);
  });

  it('ignores keys when disabled', async () => {
    const node = await mount();
    node.disabled = true;
    await node.updateComplete;
    const events: ReorderDetail[] = [];
    node.addEventListener('reorder', (e) => events.push((e as CustomEvent<ReorderDetail>).detail));
    handles(node)[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
    await settle(node);
    expect(live(node)).toBe('');
    expect(events).toEqual([]);
  });
});

describe('sortable-list styling contract', () => {
  const source = readFileSync(resolve(__dirname, '../packages/web/ui/src/components/sortable-list.ts'), 'utf-8');

  it('uses only the allowed design tokens and no hard-coded colors', () => {
    const allowed = new Set([
      'surface-1', 'surface-2', 'border', 'border-strong', 'accent', 'accent-soft', 'text', 'text-muted',
      'sp-1', 'sp-2', 'sp-3', 'sp-4', 'sp-5', 'sp-6', 'radius-sm', 'radius-md', 'radius-lg',
      'shadow-md', 'duration-fast', 'ease-spring', 'font-mono',
      'z-raised', 'control-sm', 'control-md', 'focus-ring', 'focus-ring-offset',
    ]);
    const used = [...source.matchAll(/var\(--([a-z0-9-]+)/g)].map((m) => m[1]!);
    expect(used.length).toBeGreaterThan(0);
    expect(used.filter((token) => !allowed.has(token))).toEqual([]);
    expect(source).not.toMatch(/#[0-9a-fA-F]{3,8}\b(?![^<]*>)/);
    expect(source).not.toMatch(/\brgba?\(/);
  });

  it('respects reduced motion and avoids HTML5 drag and drop', () => {
    expect(source).toContain('prefers-reduced-motion: reduce');
    expect(source).toContain('@pointerdown');
    expect(source).not.toContain('draggable=');
  });
});
