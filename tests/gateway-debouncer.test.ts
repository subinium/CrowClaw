import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { GatewayDebouncer } from '../packages/runtime-node/src/index.js';
import { isDebounceMerged } from '../packages/runtime-node/src/runtime-support.js';

describe('GatewayDebouncer', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('delivers a single message after the debounce window', async () => {
    const debouncer = new GatewayDebouncer(500);
    const promise = debouncer.debounce('discord', 'user1', 'chan1', 'hello');
    expect(debouncer.pendingCount).toBe(1);

    vi.advanceTimersByTime(500);
    const result = await promise;
    expect(result).toBe('hello');
    expect(debouncer.pendingCount).toBe(0);
  });

  it('merges messages with the same key within the debounce window', async () => {
    const debouncer = new GatewayDebouncer(500);

    // First message
    debouncer.debounce('discord', 'user1', 'chan1', 'hello');
    // Second message within window (same key)
    vi.advanceTimersByTime(200);
    const promise = debouncer.debounce('discord', 'user1', 'chan1', 'world');

    expect(debouncer.pendingCount).toBe(1);

    vi.advanceTimersByTime(500);
    const result = await promise;
    expect(result).toBe('hello\nworld');
  });

  it('keeps different keys as separate pending entries', async () => {
    const debouncer = new GatewayDebouncer(500);

    const p1 = debouncer.debounce('discord', 'user1', 'chan1', 'msg-a');
    const p2 = debouncer.debounce('slack', 'user2', 'chan2', 'msg-b');

    expect(debouncer.pendingCount).toBe(2);

    vi.advanceTimersByTime(500);

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe('msg-a');
    expect(r2).toBe('msg-b');
    expect(debouncer.pendingCount).toBe(0);
  });

  it('resets the timer when a new message arrives within the window', async () => {
    const debouncer = new GatewayDebouncer(500);

    debouncer.debounce('discord', 'user1', 'chan1', 'first');
    vi.advanceTimersByTime(400);

    // Second message resets the 500ms timer
    const promise = debouncer.debounce('discord', 'user1', 'chan1', 'second');
    expect(debouncer.pendingCount).toBe(1);

    // At original 500ms mark, should still be pending (timer was reset)
    vi.advanceTimersByTime(100);
    expect(debouncer.pendingCount).toBe(1);

    // At 400ms after second message (total 900ms), still pending
    vi.advanceTimersByTime(300);
    expect(debouncer.pendingCount).toBe(1);

    // Complete the window (500ms from second message)
    vi.advanceTimersByTime(100);
    const result = await promise;
    expect(result).toBe('first\nsecond');
    expect(debouncer.pendingCount).toBe(0);
  });

  it('uses default 500ms window when no argument is provided', async () => {
    const debouncer = new GatewayDebouncer();
    const promise = debouncer.debounce('telegram', 'u1', 'c1', 'test');

    vi.advanceTimersByTime(499);
    expect(debouncer.pendingCount).toBe(1);

    vi.advanceTimersByTime(1);
    const result = await promise;
    expect(result).toBe('test');
  });
});

describe('GatewayDebouncer leader election', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('resolves superseded callers with the merged marker and only the last caller with text', async () => {
    const debouncer = new GatewayDebouncer(500);
    const outcomes: unknown[] = [];
    const p1 = debouncer.debounce('telegram', 'u1', 'c1', 'one').then((r) => { outcomes.push(['p1', r]); return r; });
    const p2 = debouncer.debounce('telegram', 'u1', 'c1', 'two').then((r) => { outcomes.push(['p2', r]); return r; });
    const p3 = debouncer.debounce('telegram', 'u1', 'c1', 'three').then((r) => { outcomes.push(['p3', r]); return r; });

    // Followers are released as soon as a newer message takes over, before the window ends.
    await Promise.resolve();
    await Promise.resolve();
    expect(outcomes).toEqual([['p1', { merged: true }], ['p2', { merged: true }]]);

    vi.advanceTimersByTime(500);
    const results = await Promise.all([p1, p2, p3]);
    expect(results.map((r) => isDebounceMerged(r))).toEqual([true, true, false]);
    expect(results[2]).toBe('one\ntwo\nthree');
    expect(debouncer.pendingCount).toBe(0);
  });

  it('never leaves the first caller pending when three or more messages merge', async () => {
    const debouncer = new GatewayDebouncer(100);
    const promises = ['a', 'b', 'c', 'd'].map((t) => debouncer.debounce('slack', 'u', 'c', t));
    vi.advanceTimersByTime(100);
    const settled = await Promise.all(promises);
    expect(settled.filter((r) => typeof r === 'string')).toEqual(['a\nb\nc\nd']);
  });

  it('flush resolves only the current leader with the accumulated text', async () => {
    const debouncer = new GatewayDebouncer(10_000);
    const first = debouncer.debounce('discord', 'u', 'c', 'x');
    const second = debouncer.debounce('discord', 'u', 'c', 'y');
    expect(debouncer.flush()).toBe(1);
    await expect(first).resolves.toEqual({ merged: true });
    await expect(second).resolves.toBe('x\ny');
  });
});
