/**
 * Client copy of the realtime wire types from packages/shared/src/kernel.ts.
 * The dashboard bundle compiles with its own rootDir, so it cannot import the
 * shared package source; tests/realtime-client.test.ts fails if the frame
 * type lists drift apart.
 */

export type ChatStreamUsage = {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cachedTokens?: number;
};

/** Frames of `POST /api/sessions/:id/stream` (mirrors shared `ChatStreamFrame`). */
export type ChatStreamFrame =
  | { type: 'text-delta'; content: string }
  | { type: 'tool-start'; toolName: string; toolCallId: string; input?: Record<string, unknown>; startedAt?: string }
  | { type: 'tool-end'; toolName: string; toolCallId: string; result: string; ok: boolean; durationMs?: number }
  | { type: 'tool-complete'; toolName?: string; toolCallId: string; ok: boolean; output?: string; durationMs?: number; error?: string }
  | { type: 'iteration-start'; iteration: number }
  | { type: 'iteration-end'; iteration: number }
  | { type: 'skill-matched'; matches: unknown[]; query?: string }
  | { type: 'done'; response: string; usage?: ChatStreamUsage; terminationReason?: string }
  | { type: 'error'; error: string };

/** Transport control frames (mirrors shared `ControlTopics`). */
export type ControlTopics = {
  hello: { protocol: 1; seq: number; epoch: string; authenticated: boolean; heartbeatMs: number; bufferSize: number };
  heartbeat: { seq: number; sessions: number; subscribers: number; clients: number; droppedSinceLast: number };
  pong: { seq: number };
  resync: { reason: 'gap' | 'epoch'; requestedSince: number; oldestSeq: number; headSeq: number; epoch: string };
  dropped: { count: number; seq: number };
};
