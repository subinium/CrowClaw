import { request as httpRequest } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { EventBus } from '../packages/runtime-node/src/event-bus.js';
import {
  DEFAULT_MAX_BODY_BYTES,
  resolveMaxBodyBytes,
  serveNode,
  type NodeHostHandle,
  type NodeHostRuntime,
} from '../packages/runtime-node/src/node-host.js';
import { WebSocketManager, acceptNodeUpgrade, isNodeUpgrade } from '../packages/runtime-node/src/websocket.js';

const handles: NodeHostHandle[] = [];

async function start(runtime: NodeHostRuntime, options: Parameters<typeof serveNode>[1] = {}) {
  const handle = await serveNode(runtime, { port: 0, shutdownTimeoutMs: 500, ...options });
  handles.push(handle);
  return handle;
}

afterEach(async () => {
  await Promise.all(handles.splice(0).map((h) => h.close({ timeoutMs: 200 })));
});

const waitFor = async (predicate: () => boolean, timeoutMs = 2000) => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
};

describe('serveNode', () => {
  it('binds 127.0.0.1 by default and reports the bound port', async () => {
    const handle = await start({ fetch: async () => new Response('ok') });
    expect(handle.hostname).toBe('127.0.0.1');
    expect(handle.port).toBeGreaterThan(0);
    expect(handle.url).toBe(`http://127.0.0.1:${handle.port}`);
    expect(await (await fetch(`${handle.url}/`)).text()).toBe('ok');
  });

  it('streams SSE responses incrementally', async () => {
    let push!: (text: string) => void;
    let end!: () => void;
    const handle = await start({
      fetch: async () => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          const enc = new TextEncoder();
          push = (text) => controller.enqueue(enc.encode(text));
          end = () => controller.close();
        },
      }), { headers: { 'content-type': 'text/event-stream' } }),
    });
    const response = await fetch(`${handle.url}/api/events`);
    const reader = response.body!.getReader();
    push('data: one\n\n');
    // The first frame arrives while the stream is still open.
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: one\n\n');
    push('data: two\n\n');
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: two\n\n');
    end();
    expect((await reader.read()).done).toBe(true);
  });

  it('aborts Request.signal when the client disconnects', async () => {
    let seen: Request | undefined;
    const handle = await start({
      fetch: async (request) => {
        seen = request;
        return new Response(new ReadableStream({ start() { /* never ends */ } }), { headers: { 'content-type': 'text/event-stream' } });
      },
    });
    const controller = new AbortController();
    const response = await fetch(`${handle.url}/api/events`, { signal: controller.signal });
    expect(response.status).toBe(200);
    expect(seen?.signal.aborted).toBe(false);
    controller.abort();
    await waitFor(() => seen?.signal.aborted === true);
    await waitFor(() => handle.inFlight() === 0);
  });

  it('rejects a declared oversized body with 413 without calling the runtime', async () => {
    const fetchSpy = vi.fn(async () => new Response('ok'));
    const handle = await start({ fetch: fetchSpy }, { maxBodyBytes: 16 });
    const response = await fetch(`${handle.url}/api/x`, { method: 'POST', body: 'x'.repeat(17) });
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: 'Request body too large', limit: 16 });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('rejects a streamed (chunked) oversized body with 413', async () => {
    const handle = await start({
      fetch: async (request) => new Response(await request.text()),
    }, { maxBodyBytes: 16 });
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(`${handle.url}/api/x`, { method: 'POST', headers: { 'transfer-encoding': 'chunked' } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.write('x'.repeat(10));
      req.write('x'.repeat(10));
      req.end();
    });
    expect(status).toBe(413);
  });

  it('passes small bodies through with duplex streaming', async () => {
    const handle = await start({ fetch: async (request) => Response.json({ echo: await request.text() }) });
    const response = await fetch(`${handle.url}/api/x`, { method: 'POST', body: 'hello' });
    expect(await response.json()).toEqual({ echo: 'hello' });
  });

  it('preserves multiple set-cookie headers', async () => {
    const handle = await start({
      fetch: async () => {
        const headers = new Headers();
        headers.append('set-cookie', 'a=1; Path=/; HttpOnly');
        headers.append('set-cookie', 'b=2; Path=/');
        return new Response('ok', { headers });
      },
    });
    const response = await fetch(`${handle.url}/`);
    expect(response.headers.getSetCookie()).toEqual(['a=1; Path=/; HttpOnly', 'b=2; Path=/']);
  });

  it('replaces any client-sent x-crowclaw-remote-addr with the socket address', async () => {
    let remote: string | null = null;
    const handle = await start({
      fetch: async (request) => {
        remote = request.headers.get('x-crowclaw-remote-addr');
        return new Response('ok');
      },
    });
    await fetch(`${handle.url}/`, { headers: { 'x-crowclaw-remote-addr': '10.0.0.1' } });
    expect(remote).toMatch(/127\.0\.0\.1/);
  });

  it('returns 500 without leaking the error when the runtime throws', async () => {
    const handle = await start({ fetch: async () => { throw new Error('secret detail'); } });
    const response = await fetch(`${handle.url}/`);
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain('secret');
  });

  it('lets in-flight requests finish during graceful shutdown', async () => {
    let release!: () => void;
    const handle = await start({
      fetch: () => new Promise<Response>((resolve) => { release = () => resolve(new Response('late')); }),
    });
    const pending = fetch(`${handle.url}/slow`);
    await waitFor(() => handle.inFlight() === 1);
    const closing = handle.close({ timeoutMs: 2000 });
    release();
    expect(await (await pending).text()).toBe('late');
    await closing;
  });

  it('resolveMaxBodyBytes reads CROWCLAW_MAX_BODY_BYTES', () => {
    expect(resolveMaxBodyBytes({})).toBe(DEFAULT_MAX_BODY_BYTES);
    expect(resolveMaxBodyBytes({ CROWCLAW_MAX_BODY_BYTES: '2048' })).toBe(2048);
    expect(resolveMaxBodyBytes({ CROWCLAW_MAX_BODY_BYTES: 'junk' })).toBe(DEFAULT_MAX_BODY_BYTES);
  });
});

