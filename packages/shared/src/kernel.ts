/**
 * Communication kernel: typed topics, event envelopes, an in-memory bus with
 * monotonic sequence numbers and a bounded replay buffer, and the wire helpers
 * every realtime transport (WebSocket, SSE) shares.
 *
 * Zero-dependency and runtime-agnostic on purpose: no `node:` imports and no
 * DOM types, so Workers, Node, Bun and the dashboard bundle can all use it.
 */

export const KERNEL_PROTOCOL_VERSION = 1 as const;
export const DEFAULT_REPLAY_BUFFER_SIZE = 1000;
/** Cap on topic patterns accepted from one untrusted subscribe request. */
export const MAX_SUBSCRIBE_TOPICS = 50;
const MAX_TOPIC_PATTERN_LENGTH = 128;

// ---------------------------------------------------------------------------
// Topics — one entry per runtime event type, derived from the emit sites.
// Type aliases (not interfaces) so every payload stays assignable to
// Record<string, unknown> for the structural emitters in core/memory/tools.
// ---------------------------------------------------------------------------

export type SkillMatchSummary = {
  skillSlug: string;
  name: string;
  score: number;
  matchedTriggers: string[];
  matchedTools: string[];
  reasons: string[];
};

export type Topics = {
  'chat:message': { sessionId: string; userMessage: string; editedFrom?: number };
  'chat:stream': { sessionId: string; userMessage: string };
  'chat:complete': { sessionId: string; toolCount: number };
  'chat:error': { sessionId: string; error: string };

  'gateway:inbound': { platform: string; channelId?: string; userId?: string };
  'gateway:outbound': { platform: string; contentLength: number };
  'gateway:error': { platform: string; error?: string; reason?: string };
  'gateway:policy_denied': {
    platform: string;
    reason?: string;
    method?: string;
    protocol?: string;
    path?: string;
    policyTier?: string;
    [key: string]: unknown;
  };
  'gateway:acl_denied': {
    platform: string;
    reason: string;
    destinationId?: string;
    senderId?: string;
    guildId?: string;
    detail?: Record<string, unknown>;
    [key: string]: unknown;
  };
  'gateway:status': { platform: string; enabled: boolean };

  'job:start': { sessionId: string; agentId?: string };
  'job:complete': { sessionId: string; toolCount: number };
  'job:error': { sessionId: string; error: string };

  'iteration:start': { sessionId: string; agentId?: string; iteration: number };
  'iteration:end': { sessionId: string; agentId?: string; iteration: number; toolCount: number };

  'session:created': { sessionId: string; importedFrom?: string };
  /** Generic session change. `action` mirrors the discriminated events below for older consumers. */
  'session:updated': {
    sessionId: string;
    action?: 'registered' | 'unregistered' | 'aborted' | 'compacted' | 'steered';
    messageCount?: number;
    [key: string]: unknown;
  };
  'session:active_changed': { sessionId: string; active: boolean; status: 'running' | 'aborting' | 'idle' };
  'session:steered': { sessionId: string; directive: string };
  'session:aborted': { sessionId: string; reason?: string };
  /** `sessionId` is the parent so the parent's timeline gets the marker; the child is `newSessionId`. */
  'session:forked': {
    sessionId: string;
    newSessionId: string;
    parentSessionId: string;
    parentAgentId?: string;
    childAgentId?: string;
  };
  'session:compacted': { sessionId: string; beforeMessageCount: number; afterMessageCount: number };
  'session:resumed': {
    sessionId: string;
    action?: string;
    checkpointId?: string;
    reason?: string;
    messageCount?: number;
  };

  'tool:start': { callId: string; toolName: string; sessionId?: string; args?: unknown; startedAt: string };
  'tool:complete': {
    callId: string;
    toolName: string;
    sessionId?: string;
    ok: boolean;
    durationMs: number;
    output: string;
    outputLength?: number;
    metadata?: Record<string, unknown>;
    error?: boolean;
  };
  'tool:validation_failed': { sessionId: string; agentId?: string; toolName: string; errorCode: string; message: string };
  'tool:repeated_failure': { sessionId: string; agentId?: string; toolName: string; errorCode: string; consecutiveFailures: number };

  'memory:captured': { sessionId: string; memoryId: string; summary: string; scope?: string; tags?: string[] };
  'memory:recalled': { sessionId: string; query: string; hits: number; ids: string[]; summaries: string[] };
  'memory:scoped_write': { provider: string; key: string; scope: string };

  'context:assemble_start': { sessionId: string };
  'context:assemble_end': { sessionId: string; memoryCount: number; durationMs: number };

  'code:start': { sessionId?: string; language: string; codeHash?: string };
  'code:tool_called': { sessionId?: string; toolName: string; durationMs: number; ok: boolean; error?: string };
  'code:complete': { sessionId?: string; ok: boolean; durationMs: number; toolCallCount: number; [key: string]: unknown };

  'learning:draft_promoted': { draftId: string; skillSlug?: string; source?: string; filePath?: string };
  'learning:agent_proposed': { sessionId?: string; slug: string; name?: string; filePath?: string };
  'learning:skill_revised': { sessionId?: string; slug: string; mode?: string; filePath?: string };

  'agent:terminated': { sessionId: string; reason: string; iterations: number; durationMs: number };
  'skill:matched': { sessionId: string; agentId?: string; query: string; matches: SkillMatchSummary[] };
  'plugin:llm_output_dropped': {
    sessionId: string;
    agentId?: string;
    iteration?: number;
    pluginName?: string;
    reason: string;
    attempt: number;
  };
};

