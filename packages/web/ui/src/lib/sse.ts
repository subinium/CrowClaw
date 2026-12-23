/**
 * Server-Sent Events clients for CrowClaw:
 * - `streamMessage`: the per-request chat stream (`POST /api/sessions/:id/stream`).
 * - `connectRealtimeEventStream`: the global event stream in envelope mode
 *   (`GET /api/events?v=1`), used as the WebSocket fallback.
 * Wire formats are documented in docs/realtime-protocol.md.
 */

import type { ChatStreamFrame } from './realtime-types.js';
import { getCurrentLocale } from './i18n.js';

/**
 * One chat stream frame. Mirrors the server's `ChatStreamFrame` (which core's
 * AgentStreamEvent is type-checked against), so the client only handles
 * frames the server actually sends.
 */
export type StreamEvent = ChatStreamFrame;

export interface StreamCallbacks {
  onTextDelta: (content: string) => void;
  /** Fires once per tool call (`input` comes from the model's tool call). */
  onToolStart: (toolName: string, toolCallId: string, input?: Record<string, unknown>) => void;
  /** Completion for calls announced by the agent loop (`tool-end`). */
  onToolEnd: (toolCallId: string, output: string, success: boolean) => void;
  onIterationStart: (iteration: number) => void;
  /** Fires exactly once per stream, after the last frame. */
  onDone: () => void;
  onError: (error: string) => void;
  /**
   * Completion for calls the loop did not announce itself (non-streaming
   * providers, nested agents); paired with an earlier `onToolStart` that
   * carried the same toolCallId. Clients that omit this fall back to
   * `onToolEnd` so the card still completes.
   */
  onToolComplete?: (toolCallId: string, ok: boolean, output?: string, durationMs?: number, error?: string) => void;
  /**
   * Per-turn skill matching results. `matches` is the runtime payload
   * (`{ skillSlug, name, score, matchedTriggers, matchedTools, reasons }[]`).
   */
  onSkillMatched?: (matches: unknown, query?: string) => void;
}

export interface SseMessage {
  event: string;
  data: string;
  id?: string;
}

/**
 * Incremental SSE parser per the HTML spec: handles CRLF/CR/LF line endings,
 * multi-line `data:` fields, comments, `event:`/`id:` fields and chunk
 * boundaries anywhere (including inside a line).
 */
export class SseParser {
  private buffer = '';
  private dataLines: string[] = [];
  private eventName = '';
  private lastEventId: string | undefined;
  private sawField = false;

  constructor(private readonly onMessage: (message: SseMessage) => void) {}

  push(chunk: string): void {
    this.buffer += chunk;
    let start = 0;
    for (let i = 0; i < this.buffer.length; i++) {
      const ch = this.buffer.charCodeAt(i);
      if (ch !== 10 && ch !== 13) continue;
      // A trailing CR may be the first half of CRLF; wait for more input.
      if (ch === 13 && i === this.buffer.length - 1) break;
      this.line(this.buffer.slice(start, i));
      if (ch === 13 && this.buffer.charCodeAt(i + 1) === 10) i++;
      start = i + 1;
    }
    this.buffer = this.buffer.slice(start);
  }

  /** Flush a final event that was not followed by a blank line. */
  end(): void {
    if (this.buffer.length > 0) {
      this.line(this.buffer);
      this.buffer = '';
    }
    this.line('');
  }

  private line(line: string): void {
    if (line === '') {
      if (this.sawField && this.dataLines.length > 0) {
        this.onMessage({
          event: this.eventName || 'message',
          data: this.dataLines.join('\n'),
          ...(this.lastEventId !== undefined ? { id: this.lastEventId } : {}),
        });
      }
      this.dataLines = [];
      this.eventName = '';
      this.sawField = false;
      return;
    }
    if (line.startsWith(':')) return;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    this.sawField = true;
    switch (field) {
      case 'data':
        this.dataLines.push(value);
        break;
      case 'event':
        this.eventName = value;
        break;
      case 'id':
        if (!value.includes('\0')) this.lastEventId = value;
        break;
      default:
        break;
    }
  }
}

