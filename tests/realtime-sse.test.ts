import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProviderAdapter, ProviderRequest, ProviderResponse } from '@crowclaw/core';
import { EventBus } from '../packages/runtime-node/src/event-bus.js';
import {
  ToolFrameCorrelator,
  createChatStreamResponse,
  createEventStreamResponse,
} from '../packages/runtime-node/src/realtime-sse.js';
import { createNodeRuntime } from '../packages/runtime-node/src/index.js';

const decoder = new TextDecoder();

/** Reads SSE chunks off a response body one `read()` at a time. */
function chunkReader(response: Response) {
  const reader = response.body!.getReader();
  return {
    async next(): Promise<string> {
      const { value, done } = await reader.read();
      return done ? '' : decoder.decode(value);
    },
    /** Read until `predicate` matches the accumulated text (bounded). */
    async until(predicate: (text: string) => boolean, maxReads = 50): Promise<string> {
      let text = '';
      for (let i = 0; i < maxReads && !predicate(text); i++) {
        const { value, done } = await reader.read();
        if (done) break;
        text += decoder.decode(value);
      }
      return text;
    },
    cancel: () => reader.cancel(),
  };
}

function dataFrames(text: string): unknown[] {
  return text
    .split('\n\n')
    .map((block) => block.split('\n').filter((l) => l.startsWith('data: ')).map((l) => l.slice(6)).join('\n'))
    .filter((d) => d.length > 0)
    .map((d) => (d === '[DONE]' ? d : JSON.parse(d)));
}

afterEach(() => {
  vi.useRealTimers();
});

