export type EnvSource = () => Record<string, string | undefined>;

export function liveProcessEnv(): Record<string, string | undefined> {
  return (globalThis as unknown as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
}

export function envFlag(value: string | undefined): boolean {
  const v = value?.trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

/** Comma/whitespace separated list, lowercased, empties dropped. */
export function envList(value: string | undefined): string[] {
  if (!value) return [];
  return value.split(/[,\s]+/).map((entry) => entry.trim().toLowerCase()).filter(Boolean);
}

export function emailDomain(email: string): string {
  const at = email.lastIndexOf('@');
  return at === -1 ? '' : email.slice(at + 1).toLowerCase();
}

/** http(s) URL check; plain http is only accepted for loopback hosts (local IdPs, tests). */
export function isAcceptableEndpoint(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:') return true;
    if (url.protocol !== 'http:') return false;
    const host = url.hostname.replace(/^\[(.*)\]$/, '$1');
    return host === 'localhost' || host === '::1' || /^127\./.test(host);
  } catch {
    return false;
  }
}