describe('serveNode WebSocket upgrade', () => {
  function wsRuntime() {
    const bus = new EventBus();
    const manager = new WebSocketManager();
    manager.start(bus);
    const runtime: NodeHostRuntime = {
      wsManager: manager,
      fetch: async (request) => {
        if (new URL(request.url).pathname === '/ws' && isNodeUpgrade(request)) {
          if (request.headers.get('authorization') !== 'Bearer good') {
            const headers = new Headers({ 'content-type': 'application/json' });
            headers.append('set-cookie', 'crowclaw_auth=; Max-Age=0');
            return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401, headers });
          }
          return acceptNodeUpgrade(request, true, manager);
        }
        return new Response('not found', { status: 404 });
      },
    };
    return { bus, manager, runtime };
  }

  it('rejects the upgrade with the runtime response (401 + set-cookie)', async () => {
    const { runtime, manager } = wsRuntime();
    const handle = await start(runtime);
    const result = await new Promise<{ status: number; cookie: string | string[] | undefined }>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${handle.port}/ws`);
      ws.on('unexpected-response', (_req, res) => {
        resolve({ status: res.statusCode ?? 0, cookie: res.headers['set-cookie'] });
        ws.terminate();
      });
      ws.on('open', () => reject(new Error('should not open')));
      ws.on('error', () => undefined);
    });
    expect(result.status).toBe(401);
    expect(result.cookie).toEqual(['crowclaw_auth=; Max-Age=0']);
    expect(manager.connectionCount).toBe(0);
  });

  it('rejects a foreign Origin with 403', async () => {
    const { runtime } = wsRuntime();
    const handle = await start(runtime);
    const status = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${handle.port}/ws`, {
        headers: { authorization: 'Bearer good', origin: 'https://evil.example' },
      });
      ws.on('unexpected-response', (_req, res) => { resolve(res.statusCode ?? 0); ws.terminate(); });
      ws.on('error', () => undefined);
    });
    expect(status).toBe(403);
  });

  it('accepts the upgrade, sends hello, relays bus events and answers ping', async () => {
    const { runtime, manager, bus } = wsRuntime();
    const handle = await start(runtime);
    const ws = new WebSocket(`ws://127.0.0.1:${handle.port}/ws`, { headers: { authorization: 'Bearer good' } });
    const frames: Array<{ type: string; seq: number; data: Record<string, unknown> }> = [];
    ws.on('message', (data) => frames.push(JSON.parse(String(data))));
    await new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject); });
    await waitFor(() => frames.length >= 1);
    expect(frames[0]).toMatchObject({ type: 'hello', data: { authenticated: true } });
    expect(manager.connectionCount).toBe(1);

    bus.emit('job:start', { sessionId: 'j1' });
    await waitFor(() => frames.some((f) => f.type === 'job:start'));
    ws.send(JSON.stringify({ type: 'ping' }));
    await waitFor(() => frames.some((f) => f.type === 'pong'));

    const closed = new Promise<number>((resolve) => ws.once('close', (code) => resolve(code)));
    await handle.close({ timeoutMs: 200 });
    expect(await closed).toBe(1001);
  });

  it('closes with 1009 when a message exceeds the payload cap', async () => {
    const { runtime } = wsRuntime();
    const handle = await start(runtime, { maxWsPayloadBytes: 1024 });
    const ws = new WebSocket(`ws://127.0.0.1:${handle.port}/ws`, { headers: { authorization: 'Bearer good' } });
    await new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject); });
    const closed = new Promise<number>((resolve) => ws.once('close', (code) => resolve(code)));
    ws.on('error', () => undefined);
    ws.send('x'.repeat(4096));
    expect(await closed).toBe(1009);
  });

  it('returns 404 for upgrades on other paths', async () => {
    const { runtime } = wsRuntime();
    const handle = await start(runtime);
    const status = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${handle.port}/other`);
      ws.on('unexpected-response', (_req, res) => { resolve(res.statusCode ?? 0); ws.terminate(); });
      ws.on('error', () => undefined);
    });
    expect(status).toBe(404);
  });
});
