import { closeOnSignals, createNodeRuntime, serveNode } from '@crowclaw/runtime-node';

const port = Number.parseInt(process.env.PORT ?? '8787', 10);
// Containers publish ports from 0.0.0.0; the runtime's fail-closed auth gate
// sees the same hostname, so a non-local bind still requires a dashboard token.
const host = process.env.HOST ?? '0.0.0.0';
const runtime = createNodeRuntime({ hostname: host });

const server = await serveNode(runtime, {
  port,
  hostname: host,
  log: (message) => console.error(message),
});
console.log(`CrowClaw Docker server running at http://${host}:${server.port}`);

await closeOnSignals(server, {
  timeoutMs: 10_000,
  log: (message) => console.log(message),
});
process.exit(0);
