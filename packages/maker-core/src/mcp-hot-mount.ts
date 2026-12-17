import { createHash } from 'node:crypto';

export interface McpFingerprintDiff {
  readonly changed: boolean;
  readonly added: readonly string[];
  readonly removed: readonly string[];
  readonly updated: readonly string[];
}

function stableCanonicalValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => stableCanonicalValue(item));
  const record = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    const entry = record[key];
    if (entry === undefined) continue;
    sorted[key] = stableCanonicalValue(entry);
  }
  return sorted;
}

export function canonicalMcpFingerprint(value: unknown): string {
  const serialized = JSON.stringify(stableCanonicalValue(value)) ?? 'undefined';
  return createHash('sha256').update(serialized).digest('hex');
}

export function diffMcpFingerprints(
  previous: ReadonlyMap<string, string>,
  next: ReadonlyMap<string, string>,
): McpFingerprintDiff {
  const added: string[] = [];
  const removed: string[] = [];
  const updated: string[] = [];
  for (const [name, fp] of next) {
    const prevFp = previous.get(name);
    if (prevFp === undefined) {
      added.push(name);
    } else if (prevFp !== fp) {
      updated.push(name);
    }
  }
  for (const name of previous.keys()) {
    if (!next.has(name)) removed.push(name);
  }
  added.sort();
  removed.sort();
  updated.sort();
  return {
    changed: added.length > 0 || removed.length > 0 || updated.length > 0,
    added,
    removed,
    updated,
  };
}

export interface BridgeMcpServerDescriptor {
  readonly name: string;
  readonly displayName?: string;
  readonly url: string;
  readonly remote?: {
    readonly headerEnvVars: Readonly<Record<string, string>>;
    readonly startupTimeoutMs: number;
    readonly requestTimeoutMs: number;
  };
}

function normalizeLocalBridgeUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]') {
      return `${parsed.protocol}//${parsed.hostname}${parsed.pathname}${parsed.search}`;
    }
  } catch {}
  return rawUrl;
}

export function buildBridgeMcpFingerprints(
  servers: readonly BridgeMcpServerDescriptor[],
  token: string,
  mcpEnv?: Readonly<Record<string, string>>,
  providerFingerprints?: ReadonlyMap<string, string>,
): Map<string, string> {
  const out = new Map<string, string>();
  for (const server of servers) {
    if (out.has(server.name)) continue;
    const providerFp = providerFingerprints?.get(server.name) ?? null;
    if (server.remote) {
      const resolvedHeaders: Record<string, string | null> = {};
      for (const [headerName, envVar] of Object.entries(server.remote.headerEnvVars)) {
        resolvedHeaders[headerName] = mcpEnv?.[envVar] ?? null;
      }
      out.set(
        server.name,
        canonicalMcpFingerprint({
          name: server.name,
          displayName: server.displayName ?? '',
          url: server.url,
          providerFp,
          remote: {
            headerEnvVars: server.remote.headerEnvVars,
            resolvedHeaders,
            startupTimeoutMs: server.remote.startupTimeoutMs,
            requestTimeoutMs: server.remote.requestTimeoutMs,
          },
        }),
      );
    } else {
      out.set(
        server.name,
        canonicalMcpFingerprint({
          name: server.name,
          displayName: server.displayName ?? '',
          url: normalizeLocalBridgeUrl(server.url),
          providerFp,
        }),
      );
    }
  }
  return out;
}

export function buildAcpMcpFingerprints(
  servers: readonly (
    | { type: 'http' | 'sse'; name: string; url: string; headers: readonly { name: string; value: string }[] }
    | { name: string; command: string; args: readonly string[]; env: readonly { name: string; value: string }[] }
  )[],
  providerFingerprints?: ReadonlyMap<string, string>,
): Map<string, string> {
  const out = new Map<string, string>();
  for (const server of servers) {
    if (out.has(server.name)) continue;
    const providerFp = providerFingerprints?.get(server.name) ?? null;
    if ('url' in server) {
      const normalizedUrl = normalizeLocalBridgeUrl(server.url);
      const isLoopback = normalizedUrl !== server.url;
      out.set(
        server.name,
        canonicalMcpFingerprint({
          type: server.type,
          name: server.name,
          url: normalizedUrl,
          providerFp,
          headers: isLoopback ? null : server.headers,
        }),
      );
    } else {
      out.set(
        server.name,
        canonicalMcpFingerprint({
          name: server.name,
          command: server.command,
          args: server.args,
          env: server.env,
          providerFp,
        }),
      );
    }
  }
  return out;
}

export function extractCodexSessionMcpFingerprints(
  config: Readonly<Record<string, unknown>>,
): Map<string, string> {
  const grouped = new Map<string, Record<string, unknown>>();
  for (const [key, value] of Object.entries(config)) {
    const match = /^mcp_servers\.([^.]+)\.(.+)$/.exec(key);
    if (!match) continue;
    const name = match[1]!;
    const field = match[2]!;
    let entry = grouped.get(name);
    if (!entry) {
      entry = {};
      grouped.set(name, entry);
    }
    entry[field] = value;
  }
  const out = new Map<string, string>();
  for (const [name, fields] of grouped) {
    if (fields.enabled === false) continue;
    out.set(name, canonicalMcpFingerprint(fields));
  }
  return out;
}
