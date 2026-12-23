import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventBus } from '../packages/runtime-node/src/event-bus.js';
import {
  WebSocketManager,
  acceptNodeUpgrade,
  isWebSocketOriginAllowed,
  markNodeUpgrade,
  isNodeUpgrade,
  takeNodeUpgradeDecision,
  createWebSocketResponse,
} from '../packages/runtime-node/src/websocket.js';

// ---------------------------------------------------------------------------
// Mock WebSocket for server-side tests
// ---------------------------------------------------------------------------

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  readyState = MockWebSocket.OPEN;
  bufferedAmount = 0;
  sent: string[] = [];
  closeCode: number | undefined;
  closeReason: string | undefined;
  private listeners = new Map<string, ((...args: unknown[]) => void)[]>();

  send(data: string) {
    if (this.readyState !== MockWebSocket.OPEN) throw new Error('WebSocket is not open');
    this.sent.push(data);
  }

  close(code?: number, reason?: string) {
    this.closeCode = code;
    this.closeReason = reason;
    this.readyState = MockWebSocket.CLOSED;
  }

  addEventListener(event: string, handler: (...args: unknown[]) => void) {
    const handlers = this.listeners.get(event) ?? [];
    handlers.push(handler);
    this.listeners.set(event, handlers);
  }

  removeEventListener(event: string, handler: (...args: unknown[]) => void) {
    const handlers = this.listeners.get(event) ?? [];
    this.listeners.set(event, handlers.filter(h => h !== handler));
  }

  simulateMessage(data: unknown) {
    const handlers = this.listeners.get('message') ?? [];
    for (const h of handlers) h({ data } as unknown);
  }

  simulateClose() {
    this.readyState = MockWebSocket.CLOSED;
    const handlers = this.listeners.get('close') ?? [];
    for (const h of handlers) h();
  }

  simulateError() {
    const handlers = this.listeners.get('error') ?? [];
    for (const h of handlers) h(new Error('connection failed'));
  }

  frames(): Array<{ v: number; seq: number; ts: string; type: string; sessionId?: string; data: Record<string, unknown> }> {
    return this.sent.map((s) => JSON.parse(s));
  }

  types(): string[] {
    return this.frames().map((f) => f.type);
  }
}

/** `ws`-library flavoured socket: protocol-level ping + pong events. */
class MockNodeWebSocket extends MockWebSocket {
  pings = 0;
  terminated = false;
  private pongListeners: Array<() => void> = [];
  ping() { this.pings += 1; }
  terminate() { this.terminated = true; this.readyState = MockWebSocket.CLOSED; }
  on(event: string, listener: () => void) { if (event === 'pong') this.pongListeners.push(listener); return this; }
  simulatePong() { for (const l of this.pongListeners) l(); }
}

// ---------------------------------------------------------------------------
// WebSocketManager tests
// ---------------------------------------------------------------------------