describe('GET /api/events stream (createEventStreamResponse)', () => {
  const open = (bus: EventBus, extra: Partial<Parameters<typeof createEventStreamResponse>[0]> = {}) => {
    const controller = new AbortController();
    const request = new Request('http://localhost/api/events', { signal: controller.signal });
    const response = createEventStreamResponse({ eventBus: bus, request, mode: 'named', ...extra });
    return { controller, response, reader: chunkReader(response) };
  };

  it('starts with a retry hint and a connected status carrying seq and epoch', async () => {
    const bus = new EventBus();
    bus.emit('job:start', {});
    const { response, reader, controller } = open(bus);
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    expect(response.headers.get('x-accel-buffering')).toBe('no');
    expect(await reader.next()).toBe('retry: 3000\n\n');
    const status = await reader.next();
    expect(status.startsWith('event: status\ndata: ')).toBe(true);
    expect(JSON.parse(status.slice(status.indexOf('data: ') + 6))).toMatchObject({ type: 'connected', seq: 1, epoch: bus.epoch });
    controller.abort();
  });

  it('named mode: frames carry id and event name with the flat payload', async () => {
    const bus = new EventBus();
    const { reader, controller } = open(bus);
    await reader.next();
    await reader.next();
    const env = bus.emit('chat:message', { sessionId: 's', userMessage: 'hi' });
    const frame = await reader.next();
    expect(frame).toBe(`id: 1\nevent: chat:message\ndata: ${JSON.stringify({ sessionId: 's', userMessage: 'hi', timestamp: env.ts })}\n\n`);
    controller.abort();
  });

  it('envelope mode (?v=1): unnamed data frames with the full envelope', async () => {
    const bus = new EventBus();
    const { reader, controller } = open(bus, { mode: 'envelope' });
    await reader.next();
    const hello = await reader.next();
    expect(hello.startsWith('data: ')).toBe(true);
    expect(JSON.parse(hello.slice(6))).toMatchObject({ v: 1, seq: 0, type: 'hello', data: { protocol: 1, epoch: bus.epoch } });
    const env = bus.emit('job:start', { sessionId: 'j' });
    expect(await reader.next()).toBe(`id: 1\ndata: ${JSON.stringify(env)}\n\n`);
    controller.abort();
  });

  it('replays events after `since` before going live, without gaps or duplicates', async () => {
    const bus = new EventBus();
    for (let i = 0; i < 3; i++) bus.emit('job:start', { sessionId: `j${i}` });
    const { reader, controller } = open(bus, { mode: 'envelope', since: 1 });
    bus.emit('job:start', { sessionId: 'live' });
    const text = await reader.until((t) => t.includes('"live"'));
    const seqs = dataFrames(text).filter((f) => (f as { seq: number }).seq > 0).map((f) => (f as { seq: number }).seq);
    expect(seqs).toEqual([2, 3, 4]);
    controller.abort();
  });

  it('sends resync instead of a partial replay when `since` is too old', async () => {
    const bus = new EventBus({ bufferSize: 2 });
    for (let i = 0; i < 5; i++) bus.emit('job:start', {});
    const { reader, controller } = open(bus, { since: 1 });
    const text = await reader.until((t) => t.includes('event: resync'));
    const resync = text.split('event: resync\ndata: ')[1]!.split('\n')[0]!;
    expect(JSON.parse(resync)).toMatchObject({ reason: 'gap', requestedSince: 1, oldestSeq: 4, headSeq: 5 });
    controller.abort();
  });

  it('applies topic and sessionId filters', async () => {
    const bus = new EventBus();
    const { reader, controller } = open(bus, { mode: 'envelope', filter: { types: ['session:*'], sessionId: 'a' } });
    await reader.next();
    await reader.next();
    bus.emit('session:created', { sessionId: 'b' });
    bus.emit('job:start', { sessionId: 'a' });
    bus.emit('session:created', { sessionId: 'a' });
    const frame = JSON.parse((await reader.next()).split('data: ')[1]!);
    expect(frame).toMatchObject({ seq: 3, type: 'session:created', sessionId: 'a' });
    controller.abort();
  });

  it('releases the bus listener and registry entry on abort and on cancel', async () => {
    const bus = new EventBus();
    const registry = new Set<unknown>();
    const a = open(bus, { registry: registry as never });
    const b = open(bus, { registry: registry as never });
    expect(bus.subscriberCount).toBe(2);
    expect(registry.size).toBe(2);
    a.controller.abort();
    await b.reader.cancel();
    expect(bus.subscriberCount).toBe(0);
    expect(registry.size).toBe(0);
  });

  it('emits a ping comment and a heartbeat frame every interval', async () => {
    vi.useFakeTimers();
    const bus = new EventBus();
    const { reader, controller } = open(bus, { heartbeatMs: 1000, stats: () => ({ sessions: 2, subscribers: 5 }) });
    await reader.next();
    await reader.next();
    vi.advanceTimersByTime(1000);
    expect(await reader.next()).toBe(': ping\n\n');
    const heartbeat = await reader.next();
    expect(heartbeat.startsWith('event: heartbeat\n')).toBe(true);
    expect(JSON.parse(heartbeat.split('data: ')[1]!)).toMatchObject({ sessions: 2, subscribers: 5, droppedSinceLast: 0 });
    controller.abort();
  });

  it('drops live events for a slow consumer and reports the count', async () => {
    const bus = new EventBus();
    const { reader, controller } = open(bus, { mode: 'envelope', highWaterMarkBytes: 1 });
    for (let i = 0; i < 5; i++) bus.emit('job:start', {}); // queue is over the mark: dropped
    await reader.next(); // retry
    await reader.next(); // hello; queue now empty
    bus.emit('job:start', { sessionId: 'after' });
    const dropped = JSON.parse((await reader.next()).slice(6));
    expect(dropped).toMatchObject({ type: 'dropped', seq: 0, data: { count: 5, seq: 6 } });
    const next = await reader.next();
    expect(next.startsWith('id: 6\n')).toBe(true);
    controller.abort();
  });
});

describe('GET /api/events through the node runtime', () => {
  it('honours Last-Event-ID and ?v=1', async () => {
    const runtime = createNodeRuntime();
    try {
      runtime.eventBus.emit('job:start', { sessionId: 'one' });
      runtime.eventBus.emit('job:start', { sessionId: 'two' });
      const controller = new AbortController();
      const head = runtime.eventBus.headSeq;
      const response = await runtime.fetch(new Request('http://localhost/api/events?v=1&topics=job:*', {
        headers: { 'last-event-id': String(head - 1) },
        signal: controller.signal,
      }));
      expect(response.status).toBe(200);
      const text = await chunkReader(response).until((t) => t.includes('"two"'));
      const replayed = dataFrames(text).filter((f) => (f as { type: string }).type === 'job:start');
      expect(replayed).toHaveLength(1);
      expect(replayed[0]).toMatchObject({ seq: head, sessionId: 'two' });
      controller.abort();
    } finally {
      await runtime.shutdown?.();
    }
  });
});

