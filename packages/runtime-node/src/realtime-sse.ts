// ---------------------------------------------------------------------------
// Server-Sent Events transports: the global `/api/events` stream and the
// per-request chat stream. Runtime-agnostic (Web Streams only) so the same
// code serves Node, Bun and Workers.
// ---------------------------------------------------------------------------

import {
  CHAT_STREAM_DONE_SENTINEL,
  KERNEL_PROTOCOL_VERSION,
  createControlFrame,
  formatSseComment,
  formatSseData,
  formatSseEnvelope,
  formatSseFrame,
  formatSseRetry,
  type AnyEnvelope,
  type ChatStreamFrame,
  type ControlEnvelope,
  type SseMode,
  type SubscribeFilter,
} from '@crowclaw/shared/kernel';
import type { EventBus } from './event-bus.js';
import type { SseSubscriber } from './runtime-support.js';

export const SSE_HEARTBEAT_MS = 15_000;
export const SSE_RETRY_MS = 3_000;
/** Unread bytes a subscriber may accumulate before live events are dropped. */
export const SSE_HIGH_WATER_MARK_BYTES = 256 * 1024;

export const SSE_HEADERS: Record<string, string> = {
  'content-type': 'text/event-stream',
  'cache-control': 'no-cache',
  'connection': 'keep-alive',
  // Disable response buffering in nginx-style proxies so frames arrive live.
  'x-accel-buffering': 'no',
};

const encoder = new TextEncoder();
const byteCache: Record<SseMode, WeakMap<AnyEnvelope, Uint8Array>> = {
  named: new WeakMap(),
  envelope: new WeakMap(),
};

/** Encoded SSE frame for an envelope, built once and shared by every subscriber. */
function envelopeBytes(envelope: AnyEnvelope, mode: SseMode): Uint8Array {
  let bytes = byteCache[mode].get(envelope);
  if (!bytes) {
    bytes = encoder.encode(formatSseEnvelope(envelope, mode));
    byteCache[mode].set(envelope, bytes);
  }
  return bytes;
}

const byteLengthStrategy = (highWaterMark: number): QueuingStrategy<Uint8Array> => ({
  highWaterMark,
  size: (chunk) => chunk.byteLength,
});

export interface EventStreamOptions {
  eventBus: EventBus;
  /** Request whose `signal` ends the stream. */
  request: Request;
  /** `envelope` sends unnamed full envelopes; `named` keeps `event: <type>` frames. */
  mode: SseMode;
  /** Replay buffered events with seq greater than this before going live. */
  since?: number;
  filter?: SubscribeFilter;
  /** Runtime-wide registry so shutdown can close every stream in one pass. */
  registry?: Set<SseSubscriber>;
  stats?: () => { sessions: number; subscribers: number };
  heartbeatMs?: number;
  retryMs?: number;
  highWaterMarkBytes?: number;
}

/**
 * `GET /api/events`. Frames carry `id: <seq>` so EventSource resumes with
 * Last-Event-ID; live events are dropped (and counted) while the consumer
 * is more than `highWaterMarkBytes` behind; a `: ping` comment and a
 * heartbeat frame go out every `heartbeatMs`.
 */