describe('WebSocketManager', () => {
  let manager: WebSocketManager;
  let eventBus: EventBus;

  beforeEach(() => {
    vi.useFakeTimers();
    manager = new WebSocketManager();
    eventBus = new EventBus();
  });

  afterEach(() => {
    manager.stop();
    vi.useRealTimers();
  });

  describe('connection tracking', () => {
    it('tracks added connections', () => {
      const ws = new MockWebSocket();
      manager.addConnection(ws as unknown as WebSocket, true);
      expect(manager.connectionCount).toBe(1);
    });

    it('sends a hello envelope on add', () => {
      const ws = new MockWebSocket();
      manager.start(eventBus);
      eventBus.emit('session:created', { sessionId: 'pre' });
      manager.addConnection(ws as unknown as WebSocket, true);
      expect(ws.sent.length).toBe(1);
      const msg = ws.frames()[0]!;
      expect(msg).toMatchObject({ v: 1, seq: 0, type: 'hello' });
      expect(msg.ts).toBeDefined();
      expect(msg.data).toMatchObject({
        protocol: 1,
        seq: 1,
        epoch: eventBus.epoch,
        authenticated: true,
        heartbeatMs: 15_000,
        bufferSize: 1000,
      });
    });

    it('removes connection on close', () => {
      const ws = new MockWebSocket();
      manager.addConnection(ws as unknown as WebSocket, true);
      expect(manager.connectionCount).toBe(1);
      ws.simulateClose();
      expect(manager.connectionCount).toBe(0);
    });

    it('removes connection on error', () => {
      const ws = new MockWebSocket();
      manager.addConnection(ws as unknown as WebSocket, true);
      ws.simulateError();
      expect(manager.connectionCount).toBe(0);
    });

    it('handles multiple connections', () => {
      const ws1 = new MockWebSocket();
      const ws2 = new MockWebSocket();
      manager.addConnection(ws1 as unknown as WebSocket, true);
      manager.addConnection(ws2 as unknown as WebSocket, true);
      expect(manager.connectionCount).toBe(2);
      ws1.simulateClose();
      expect(manager.connectionCount).toBe(1);
    });

    it('removeConnection is idempotent', () => {
      const ws = new MockWebSocket();
      manager.addConnection(ws as unknown as WebSocket, true);
      manager.removeConnection(ws as unknown as WebSocket);
      manager.removeConnection(ws as unknown as WebSocket);
      expect(manager.connectionCount).toBe(0);
    });

    it('rejects authenticated sockets beyond maxConnections with 1013', () => {
      const small = new WebSocketManager({ maxConnections: 1 });
      const a = new MockWebSocket();
      const b = new MockWebSocket();
      expect(small.addConnection(a as unknown as WebSocket, true)).toBe(true);
      expect(small.addConnection(b as unknown as WebSocket, true)).toBe(false);
      expect(b.closeCode).toBe(1013);
      small.stop();
    });
  });

  describe('unauthenticated sockets', () => {
    it('receive only hello and are closed with 1008 after the grace period', async () => {
      const ws = new MockWebSocket();
      manager.start(eventBus);
      manager.addConnection(ws as unknown as WebSocket, false);
      expect(ws.frames()[0]).toMatchObject({ type: 'hello', data: { authenticated: false } });

      eventBus.emit('chat:message', { sessionId: 's', userMessage: 'secret' });
      ws.simulateMessage(JSON.stringify({ type: 'subscribe', since: 0 }));
      vi.advanceTimersByTime(9_999);
      expect(ws.types()).toEqual(['hello']);
      expect(ws.readyState).toBe(MockWebSocket.OPEN);

      vi.advanceTimersByTime(1);
      expect(ws.closeCode).toBe(1008);
      expect(manager.getStats().subscribers).toBe(0);
    });

    it('do not count toward the authenticated connection cap', () => {
      const small = new WebSocketManager({ maxConnections: 1, maxUnauthenticated: 1 });
      const anon = new MockWebSocket();
      const anon2 = new MockWebSocket();
      const authed = new MockWebSocket();
      expect(small.addConnection(anon as unknown as WebSocket, false)).toBe(true);
      expect(small.addConnection(authed as unknown as WebSocket, true)).toBe(true);
      expect(small.addConnection(anon2 as unknown as WebSocket, false)).toBe(false);
      expect(small.connectionCount).toBe(1);
      small.stop();
    });

    it('cannot abort sessions', () => {
      const abortFn = vi.fn();
      manager.onAbort(abortFn);
      const ws = new MockWebSocket();
      manager.addConnection(ws as unknown as WebSocket, false);
      ws.simulateMessage(JSON.stringify({ type: 'session:abort', sessionId: 'sess-123' }));
      expect(abortFn).not.toHaveBeenCalled();
    });
  });

  describe('broadcasting', () => {
    it('broadcasts envelopes to all connections', () => {
      const ws1 = new MockWebSocket();
      const ws2 = new MockWebSocket();
      manager.addConnection(ws1 as unknown as WebSocket, true);
      manager.addConnection(ws2 as unknown as WebSocket, true);

      manager.broadcast('chat:message', { text: 'hello' });

      for (const ws of [ws1, ws2]) {
        const msg = ws.frames()[1]!;
        expect(msg).toMatchObject({ v: 1, seq: 1, type: 'chat:message', data: { text: 'hello' } });
      }
      // Serialized once and shared.
      expect(ws1.sent[1]).toBe(ws2.sent[1]);
    });

    it('routes broadcast through the bus when started so frames are replayable', () => {
      const ws = new MockWebSocket();
      manager.start(eventBus);
      manager.addConnection(ws as unknown as WebSocket, true);
      manager.broadcast('job:start', { sessionId: 'j1' });
      expect(eventBus.headSeq).toBe(1);
      expect(ws.frames()[1]).toMatchObject({ seq: 1, type: 'job:start', sessionId: 'j1' });
    });

    it('removes connection that throws on send', () => {
      const ws = new MockWebSocket();
      manager.addConnection(ws as unknown as WebSocket, true);
      ws.readyState = MockWebSocket.CLOSED;

      manager.broadcast('chat:message', { text: 'hello' });
      expect(manager.connectionCount).toBe(0);
    });
  });

  describe('backpressure', () => {
    it('stops writing above the high-water mark and resumes once the buffer drains', () => {
      const ws = new MockWebSocket();
      manager.addConnection(ws as unknown as WebSocket, true);
      ws.bufferedAmount = 2 * 1024 * 1024;

      manager.broadcast('chat:message', { i: 1 });
      manager.broadcast('chat:message', { i: 2 });
      expect(ws.sent.length).toBe(1); // hello only

      ws.bufferedAmount = 0;
      vi.advanceTimersByTime(50);
      expect(ws.frames().slice(1).map((f) => f.data.i)).toEqual([1, 2]);
    });

    it('drops the oldest frames beyond the queue cap and reports the loss', () => {
      const small = new WebSocketManager({ maxQueuedFrames: 3, highWaterMarkBytes: 100 });
      const ws = new MockWebSocket();
      small.start(eventBus);
      small.addConnection(ws as unknown as WebSocket, true);
      ws.bufferedAmount = 1000;

      for (let i = 0; i < 8; i++) eventBus.emit('chat:message', { sessionId: 's', userMessage: String(i) });
      expect(small.getStats().totalDropped).toBe(5);

      ws.bufferedAmount = 0;
      vi.advanceTimersByTime(50);
      const frames = ws.frames().slice(1);
      expect(frames.slice(0, 3).map((f) => f.data.userMessage)).toEqual(['5', '6', '7']);
      expect(frames[3]).toMatchObject({ type: 'dropped', seq: 0, data: { count: 5, seq: 8 } });

      // Heartbeat reports the per-client loss since the previous heartbeat.
      vi.advanceTimersByTime(15_000);
      const heartbeat = ws.frames().find((f) => f.type === 'heartbeat')!;
      expect(heartbeat.data.droppedSinceLast).toBe(5);
      small.stop();
    });

    it('never awaits send (flush is synchronous)', () => {
      const ws = new MockWebSocket();
      manager.addConnection(ws as unknown as WebSocket, true);
      manager.broadcast('chat:message', { i: 1 });
      expect(ws.sent.length).toBe(2);
    });
  });

  describe('EventBus relay', () => {
    it('relays EventBus events as envelopes with seq and lifted sessionId', () => {
      const ws = new MockWebSocket();
      manager.start(eventBus);
      manager.addConnection(ws as unknown as WebSocket, true);

      eventBus.emit('chat:message', { sessionId: 's1', userMessage: 'test' });

      expect(ws.sent.length).toBe(2);
      const relayed = ws.frames()[1]!;
      expect(relayed).toMatchObject({ v: 1, seq: 1, type: 'chat:message', sessionId: 's1', data: { userMessage: 'test' } });
      expect(relayed.ts).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    });

    it('stops relaying after stop()', () => {
      const ws = new MockWebSocket();
      manager.start(eventBus);
      manager.addConnection(ws as unknown as WebSocket, true);
      manager.stop();

      eventBus.emit('chat:message', { sessionId: 's', userMessage: 'test' });
      expect(ws.sent.length).toBe(1);
      expect(ws.closeCode).toBe(1001);
    });
  });

  describe('heartbeat', () => {
    it('sends a single heartbeat envelope with real client counts every 15 seconds', () => {
      const ws = new MockWebSocket();
      manager.setStatsProvider(() => ({ sessions: 4, sseSubscribers: 2 }));
      manager.start(eventBus);
      manager.addConnection(ws as unknown as WebSocket, true);
      eventBus.subscribe(() => {}); // bus listeners must not inflate the count

      vi.advanceTimersByTime(15_000);

      expect(ws.types()).toEqual(['hello', 'heartbeat']);
      const heartbeat = ws.frames()[1]!;
      expect(heartbeat.seq).toBe(0);
      expect(heartbeat.data).toMatchObject({ sessions: 4, clients: 1, subscribers: 3, droppedSinceLast: 0 });
    });

    it('disconnects unresponsive clients after two heartbeat cycles', () => {
      const ws = new MockWebSocket();
      manager.start(eventBus);
      manager.addConnection(ws as unknown as WebSocket, true);

      vi.advanceTimersByTime(15_000);
      expect(manager.connectionCount).toBe(1);

      vi.advanceTimersByTime(15_000);
      expect(manager.connectionCount).toBe(0);
    });

    it('keeps alive clients that send any frame', () => {
      const ws = new MockWebSocket();
      manager.start(eventBus);
      manager.addConnection(ws as unknown as WebSocket, true);

      vi.advanceTimersByTime(15_000);
      ws.simulateMessage(JSON.stringify({ type: 'pong' }));
      vi.advanceTimersByTime(15_000);
      expect(manager.connectionCount).toBe(1);
    });

    it('uses protocol-level ping/pong when the socket supports it', () => {
      const ws = new MockNodeWebSocket();
      manager.start(eventBus);
      manager.addConnection(ws as unknown as WebSocket, true);

      vi.advanceTimersByTime(15_000);
      expect(ws.pings).toBe(1);
      ws.simulatePong();
      vi.advanceTimersByTime(15_000);
      expect(manager.connectionCount).toBe(1);

      vi.advanceTimersByTime(15_000); // no pong this time
      expect(manager.connectionCount).toBe(0);
      expect(ws.terminated).toBe(true);
    });
  });

  describe('subscribe', () => {
    it('filters events by exact topics (legacy channels alias)', () => {
      const ws = new MockWebSocket();
      manager.addConnection(ws as unknown as WebSocket, true);

      ws.simulateMessage(JSON.stringify({ type: 'subscribe', channels: ['chat:message'] }));

      manager.broadcast('chat:message', { text: 'included' });
      manager.broadcast('job:start', { id: 'excluded' });

      expect(ws.types()).toEqual(['hello', 'chat:message']);
    });

    it('supports prefix topics and a sessionId filter', () => {
      const ws = new MockWebSocket();
      manager.start(eventBus);
      manager.addConnection(ws as unknown as WebSocket, true);
      ws.simulateMessage(JSON.stringify({ type: 'subscribe', topics: ['session:*'], sessionId: 'a' }));

      eventBus.emit('session:steered', { sessionId: 'a', directive: 'x' });
      eventBus.emit('session:steered', { sessionId: 'b', directive: 'y' });
      eventBus.emit('chat:message', { sessionId: 'a', userMessage: 'no' });

      expect(ws.frames().slice(1).map((f) => [f.type, f.sessionId])).toEqual([['session:steered', 'a']]);
    });

    it('receives all events when no subscribe message is sent', () => {
      const ws = new MockWebSocket();
      manager.addConnection(ws as unknown as WebSocket, true);

      manager.broadcast('chat:message', { text: 'a' });
      manager.broadcast('job:start', { id: 'b' });

      expect(ws.sent.length).toBe(3);
    });

    it('replays buffered events after `since` without duplicating live ones', () => {
      manager.start(eventBus);
      for (let i = 1; i <= 5; i++) eventBus.emit('chat:message', { sessionId: 's', userMessage: String(i) });

      const ws = new MockWebSocket();
      manager.addConnection(ws as unknown as WebSocket, true);
      eventBus.emit('chat:message', { sessionId: 's', userMessage: '6' }); // live, before subscribe
      ws.simulateMessage(JSON.stringify({ type: 'subscribe', since: 2 }));
      eventBus.emit('chat:message', { sessionId: 's', userMessage: '7' });

      const seqs = ws.frames().filter((f) => f.type === 'chat:message').map((f) => f.seq);
      expect(seqs.sort((a, b) => a - b)).toEqual([3, 4, 5, 6, 7]);
    });

    it('sends resync when `since` fell out of the replay buffer', () => {
      const bus = new EventBus({ bufferSize: 3 });
      manager.start(bus);
      for (let i = 0; i < 10; i++) bus.emit('job:start', { sessionId: `j${i}` });
      const ws = new MockWebSocket();
      manager.addConnection(ws as unknown as WebSocket, true);
      ws.simulateMessage(JSON.stringify({ type: 'subscribe', since: 2 }));

      const resync = ws.frames().find((f) => f.type === 'resync')!;
      expect(resync.data).toMatchObject({ reason: 'gap', requestedSince: 2, oldestSeq: 8, headSeq: 10, epoch: bus.epoch });
      expect(ws.frames().filter((f) => f.type === 'job:start')).toHaveLength(0);
    });

    it('sends resync with reason epoch when `since` is ahead of the bus (server restarted)', () => {
      manager.start(eventBus);
      eventBus.emit('job:start', { sessionId: 'j' });
      const ws = new MockWebSocket();
      manager.addConnection(ws as unknown as WebSocket, true);
      ws.simulateMessage(JSON.stringify({ type: 'subscribe', since: 500 }));
      expect(ws.frames().find((f) => f.type === 'resync')?.data.reason).toBe('epoch');
    });
  });

  describe('client message handling', () => {
    it('responds to ping with a pong envelope', () => {
      const ws = new MockWebSocket();
      manager.addConnection(ws as unknown as WebSocket, true);

      ws.simulateMessage(JSON.stringify({ type: 'ping' }));

      const pong = ws.frames().at(-1)!;
      expect(pong.type).toBe('pong');
      expect(pong.ts).toBeDefined();
    });

    it('closes the socket with 1009 when a frame exceeds maxFrameBytes', () => {
      const ws = new MockWebSocket();
      manager.addConnection(ws as unknown as WebSocket, true);
      ws.simulateMessage('x'.repeat(64 * 1024 + 1));
      expect(ws.closeCode).toBe(1009);
      expect(manager.connectionCount).toBe(0);
    });

    it('calls abort handler on session:abort when authenticated', () => {
      const abortFn = vi.fn();
      manager.onAbort(abortFn);

      const ws = new MockWebSocket();
      manager.addConnection(ws as unknown as WebSocket, true);

      ws.simulateMessage(JSON.stringify({ type: 'session:abort', sessionId: 'sess-123' }));
      expect(abortFn).toHaveBeenCalledWith('sess-123');
    });

    it('ignores session:abort when not authenticated', () => {
      const abortFn = vi.fn();
      manager.onAbort(abortFn);

      const ws = new MockWebSocket();
      manager.addConnection(ws as unknown as WebSocket, false); // not authenticated

      ws.simulateMessage(JSON.stringify({ type: 'session:abort', sessionId: 'sess-123' }));
      expect(abortFn).not.toHaveBeenCalled();
    });

    it('ignores session:abort with no handler', () => {
      const ws = new MockWebSocket();
      manager.addConnection(ws as unknown as WebSocket, true);
      // Should not throw
      ws.simulateMessage(JSON.stringify({ type: 'session:abort', sessionId: 'sess-123' }));
    });

    it('ignores session:abort with empty sessionId', () => {
      const abortFn = vi.fn();
      manager.onAbort(abortFn);

      const ws = new MockWebSocket();
      manager.addConnection(ws as unknown as WebSocket, true);

      ws.simulateMessage(JSON.stringify({ type: 'session:abort', sessionId: '' }));
      expect(abortFn).not.toHaveBeenCalled();
    });

    it('ignores malformed messages', () => {
      const ws = new MockWebSocket();
      manager.addConnection(ws as unknown as WebSocket, true);

      ws.simulateMessage('not-json');
      ws.simulateMessage(JSON.stringify({ noType: true }));
      ws.simulateMessage(JSON.stringify(null));

      // Only the hello frame
      expect(ws.sent.length).toBe(1);
    });
  });

  describe('stop()', () => {
    it('clears all connections', () => {
      const ws1 = new MockWebSocket();
      const ws2 = new MockWebSocket();
      manager.start(eventBus);
      manager.addConnection(ws1 as unknown as WebSocket, true);
      manager.addConnection(ws2 as unknown as WebSocket, true);

      manager.stop();
      expect(manager.connectionCount).toBe(0);
    });

    it('clears heartbeat interval', () => {
      manager.start(eventBus);
      const ws = new MockWebSocket();
      manager.addConnection(ws as unknown as WebSocket, true);
      manager.stop();

      const sentBefore = ws.sent.length;
      vi.advanceTimersByTime(30_000);
      expect(ws.sent.length).toBe(sentBefore);
      expect(ws.readyState).toBe(MockWebSocket.CLOSED);
    });
  });
});

