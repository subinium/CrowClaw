/**
 * Realtime client for CrowClaw dashboard events (protocol v1, see
 * docs/realtime-protocol.md).
 *
 * - Every server frame is an envelope `{v, seq, ts, type, sessionId?, data}`;
 *   event frames are deduplicated by `seq` and the highest seen is sent back
 *   as `since` on reconnect so the server replays what was missed.
 * - `resync` / `dropped` frames mean local state may be stale: `onResync`
 *   fires and a `crowclaw:resync` document event lets views refetch.
 * - Reconnects use full-jitter backoff (1 s doubling to 30 s) and also fire
 *   on `online` and when the tab becomes visible.
 * - After repeated failures it falls back to the SSE envelope stream (which
 *   carries the same events) and keeps probing WebSocket in the background.
 */

import type { ControlTopics } from './realtime-types.js';
import { connectRealtimeEventStream } from './sse.js';

export interface RealtimeEvent {
  type: string;
  data: Record<string, unknown>;
  /** Bus sequence number; absent for heartbeat and legacy frames. */
  seq?: number;
  sessionId?: string;
  /** Server publish time (ISO 8601) from the v1 envelope. */
  ts?: string;
}

export interface ResyncDetail {
  reason: 'gap' | 'epoch' | 'dropped';
}

export interface WsCallbacks {
  onEvent: (event: RealtimeEvent) => void;
  onOpen?: () => void;
  onClose?: () => void;
  onError?: (error: Event) => void;
  /**
   * Fired the moment the client gives up on WebSocket and switches to the
   * SSE fallback. The dashboard surfaces a banner (issue #141).
   */
  onFallback?: () => void;
  /**
   * Fired when the user manually triggers a WS reconnect via the banner
   * button. The transport is reset to a clean state and `connect()` runs
   * again from scratch.
   */
  onReconnect?: () => void;
  /** The server could not replay what we missed; refetch any cached state. */
  onResync?: (detail: ResyncDetail) => void;
}

export interface WsClient {
  send: (message: { type: string; [key: string]: unknown }) => void;
  close: () => void;
  isConnected: () => boolean;
  /** Whether the client is currently running on the SSE fallback. */
  isFallback: () => boolean;
  /**
   * Force a clean reconnect attempt. Closes any active WS/SSE, resets
   * the failure counter, and schedules an immediate connection. The
   * `onReconnect` callback fires before the new connection starts.
   */
  reconnect: () => void;
  /** Highest event seq seen so far (0 before the first event). */
  lastSeq: () => number;
}

const MAX_RECONNECT_DELAY = 30_000;
const INITIAL_RECONNECT_DELAY = 1_000;
const MIN_RECONNECT_DELAY = 250;
const MAX_FAILURES_BEFORE_FALLBACK = 3;
const FALLBACK_PROBE_MS = 60_000;
const DEDUPE_WINDOW = 1024;
const CONTROL_TYPES = new Set(['hello', 'heartbeat', 'pong', 'resync', 'dropped', 'connected', 'ping', 'status']);

/** Full-jitter backoff: uniform in [MIN, min(30 s, 1 s * 2^attempt)]. */
export const backoffDelay = (attempt: number, random: () => number = Math.random): number => {
  const ceiling = Math.min(MAX_RECONNECT_DELAY, INITIAL_RECONNECT_DELAY * 2 ** Math.max(0, attempt));
  return Math.max(MIN_RECONNECT_DELAY, Math.round(random() * ceiling));
};

export interface ParsedFrame {
  type: string;
  data: Record<string, unknown>;
  /** 0 for control and legacy frames. */
  seq: number;
  control: boolean;
  sessionId?: string;
  ts?: string;
}