export function createEventStreamResponse(options: EventStreamOptions): Response {
  const { eventBus, request, mode } = options;
  const heartbeatMs = options.heartbeatMs ?? SSE_HEARTBEAT_MS;
  let teardown: (() => void) | null = null;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let droppedSinceHeartbeat = 0;
      let droppedUnreported = 0;
      let unsubscribe: (() => void) | null = null;
      let heartbeat: ReturnType<typeof setInterval> | null = null;
      let entry: SseSubscriber | null = null;

      function cleanup(): void {
        if (closed) return;
        closed = true;
        if (heartbeat) clearInterval(heartbeat);
        unsubscribe?.();
        if (entry) options.registry?.delete(entry);
        request.signal?.removeEventListener('abort', cleanup);
        try { controller.close(); } catch { /* already closed or cancelled */ }
      }

      function enqueue(bytes: Uint8Array): boolean {
        if (closed) return false;
        try {
          controller.enqueue(bytes);
          return true;
        } catch {
          cleanup();
          return false;
        }
      }

      function control(frame: ControlEnvelope, namedEvent: string, namedPayload: Record<string, unknown>): Uint8Array {
        return encoder.encode(mode === 'envelope'
          ? formatSseEnvelope(frame, 'envelope')
          : formatSseFrame(namedEvent, namedPayload));
      }

      function sendLive(bytes: Uint8Array): void {
        if (closed) return;
        if (controller.desiredSize !== null && controller.desiredSize <= 0) {
          droppedSinceHeartbeat += 1;
          droppedUnreported += 1;
          return;
        }
        if (droppedUnreported > 0) {
          const count = droppedUnreported;
          droppedUnreported = 0;
          const seq = eventBus.headSeq;
          if (!enqueue(control(createControlFrame('dropped', { count, seq }), 'dropped', { count, seq, timestamp: new Date().toISOString() }))) return;
        }
        enqueue(bytes);
      }

      enqueue(encoder.encode(formatSseRetry(options.retryMs ?? SSE_RETRY_MS)));
      const hello = createControlFrame('hello', {
        protocol: KERNEL_PROTOCOL_VERSION,
        seq: eventBus.headSeq,
        epoch: eventBus.epoch,
        authenticated: true,
        heartbeatMs,
        bufferSize: eventBus.kernel.bufferSize,
      });
      enqueue(control(hello, 'status', {
        type: 'connected',
        timestamp: hello.ts,
        seq: hello.data.seq,
        epoch: hello.data.epoch,
      }));

      // Replay and subscribe in the same synchronous turn: no event can be
      // published in between, so there are no gaps or duplicates.
      if (options.since !== undefined) {
        const replay = eventBus.since(options.since, options.filter);
        if (!replay.ok) {
          const resync = createControlFrame('resync', {
            reason: replay.reason ?? 'gap',
            requestedSince: options.since,
            oldestSeq: replay.oldestSeq,
            headSeq: replay.headSeq,
            epoch: eventBus.epoch,
          });
          enqueue(control(resync, 'resync', { ...resync.data, timestamp: resync.ts }));
        } else {
          // Replay is bounded by the bus buffer, so it bypasses the drop policy.
          for (const envelope of replay.events) enqueue(envelopeBytes(envelope, mode));
        }
      }

      unsubscribe = eventBus.subscribeEnvelopes((envelope) => sendLive(envelopeBytes(envelope, mode)), options.filter);

      heartbeat = setInterval(() => {
        if (closed) return;
        const stats = options.stats?.() ?? { sessions: 0, subscribers: options.registry?.size ?? 0 };
        const frame = createControlFrame('heartbeat', {
          seq: eventBus.headSeq,
          sessions: stats.sessions,
          subscribers: stats.subscribers,
          clients: stats.subscribers,
          droppedSinceLast: droppedSinceHeartbeat,
        });
        droppedSinceHeartbeat = 0;
        enqueue(encoder.encode(formatSseComment('ping')));
        enqueue(control(frame, 'heartbeat', { ...frame.data, timestamp: frame.ts }));
      }, heartbeatMs);
      (heartbeat as { unref?: () => void }).unref?.();

      // `unsubscribe` doubles as full teardown so runtime shutdown (which
      // calls clearInterval + unsubscribe + controller.close) releases
      // everything without knowing about this module.
      entry = { controller, heartbeat, unsubscribe: cleanup };
      options.registry?.add(entry);
      teardown = cleanup;

      if (request.signal?.aborted) cleanup();
      else request.signal?.addEventListener('abort', cleanup, { once: true });
    },
    cancel() {
      teardown?.();
    },
  }, byteLengthStrategy(options.highWaterMarkBytes ?? SSE_HIGH_WATER_MARK_BYTES));

  return new Response(stream, { headers: SSE_HEADERS });
}

// ---------------------------------------------------------------------------
// Chat stream
// ---------------------------------------------------------------------------

export interface ChatStreamSink {
  /** Forward one frame. `done` is terminal: later frames are ignored. */
  send(frame: ChatStreamFrame): void;
  /** True once the client went away (cancel or request abort). */
  readonly disconnected: boolean;
  /** True once a `done` frame was sent. */
  readonly done: boolean;
}

export interface ChatStreamOptions {
  request: Request;
  /** Called once when the client disconnects before the terminal `done` frame. */
  onDisconnect: () => void;
  heartbeatMs?: number;
}

/**
 * Per-request chat stream. Guarantees exactly one terminal `done` frame
 * followed by the legacy `[DONE]` sentinel, keeps idle proxies awake with
 * `: ping` comments, and turns a client disconnect into `onDisconnect`
 * instead of an enqueue error.
 */