export type TopicName = keyof Topics;
/** Payload for a topic; unknown names fall back to an open record. */
export type TopicData<K extends string> = K extends TopicName ? Topics[K] : Record<string, unknown>;

export interface Envelope<K extends string = TopicName> {
  v: typeof KERNEL_PROTOCOL_VERSION;
  /** Monotonic per bus, starts at 1. Control frames carry 0. */
  seq: number;
  /** ISO-8601 timestamp of publication. */
  ts: string;
  type: K;
  /** Lifted from `data.sessionId` when present so filters need not inspect payloads. */
  sessionId?: string;
  data: TopicData<K>;
}

/** Any envelope regardless of topic, as transports see them. */
export type AnyEnvelope = Envelope<string>;

// ---------------------------------------------------------------------------
// Control frames — transport-level messages that share the envelope shape but
// are not part of the replayable stream (seq is always 0).
// ---------------------------------------------------------------------------

export type ControlTopics = {
  hello: {
    protocol: typeof KERNEL_PROTOCOL_VERSION;
    /** Bus head at connect time. */
    seq: number;
    /** Changes whenever the bus restarts; a client holding another epoch must resync. */
    epoch: string;
    authenticated: boolean;
    heartbeatMs: number;
    bufferSize: number;
  };
  heartbeat: {
    seq: number;
    sessions: number;
    /** Live WebSocket clients plus SSE subscribers. */
    subscribers: number;
    /** Live authenticated WebSocket clients. */
    clients: number;
    droppedSinceLast: number;
  };
  pong: { seq: number };
  resync: {
    reason: 'gap' | 'epoch';
    requestedSince: number;
    oldestSeq: number;
    headSeq: number;
    epoch: string;
  };
  dropped: { count: number; seq: number };
};

export type ControlFrameType = keyof ControlTopics;

export interface ControlEnvelope<K extends ControlFrameType = ControlFrameType> {
  v: typeof KERNEL_PROTOCOL_VERSION;
  seq: 0;
  ts: string;
  type: K;
  data: ControlTopics[K];
}

export const CONTROL_FRAME_TYPES: ReadonlySet<string> = new Set<ControlFrameType>([
  'hello',
  'heartbeat',
  'pong',
  'resync',
  'dropped',
]);

export function isControlFrameType(type: string): type is ControlFrameType {
  return CONTROL_FRAME_TYPES.has(type);
}

export function createControlFrame<K extends ControlFrameType>(type: K, data: ControlTopics[K], now: Date = new Date()): ControlEnvelope<K> {
  return { v: KERNEL_PROTOCOL_VERSION, seq: 0, ts: now.toISOString(), type, data };
}

