// ---------------------------------------------------------------------------
// EventBus — runtime-wide publish/subscribe backed by the shared kernel bus.
//
// The public surface (`emit(type, data)`, `subscribe(listener)`,
// `subscriberCount`, `RuntimeEvent`) predates the kernel and stays stable for
// existing callers. Transports use the envelope API (`subscribeEnvelopes`,
// `since`) for sequence numbers, filtering and replay.
// ---------------------------------------------------------------------------

import { getTelemetryHooks, type AgentStreamEvent, type TelemetrySpan } from '@crowclaw/core';
import {
  KernelBus,
  type AnyEnvelope,
  type ChatStreamFrame,
  type EnvelopeListener,
  type ReplayResult,
  type SubscribeFilter,
  type TopicName,
  type Topics,
} from '@crowclaw/shared/kernel';

export type { Topics, TopicName, AnyEnvelope, SubscribeFilter, ReplayResult } from '@crowclaw/shared/kernel';

/** Every event type the runtime publishes. Payloads are declared in `Topics`. */
export type RuntimeEventType = TopicName;

export interface RuntimeEvent {
  type: RuntimeEventType;
  timestamp: string;
  data: Record<string, unknown>;
  /** Kernel sequence number; lets legacy listeners correlate with transport frames. */
  seq?: number;
}

type Listener = (event: RuntimeEvent) => void;

// Core cannot depend on @crowclaw/shared, so pin its stream events to the
// shared wire type here: if core adds or reshapes a variant, typecheck fails
// until ChatStreamFrame (and therefore the dashboard) follows.
type AssertAssignable<T extends U, U> = T;
export type CoreStreamEventsMatchWire = AssertAssignable<AgentStreamEvent, ChatStreamFrame>;

export interface EventBusOptions {
  /** Envelopes kept for replay (`since`). Default 1000. */
  bufferSize?: number;
  /** Open telemetry spans whose end event never arrives are ended after this long. Default 10 min. */
  spanTtlMs?: number;
  /** Hard cap per span table; the oldest open span is ended first. Default 1000. */
  maxOpenSpans?: number;
}

/**
 * Insertion-ordered span table with a TTL and a size cap. Without bounds a
 * missed `*:complete` event (crash, abort, dropped listener) would pin the
 * span forever.
 */
class SpanTable {
  private readonly entries = new Map<string, { span: TelemetrySpan; startedAt: number }>();

  constructor(private readonly maxSize: number, private readonly ttlMs: number) {}

  get size(): number {
    return this.entries.size;
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  set(key: string, span: TelemetrySpan, now: number): void {
    const previous = this.entries.get(key);
    if (previous) {
      this.entries.delete(key);
      this.expire(previous.span, 'replaced');
    }
    this.entries.set(key, { span, startedAt: now });
    while (this.entries.size > this.maxSize) {
      const oldest = this.entries.entries().next().value;
      if (!oldest) break;
      this.entries.delete(oldest[0]);
      this.expire(oldest[1].span, 'capacity');
    }
  }

  take(key: string): TelemetrySpan | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    return entry.span;
  }

  /** Ends spans older than the TTL. Map order is insertion order, so stop at the first fresh one. */
  sweep(now: number): void {
    for (const [key, entry] of this.entries) {
      if (now - entry.startedAt < this.ttlMs) break;
      this.entries.delete(key);
      this.expire(entry.span, 'ttl');
    }
  }

  private expire(span: TelemetrySpan, reason: string): void {
    try {
      span.setAttribute('crowclaw.span.expired', reason);
      span.end();
    } catch {
      // Telemetry must never break event delivery.
    }
  }
}

export class EventBus {
  readonly kernel: KernelBus;
  private readonly legacyViews = new WeakMap<AnyEnvelope, RuntimeEvent>();
  private readonly sessionSpans: SpanTable;
  private readonly iterationSpans: SpanTable;
  private readonly toolSpans: SpanTable;
  private readonly contextSpans: SpanTable;

  constructor(options: EventBusOptions = {}) {
    this.kernel = new KernelBus({ bufferSize: options.bufferSize });
    const max = options.maxOpenSpans ?? 1000;
    const ttl = options.spanTtlMs ?? 10 * 60_000;
    this.sessionSpans = new SpanTable(max, ttl);
    this.iterationSpans = new SpanTable(max, ttl);
    this.toolSpans = new SpanTable(max, ttl);
    this.contextSpans = new SpanTable(max, ttl);
  }

  /** Subscribe with the legacy `{type, timestamp, data}` shape. Returns an unsubscribe function. */
  subscribe(listener: Listener, filter?: SubscribeFilter): () => void {
    return this.kernel.subscribe((envelope) => listener(this.toRuntimeEvent(envelope)), filter);
  }

  /** Subscribe to raw envelopes (seq, sessionId, ts). Transports use this. */
  subscribeEnvelopes(listener: EnvelopeListener, filter?: SubscribeFilter): () => void {
    return this.kernel.subscribe(listener, filter);
  }

  /** Publish an event to all matching subscribers. */
  emit<K extends RuntimeEventType>(type: K, data: Topics[K]): AnyEnvelope {
    this.observe(type, data as Record<string, unknown>);
    return this.kernel.publish<string>(type, data as Record<string, unknown>);
  }