describe('createChatStreamResponse', () => {
  const request = (signal?: AbortSignal) => new Request('http://localhost/api/sessions/s/stream', { method: 'POST', signal });

  it('sends exactly one done frame followed by [DONE]', async () => {
    const response = createChatStreamResponse(async (sink) => {
      sink.send({ type: 'text-delta', content: 'a' });
      sink.send({ type: 'done', response: 'a' });
      sink.send({ type: 'done', response: 'again' });
      sink.send({ type: 'text-delta', content: 'late' });
    }, { request: request(), onDisconnect: vi.fn() });
    const frames = dataFrames(await response.text());
    expect(frames).toEqual([{ type: 'text-delta', content: 'a' }, { type: 'done', response: 'a' }, '[DONE]']);
  });

  it('adds a terminal done when the run forgets one or throws', async () => {
    const quiet = dataFrames(await createChatStreamResponse(async () => {}, { request: request(), onDisconnect: vi.fn() }).text());
    expect(quiet).toEqual([{ type: 'done', response: '' }, '[DONE]']);
    const thrown = dataFrames(await createChatStreamResponse(async () => { throw new Error('nope'); }, { request: request(), onDisconnect: vi.fn() }).text());
    expect(thrown).toEqual([{ type: 'error', error: 'nope' }, { type: 'done', response: '' }, '[DONE]']);
  });

  it('keeps idle connections alive with ping comments', async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    const response = createChatStreamResponse(
      (sink) => new Promise<void>((resolve) => { finish = () => { sink.send({ type: 'done', response: '' }); resolve(); }; }),
      { request: request(), onDisconnect: vi.fn(), heartbeatMs: 500 },
    );
    const reader = chunkReader(response);
    vi.advanceTimersByTime(500);
    expect(await reader.next()).toBe(': ping\n\n');
    finish();
    await vi.runAllTimersAsync();
    expect(await reader.until((t) => t.includes('[DONE]'))).toContain('data: [DONE]');
  });

  it('calls onDisconnect once when the client aborts mid-run', async () => {
    const onDisconnect = vi.fn();
    const controller = new AbortController();
    let sinkRef: { disconnected: boolean } | undefined;
    createChatStreamResponse(async (sink) => {
      sinkRef = sink;
      await new Promise((r) => setTimeout(r, 20));
    }, { request: request(controller.signal), onDisconnect });
    controller.abort();
    controller.abort();
    expect(onDisconnect).toHaveBeenCalledOnce();
    expect(sinkRef?.disconnected).toBe(true);
  });

  it('treats cancel after done as a normal close, not an abort', async () => {
    const onDisconnect = vi.fn();
    let release!: () => void;
    const response = createChatStreamResponse(async (sink) => {
      sink.send({ type: 'done', response: 'ok' });
      await new Promise<void>((r) => { release = r; }); // post-turn work
    }, { request: request(), onDisconnect });
    const reader = chunkReader(response);
    expect(await reader.next()).toContain('"done"');
    await reader.cancel();
    release();
    expect(onDisconnect).not.toHaveBeenCalled();
  });
});