// ---------------------------------------------------------------------------
// Chat stream frames — the per-request `POST /api/sessions/:id/stream` wire.
// Core's AgentStreamEvent must stay assignable to this (asserted in
// runtime-node) so client and server cannot drift silently.
// ---------------------------------------------------------------------------

export type ChatStreamUsage = {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cachedTokens?: number;
};

export type ChatStreamFrame =
  | { type: 'text-delta'; content: string }
  | { type: 'tool-start'; toolName: string; toolCallId: string; input?: Record<string, unknown>; startedAt?: string }
  | { type: 'tool-end'; toolName: string; toolCallId: string; result: string; ok: boolean; durationMs?: number }
  /** Tool runs the model loop did not announce itself (non-streaming providers, sub-agents). */
  | { type: 'tool-complete'; toolName?: string; toolCallId: string; ok: boolean; output?: string; durationMs?: number; error?: string }
  | { type: 'iteration-start'; iteration: number }
  | { type: 'iteration-end'; iteration: number }
  | { type: 'skill-matched'; matches: SkillMatchSummary[]; query?: string }
  | { type: 'done'; response: string; usage?: ChatStreamUsage; terminationReason?: string }
  | { type: 'error'; error: string };

/** Terminal sentinel kept for clients that predate the single `done` frame. */
export const CHAT_STREAM_DONE_SENTINEL = '[DONE]';

// ---------------------------------------------------------------------------
// Subscribe filters
// ---------------------------------------------------------------------------

export interface SubscribeFilter {
  /** Exact topic names or prefix patterns (`chat:*`, `*`). Empty/absent = all. */
  types?: readonly string[] | null;
  /** Only envelopes tagged with this session. */
  sessionId?: string | null;
}

export type EnvelopePredicate = (envelope: AnyEnvelope) => boolean;

export function matchesTopicPattern(pattern: string, type: string): boolean {
  if (pattern === '*') return true;
  if (pattern.endsWith('*')) return type.startsWith(pattern.slice(0, -1));
  return pattern === type;
}

/**
 * Compile a filter into a predicate. Returns `null` for "match everything" so
 * hot paths can skip the call entirely.
 */
export function compileSubscribeFilter(filter?: SubscribeFilter | null): EnvelopePredicate | null {
  if (!filter) return null;
  const types = filter.types ?? [];
  const sessionId = filter.sessionId ?? null;
  let exact: Set<string> | null = null;
  let prefixes: string[] | null = null;
  let matchAllTypes = types.length === 0;
  for (const pattern of types) {
    if (pattern === '*') {
      matchAllTypes = true;
      break;
    }
    if (pattern.endsWith('*')) (prefixes ??= []).push(pattern.slice(0, -1));
    else (exact ??= new Set()).add(pattern);
  }
  if (matchAllTypes && !sessionId) return null;
  return (envelope) => {
    if (sessionId && envelope.sessionId !== sessionId) return false;
    if (matchAllTypes) return true;
    if (exact?.has(envelope.type)) return true;
    if (prefixes) {
      for (const prefix of prefixes) {
        if (envelope.type.startsWith(prefix)) return true;
      }
    }
    return false;
  };
}

/** Sanitize an untrusted filter (WS frame, query string) into a bounded SubscribeFilter. */
export function normalizeSubscribeFilter(raw: { types?: unknown; sessionId?: unknown }, maxTopics = MAX_SUBSCRIBE_TOPICS): SubscribeFilter {
  const filter: SubscribeFilter = {};
  if (Array.isArray(raw.types)) {
    const types = raw.types
      .filter((t): t is string => typeof t === 'string' && t.length > 0 && t.length <= MAX_TOPIC_PATTERN_LENGTH)
      .slice(0, maxTopics);
    if (types.length > 0) filter.types = types;
  }
  if (typeof raw.sessionId === 'string' && raw.sessionId.length > 0 && raw.sessionId.length <= 256) {
    filter.sessionId = raw.sessionId;
  }
  return filter;
}