/** Chat stream frame dispatcher with the single-terminal guarantee. */
export const createStreamDispatcher = (callbacks: StreamCallbacks) => {
  let finished = false;
  const finish = (): void => {
    if (finished) return;
    finished = true;
    callbacks.onDone();
  };
  const dispatch = (event: StreamEvent): void => {
    if (finished) return;
    switch (event.type) {
      case 'text-delta':
        callbacks.onTextDelta(event.content ?? '');
        break;
      case 'tool-start':
        callbacks.onToolStart(event.toolName ?? 'unknown', event.toolCallId ?? '', event.input);
        break;
      case 'tool-end':
        callbacks.onToolEnd(event.toolCallId ?? '', event.result ?? '', event.ok ?? true);
        break;
      case 'tool-complete':
        if (callbacks.onToolComplete) {
          callbacks.onToolComplete(event.toolCallId ?? '', event.ok ?? true, event.output, event.durationMs, event.error);
        } else {
          callbacks.onToolEnd(event.toolCallId ?? '', event.output ?? event.error ?? '', event.ok ?? true);
        }
        break;
      case 'iteration-start':
        callbacks.onIterationStart(event.iteration ?? 0);
        break;
      case 'iteration-end':
        break;
      case 'skill-matched':
        callbacks.onSkillMatched?.(event.matches, event.query);
        break;
      case 'error':
        callbacks.onError(event.error ?? 'Unknown error');
        break;
      case 'done':
        finish();
        break;
    }
  };
  return {
    /** Handle the `data` of one SSE message (a JSON frame or the `[DONE]` sentinel). */
    handleData(data: string): void {
      if (data.trim() === '[DONE]') {
        finish();
        return;
      }
      try {
        dispatch(JSON.parse(data) as StreamEvent);
      } catch {
        // Skip malformed frames.
      }
    },
    finish,
    get finished() {
      return finished;
    },
  };
};

/**
 * Send a message and stream the response via SSE.
 * Returns an AbortController to cancel the stream (which also aborts the
 * server-side run).
 */
export const streamMessage = (
  sessionId: string,
  message: string,
  callbacks: StreamCallbacks,
): AbortController => {
  const controller = new AbortController();
  const dispatcher = createStreamDispatcher(callbacks);

  fetch(`${location.origin}/api/sessions/${sessionId}/stream`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-crowclaw-locale': getCurrentLocale(),
    },
    credentials: 'same-origin',
    body: JSON.stringify({ message }),
    signal: controller.signal,
  })
    .then(async (response) => {
      if (!response.ok || !response.body) {
        callbacks.onError(`HTTP ${response.status}`);
        return;
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const parser = new SseParser((msg) => dispatcher.handleData(msg.data));
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        // Keep reading after `done`: the server finishes post-turn work
        // before closing, and cancelling early would look like a hang-up.
        parser.push(decoder.decode(value, { stream: true }));
      }
      parser.push(decoder.decode());
      parser.end();
      dispatcher.finish();
    })
    .catch((err: unknown) => {
      if (err instanceof Error && err.name === 'AbortError') return;
      if (dispatcher.finished) return;
      callbacks.onError(err instanceof Error ? err.message : 'Stream error');
    });

  return controller;
};

/**
 * Global event stream in envelope mode: every frame is an unnamed `data:`
 * envelope, so `onmessage` sees all events (named events would need one
 * listener per type). EventSource reconnects on its own and sends
 * Last-Event-ID, which the server uses to replay what was missed.
 */
export const connectRealtimeEventStream = (options: {
  since?: number;
  onFrame: (data: string) => void;
  onOpen?: () => void;
  onError?: () => void;
}): (() => void) => {
  // EventSource sends cookies on same-origin by default — no need to put the
  // token in the URL (which would leak it to access logs / referer headers).
  const query = options.since !== undefined && options.since > 0 ? `&since=${options.since}` : '';
  const origin = typeof location !== 'undefined' && location.origin ? location.origin : '';
  const source = new EventSource(`${origin}/api/events?v=1${query}`, { withCredentials: true });
  source.onopen = () => options.onOpen?.();
  source.onmessage = (event: MessageEvent) => {
    if (typeof event.data === 'string') options.onFrame(event.data);
  };
  source.onerror = () => options.onError?.();
  return () => source.close();
};