describe('ToolFrameCorrelator', () => {
  it('suppresses bus copies of calls the loop announced (matching id)', () => {
    const c = new ToolFrameCorrelator();
    c.noteLoopFrame({ type: 'tool-start', toolName: 'web.search', toolCallId: 'tc1' });
    expect(c.fromBusStart({ callId: 'tc1', toolName: 'web.search' })).toBeNull();
    expect(c.fromBusComplete({ callId: 'tc1', ok: true })).toBeNull();
  });

  it('suppresses bus copies with their own ids by tool name in FIFO order', () => {
    const c = new ToolFrameCorrelator();
    c.noteLoopFrame({ type: 'tool-start', toolName: 'fs.read', toolCallId: 'p1' });
    c.noteLoopFrame({ type: 'tool-start', toolName: 'fs.read', toolCallId: 'p2' });
    expect(c.fromBusStart({ callId: 'uuid-a', toolName: 'fs.read' })).toBeNull();
    expect(c.fromBusStart({ callId: 'uuid-b', toolName: 'fs.read' })).toBeNull();
    expect(c.fromBusComplete({ callId: 'uuid-a', ok: true })).toBeNull();
    // A third call the loop never announced is forwarded.
    expect(c.fromBusStart({ callId: 'uuid-c', toolName: 'fs.read' })).toMatchObject({ type: 'tool-start', toolCallId: 'uuid-c' });
  });

  it('forwards unannounced calls as tool-start + tool-complete pairs', () => {
    const c = new ToolFrameCorrelator();
    expect(c.fromBusStart({ callId: 'n1', toolName: 'delegate.task', args: { q: 1 }, startedAt: 't' })).toEqual({
      type: 'tool-start', toolName: 'delegate.task', toolCallId: 'n1', input: { q: 1 }, startedAt: 't',
    });
    expect(c.fromBusComplete({ callId: 'n1', toolName: 'delegate.task', ok: false, output: 'bad', durationMs: 4, error: true })).toEqual({
      type: 'tool-complete', toolCallId: 'n1', toolName: 'delegate.task', ok: false, output: 'bad', durationMs: 4, error: 'bad',
    });
    // Completion without a forwarded start is ignored (no orphan cards).
    expect(c.fromBusComplete({ callId: 'n1', ok: true })).toBeNull();
    expect(c.fromBusComplete({ callId: 'never', ok: true })).toBeNull();
  });

  it('stops matching by name once the loop reports the call finished', () => {
    const c = new ToolFrameCorrelator();
    c.noteLoopFrame({ type: 'tool-start', toolName: 't', toolCallId: 'p1' });
    c.noteLoopFrame({ type: 'tool-end', toolName: 't', toolCallId: 'p1', result: '', ok: true });
    expect(c.fromBusStart({ callId: 'later', toolName: 't' })).not.toBeNull();
  });
});

/** Streams one text chunk, then blocks until the request is aborted. */
class HangingStreamProvider implements ProviderAdapter {
  async generate(_request: ProviderRequest): Promise<ProviderResponse> {
    return { assistantMessage: 'sync' };
  }

  async *generateStream(request: ProviderRequest) {
    yield { type: 'text' as const, text: 'partial' };
    await new Promise<void>((_resolve, reject) => {
      const fail = () => reject(new Error('Agent run aborted.'));
      if (request.signal?.aborted) fail();
      request.signal?.addEventListener('abort', fail, { once: true });
    });
  }
}

describe('POST /api/sessions/:id/stream abort', () => {
  it('aborts the run when the client disconnects and does not report chat:error', async () => {
    const runtime = createNodeRuntime({ provider: new HangingStreamProvider() });
    try {
      const seen: Array<{ type: string; data: Record<string, unknown> }> = [];
      const finished = new Promise<void>((resolve) => {
        runtime.eventBus.subscribe((event) => {
          seen.push({ type: event.type, data: event.data });
          if (event.type === 'session:active_changed' && event.data.active === false) resolve();
        });
      });
      const controller = new AbortController();
      const response = await runtime.fetch(new Request('http://localhost/api/sessions/abort-me/stream', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: 'hello' }),
        signal: controller.signal,
      }));
      const reader = chunkReader(response);
      await reader.until((t) => t.includes('partial'));
      controller.abort();
      await finished;

      const types = seen.map((e) => e.type);
      expect(types).not.toContain('chat:error');
      expect(seen.find((e) => e.type === 'session:aborted')?.data).toMatchObject({ sessionId: 'abort-me', reason: 'client_disconnected' });
      const active = await runtime.fetch(new Request('http://localhost/api/sessions/active'));
      const { sessions } = await active.json() as { sessions: Array<{ sessionId: string }> };
      expect(sessions.map((s) => s.sessionId)).not.toContain('abort-me');
    } finally {
      await runtime.shutdown?.();
    }
  });
});