export function createChatStreamResponse(
  run: (sink: ChatStreamSink) => Promise<void>,
  options: ChatStreamOptions,
): Response {
  let disconnect: (() => void) | null = null;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let finished = false;
      let disconnected = false;
      let doneSent = false;
      let heartbeat: ReturnType<typeof setInterval> | null = null;

      function markDisconnected(): void {
        if (finished || disconnected) return;
        disconnected = true;
        if (heartbeat) clearInterval(heartbeat);
        options.request.signal?.removeEventListener('abort', markDisconnected);
        // After `done` the turn is over; leaving early is not an abort.
        if (doneSent) return;
        try {
          options.onDisconnect();
        } catch {
          // Abort plumbing failures must not surface as stream errors.
        }
      }

      function enqueue(text: string): void {
        if (finished || disconnected) return;
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          markDisconnected();
        }
      }

      disconnect = markDisconnected;
      heartbeat = setInterval(() => enqueue(formatSseComment('ping')), options.heartbeatMs ?? SSE_HEARTBEAT_MS);
      (heartbeat as { unref?: () => void }).unref?.();

      const sink: ChatStreamSink = {
        send(frame) {
          if (doneSent) return;
          if (frame.type === 'done') doneSent = true;
          enqueue(formatSseData(frame));
        },
        get disconnected() {
          return disconnected;
        },
        get done() {
          return doneSent;
        },
      };

      if (options.request.signal?.aborted) markDisconnected();
      else options.request.signal?.addEventListener('abort', markDisconnected, { once: true });

      void (async () => {
        try {
          await run(sink);
        } catch (err: unknown) {
          if (!disconnected) sink.send({ type: 'error', error: err instanceof Error ? err.message : String(err) });
        } finally {
          if (!doneSent) sink.send({ type: 'done', response: '' });
          enqueue(formatSseData(CHAT_STREAM_DONE_SENTINEL));
          finished = true;
          if (heartbeat) clearInterval(heartbeat);
          options.request.signal?.removeEventListener('abort', markDisconnected);
          if (!disconnected) {
            try { controller.close(); } catch { /* cancelled */ }
          }
        }
      })();
    },
    cancel() {
      disconnect?.();
    },
  });

  return new Response(stream, { headers: SSE_HEADERS });
}

/**
 * Deduplicates tool lifecycle frames. The agent loop announces each call
 * with the provider's toolCallId; the instrumented registry publishes
 * `tool:start`/`tool:complete` on the bus with its own id. When the loop has
 * already announced a call, the bus copy is suppressed so the client renders
 * one card per call; calls the loop never announced (non-streaming
 * providers, nested agents) are forwarded as `tool-start` + `tool-complete`.
 */
export class ToolFrameCorrelator {
  private readonly announced = new Set<string>();
  private readonly pendingByName = new Map<string, string[]>();
  private readonly suppressed = new Set<string>();
  private readonly forwarded = new Set<string>();

  /** Observe a frame produced by the agent loop before it is sent. */
  noteLoopFrame(frame: ChatStreamFrame): void {
    if (frame.type === 'tool-start') {
      this.announced.add(frame.toolCallId);
      const queue = this.pendingByName.get(frame.toolName) ?? [];
      queue.push(frame.toolCallId);
      this.pendingByName.set(frame.toolName, queue);
    } else if (frame.type === 'tool-end') {
      this.announced.delete(frame.toolCallId);
      const queue = this.pendingByName.get(frame.toolName);
      const index = queue?.indexOf(frame.toolCallId) ?? -1;
      if (queue && index >= 0) queue.splice(index, 1);
    }
  }

  fromBusStart(data: { callId?: unknown; toolName?: unknown; args?: unknown; startedAt?: unknown }): ChatStreamFrame | null {
    const callId = typeof data.callId === 'string' ? data.callId : '';
    const toolName = typeof data.toolName === 'string' ? data.toolName : 'unknown';
    if (!callId) return null;
    if (this.announced.has(callId)) {
      this.claim(toolName, callId);
      this.suppressed.add(callId);
      return null;
    }
    const queue = this.pendingByName.get(toolName);
    if (queue && queue.length > 0) {
      queue.shift();
      this.suppressed.add(callId);
      return null;
    }
    this.forwarded.add(callId);
    return {
      type: 'tool-start',
      toolName,
      toolCallId: callId,
      ...(data.args && typeof data.args === 'object' ? { input: data.args as Record<string, unknown> } : {}),
      ...(typeof data.startedAt === 'string' ? { startedAt: data.startedAt } : {}),
    };
  }

  fromBusComplete(data: { callId?: unknown; toolName?: unknown; ok?: unknown; output?: unknown; durationMs?: unknown; error?: unknown }): ChatStreamFrame | null {
    const callId = typeof data.callId === 'string' ? data.callId : '';
    if (!callId) return null;
    if (this.suppressed.delete(callId)) return null;
    if (!this.forwarded.delete(callId)) return null;
    const output = typeof data.output === 'string' ? data.output : undefined;
    return {
      type: 'tool-complete',
      toolCallId: callId,
      ...(typeof data.toolName === 'string' ? { toolName: data.toolName } : {}),
      ok: data.ok === true,
      ...(output !== undefined ? { output } : {}),
      ...(typeof data.durationMs === 'number' ? { durationMs: data.durationMs } : {}),
      ...(data.error ? { error: output ?? 'Tool failed' } : {}),
    };
  }

  private claim(toolName: string, callId: string): void {
    const queue = this.pendingByName.get(toolName);
    const index = queue?.indexOf(callId) ?? -1;
    if (queue && index >= 0) queue.splice(index, 1);
  }
}