/** Parse one server frame. Accepts v1 envelopes and the pre-v1 shapes. */
export const parseServerFrame = (raw: unknown): ParsedFrame | null => {
  let parsed: unknown;
  try {
    parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const frame = parsed as { v?: unknown; seq?: unknown; ts?: unknown; type?: unknown; data?: unknown; sessionId?: unknown };
  if (typeof frame.type !== 'string') return null;
  const data = frame.data && typeof frame.data === 'object' ? frame.data as Record<string, unknown> : null;
  if (frame.v === 1 && typeof frame.seq === 'number') {
    return {
      type: frame.type,
      data: data ?? {},
      seq: frame.seq,
      control: frame.seq === 0 || CONTROL_TYPES.has(frame.type),
      ...(typeof frame.sessionId === 'string' ? { sessionId: frame.sessionId } : {}),
      ...(typeof frame.ts === 'string' ? { ts: frame.ts } : {}),
    };
  }
  // Legacy: `{type, data}` broadcasts and flat control frames.
  return {
    type: frame.type,
    data: data ?? (parsed as Record<string, unknown>),
    seq: 0,
    control: CONTROL_TYPES.has(frame.type),
  };
};

/** Remembers recently seen seqs so replay overlap and fallback switches never double-deliver. */
export class SeqTracker {
  private highest = 0;
  private readonly seen = new Set<number>();

  get lastSeq(): number {
    return this.highest;
  }

  /** True when the event is new and should be delivered. */
  accept(seq: number): boolean {
    if (seq <= 0) return true;
    if (this.seen.has(seq) || seq <= this.highest - DEDUPE_WINDOW) return false;
    this.seen.add(seq);
    if (seq > this.highest) this.highest = seq;
    if (this.seen.size > DEDUPE_WINDOW * 2) {
      const floor = this.highest - DEDUPE_WINDOW;
      for (const s of this.seen) if (s <= floor) this.seen.delete(s);
    }
    return true;
  }

  /** Forget everything and continue from `seq` (after a resync). */
  reset(seq = 0): void {
    this.seen.clear();
    this.highest = seq;
  }
}

const buildWsUrl = (): string => {
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  // Same-origin WebSocket carries the HttpOnly auth cookie automatically.
  // We intentionally do NOT append `?token=...` — query strings leak into
  // access logs and the Referer header even when the connection is TLS.
  return `${protocol}//${location.host}/ws`;
};

const dispatchResyncEvent = (detail: ResyncDetail): void => {
  if (typeof document === 'undefined' || typeof CustomEvent === 'undefined') return;
  document.dispatchEvent(new CustomEvent('crowclaw:resync', { detail }));
};

export const connectWebSocket = (callbacks: WsCallbacks): WsClient => {
  let ws: WebSocket | null = null;
  let closed = false;
  let attempt = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let probeTimer: ReturnType<typeof setTimeout> | null = null;
  let watchdogTimer: ReturnType<typeof setInterval> | null = null;
  let consecutiveFailures = 0;
  let sseFallbackCleanup: (() => void) | null = null;
  let fallbackActive = false;
  let epoch: string | null = null;
  let lastFrameAt = 0;
  const tracker = new SeqTracker();

  const clearTimer = (timer: ReturnType<typeof setTimeout> | null): null => {
    if (timer !== null) clearTimeout(timer);
    return null;
  };

  const stopWatchdog = () => {
    if (watchdogTimer !== null) clearInterval(watchdogTimer);
    watchdogTimer = null;
  };

  const resync = (reason: ResyncDetail['reason']) => {
    callbacks.onResync?.({ reason });
    dispatchResyncEvent({ reason });
  };

  /** Shared by the WS and SSE paths so both deliver identically. */
  const handleFrame = (frame: ParsedFrame, reply?: (message: { type: string }) => void): void => {
    lastFrameAt = Date.now();
    if (!frame.control) {
      if (!tracker.accept(frame.seq)) return;
      callbacks.onEvent({
        type: frame.type,
        data: frame.data,
        ...(frame.seq > 0 ? { seq: frame.seq } : {}),
        ...(frame.sessionId ? { sessionId: frame.sessionId } : {}),
        ...(frame.ts ? { ts: frame.ts } : {}),
      });
      return;
    }
    switch (frame.type) {
      case 'hello': {
        const data = frame.data as Partial<ControlTopics['hello']>;
        if (typeof data.epoch === 'string') epoch = data.epoch;
        if (data.authenticated === false) {
          // The server closes unauthenticated sockets after a grace period;
          // leave now so the failure counts toward fallback right away.
          ws?.close();
          return;
        }
        if (reply && typeof data.heartbeatMs === 'number' && data.heartbeatMs > 0) startWatchdog(data.heartbeatMs);
        return;
      }
      case 'heartbeat':
        reply?.({ type: 'pong' });
        callbacks.onEvent({ type: 'heartbeat', data: frame.data });
        return;
      case 'resync': {
        const data = frame.data as Partial<ControlTopics['resync']>;
        if (typeof data.epoch === 'string') epoch = data.epoch;
        tracker.reset(typeof data.headSeq === 'number' ? data.headSeq : 0);
        resync(data.reason === 'epoch' ? 'epoch' : 'gap');
        return;
      }
      case 'dropped':
        resync('dropped');
        return;
      case 'ping':
        // Pre-v1 servers ping at the application level.
        reply?.({ type: 'pong' });
        return;
      case 'status':
      case 'connected':
        callbacks.onEvent({ type: 'status', data: frame.data });
        return;
      default:
        return;
    }
  };

  const startWatchdog = (heartbeatMs: number) => {
    stopWatchdog();
    // A half-open TCP connection never fires `close`; missing heartbeats do.
    watchdogTimer = setInterval(() => {
      if (ws && Date.now() - lastFrameAt > heartbeatMs * 2.5) ws.close();
    }, heartbeatMs);
  };

  const subscribeMessage = (): { type: string; [key: string]: unknown } => (
    tracker.lastSeq > 0
      ? { type: 'subscribe', since: tracker.lastSeq, ...(epoch ? { epoch } : {}) }
      : { type: 'subscribe' }
  );

  const stopFallback = () => {
    if (sseFallbackCleanup) {
      sseFallbackCleanup();
      sseFallbackCleanup = null;
    }
    probeTimer = clearTimer(probeTimer);
    fallbackActive = false;
  };

  const scheduleProbe = () => {
    if (closed || !fallbackActive) return;
    probeTimer = clearTimer(probeTimer);
    probeTimer = setTimeout(() => {
      probeTimer = null;
      connect();
    }, FALLBACK_PROBE_MS);
  };

  const fallbackToSse = () => {
    if (sseFallbackCleanup || closed) return;
    fallbackActive = true;
    sseFallbackCleanup = connectRealtimeEventStream({
      since: tracker.lastSeq > 0 ? tracker.lastSeq : undefined,
      onFrame: (raw) => {
        const frame = parseServerFrame(raw);
        if (frame) handleFrame(frame);
      },
      onOpen: () => callbacks.onOpen?.(),
      onError: () => callbacks.onClose?.(),
    });
    callbacks.onFallback?.();
    scheduleProbe();
  };

  const connect = () => {
    if (closed) return;

    if (!fallbackActive && consecutiveFailures >= MAX_FAILURES_BEFORE_FALLBACK) {
      fallbackToSse();
      return;
    }

    let socket: WebSocket;
    try {
      socket = new WebSocket(buildWsUrl());
    } catch {
      onSocketFailure();
      return;
    }
    ws = socket;

    socket.onopen = () => {
      consecutiveFailures = 0;
      attempt = 0;
      lastFrameAt = Date.now();
      // Recovered from SSE fallback (background probe): WS takes over and
      // the seq tracker keeps both streams from double-delivering.
      if (fallbackActive) stopFallback();
      callbacks.onOpen?.();
      send(subscribeMessage());
    };

    socket.onmessage = (event: MessageEvent) => {
      const frame = parseServerFrame(typeof event.data === 'string' ? event.data : '');
      if (frame) handleFrame(frame, send);
    };

    socket.onclose = () => {
      if (ws === socket) ws = null;
      stopWatchdog();
      if (closed) return;
      onSocketFailure();
    };

    socket.onerror = (err: Event) => {
      callbacks.onError?.(err);
    };
  };

  const onSocketFailure = () => {
    if (fallbackActive) {
      // Probe failed; SSE keeps carrying events.
      scheduleProbe();
      return;
    }
    callbacks.onClose?.();
    consecutiveFailures++;
    scheduleReconnect();
  };

  const scheduleReconnect = () => {
    if (closed) return;
    reconnectTimer = clearTimer(reconnectTimer);
    const delay = backoffDelay(attempt);
    attempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  };

  /** `online` / tab-visible: try now instead of waiting out the backoff. */
  const reconnectSoon = () => {
    if (closed || isConnected() || (ws && ws.readyState === WebSocket.CONNECTING)) return;
    reconnectTimer = clearTimer(reconnectTimer);
    probeTimer = clearTimer(probeTimer);
    attempt = 0;
    connect();
  };

  const onOnline = () => reconnectSoon();
  const onVisibility = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') reconnectSoon();
  };
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('online', onOnline);
  }
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', onVisibility);
  }

  const send = (message: { type: string; [key: string]: unknown }) => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(message));
    }
  };

  const teardownSocket = () => {
    stopWatchdog();
    if (ws) {
      ws.onclose = null;
      ws.onerror = null;
      ws.close();
      ws = null;
    }
  };

  const close = () => {
    closed = true;
    reconnectTimer = clearTimer(reconnectTimer);
    teardownSocket();
    stopFallback();
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('online', onOnline);
    }
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', onVisibility);
    }
  };

  const isConnected = (): boolean => {
    return ws !== null && ws.readyState === WebSocket.OPEN;
  };

  const isFallback = (): boolean => fallbackActive;

  const reconnect = (): void => {
    if (closed) return;
    callbacks.onReconnect?.();
    reconnectTimer = clearTimer(reconnectTimer);
    stopFallback();
    teardownSocket();
    consecutiveFailures = 0;
    attempt = 0;
    connect();
  };

  connect();

  return { send, close, isConnected, isFallback, reconnect, lastSeq: () => tracker.lastSeq };
};
