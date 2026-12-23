import { afterEach, describe, expect, it, vi } from 'vitest';
import { setTelemetryHooks, type TelemetrySpan } from '@crowclaw/core';
import {
  CONTROL_FRAME_TYPES,
  KernelBus,
  compileSubscribeFilter,
  createControlFrame,
  formatSseComment,
  formatSseData,
  formatSseEnvelope,
  formatSseFrame,
  formatSseRetry,
  isControlFrameType,
  matchesTopicPattern,
  normalizeSubscribeFilter,
  parseSeq,
  serializeEnvelope,
  type AnyEnvelope,
} from '../packages/shared/src/kernel.js';
import { EventBus } from '../packages/runtime-node/src/event-bus.js';
import { SessionController } from '../packages/runtime-node/src/session-controller.js';

describe('KernelBus', () => {
  it('assigns monotonic sequence numbers starting at 1', () => {
    const bus = new KernelBus({ epoch: 'e1' });
    expect(bus.headSeq).toBe(0);
    const a = bus.publish('chat:message', { sessionId: 's', userMessage: 'a' });
    const b = bus.publish('chat:message', { sessionId: 's', userMessage: 'b' });
    expect([a.seq, b.seq]).toEqual([1, 2]);
    expect(bus.headSeq).toBe(2);
    expect(a).toMatchObject({ v: 1, type: 'chat:message', sessionId: 's' });
    expect(new Date(a.ts).toISOString()).toBe(a.ts);
  });

  it('lifts data.sessionId onto the envelope, with an explicit override', () => {
    const bus = new KernelBus();
    expect(bus.publish('job:start', { sessionId: 'x' }).sessionId).toBe('x');
    expect(bus.publish('job:start', {}).sessionId).toBeUndefined();
    expect(bus.publish('job:start', { sessionId: 'x' }, { sessionId: 'y' }).sessionId).toBe('y');
  });

  it('generates a distinct epoch per bus', () => {
    expect(new KernelBus().epoch).not.toBe(new KernelBus().epoch);
  });

  describe('replay buffer', () => {
    it('replays events after `since`', () => {
      const bus = new KernelBus();
      for (let i = 0; i < 5; i++) bus.publish('job:start', { sessionId: `j${i}` });
      const replay = bus.since(2);
      expect(replay.ok).toBe(true);
      expect(replay.events.map((e) => e.seq)).toEqual([3, 4, 5]);
      expect(bus.since(5).events).toEqual([]);
      expect(bus.since(0).events).toHaveLength(5);
    });

    it('evicts the oldest entries beyond bufferSize and reports a gap', () => {
      const bus = new KernelBus({ bufferSize: 3 });
      for (let i = 0; i < 10; i++) bus.publish('job:start', { sessionId: `j${i}` });
      expect(bus.oldestSeq).toBe(8);
      expect(bus.since(7).events.map((e) => e.seq)).toEqual([8, 9, 10]);
      expect(bus.since(6)).toMatchObject({ ok: false, reason: 'gap', oldestSeq: 8, headSeq: 10, events: [] });
    });

    it('reports an epoch mismatch when `since` is ahead of the bus', () => {
      const bus = new KernelBus();
      bus.publish('job:start', {});
      expect(bus.since(42)).toMatchObject({ ok: false, reason: 'epoch', headSeq: 1 });
    });

    it('applies filters to replay', () => {
      const bus = new KernelBus();
      bus.publish('chat:message', { sessionId: 'a' });
      bus.publish('job:start', { sessionId: 'a' });
      bus.publish('chat:error', { sessionId: 'b', error: 'x' });
      const replay = bus.since(0, { types: ['chat:*'], sessionId: 'a' });
      expect(replay.events.map((e) => e.type)).toEqual(['chat:message']);
    });

    it('disables replay with bufferSize 0 but keeps seq', () => {
      const bus = new KernelBus({ bufferSize: 0 });
      bus.publish('job:start', {});
      bus.publish('job:start', {});
      expect(bus.headSeq).toBe(2);
      expect(bus.since(0).ok).toBe(false);
      expect(bus.since(2)).toMatchObject({ ok: true, events: [] });
    });
  });

  describe('subscriptions', () => {
    it('filters by exact type, prefix and sessionId', () => {
      const bus = new KernelBus();
      const exact: string[] = [];
      const prefix: string[] = [];
      const session: string[] = [];
      bus.subscribe((e) => exact.push(e.type), { types: ['job:start'] });
      bus.subscribe((e) => prefix.push(e.type), { types: ['session:*'] });
      bus.subscribe((e) => session.push(e.type), { sessionId: 'a' });
      bus.publish('job:start', { sessionId: 'b' });
      bus.publish('session:created', { sessionId: 'a' });
      bus.publish('session:updated', { sessionId: 'b' });
      expect(exact).toEqual(['job:start']);
      expect(prefix).toEqual(['session:created', 'session:updated']);
      expect(session).toEqual(['session:created']);
    });

    it('isolates listeners: a throwing listener does not block the others', () => {
      const onListenerError = vi.fn();
      const bus = new KernelBus({ onListenerError });
      const seen: number[] = [];
      bus.subscribe(() => { throw new Error('boom'); });
      bus.subscribe((e) => seen.push(e.seq));
      bus.publish('job:start', {});
      expect(seen).toEqual([1]);
      expect(onListenerError).toHaveBeenCalledOnce();
    });

    it('unsubscribe stops delivery and updates listenerCount', () => {
      const bus = new KernelBus();
      const listener = vi.fn();
      const off = bus.subscribe(listener);
      expect(bus.listenerCount).toBe(1);
      off();
      bus.publish('job:start', {});
      expect(listener).not.toHaveBeenCalled();
      expect(bus.listenerCount).toBe(0);
    });
  });
});

