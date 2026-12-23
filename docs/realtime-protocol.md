# Realtime protocol (v1)

CrowClaw pushes runtime events to the dashboard and other clients over two
transports that carry the same envelopes:

| Transport | Endpoint | Use |
| --- | --- | --- |
| WebSocket | `GET /ws` (upgrade) | Primary dashboard transport. Bidirectional (subscribe, ping, abort). |
| Server-Sent Events | `GET /api/events` | Fallback when WebSocket is blocked; also handy for `curl`. |

Chat replies use a third, per-request stream: `POST /api/sessions/:id/stream`
(see [Chat stream](#chat-stream)).

The types live in `packages/shared/src/kernel.ts` (`@crowclaw/shared/kernel`).

## Envelope

Every event is an envelope:

```json
{ "v": 1, "seq": 42, "ts": "2026-12-23T10:00:00.000Z", "type": "session:aborted", "sessionId": "abc", "data": { "sessionId": "abc", "reason": "operator" } }
```

| Field | Meaning |
| --- | --- |
| `v` | Protocol version, always `1`. |
| `seq` | Monotonic per runtime process, starting at 1. Control frames use `0`. |
| `ts` | ISO-8601 publish time. |
| `type` | Topic name (see `Topics` in `kernel.ts`), e.g. `chat:message`, `tool:start`, `session:forked`. |
| `sessionId` | Copied from `data.sessionId` when present, so clients can filter without parsing `data`. |
| `data` | Topic payload. |

Each runtime process has an **epoch** (a random string) that changes on
restart. `seq` values are only comparable within one epoch.

The runtime keeps the last 1000 envelopes in a ring buffer for replay.

## Control frames

Control frames share the envelope shape, always have `seq: 0`, and are never
replayed.

| Type | When | Data |
| --- | --- | --- |
| `hello` | First frame on every connection | `protocol`, `seq` (bus head), `epoch`, `authenticated`, `heartbeatMs`, `bufferSize` |
| `heartbeat` | Every 15 s | `seq`, `sessions`, `subscribers` (WS clients + SSE streams), `clients` (WS clients), `droppedSinceLast` (frames this connection lost since the previous heartbeat) |
| `pong` | Reply to a client `ping` | `seq` |
| `resync` | Replay was impossible | `reason` (`gap` = requested seq fell out of the buffer, `epoch` = seq is from another process life), `requestedSince`, `oldestSeq`, `headSeq`, `epoch` |
| `dropped` | Frames were dropped for this connection | `count`, `seq` (bus head at the time) |

On `resync` or `dropped`, local state may be stale: refetch it over REST. The
dashboard dispatches a `crowclaw:resync` DOM event so views can refetch.

## WebSocket

### Client messages

```json
{ "type": "subscribe", "topics": ["chat:*", "session:aborted"], "sessionId": "abc", "since": 41 }
{ "type": "ping" }
{ "type": "pong" }
{ "type": "session:abort", "sessionId": "abc" }
```

- `subscribe`: every field is optional. `topics` takes exact names or prefix
  patterns ending in `*` (max 50; `channels` is accepted as a legacy alias).
  Without a subscribe the connection receives everything. With `since`, the
  server replays buffered envelopes with `seq > since` that match the filter,
  or sends `resync` if it cannot. Replay can overlap with frames already
  delivered live, so dedupe by `seq`.
- `ping`: answered with `pong`. Any inbound frame counts as liveness.
- `session:abort`: only honoured on privileged (authenticated) connections.

### Liveness

The server sends one heartbeat per interval. With the Node host it also sends
protocol-level pings. A client that sent nothing (no frame, no pong) for two
intervals is terminated. Clients should treat a silence of more than ~2.5
heartbeats as a dead connection and reconnect.

### Backpressure

Writes never block the bus. Each connection has an ordered queue; while the
socket's `bufferedAmount` is above 1 MiB, frames wait in the queue (max 1000).
Beyond that the oldest frames are dropped and counted; once the socket drains
the client gets a `dropped` frame, and the next heartbeat carries
`droppedSinceLast`.

### Limits and close codes

| Code | Reason |
| --- | --- |
| `1001` | Server shutting down. |
| `1008` | Unauthenticated socket after its 10 s grace period (it only ever receives `hello`). |
| `1009` | Inbound frame larger than 64 KiB. |
| `1013` | Connection limit reached (100 authenticated, 20 unauthenticated). |

### Origin check

Browsers always send `Origin` on WebSocket handshakes, and cookies ride along,
so the server rejects cross-site handshakes with `403`:

- No `Origin` header (CLI tools, bots): allowed; authentication still applies.
- `Origin` whose host matches the request `Host`: allowed.
- `Origin` listed in `CROWCLAW_ALLOWED_ORIGINS` (comma-separated; `*` allows
  any) or equal to the configured public URL: allowed.
- Anything else, including `Origin: null`: `403`.

### Reconnecting (dashboard behaviour)

- Backoff is full jitter: a random delay up to `min(30 s, 1 s * 2^attempt)`.
- `online` events and the tab becoming visible trigger an immediate retry.
- On reconnect the client sends `subscribe` with `since` set to the highest
  `seq` it has seen.
- After 3 consecutive failures it switches to SSE (`/api/events?v=1&since=<seq>`)
  and probes WebSocket every 60 s; when a probe connects, SSE is closed.

## Server-Sent Events: `GET /api/events`

Query parameters:

| Parameter | Meaning |
| --- | --- |
| `v=1` | Envelope mode (see below). Without it, frames use named events. |
| `since=<seq>` | Replay envelopes with `seq > since` before going live. |
| `topics=a,b:*` | Topic filter, same rules as WebSocket `subscribe`. |
| `sessionId=<id>` | Only envelopes for this session. |

The `Last-Event-ID` header (sent automatically by `EventSource` on reconnect)
takes precedence over `since`.

Every stream starts with `retry: 3000`. Event frames carry `id: <seq>`.

**Named mode (default)** keeps the pre-v1 format: `event: <type>` with the
flat payload `{...data, timestamp}`. The first frame is
`event: status` with `{type: "connected", timestamp, seq, epoch}`; heartbeats
are `event: heartbeat`.

```
id: 42
event: session:aborted
data: {"sessionId":"abc","reason":"operator","timestamp":"2026-12-23T10:00:00.000Z"}
```

**Envelope mode (`?v=1`)** sends unnamed `data:` frames with full envelopes, so
`EventSource.onmessage` receives every event and control frame:

```
id: 42
data: {"v":1,"seq":42,"ts":"...","type":"session:aborted","sessionId":"abc","data":{...}}
```

A `: ping` comment goes out with every heartbeat to keep proxies from timing
out idle connections. When a consumer falls more than 256 KiB behind, live
events are dropped and a `dropped` frame is sent once it catches up.

## Chat stream

`POST /api/sessions/:id/stream` with `{ "message": "..." }` returns
`text/event-stream` with unnamed `data:` frames, one JSON object each
(`ChatStreamFrame` in `kernel.ts`):

| Type | Fields |
| --- | --- |
| `text-delta` | `content` |
| `tool-start` | `toolName`, `toolCallId`, `input?`, `startedAt?` |
| `tool-end` | `toolName`, `toolCallId`, `result`, `ok`, `durationMs?` (calls the model loop announced) |
| `tool-complete` | `toolCallId`, `toolName?`, `ok`, `output?`, `durationMs?`, `error?` (calls the loop did not announce, such as sub-agents) |
| `iteration-start` / `iteration-end` | `iteration` |
| `skill-matched` | `matches`, `query?` |
| `error` | `error` |
| `done` | `response`, `usage?`, `terminationReason?` |

Guarantees:

- Exactly one `done` frame, always last, followed by `data: [DONE]` for older
  clients.
- Every `tool-start` gets one completion (`tool-end` or `tool-complete`) with
  the same `toolCallId`; each call renders as one card.
- `: ping` comments every 15 s while the run is quiet.
- Closing the connection (or aborting the fetch) before `done` aborts the run.
  This is not reported as `chat:error`; the session emits `session:aborted`
  with `reason: "client_disconnected"`.

The chat stream is independent of the realtime transport, so chat keeps
streaming when the dashboard is on the SSE fallback.

## Node host

`serveNode(runtime, options)` from `@crowclaw/runtime-node` serves the runtime
on Node's HTTP server. `crowclaw serve`, `scripts/docker-serve.mjs` and
`scripts/serve-local.mjs` all use it.

- Streams response bodies with backpressure; SSE headers are flushed at once.
- A client disconnect aborts `Request.signal`.
- Request bodies above `CROWCLAW_MAX_BODY_BYTES` (default 10 MiB) get `413`.
- Multiple `Set-Cookie` headers are preserved.
- `x-crowclaw-remote-addr` is always set from the socket; client-sent values
  are discarded.
- WebSocket upgrades on `/ws` go through the runtime's normal auth path; the
  handshake is rejected with the runtime's response (for example `401`) or
  accepted with the privilege level the runtime decided.
- On `SIGINT`/`SIGTERM`: stop accepting, close sockets with `1001`, end SSE
  streams, wait for in-flight requests (10 s by default), then force-close.

### Bind address

The default bind address is `127.0.0.1`. To listen elsewhere use
`crowclaw serve --host 0.0.0.0` or set `CROWCLAW_HOST` (or `HOST`).
`CROWCLAW_HOST` wins over `HOST`, because some shells export `HOST` as the
machine name. The Docker image binds `0.0.0.0` inside the container.

## Cloudflare Workers

The Workers runtime has no realtime transport yet: `/api/events` and `/ws` are
not served, and chat replies arrive as a single response.
`GET /api/capabilities` reports `streaming` as `disconnected` there.