  /** Buffered envelopes after `seq`, or a gap/epoch signal when replay is impossible. */
  since(seq: number, filter?: SubscribeFilter): ReplayResult {
    return this.kernel.since(seq, filter);
  }

  get headSeq(): number {
    return this.kernel.headSeq;
  }

  get epoch(): string {
    return this.kernel.epoch;
  }

  /** Number of active subscribers (legacy and envelope). */
  get subscriberCount(): number {
    return this.kernel.listenerCount;
  }

  /** Open telemetry spans across all tables (observability + tests). */
  get openSpanCount(): number {
    return this.sessionSpans.size + this.iterationSpans.size + this.toolSpans.size + this.contextSpans.size;
  }

  private toRuntimeEvent(envelope: AnyEnvelope): RuntimeEvent {
    let view = this.legacyViews.get(envelope);
    if (!view) {
      view = {
        type: envelope.type as RuntimeEventType,
        timestamp: envelope.ts,
        data: envelope.data,
        seq: envelope.seq,
      };
      this.legacyViews.set(envelope, view);
    }
    return view;
  }

  private observe(type: RuntimeEventType, data: Record<string, unknown>): void {
    const telemetry = getTelemetryHooks();
    if (!telemetry) return;

    const now = Date.now();
    this.sessionSpans.sweep(now);
    this.iterationSpans.sweep(now);
    this.toolSpans.sweep(now);
    this.contextSpans.sweep(now);

    const sessionId = typeof data.sessionId === 'string' ? data.sessionId : undefined;
    if ((type === 'chat:message' || type === 'chat:stream') && sessionId && !this.sessionSpans.has(sessionId)) {
      const span = telemetry.startSpan('crowclaw.harness.run', {
        'crowclaw.session.id': sessionId,
        'crowclaw.event.type': type,
      });
      if (span) this.sessionSpans.set(sessionId, span, now);
      return;
    }

    if ((type === 'chat:complete' || type === 'chat:error' || type === 'agent:terminated') && sessionId) {
      const span = this.sessionSpans.take(sessionId);
      if (span) {
        if (type === 'chat:error' && typeof data.error === 'string') span.setAttribute('crowclaw.error', data.error);
        span.setAttribute('crowclaw.event.type', type);
        span.end();
      }
      return;
    }

    if (type === 'iteration:start' && sessionId) {
      const iteration = typeof data.iteration === 'number' ? data.iteration : -1;
      const span = telemetry.startSpan('crowclaw.tool.loop', {
        'crowclaw.session.id': sessionId,
        'crowclaw.iteration.index': iteration,
      });
      if (span) this.iterationSpans.set(`${sessionId}:${iteration}`, span, now);
      return;
    }

    if (type === 'iteration:end' && sessionId) {
      const iteration = typeof data.iteration === 'number' ? data.iteration : -1;
      const span = this.iterationSpans.take(`${sessionId}:${iteration}`);
      if (span) {
        if (typeof data.toolCount === 'number') span.setAttribute('crowclaw.tool.count', data.toolCount);
        span.end();
      }
      return;
    }

    if (type === 'tool:start') {
      const callId = typeof data.callId === 'string' ? data.callId : undefined;
      const toolName = typeof data.toolName === 'string' ? data.toolName : 'unknown';
      if (!callId) return;
      const span = telemetry.startSpan('crowclaw.exec', {
        'crowclaw.tool.name': toolName,
        ...(sessionId ? { 'crowclaw.session.id': sessionId } : {}),
      });
      if (span) this.toolSpans.set(callId, span, now);
      return;
    }

    if (type === 'tool:complete') {
      const callId = typeof data.callId === 'string' ? data.callId : undefined;
      if (!callId) return;
      const span = this.toolSpans.take(callId);
      if (span) {
        if (typeof data.ok === 'boolean') span.setAttribute('crowclaw.tool.ok', data.ok);
        if (typeof data.durationMs === 'number') span.setAttribute('crowclaw.tool.duration_ms', data.durationMs);
        span.end();
      }
      return;
    }

    if (type === 'context:assemble_start' && sessionId) {
      const span = telemetry.startSpan('crowclaw.context.assemble', {
        'crowclaw.session.id': sessionId,
      });
      if (span) this.contextSpans.set(sessionId, span, now);
      return;
    }

    if (type === 'context:assemble_end' && sessionId) {
      const span = this.contextSpans.take(sessionId);
      if (span) {
        if (typeof data.memoryCount === 'number') span.setAttribute('crowclaw.context.memory_count', data.memoryCount);
        if (typeof data.durationMs === 'number') span.setAttribute('crowclaw.context.duration_ms', data.durationMs);
        span.end();
      }
      return;
    }

    if (type === 'gateway:outbound') {
      const span = telemetry.startSpan('crowclaw.outbound.deliver', {
        ...(typeof data.platform === 'string' ? { 'crowclaw.outbound.platform': data.platform } : {}),
        ...(typeof data.contentLength === 'number' ? { 'crowclaw.outbound.content_length': data.contentLength } : {}),
      });
      span?.end();
    }
  }
}