// ---------------------------------------------------------------------------
// Origin policy + Node upgrade handshake
// ---------------------------------------------------------------------------

describe('WebSocket origin policy', () => {
  const req = (headers: Record<string, string>, url = 'http://127.0.0.1:3117/ws') =>
    new Request(url, { headers: { upgrade: 'websocket', ...headers } });

  it('allows non-browser clients without an Origin header', () => {
    expect(isWebSocketOriginAllowed(req({ host: '127.0.0.1:3117' }), [])).toBe(true);
  });

  it('allows same-origin (host match, any scheme behind a TLS proxy)', () => {
    expect(isWebSocketOriginAllowed(req({ host: 'claw.example.com', origin: 'https://claw.example.com' }), [])).toBe(true);
  });

  it('rejects cross-origin pages unless allow-listed', () => {
    const cross = req({ host: '127.0.0.1:3117', origin: 'https://evil.example' });
    expect(isWebSocketOriginAllowed(cross, [])).toBe(false);
    expect(isWebSocketOriginAllowed(cross, ['https://evil.example'])).toBe(true);
    expect(isWebSocketOriginAllowed(cross, ['*'])).toBe(true);
    expect(isWebSocketOriginAllowed(req({ host: '127.0.0.1:3117', origin: 'null' }), [])).toBe(false);
  });

  it('reads CROWCLAW_ALLOWED_ORIGINS and the manager allowlist provider', () => {
    vi.stubEnv('CROWCLAW_ALLOWED_ORIGINS', 'https://a.example, https://b.example');
    const manager = new WebSocketManager();
    manager.setOriginAllowlistProvider(() => ['https://public.example']);
    expect(manager.allowedOrigins()).toEqual(['https://a.example', 'https://b.example', 'https://public.example']);
    vi.unstubAllEnvs();
  });

  it('acceptNodeUpgrade returns 403 for a foreign origin and records no decision', () => {
    const request = req({ host: '127.0.0.1:3117', origin: 'https://evil.example' });
    markNodeUpgrade(request);
    expect(isNodeUpgrade(request)).toBe(true);
    expect(acceptNodeUpgrade(request, true).status).toBe(403);
    expect(takeNodeUpgradeDecision(request)).toBeUndefined();
  });

  it('acceptNodeUpgrade returns 204 and records the privilege decision once', () => {
    const request = req({ host: '127.0.0.1:3117', origin: 'http://127.0.0.1:3117' });
    markNodeUpgrade(request);
    expect(acceptNodeUpgrade(request, false).status).toBe(204);
    expect(takeNodeUpgradeDecision(request)).toEqual({ privileged: false });
    expect(takeNodeUpgradeDecision(request)).toBeUndefined();
  });

  it('WebSocketPair path rejects foreign origins with 403 before upgrading', () => {
    const response = createWebSocketResponse(req({ host: '127.0.0.1:3117', origin: 'https://evil.example' }), new WebSocketManager(), true);
    expect(response.status).toBe(403);
  });
});

