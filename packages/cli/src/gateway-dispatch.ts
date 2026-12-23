// ---------------------------------------------------------------------------
// CLI gateway dispatch — bridges the CLI's long-poll GatewayRunner (Telegram
// getUpdates) into the in-process runtime.
//
// The runner hands us a NormalizedInboundMessage and sends whatever string we
// return back to the chat (an empty string means "no reply"). We mirror the
// webhook route pipeline so both ingress paths behave the same:
//   access policy -> idempotency claim -> debounce -> agent run.
// ---------------------------------------------------------------------------

import type { NormalizedInboundMessage } from '@crowclaw/gateway';

export interface CliGatewayIdempotencyStore {
  markIfAbsent?(key: string, ttlMs?: number): Promise<boolean>;
  has(key: string): Promise<boolean>;
  mark(key: string): Promise<void>;
  unmark?(key: string): Promise<void>;
}

export interface CliGatewayDebouncer {
  debounce(platform: string, senderId: string, channelId: string, text: string): Promise<string | { merged: true }>;
}

/** Shape of `createNodeRuntime().gatewayIngress`. */
export interface CliGatewayIngress {
  /** Returns a denial Response (403) or null when the sender may proceed. */
  enforceAccess(message: NormalizedInboundMessage): Response | null;
  idempotencyStore?: CliGatewayIdempotencyStore;
  debouncer?: CliGatewayDebouncer;
}

export interface CliGatewayDispatchRuntime {
  fetch(request: Request): Promise<Response>;
  /** Absent on runtimes that predate v0.10.0 or on test fakes; the access,
   *  idempotency and debounce stages are skipped in that case. */
  gatewayIngress?: CliGatewayIngress;
}

export interface CliGatewayDispatcherOptions {
  /** Builds runtime requests; the CLI passes `cliRequest` so the dashboard
   *  token is attached. Defaults to a plain `Request`. */
  buildRequest?: (url: string, init: RequestInit) => Request;
  /** Reply sent to the chat when the agent run fails. */
  errorReply?: string;
}

export const CLI_GATEWAY_ERROR_REPLY = 'Sorry, I encountered an error processing your message.';

/**
 * Session ids look like `telegram:<chatId>` (same key as the webhook path).
 * The session route reads the raw path segment without decoding, so keep `:`
 * literal and only escape characters that would break the path.
 */
function sessionPathSegment(sessionId: string): string {
  return encodeURIComponent(sessionId).replace(/%3A/gi, ':');
}

async function claimIdempotency(store: CliGatewayIdempotencyStore, key: string): Promise<boolean> {
  if (typeof store.markIfAbsent === 'function') return store.markIfAbsent(key);
  if (await store.has(key)) return false;
  await store.mark(key);
  return true;
}

async function releaseIdempotency(store: CliGatewayIdempotencyStore, key: string): Promise<void> {
  if (typeof store.unmark !== 'function') return;
  try { await store.unmark(key); } catch { /* best-effort: a later retry may be treated as duplicate */ }
}

export function createCliGatewayDispatcher(
  runtime: CliGatewayDispatchRuntime,
  options: CliGatewayDispatcherOptions = {},
): (message: NormalizedInboundMessage) => Promise<string> {
  const buildRequest = options.buildRequest ?? ((url: string, init: RequestInit) => new Request(url, init));
  const errorReply = options.errorReply ?? CLI_GATEWAY_ERROR_REPLY;

  return async (message) => {
    // Lazy so importing this module does not pull the gateway package into
    // CLI startup when no gateway token is configured.
    const { buildGatewayIdempotencyKey, buildGatewaySessionKey } = await import('@crowclaw/gateway');
    const ingress = runtime.gatewayIngress;

    // Denied senders get no reply, matching the webhook route's 403 (which
    // never reaches the chat either). Pairing codes surface on the dashboard.
    if (ingress && ingress.enforceAccess(message)) return '';

    const sessionId = buildGatewaySessionKey(message);
    const store = ingress?.idempotencyStore;
    const idempotencyKey = store ? buildGatewayIdempotencyKey(message) : null;
    if (store && idempotencyKey && !(await claimIdempotency(store, idempotencyKey))) return '';

    try {
      let userMessage = message.text;
      if (ingress?.debouncer) {
        const outcome = await ingress.debouncer.debounce(
          message.platform, message.userId ?? 'unknown', message.channelId ?? 'unknown', message.text,
        );
        // Folded into a newer message's window; that call replies once.
        if (typeof outcome !== 'string') return '';
        userMessage = outcome;
      }

      const response = await runtime.fetch(buildRequest(
        `http://localhost/api/sessions/${sessionPathSegment(sessionId)}/message`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ userMessage, userId: message.userId, workspaceId: message.channelId }),
        },
      ));
      if (!response.ok) throw new Error(`Session route returned HTTP ${response.status}`);
      const data = await response.json() as { finalResponse?: unknown };
      return typeof data.finalResponse === 'string' ? data.finalResponse : '';
    } catch {
      if (store && idempotencyKey) await releaseIdempotency(store, idempotencyKey);
      return errorReply;
    }
  };
}