/** Parse a non-negative integer sequence number from a header/query value. */
export function parseSeq(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!/^\d{1,15}$/.test(trimmed)) return undefined;
  return Number(trimmed);
}

// ---------------------------------------------------------------------------
// Bus
// ---------------------------------------------------------------------------

export type EnvelopeListener = (envelope: AnyEnvelope) => void;

export interface KernelBusOptions {
  /** Envelopes kept for `since()` replay. Default 1000; 0 disables replay. */
  bufferSize?: number;
  /** Override the generated epoch (tests). */
  epoch?: string;
  now?: () => Date;
  /** Called when a listener throws; the bus itself never propagates the error. */
  onListenerError?: (error: unknown, envelope: AnyEnvelope) => void;
}

export interface ReplayResult {
  ok: boolean;
  /** Set when `ok` is false: `gap` = requested seq fell out of the buffer, `epoch` = seq is from another bus life. */
  reason?: 'gap' | 'epoch';
  events: AnyEnvelope[];
  oldestSeq: number;
  headSeq: number;
}

interface ListenerEntry {
  listener: EnvelopeListener;
  predicate: EnvelopePredicate | null;
}

function generateEpoch(): string {
  const cryptoRef = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (cryptoRef?.randomUUID) return cryptoRef.randomUUID().slice(0, 8);
  return Math.random().toString(36).slice(2, 10);
}

function liftSessionId(data: unknown): string | undefined {
  if (data && typeof data === 'object') {
    const sessionId = (data as { sessionId?: unknown }).sessionId;
    if (typeof sessionId === 'string' && sessionId.length > 0) return sessionId;
  }
  return undefined;
}

export class KernelBus {
  readonly epoch: string;
  readonly bufferSize: number;
  private head = 0;
  private readonly ring: Array<AnyEnvelope | undefined>;
  private ringStart = 0;
  private ringCount = 0;
  private readonly listeners = new Set<ListenerEntry>();
  private readonly now: () => Date;
  private readonly onListenerError?: (error: unknown, envelope: AnyEnvelope) => void;

  constructor(options: KernelBusOptions = {}) {
    const size = options.bufferSize ?? DEFAULT_REPLAY_BUFFER_SIZE;
    this.bufferSize = Number.isSafeInteger(size) && size > 0 ? size : 0;
    this.ring = new Array(this.bufferSize);
    this.epoch = options.epoch ?? generateEpoch();
    this.now = options.now ?? (() => new Date());
    this.onListenerError = options.onListenerError;
  }

  /** Sequence number of the most recent envelope (0 before the first publish). */
  get headSeq(): number {
    return this.head;
  }

  /** Oldest sequence number still replayable (`headSeq + 1` when the buffer is empty). */
  get oldestSeq(): number {
    return this.head - this.ringCount + 1;
  }

  get listenerCount(): number {
    return this.listeners.size;
  }

  publish<K extends string>(type: K, data: TopicData<K>, options: { sessionId?: string } = {}): Envelope<K> {
    const sessionId = options.sessionId ?? liftSessionId(data);
    const envelope: Envelope<K> = {
      v: KERNEL_PROTOCOL_VERSION,
      seq: ++this.head,
      ts: this.now().toISOString(),
      type,
      ...(sessionId ? { sessionId } : {}),
      data,
    };
    this.remember(envelope as AnyEnvelope);
    for (const entry of this.listeners) {
      if (entry.predicate && !entry.predicate(envelope as AnyEnvelope)) continue;
      try {
        entry.listener(envelope as AnyEnvelope);
      } catch (error) {
        try {
          this.onListenerError?.(error, envelope as AnyEnvelope);
        } catch {
          // An error reporter that throws must not break delivery either.
        }
      }
    }
    return envelope;
  }

  subscribe(listener: EnvelopeListener, filter?: SubscribeFilter | null): () => void {
    const entry: ListenerEntry = { listener, predicate: compileSubscribeFilter(filter) };
    this.listeners.add(entry);
    return () => {
      this.listeners.delete(entry);
    };
  }