// ---------------------------------------------------------------------------
// WS client module tests
// ---------------------------------------------------------------------------

describe('ws client module', () => {
  it('exports connectWebSocket function', async () => {
    const mod = await import('../packages/web/ui/src/lib/ws.js');
    expect(typeof mod.connectWebSocket).toBe('function');
  });
});

// ---------------------------------------------------------------------------
// WS client logic tests (with mocked WebSocket)
// ---------------------------------------------------------------------------

describe('ws client behavior', () => {
  let originalWebSocket: typeof globalThis.WebSocket;
  let mockInstances: MockClientWebSocket[];

  class MockClientWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;

    url: string;
    readyState = MockClientWebSocket.CONNECTING;
    onopen: ((ev: Event) => void) | null = null;
    onclose: ((ev: Event) => void) | null = null;
    onmessage: ((ev: MessageEvent) => void) | null = null;
    onerror: ((ev: Event) => void) | null = null;
    sent: string[] = [];

    constructor(url: string) {
      this.url = url;
      mockInstances.push(this);
    }

    send(data: string) {
      this.sent.push(data);
    }

    close() {
      this.readyState = MockClientWebSocket.CLOSED;
    }

    simulateOpen() {
      this.readyState = MockClientWebSocket.OPEN;
      this.onopen?.(new Event('open'));
    }

    simulateMessage(data: string) {
      this.onmessage?.(new MessageEvent('message', { data }));
    }

    simulateClose() {
      this.readyState = MockClientWebSocket.CLOSED;
      this.onclose?.(new Event('close'));
    }

    simulateError() {
      this.onerror?.(new Event('error'));
    }
  }

  beforeEach(() => {
    vi.useFakeTimers();
    mockInstances = [];
    originalWebSocket = globalThis.WebSocket;

    // Mock location
    vi.stubGlobal('location', { protocol: 'http:', host: 'localhost:3000', origin: 'http://localhost:3000' });

    // Mock WebSocket constructor
    globalThis.WebSocket = MockClientWebSocket as unknown as typeof WebSocket;
    (globalThis.WebSocket as unknown as Record<string, number>).OPEN = MockClientWebSocket.OPEN;
    (globalThis.WebSocket as unknown as Record<string, number>).CONNECTING = MockClientWebSocket.CONNECTING;
    (globalThis.WebSocket as unknown as Record<string, number>).CLOSING = MockClientWebSocket.CLOSING;
    (globalThis.WebSocket as unknown as Record<string, number>).CLOSED = MockClientWebSocket.CLOSED;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    globalThis.WebSocket = originalWebSocket;
    vi.unstubAllGlobals();
  });

  it('connects to ws:// URL derived from location', async () => {
    const { connectWebSocket } = await import('../packages/web/ui/src/lib/ws.js');
    const client = connectWebSocket({ onEvent: vi.fn() });
    expect(mockInstances.length).toBe(1);
    expect(mockInstances[0].url).toBe('ws://localhost:3000/ws');
    client.close();
  });

  it('calls onOpen callback on connection', async () => {
    const { connectWebSocket } = await import('../packages/web/ui/src/lib/ws.js');
    const onOpen = vi.fn();
    const client = connectWebSocket({ onEvent: vi.fn(), onOpen });

    mockInstances[0].simulateOpen();
    expect(onOpen).toHaveBeenCalledTimes(1);
    client.close();
  });

  it('sends subscribe message on open', async () => {
    const { connectWebSocket } = await import('../packages/web/ui/src/lib/ws.js');
    const client = connectWebSocket({ onEvent: vi.fn() });

    mockInstances[0].simulateOpen();
    expect(mockInstances[0].sent.length).toBe(1);
    const msg = JSON.parse(mockInstances[0].sent[0]);
    expect(msg.type).toBe('subscribe');
    client.close();
  });

  it('dispatches events from server messages', async () => {
    const { connectWebSocket } = await import('../packages/web/ui/src/lib/ws.js');
    const onEvent = vi.fn();
    const client = connectWebSocket({ onEvent });

    mockInstances[0].simulateOpen();
    mockInstances[0].simulateMessage(JSON.stringify({ type: 'chat:message', data: { text: 'hi' } }));

    expect(onEvent).toHaveBeenCalledWith({ type: 'chat:message', data: { text: 'hi' } });
    client.close();
  });

  it('responds to server ping with pong', async () => {
    const { connectWebSocket } = await import('../packages/web/ui/src/lib/ws.js');
    const client = connectWebSocket({ onEvent: vi.fn() });

    mockInstances[0].simulateOpen();
    mockInstances[0].simulateMessage(JSON.stringify({ type: 'ping' }));

    const lastSent = JSON.parse(mockInstances[0].sent[mockInstances[0].sent.length - 1]);
    expect(lastSent.type).toBe('pong');
    client.close();
  });

  it('reports isConnected correctly', async () => {
    const { connectWebSocket } = await import('../packages/web/ui/src/lib/ws.js');
    const client = connectWebSocket({ onEvent: vi.fn() });

    expect(client.isConnected()).toBe(false);
    mockInstances[0].simulateOpen();
    expect(client.isConnected()).toBe(true);
    client.close();
    expect(client.isConnected()).toBe(false);
  });

  it('reconnects with exponential backoff', async () => {
    const { connectWebSocket } = await import('../packages/web/ui/src/lib/ws.js');
    const client = connectWebSocket({ onEvent: vi.fn() });

    // First connection fails
    mockInstances[0].simulateClose();
    expect(mockInstances.length).toBe(1);

    // After 1s delay, reconnect attempt
    vi.advanceTimersByTime(1_000);
    expect(mockInstances.length).toBe(2);

    // Second failure
    mockInstances[1].simulateClose();

    // After 2s delay
    vi.advanceTimersByTime(2_000);
    expect(mockInstances.length).toBe(3);

    client.close();
  });

  it('falls back to SSE after 3 consecutive failures', async () => {
    let eventSourceCreated = false;
    class MockEventSource {
      onopen: ((ev: Event) => void) | null = null;
      onerror: ((ev: Event) => void) | null = null;
      addEventListener = vi.fn();
      close = vi.fn();
      constructor() { eventSourceCreated = true; }
    }
    vi.stubGlobal('EventSource', MockEventSource);

    const { connectWebSocket } = await import('../packages/web/ui/src/lib/ws.js');
    const client = connectWebSocket({ onEvent: vi.fn() });

    // Fail 3 times with reconnect delays
    mockInstances[0].simulateClose();
    vi.advanceTimersByTime(1_000);
    mockInstances[1].simulateClose();
    vi.advanceTimersByTime(2_000);
    mockInstances[2].simulateClose();
    vi.advanceTimersByTime(4_000);

    // After 3 failures, no 4th WebSocket is created — SSE fallback is used
    expect(mockInstances.length).toBe(3);
    expect(eventSourceCreated).toBe(true);

    client.close();
  });

  it('send() is a no-op when not connected', async () => {
    const { connectWebSocket } = await import('../packages/web/ui/src/lib/ws.js');
    const client = connectWebSocket({ onEvent: vi.fn() });

    // Not yet open
    client.send({ type: 'test' });
    expect(mockInstances[0].sent.length).toBe(0);
    client.close();
  });

  it('send() works when connected', async () => {
    const { connectWebSocket } = await import('../packages/web/ui/src/lib/ws.js');
    const client = connectWebSocket({ onEvent: vi.fn() });

    mockInstances[0].simulateOpen();
    client.send({ type: 'session:abort', sessionId: 'abc' });

    // subscribe msg + abort msg
    expect(mockInstances[0].sent.length).toBe(2);
    const msg = JSON.parse(mockInstances[0].sent[1]);
    expect(msg.type).toBe('session:abort');
    expect(msg.sessionId).toBe('abc');
    client.close();
  });

  it('ignores malformed server messages', async () => {
    const { connectWebSocket } = await import('../packages/web/ui/src/lib/ws.js');
    const onEvent = vi.fn();
    const client = connectWebSocket({ onEvent });

    mockInstances[0].simulateOpen();
    mockInstances[0].simulateMessage('not-json');
    mockInstances[0].simulateMessage(JSON.stringify({ noType: true }));

    expect(onEvent).not.toHaveBeenCalled();
    client.close();
  });

  it('calls onClose when connection drops', async () => {
    const { connectWebSocket } = await import('../packages/web/ui/src/lib/ws.js');
    const onClose = vi.fn();
    const client = connectWebSocket({ onEvent: vi.fn(), onClose });

    mockInstances[0].simulateOpen();
    mockInstances[0].simulateClose();
    expect(onClose).toHaveBeenCalledTimes(1);
    client.close();
  });

  it('calls onError on WebSocket error', async () => {
    const { connectWebSocket } = await import('../packages/web/ui/src/lib/ws.js');
    const onError = vi.fn();
    const client = connectWebSocket({ onEvent: vi.fn(), onError });

    mockInstances[0].simulateError();
    expect(onError).toHaveBeenCalledTimes(1);
    client.close();
  });

  it('does not reconnect after explicit close', async () => {
    const { connectWebSocket } = await import('../packages/web/ui/src/lib/ws.js');
    const client = connectWebSocket({ onEvent: vi.fn() });

    mockInstances[0].simulateOpen();
    client.close();

    vi.advanceTimersByTime(30_000);
    expect(mockInstances.length).toBe(1);
  });

  it('doubles the backoff ceiling (jitter pinned to its maximum)', async () => {
    // Full jitter picks uniformly below the ceiling; pin it to the top so
    // the doubling is observable.
    vi.spyOn(Math, 'random').mockReturnValue(1);
    const { connectWebSocket } = await import('../packages/web/ui/src/lib/ws.js');
    const client = connectWebSocket({ onEvent: vi.fn() });

    // Fail and reconnect: delays are 1s, 2s, but we only get 3 before fallback
    // So test the delay doubling
    mockInstances[0].simulateClose();
    vi.advanceTimersByTime(999);
    expect(mockInstances.length).toBe(1); // Not yet
    vi.advanceTimersByTime(1);
    expect(mockInstances.length).toBe(2); // At 1000ms

    mockInstances[1].simulateClose();
    vi.advanceTimersByTime(1999);
    expect(mockInstances.length).toBe(2); // Not yet
    vi.advanceTimersByTime(1);
    expect(mockInstances.length).toBe(3); // At 2000ms

    client.close();
  });
});