describe('subscribe filter helpers', () => {
  it('matchesTopicPattern supports exact, prefix and wildcard', () => {
    expect(matchesTopicPattern('chat:*', 'chat:message')).toBe(true);
    expect(matchesTopicPattern('chat:*', 'job:start')).toBe(false);
    expect(matchesTopicPattern('*', 'anything')).toBe(true);
    expect(matchesTopicPattern('job:start', 'job:start')).toBe(true);
    expect(matchesTopicPattern('job:start', 'job:startx')).toBe(false);
  });

  it('compileSubscribeFilter returns null for match-all filters', () => {
    expect(compileSubscribeFilter(undefined)).toBeNull();
    expect(compileSubscribeFilter({})).toBeNull();
    expect(compileSubscribeFilter({ types: ['*'] })).toBeNull();
    expect(compileSubscribeFilter({ types: ['*'], sessionId: 's' })).not.toBeNull();
  });

  it('normalizeSubscribeFilter bounds untrusted input', () => {
    const many = Array.from({ length: 80 }, (_, i) => `t${i}`);
    const filter = normalizeSubscribeFilter({ types: [...many, 42, '', 'x'.repeat(200)], sessionId: 's' });
    expect(filter.types).toHaveLength(50);
    expect(filter.sessionId).toBe('s');
    expect(normalizeSubscribeFilter({ types: 'chat:*', sessionId: 'x'.repeat(300) })).toEqual({});
  });

  it('parseSeq accepts only non-negative integers', () => {
    expect(parseSeq('42')).toBe(42);
    expect(parseSeq(' 7 ')).toBe(7);
    expect(parseSeq(0)).toBe(0);
    expect(parseSeq('-1')).toBeUndefined();
    expect(parseSeq('1.5')).toBeUndefined();
    expect(parseSeq('abc')).toBeUndefined();
    expect(parseSeq(null)).toBeUndefined();
    expect(parseSeq('9'.repeat(20))).toBeUndefined();
  });
});

describe('control frames', () => {
  it('have seq 0 and are recognised by type', () => {
    const frame = createControlFrame('pong', { seq: 3 });
    expect(frame).toMatchObject({ v: 1, seq: 0, type: 'pong', data: { seq: 3 } });
    for (const type of ['hello', 'heartbeat', 'pong', 'resync', 'dropped']) {
      expect(CONTROL_FRAME_TYPES.has(type)).toBe(true);
      expect(isControlFrameType(type)).toBe(true);
    }
    expect(isControlFrameType('chat:message')).toBe(false);
  });
});