  /** Buffered envelopes with `seq > since`, optionally filtered. */
  since(since: number, filter?: SubscribeFilter | null): ReplayResult {
    const headSeq = this.head;
    const oldestSeq = this.oldestSeq;
    const requested = Number.isSafeInteger(since) && since >= 0 ? since : 0;
    if (requested > headSeq) return { ok: false, reason: 'epoch', events: [], oldestSeq, headSeq };
    if (requested < oldestSeq - 1) return { ok: false, reason: 'gap', events: [], oldestSeq, headSeq };
    const predicate = compileSubscribeFilter(filter);
    const events: AnyEnvelope[] = [];
    for (let seq = requested + 1; seq <= headSeq; seq += 1) {
      const envelope = this.ring[(this.ringStart + (seq - oldestSeq)) % this.bufferSize];
      if (envelope && (!predicate || predicate(envelope))) events.push(envelope);
    }
    return { ok: true, events, oldestSeq, headSeq };
  }

  private remember(envelope: AnyEnvelope): void {
    if (this.bufferSize === 0) return;
    if (this.ringCount < this.bufferSize) {
      this.ring[(this.ringStart + this.ringCount) % this.bufferSize] = envelope;
      this.ringCount += 1;
      return;
    }
    this.ring[this.ringStart] = envelope;
    this.ringStart = (this.ringStart + 1) % this.bufferSize;
  }
}

// ---------------------------------------------------------------------------
// Wire helpers — serialize once per envelope, reuse across every subscriber.
// ---------------------------------------------------------------------------

type Serializable = AnyEnvelope | ControlEnvelope;

const jsonCache = new WeakMap<object, string>();
const sseCache = new WeakMap<object, { named?: string; envelope?: string }>();

/** JSON for one envelope, computed once and cached for its lifetime. */
export function serializeEnvelope(envelope: Serializable): string {
  let json = jsonCache.get(envelope);
  if (json === undefined) {
    json = JSON.stringify(envelope);
    jsonCache.set(envelope, json);
  }
  return json;
}

/**
 * SSE representations of an envelope:
 * - `named`: `event: <type>` with the legacy flat payload (`{...data, timestamp}`).
 * - `envelope`: unnamed `data:` with the full envelope, so `EventSource.onmessage` sees everything.
 * Both carry `id: <seq>` for event envelopes so `Last-Event-ID` resumes work.
 */
export type SseMode = 'named' | 'envelope';

export function formatSseEnvelope(envelope: Serializable, mode: SseMode): string {
  let cached = sseCache.get(envelope);
  if (!cached) {
    cached = {};
    sseCache.set(envelope, cached);
  }
  const existing = cached[mode];
  if (existing !== undefined) return existing;
  const idLine = envelope.seq > 0 ? `id: ${envelope.seq}\n` : '';
  const frame = mode === 'envelope'
    ? `${idLine}data: ${serializeEnvelope(envelope)}\n\n`
    : `${idLine}event: ${envelope.type}\ndata: ${JSON.stringify({ ...(envelope.data as Record<string, unknown>), timestamp: envelope.ts })}\n\n`;
  cached[mode] = frame;
  return frame;
}

function singleLine(value: string): string {
  return value.replace(/[\r\n]+/g, ' ');
}

/** Generic named SSE frame. JSON never contains raw newlines, so one data line suffices. */
export function formatSseFrame(event: string, payload: unknown, id?: number | string): string {
  const idLine = id !== undefined ? `id: ${singleLine(String(id))}\n` : '';
  return `${idLine}event: ${singleLine(event)}\ndata: ${JSON.stringify(payload)}\n\n`;
}

/** Unnamed SSE frame (`data:` only). */
export function formatSseData(payload: unknown): string {
  return `data: ${typeof payload === 'string' ? singleLine(payload) : JSON.stringify(payload)}\n\n`;
}

/** SSE comment line; used for keep-alive pings that EventSource ignores. */
export function formatSseComment(comment: string): string {
  return `: ${singleLine(comment)}\n\n`;
}

export function formatSseRetry(ms: number): string {
  return `retry: ${Math.max(0, Math.floor(ms))}\n\n`;
}
