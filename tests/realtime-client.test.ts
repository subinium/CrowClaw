import { readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const REPO_ROOT = path.resolve(__dirname, '..');

// ---------------------------------------------------------------------------
// Wire type mirror
// ---------------------------------------------------------------------------

describe('dashboard wire types mirror the shared kernel', () => {
  const frameTypes = (file: string, typeName: string): string[] => {
    const src = readFileSync(path.join(REPO_ROOT, file), 'utf-8');
    const start = src.indexOf(`export type ${typeName} =`);
    const body = src.slice(start, src.indexOf(';\n\n', start));
    return [...body.matchAll(/type: '([^']+)'/g)].map((m) => m[1]!).sort();
  };

  it('ChatStreamFrame lists the same frame types', () => {
    expect(frameTypes('packages/web/ui/src/lib/realtime-types.ts', 'ChatStreamFrame'))
      .toEqual(frameTypes('packages/shared/src/kernel.ts', 'ChatStreamFrame'));
  });
});

// ---------------------------------------------------------------------------
// ws.ts helpers
// ---------------------------------------------------------------------------

describe('ws.ts helpers', () => {
  it('parseServerFrame reads v1 envelopes and marks control frames', async () => {
    const { parseServerFrame } = await import('../packages/web/ui/src/lib/ws.js');
    expect(parseServerFrame(JSON.stringify({ v: 1, seq: 4, ts: 't', type: 'job:start', sessionId: 's', data: { a: 1 } })))
      .toEqual({ type: 'job:start', data: { a: 1 }, seq: 4, control: false, sessionId: 's', ts: 't' });
    expect(parseServerFrame(JSON.stringify({ v: 1, seq: 0, ts: 't', type: 'heartbeat', data: {} }))).toMatchObject({ control: true });
  });

  it('only fresh session events toast; replayed ones are silent', async () => {
    const { isFreshEvent } = await import('../packages/web/ui/src/app.js');
    const now = Date.parse('2026-12-23T12:00:00Z');
    expect(isFreshEvent(undefined, now)).toBe(true);
    expect(isFreshEvent('2026-12-23T11:59:55Z', now)).toBe(true);
    expect(isFreshEvent('2026-12-23T11:58:00Z', now)).toBe(false);
  });

  it('parseServerFrame accepts the legacy shapes', async () => {
    const { parseServerFrame } = await import('../packages/web/ui/src/lib/ws.js');
    expect(parseServerFrame(JSON.stringify({ type: 'chat:message', data: { x: 1 } }))).toEqual({ type: 'chat:message', data: { x: 1 }, seq: 0, control: false });
    expect(parseServerFrame(JSON.stringify({ type: 'ping' }))).toMatchObject({ type: 'ping', control: true });
    expect(parseServerFrame('not json')).toBeNull();
    expect(parseServerFrame(JSON.stringify({ data: {} }))).toBeNull();
  });

  it('SeqTracker dedupes replay overlap and tracks the highest seq', async () => {
    const { SeqTracker } = await import('../packages/web/ui/src/lib/ws.js');
    const tracker = new SeqTracker();
    expect([5, 6, 5, 4, 6, 7].map((s) => tracker.accept(s))).toEqual([true, true, false, true, false, true]);
    expect(tracker.lastSeq).toBe(7);
    expect(tracker.accept(0)).toBe(true); // unsequenced frames always pass
    tracker.reset(100);
    expect(tracker.lastSeq).toBe(100);
    expect(tracker.accept(5)).toBe(true);
  });

  it('backoffDelay uses full jitter capped at 30 s', async () => {
    const { backoffDelay } = await import('../packages/web/ui/src/lib/ws.js');
    expect(backoffDelay(0, () => 1)).toBe(1000);
    expect(backoffDelay(3, () => 1)).toBe(8000);
    expect(backoffDelay(20, () => 1)).toBe(30_000);
    expect(backoffDelay(20, () => 0.5)).toBe(15_000);
    expect(backoffDelay(5, () => 0)).toBe(250); // floor keeps a hot loop away
  });
});

// ---------------------------------------------------------------------------
// ws.ts client behaviour (protocol v1)
// ---------------------------------------------------------------------------

describe('ws.ts client (protocol v1)', () => {
  let instances: MockSocket[];
  let sources: MockEventSource[];
  const listeners = new Map<string, Array<() => void>>();
  const documentEvents: Array<{ type: string; detail: unknown }> = [];
  let visibility = 'visible';

  class MockSocket {
    static OPEN = 1;
    static CONNECTING = 0;
    static CLOSING = 2;
    static CLOSED = 3;
    readyState = 0;
    sent: Array<Record<string, unknown>> = [];
    onopen: (() => void) | null = null;
    onclose: (() => void) | null = null;
    onmessage: ((ev: { data: string }) => void) | null = null;
    onerror: ((ev: unknown) => void) | null = null;
    constructor(public url: string) { instances.push(this); }
    send(data: string) { this.sent.push(JSON.parse(data)); }
    close() { this.readyState = 3; }
    open() { this.readyState = 1; this.onopen?.(); }
    frame(frame: Record<string, unknown>) { this.onmessage?.({ data: JSON.stringify({ v: 1, ts: 't', data: {}, ...frame }) }); }
    drop() { this.readyState = 3; this.onclose?.(); }
  }

  class MockEventSource {
    onopen: (() => void) | null = null;
    onmessage: ((ev: { data: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    closed = false;
    constructor(public url: string) { sources.push(this); }
    close() { this.closed = true; }
    frame(frame: Record<string, unknown>) { this.onmessage?.({ data: JSON.stringify({ v: 1, ts: 't', data: {}, ...frame }) }); }
  }

  const target = (scope: string) => ({
    addEventListener: (type: string, fn: () => void) => {
      const key = `${scope}:${type}`;
      listeners.set(key, [...(listeners.get(key) ?? []), fn]);
    },
    removeEventListener: (type: string, fn: () => void) => {
      const key = `${scope}:${type}`;
      listeners.set(key, (listeners.get(key) ?? []).filter((f) => f !== fn));
    },
  });
  const fire = (key: string) => { for (const fn of listeners.get(key) ?? []) fn(); };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(1);
    instances = [];
    sources = [];
    listeners.clear();
    documentEvents.length = 0;
    visibility = 'visible';
    vi.stubGlobal('location', { protocol: 'http:', host: 'localhost:3000', origin: 'http://localhost:3000' });
    vi.stubGlobal('WebSocket', MockSocket);
    vi.stubGlobal('EventSource', MockEventSource);
    vi.stubGlobal('window', target('window'));
    vi.stubGlobal('document', {
      ...target('document'),
      get visibilityState() { return visibility; },
      dispatchEvent: (event: { type: string; detail?: unknown }) => { documentEvents.push({ type: event.type, detail: event.detail }); return true; },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const load = async () => (await import('../packages/web/ui/src/lib/ws.js')).connectWebSocket;

  it('subscribes on open and resumes with since=lastSeq after a reconnect', async () => {
    const connect = await load();
    const onEvent = vi.fn();
    const client = connect({ onEvent });
    instances[0]!.open();
    expect(instances[0]!.sent[0]).toEqual({ type: 'subscribe' });
    instances[0]!.frame({ seq: 0, type: 'hello', data: { epoch: 'e1', heartbeatMs: 15000, authenticated: true } });
    instances[0]!.frame({ seq: 1, type: 'job:start', data: { a: 1 } });
    instances[0]!.frame({ seq: 2, type: 'job:start', data: { a: 2 } });
    expect(client.lastSeq()).toBe(2);

    instances[0]!.drop();
    vi.advanceTimersByTime(1000);
    instances[1]!.open();
    expect(instances[1]!.sent[0]).toEqual({ type: 'subscribe', since: 2, epoch: 'e1' });

    // Replay overlap is delivered once.
    instances[1]!.frame({ seq: 2, type: 'job:start', data: { a: 2 } });
    instances[1]!.frame({ seq: 3, type: 'job:start', data: { a: 3 } });
    expect(onEvent.mock.calls.map((c) => c[0].seq)).toEqual([1, 2, 3]);
    client.close();
  });

  it('answers heartbeats with pong and forwards them as events', async () => {
    const connect = await load();
    const onEvent = vi.fn();
    const client = connect({ onEvent });
    instances[0]!.open();
    instances[0]!.frame({ seq: 0, type: 'heartbeat', data: { sessions: 1, subscribers: 2, clients: 1, droppedSinceLast: 0 } });
    expect(instances[0]!.sent.at(-1)).toEqual({ type: 'pong' });
    expect(onEvent).toHaveBeenCalledWith({ type: 'heartbeat', data: { sessions: 1, subscribers: 2, clients: 1, droppedSinceLast: 0 } });
    client.close();
  });

  it('turns resync and dropped frames into onResync + a crowclaw:resync document event', async () => {
    const connect = await load();
    const onResync = vi.fn();
    const client = connect({ onEvent: vi.fn(), onResync });
    instances[0]!.open();
    instances[0]!.frame({ seq: 5, type: 'job:start' });
    instances[0]!.frame({ seq: 0, type: 'resync', data: { reason: 'epoch', headSeq: 1, epoch: 'e2' } });
    expect(client.lastSeq()).toBe(1);
    instances[0]!.frame({ seq: 0, type: 'dropped', data: { count: 3, seq: 9 } });
    expect(onResync.mock.calls.map((c) => c[0])).toEqual([{ reason: 'epoch' }, { reason: 'dropped' }]);
    expect(documentEvents.map((e) => [e.type, e.detail])).toEqual([
      ['crowclaw:resync', { reason: 'epoch' }],
      ['crowclaw:resync', { reason: 'dropped' }],
    ]);
    client.close();
  });

  it('reconnects immediately on online and when the tab becomes visible', async () => {
    const connect = await load();
    const client = connect({ onEvent: vi.fn() });
    instances[0]!.drop(); // backoff timer pending
    expect(instances).toHaveLength(1);
    fire('window:online');
    expect(instances).toHaveLength(2);

    instances[1]!.drop();
    visibility = 'hidden';
    fire('document:visibilitychange');
    expect(instances).toHaveLength(2);
    visibility = 'visible';
    fire('document:visibilitychange');
    expect(instances).toHaveLength(3);

    client.close();
    expect(listeners.get('window:online')).toEqual([]);
    expect(listeners.get('document:visibilitychange')).toEqual([]);
  });

  it('falls back to the SSE envelope stream, keeps the seq, then probes WS and switches back', async () => {
    const connect = await load();
    const onEvent = vi.fn();
    const onFallback = vi.fn();
    const client = connect({ onEvent, onFallback });
    instances[0]!.open();
    instances[0]!.frame({ seq: 7, type: 'job:start' });
    instances[0]!.drop();
    vi.advanceTimersByTime(1000);
    instances[1]!.drop();
    vi.advanceTimersByTime(2000);
    instances[2]!.drop();
    vi.advanceTimersByTime(4000);

    expect(onFallback).toHaveBeenCalledOnce();
    expect(client.isFallback()).toBe(true);
    expect(sources[0]!.url).toBe('http://localhost:3000/api/events?v=1&since=7');
    sources[0]!.frame({ seq: 7, type: 'job:start' }); // duplicate: ignored
    sources[0]!.frame({ seq: 8, type: 'job:start' });
    expect(onEvent.mock.calls.map((c) => c[0].seq)).toEqual([7, 8]);

    // Background probe after 60 s; success closes the SSE stream.
    const before = instances.length;
    vi.advanceTimersByTime(60_000);
    expect(instances.length).toBe(before + 1);
    instances.at(-1)!.open();
    expect(sources[0]!.closed).toBe(true);
    expect(client.isFallback()).toBe(false);
    expect(instances.at(-1)!.sent[0]).toEqual({ type: 'subscribe', since: 8 });
    client.close();
  });

  it('keeps SSE when the probe fails and probes again later', async () => {
    const connect = await load();
    const client = connect({ onEvent: vi.fn() });
    for (const delay of [1000, 2000, 4000]) {
      instances.at(-1)!.drop();
      vi.advanceTimersByTime(delay);
    }
    expect(client.isFallback()).toBe(true);
    vi.advanceTimersByTime(60_000);
    const probes = instances.length;
    instances.at(-1)!.drop();
    expect(client.isFallback()).toBe(true);
    expect(sources[0]!.closed).toBe(false);
    vi.advanceTimersByTime(60_000);
    expect(instances.length).toBe(probes + 1);
    client.close();
    expect(sources[0]!.closed).toBe(true);
  });

  it('closes a socket the server reports as unauthenticated', async () => {
    const connect = await load();
    const client = connect({ onEvent: vi.fn() });
    instances[0]!.open();
    instances[0]!.frame({ seq: 0, type: 'hello', data: { authenticated: false, heartbeatMs: 15000 } });
    expect(instances[0]!.readyState).toBe(3);
    client.close();
  });
});

// ---------------------------------------------------------------------------
// sse.ts
// ---------------------------------------------------------------------------

describe('SseParser', () => {
  const parse = async (chunks: string[]) => {
    const { SseParser } = await import('../packages/web/ui/src/lib/sse.js');
    const out: Array<{ event: string; data: string; id?: string }> = [];
    const parser = new SseParser((m) => out.push(m));
    for (const c of chunks) parser.push(c);
    parser.end();
    return out;
  };

  it('joins multi-line data fields with newlines', async () => {
    expect(await parse(['data: line one\ndata: line two\n\n'])).toEqual([{ event: 'message', data: 'line one\nline two' }]);
  });

  it('handles CRLF and lone CR line endings, including split across chunks', async () => {
    expect(await parse(['data: a\r', '\n\r\ndata: b\r\r'])).toEqual([
      { event: 'message', data: 'a' },
      { event: 'message', data: 'b' },
    ]);
  });

  it('ignores comments and unknown fields, keeps event and id', async () => {
    expect(await parse([': ping\n\nretry: 3000\n\nid: 4\nevent: status\nfoo: bar\ndata: {"x":1}\n\n'])).toEqual([
      { event: 'status', data: '{"x":1}', id: '4' },
    ]);
  });

  it('reassembles frames split mid-line and flushes a trailing frame at end of stream', async () => {
    expect(await parse(['da', 'ta: {"type":"te', 'xt-delta"}\n', '\ndata: tail'])).toEqual([
      { event: 'message', data: '{"type":"text-delta"}' },
      { event: 'message', data: 'tail' },
    ]);
  });

  it('only strips one leading space from values', async () => {
    expect(await parse(['data:  two spaces\ndata:none\n\n'])).toEqual([{ event: 'message', data: ' two spaces\nnone' }]);
  });
});

describe('createStreamDispatcher', () => {
  const callbacks = () => ({
    onTextDelta: vi.fn(),
    onToolStart: vi.fn(),
    onToolEnd: vi.fn(),
    onToolComplete: vi.fn(),
    onIterationStart: vi.fn(),
    onDone: vi.fn(),
    onError: vi.fn(),
    onSkillMatched: vi.fn(),
  });

  it('fires onDone exactly once for done + [DONE] and ignores later frames', async () => {
    const { createStreamDispatcher } = await import('../packages/web/ui/src/lib/sse.js');
    const cb = callbacks();
    const d = createStreamDispatcher(cb);
    d.handleData('{"type":"text-delta","content":"hi"}');
    d.handleData('{"type":"done","response":"hi"}');
    d.handleData('[DONE]');
    d.handleData('{"type":"text-delta","content":"late"}');
    d.finish();
    expect(cb.onDone).toHaveBeenCalledOnce();
    expect(cb.onTextDelta.mock.calls).toEqual([['hi']]);
  });

  it('routes tool frames, preferring onToolComplete for tool-complete', async () => {
    const { createStreamDispatcher } = await import('../packages/web/ui/src/lib/sse.js');
    const cb = callbacks();
    const d = createStreamDispatcher(cb);
    d.handleData(JSON.stringify({ type: 'tool-start', toolName: 'web.search', toolCallId: 't1', input: { q: 'x' } }));
    d.handleData(JSON.stringify({ type: 'tool-end', toolName: 'web.search', toolCallId: 't1', result: 'r', ok: true }));
    d.handleData(JSON.stringify({ type: 'tool-complete', toolCallId: 't2', ok: false, output: 'o', durationMs: 3, error: 'e' }));
    expect(cb.onToolStart).toHaveBeenCalledWith('web.search', 't1', { q: 'x' });
    expect(cb.onToolEnd).toHaveBeenCalledWith('t1', 'r', true);
    expect(cb.onToolComplete).toHaveBeenCalledWith('t2', false, 'o', 3, 'e');
  });

  it('completes the card through onToolEnd when onToolComplete is absent', async () => {
    const { createStreamDispatcher } = await import('../packages/web/ui/src/lib/sse.js');
    const cb = callbacks();
    const { onToolComplete: _omit, ...rest } = cb;
    const d = createStreamDispatcher(rest);
    d.handleData(JSON.stringify({ type: 'tool-complete', toolCallId: 't2', ok: true, output: 'o' }));
    expect(cb.onToolEnd).toHaveBeenCalledWith('t2', 'o', true);
  });

  it('skips malformed frames and forwards errors and skill matches', async () => {
    const { createStreamDispatcher } = await import('../packages/web/ui/src/lib/sse.js');
    const cb = callbacks();
    const d = createStreamDispatcher(cb);
    d.handleData('{broken');
    d.handleData(JSON.stringify({ type: 'skill-matched', matches: [{ skillSlug: 's' }], query: 'q' }));
    d.handleData(JSON.stringify({ type: 'error', error: 'bad' }));
    expect(cb.onSkillMatched).toHaveBeenCalledWith([{ skillSlug: 's' }], 'q');
    expect(cb.onError).toHaveBeenCalledWith('bad');
    expect(cb.onDone).not.toHaveBeenCalled();
  });
});

describe('streamMessage', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('parses a chunked stream with multi-line frames and calls onDone once', async () => {
    const enc = new TextEncoder();
    const chunks = [
      ': ping\n\n',
      'data: {"type":"text-delta",',
      '"content":"Hel"}\r\n\r\ndata: {"type":"text-delta","content":"lo"}\n\n',
      'data: {"type":"done","response":"Hello"}\n\ndata: [DONE]\n\n',
    ];
    vi.stubGlobal('location', { origin: 'http://localhost:3000' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new ReadableStream({
      start(controller) {
        for (const c of chunks) controller.enqueue(enc.encode(c));
        controller.close();
      },
    }), { headers: { 'content-type': 'text/event-stream' } })));
    const { streamMessage } = await import('../packages/web/ui/src/lib/sse.js');
    const text: string[] = [];
    let resolveDone!: () => void;
    const done = new Promise<void>((r) => { resolveDone = r; });
    const onDone = vi.fn(() => resolveDone());
    streamMessage('s1', 'hi', {
      onTextDelta: (t) => text.push(t),
      onToolStart: vi.fn(),
      onToolEnd: vi.fn(),
      onIterationStart: vi.fn(),
      onDone,
      onError: vi.fn(),
    });
    await done;
    await new Promise((r) => setTimeout(r, 10));
    expect(text.join('')).toBe('Hello');
    expect(onDone).toHaveBeenCalledOnce();
  });

  it('does not report an error when the caller aborts', async () => {
    vi.stubGlobal('location', { origin: 'http://localhost:3000' });
    vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    })));
    const { streamMessage } = await import('../packages/web/ui/src/lib/sse.js');
    const onError = vi.fn();
    const controller = streamMessage('s1', 'hi', {
      onTextDelta: vi.fn(), onToolStart: vi.fn(), onToolEnd: vi.fn(), onIterationStart: vi.fn(), onDone: vi.fn(), onError,
    });
    controller.abort();
    await new Promise((r) => setTimeout(r, 10));
    expect(onError).not.toHaveBeenCalled();
  });
});
