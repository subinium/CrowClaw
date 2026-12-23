/**
 * `crowclaw harness export|import` — round-trip the harness document
 * (docs/harness.md) through a plain JSON file so it can be edited by hand,
 * reviewed in git, and applied back. Talks to the in-process runtime through
 * the same /api/harness routes the dashboard studio uses, so validation and
 * persistence are identical.
 */

export interface HarnessCommandRuntime {
  fetch(request: Request): Promise<Response>;
}

export interface HarnessCommandIo {
  readFile(path: string): Promise<string>;
  writeFile(path: string, content: string): Promise<void>;
  buildRequest(url: string, init?: RequestInit): Request;
}

export interface HarnessCommandResult {
  output: string;
  exitCode: number;
}

export const HARNESS_USAGE = [
  'usage: crowclaw harness export [file]           write the harness document (stdout when no file)',
  '       crowclaw harness import <file> [--dry-run] validate and apply a harness document',
].join('\n');

interface HarnessErrorBody {
  error?: { code?: string; message?: string; errors?: Array<{ path: string; message: string }> } | string;
}

interface HarnessDiffEntry {
  path?: string;
  op?: string;
  kind?: string;
  summary?: string;
}

function describeError(status: number, body: HarnessErrorBody): string {
  const error = body.error;
  if (typeof error === 'string') return `HTTP ${status}: ${error}`;
  const lines = [`HTTP ${status}: ${error?.message ?? 'request failed'}`];
  for (const item of error?.errors ?? []) lines.push(`  ${item.path}: ${item.message}`);
  return lines.join('\n');
}

function describeDiff(diff: unknown): string {
  if (!diff || typeof diff !== 'object') return 'no changes';
  const record = diff as { summary?: unknown; changes?: unknown };
  if (typeof record.summary === 'string' && record.summary.trim()) return record.summary;
  const changes = Array.isArray(record.changes) ? (record.changes as HarnessDiffEntry[]) : Array.isArray(diff) ? (diff as HarnessDiffEntry[]) : [];
  if (changes.length === 0) return 'no changes';
  return changes
    .map((change) => `  ${change.op ?? change.kind ?? 'change'} ${change.path ?? ''}${change.summary ? ` — ${change.summary}` : ''}`.trimEnd())
    .join('\n');
}

export async function runHarnessCommand(
  runtime: HarnessCommandRuntime,
  subcommand: string | undefined,
  args: string[],
  io: HarnessCommandIo,
): Promise<HarnessCommandResult> {
  if (subcommand === 'export') {
    const response = await runtime.fetch(io.buildRequest('http://localhost/api/harness/export', { method: 'GET' }));
    const text = await response.text();
    if (!response.ok) {
      let body: HarnessErrorBody = {};
      try { body = JSON.parse(text) as HarnessErrorBody; } catch { /* non-JSON error */ }
      return { output: describeError(response.status, body), exitCode: 1 };
    }
    const target = args.find((arg) => !arg.startsWith('-'));
    if (!target) return { output: text.trimEnd(), exitCode: 0 };
    await io.writeFile(target, text.endsWith('\n') ? text : `${text}\n`);
    return { output: `Harness exported to ${target}`, exitCode: 0 };
  }

  if (subcommand === 'import') {
    const source = args.find((arg) => !arg.startsWith('-'));
    if (!source) return { output: HARNESS_USAGE, exitCode: 1 };
    const dryRun = args.includes('--dry-run') || args.includes('-n');
    let raw: string;
    try {
      raw = await io.readFile(source);
    } catch (error: unknown) {
      return { output: `Cannot read ${source}: ${error instanceof Error ? error.message : String(error)}`, exitCode: 1 };
    }
    try {
      JSON.parse(raw);
    } catch (error: unknown) {
      return { output: `${source} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`, exitCode: 1 };
    }
    const url = `http://localhost/api/harness/import${dryRun ? '?dryRun=1' : ''}`;
    const response = await runtime.fetch(io.buildRequest(url, { method: 'POST', body: raw }));
    const body = (await response.json().catch(() => ({}))) as HarnessErrorBody & { diff?: unknown; warnings?: unknown };
    if (!response.ok) return { output: describeError(response.status, body), exitCode: 1 };
    const warnings = Array.isArray(body.warnings) ? (body.warnings as Array<{ path?: string; message?: string } | string>) : [];
    const lines = [dryRun ? 'Dry run — nothing was applied. Changes:' : 'Harness applied. Changes:', describeDiff(body.diff)];
    for (const warning of warnings) {
      lines.push(typeof warning === 'string' ? `warning: ${warning}` : `warning: ${warning.path ?? ''} ${warning.message ?? ''}`.trimEnd());
    }
    return { output: lines.join('\n'), exitCode: 0 };
  }

  return { output: HARNESS_USAGE, exitCode: subcommand === undefined || subcommand === 'help' ? 0 : 1 };
}