describe('wire helpers', () => {
  const envelope = (): AnyEnvelope => new KernelBus().publish('chat:message', { sessionId: 's', userMessage: 'hi' });

  it('serializes each envelope once', () => {
    const env = envelope();
    const spy = vi.spyOn(JSON, 'stringify');
    const first = serializeEnvelope(env);
    const second = serializeEnvelope(env);
    expect(first).toBe(second);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it('formats envelope-mode SSE as an unnamed data frame with an id', () => {
    const env = envelope();
    const frame = formatSseEnvelope(env, 'envelope');
    expect(frame).toBe(`id: 1\ndata: ${JSON.stringify(env)}\n\n`);
    expect(formatSseEnvelope(env, 'envelope')).toBe(frame);
  });

  it('formats named-mode SSE with the legacy flat payload', () => {
    const env = envelope();
    const frame = formatSseEnvelope(env, 'named');
    expect(frame.startsWith('id: 1\nevent: chat:message\ndata: ')).toBe(true);
    const payload = JSON.parse(frame.split('data: ')[1]!.trim());
    expect(payload).toEqual({ sessionId: 's', userMessage: 'hi', timestamp: env.ts });
  });

  it('omits the id line for control frames', () => {
    expect(formatSseEnvelope(createControlFrame('dropped', { count: 1, seq: 9 }), 'envelope').startsWith('data: ')).toBe(true);
  });

  it('formats generic frames, comments and retry without injectable newlines', () => {
    expect(formatSseFrame('status', { a: 1 }, 5)).toBe('id: 5\nevent: status\ndata: {"a":1}\n\n');
    expect(formatSseFrame('bad\nname', {})).toBe('event: bad name\ndata: {}\n\n');
    expect(formatSseData('[DONE]')).toBe('data: [DONE]\n\n');
    expect(formatSseData({ x: 'a\nb' })).toBe('data: {"x":"a\\nb"}\n\n');
    expect(formatSseComment('ping')).toBe(': ping\n\n');
    expect(formatSseRetry(3000)).toBe('retry: 3000\n\n');
  });
});

describe('EventBus on the kernel', () => {
  afterEach(() => {
    setTelemetryHooks(null);
    vi.useRealTimers();
  });

  it('keeps the legacy subscriber shape and adds seq', () => {
    const bus = new EventBus();
    const events: Array<{ type: string; timestamp: string; data: Record<string, unknown>; seq?: number }> = [];
    bus.subscribe((e) => events.push(e));
    const env = bus.emit('chat:message', { sessionId: 's', userMessage: 'x' });
    expect(events[0]).toEqual({ type: 'chat:message', timestamp: env.ts, data: { sessionId: 's', userMessage: 'x' }, seq: 1 });
  });

  it('shares one legacy view object across subscribers', () => {
    const bus = new EventBus();
    const seen: unknown[] = [];
    bus.subscribe((e) => seen.push(e));
    bus.subscribe((e) => seen.push(e));
    bus.emit('job:start', {});
    expect(seen[0]).toBe(seen[1]);
  });

  it('exposes replay through since()', () => {
    const bus = new EventBus({ bufferSize: 2 });
    bus.emit('job:start', {});
    bus.emit('job:start', {});
    bus.emit('job:start', {});
    expect(bus.since(1).events.map((e) => e.seq)).toEqual([2, 3]);
    expect(bus.since(0).ok).toBe(false);
  });

  function recordSpans() {
    const spans: Array<{ name: string; attributes: Record<string, unknown>; ended: boolean }> = [];
    setTelemetryHooks({
      startSpan(name, attributes) {
        const record = { name, attributes: { ...(attributes ?? {}) } as Record<string, unknown>, ended: false };
        spans.push(record);
        return {
          setAttribute(key, value) { record.attributes[key] = value; },
          end() { record.ended = true; },
        } satisfies TelemetrySpan;
      },
    });
    return spans;
  }

  it('caps open telemetry spans and ends the oldest first', () => {
    const spans = recordSpans();
    const bus = new EventBus({ maxOpenSpans: 2 });
    bus.emit('tool:start', { callId: 'a', toolName: 't', startedAt: '' });
    bus.emit('tool:start', { callId: 'b', toolName: 't', startedAt: '' });
    bus.emit('tool:start', { callId: 'c', toolName: 't', startedAt: '' });
    expect(bus.openSpanCount).toBe(2);
    expect(spans[0]).toMatchObject({ ended: true, attributes: { 'crowclaw.span.expired': 'capacity' } });
    expect(spans[2]!.ended).toBe(false);
  });

  it('expires spans whose end event never arrives', () => {
    vi.useFakeTimers();
    const spans = recordSpans();
    const bus = new EventBus({ spanTtlMs: 1000 });
    bus.emit('tool:start', { callId: 'lost', toolName: 't', startedAt: '' });
    vi.advanceTimersByTime(1500);
    bus.emit('job:start', {}); // any emit sweeps
    expect(bus.openSpanCount).toBe(0);
    expect(spans[0]).toMatchObject({ ended: true, attributes: { 'crowclaw.span.expired': 'ttl' } });
  });
});

describe('SessionController lifecycle events', () => {
  it('emits the declared session events with typed payloads', () => {
    const bus = new EventBus();
    const types: string[] = [];
    bus.subscribe((e) => types.push(e.type));
    const controller = new SessionController(bus);
    controller.registerSession('s1');
    controller.steer({ agentId: 'a', sessionId: 's1', messages: [], updatedAt: '' }, 'focus');
    controller.abort('s1', 'operator');
    controller.unregisterSession('s1');
    expect(types).toEqual([
      'session:updated', 'session:active_changed',
      'session:updated', 'session:steered',
      'session:updated', 'session:aborted', 'session:active_changed',
      'session:updated', 'session:active_changed',
    ]);
    const aborted = bus.since(0, { types: ['session:aborted'] }).events[0]!;
    expect(aborted).toMatchObject({ sessionId: 's1', data: { sessionId: 's1', reason: 'operator' } });
  });
});
