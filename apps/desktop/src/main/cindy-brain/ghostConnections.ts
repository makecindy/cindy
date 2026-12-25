import { randomUUID } from 'node:crypto';

import { isValidGhostNetworkHostPattern } from '../../shared/ghost.js';

export interface GhostConnectionsVault {
  read(ghostId: string, storageKey: string): string | null;
  readStrict?(ghostId: string, storageKey: string): string | null;
  revision?(ghostId: string, storageKey: string): string | null;
  store(ghostId: string, storageKey: string, value: string): boolean;
  remove(ghostId: string, storageKey: string): void;
  readTail(ghostId: string, storageKey: string): string | null;
}

export interface GhostConnectionManagerDeps {
  vault: GhostConnectionsVault;
}

export interface GhostConnectionView {
  id: string;
  host: string;
  label: string | null;
  isDefault: boolean;
  tail: string | null;
  source?: 'glab-cli';
}

export type GhostConnectionUpsertResult =
  | { ok: true; connection: GhostConnectionView; updated: boolean }
  | { ok: false; error: 'LIMIT' | 'VAULT_WRITE_FAILED' };

export function normalizeGhostConnectionHost(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const host = raw.trim().toLowerCase();
  if (host.includes('*') || host.includes('://')) return null;
  if (!isValidGhostNetworkHostPattern(host)) return null;
  return host;
}

interface ConnectionRow {
  id: string;
  host: string;
  label: string | null;
  createdAt: number;
}

interface ConnectionsManifest {
  defaultConnectionId: string | null;
  connections: ConnectionRow[];
}

const EMPTY_MANIFEST: ConnectionsManifest = { defaultConnectionId: null, connections: [] };

function connectionsKey(declKey: string): string {
  return `${declKey}-connections`;
}
function tokenKey(declKey: string, connectionId: string): string {
  return `${declKey}-token-${connectionId}`;
}

function parseManifest(raw: string | null): ConnectionsManifest {
  if (!raw) return EMPTY_MANIFEST;
  try {
    const parsed = JSON.parse(raw) as Partial<ConnectionsManifest>;
    if (!Array.isArray(parsed.connections)) return EMPTY_MANIFEST;
    const connections: ConnectionRow[] = [];
    for (const row of parsed.connections) {
      if (typeof row !== 'object' || row === null) continue;
      const r = row as Partial<ConnectionRow>;
      if (typeof r.id !== 'string' || r.id.length === 0) continue;
      if (typeof r.host !== 'string' || r.host.length === 0) continue;
      connections.push({
        id: r.id,
        host: r.host.toLowerCase(),
        label: typeof r.label === 'string' && r.label.length > 0 ? r.label : null,
        createdAt: typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) ? r.createdAt : 0,
      });
    }
    const defaultConnectionId =
      typeof parsed.defaultConnectionId === 'string' &&
      connections.some((c) => c.id === parsed.defaultConnectionId)
        ? parsed.defaultConnectionId
        : connections.length > 0
          ? connections[0].id
          : null;
    return { defaultConnectionId, connections };
  } catch {
    return EMPTY_MANIFEST;
  }
}

export class GhostConnectionManager {
  private readonly deps: GhostConnectionManagerDeps;

  constructor(deps: GhostConnectionManagerDeps) {
    this.deps = deps;
  }

  list(ghostId: string, declKey: string): GhostConnectionView[] {
    const manifest = parseManifest(this.deps.vault.read(ghostId, connectionsKey(declKey)));
    return manifest.connections.map((row) => ({
      id: row.id,
      host: row.host,
      label: row.label,
      isDefault: row.id === manifest.defaultConnectionId,
      tail: this.deps.vault.readTail(ghostId, tokenKey(declKey, row.id)),
    }));
  }

  count(ghostId: string, declKey: string): number {
    return parseManifest(this.deps.vault.read(ghostId, connectionsKey(declKey))).connections.length;
  }

  upsert(
    ghostId: string,
    declKey: string,
    params: { host: string; token: string; label?: string; max: number },
  ): GhostConnectionUpsertResult {
    const host = params.host.trim().toLowerCase();
    const manifest = parseManifest(this.deps.vault.read(ghostId, connectionsKey(declKey)));
    const existing = manifest.connections.find((c) => c.host === host);
    if (existing) {
      if (!this.deps.vault.store(ghostId, tokenKey(declKey, existing.id), params.token)) {
        return { ok: false, error: 'VAULT_WRITE_FAILED' };
      }
      if (params.label !== undefined && params.label !== existing.label) {
        existing.label = params.label;
        if (!this.deps.vault.store(ghostId, connectionsKey(declKey), JSON.stringify(manifest))) {
          return { ok: false, error: 'VAULT_WRITE_FAILED' };
        }
      }
      return { ok: true, updated: true, connection: this.toView(ghostId, declKey, existing, manifest.defaultConnectionId) };
    }
    if (manifest.connections.length >= params.max) {
      return { ok: false, error: 'LIMIT' };
    }
    const row: ConnectionRow = {
      id: randomUUID(),
      host,
      label: params.label ?? null,
      createdAt: Date.now(),
    };
    if (!this.deps.vault.store(ghostId, tokenKey(declKey, row.id), params.token)) {
      return { ok: false, error: 'VAULT_WRITE_FAILED' };
    }
    const nextManifest: ConnectionsManifest = {
      defaultConnectionId: manifest.defaultConnectionId ?? row.id,
      connections: [...manifest.connections, row],
    };
    if (!this.deps.vault.store(ghostId, connectionsKey(declKey), JSON.stringify(nextManifest))) {
      this.deps.vault.remove(ghostId, tokenKey(declKey, row.id));
      return { ok: false, error: 'VAULT_WRITE_FAILED' };
    }
    return { ok: true, updated: false, connection: this.toView(ghostId, declKey, row, nextManifest.defaultConnectionId) };
  }

  remove(ghostId: string, declKey: string, connectionId: string): void {
    const manifest = parseManifest(this.deps.vault.read(ghostId, connectionsKey(declKey)));
    const tokenStorageKey = tokenKey(declKey, connectionId);
    this.deps.vault.remove(ghostId, tokenStorageKey);
    const read = this.deps.vault.readStrict ?? this.deps.vault.read;
    if (read(ghostId, tokenStorageKey) !== null) throw new Error('VAULT_WRITE_FAILED');
    if (!manifest.connections.some((c) => c.id === connectionId)) return;
    const remaining = manifest.connections.filter((c) => c.id !== connectionId);
    const stored = this.deps.vault.store(
      ghostId,
      connectionsKey(declKey),
      JSON.stringify({
        defaultConnectionId:
          manifest.defaultConnectionId === connectionId
            ? (remaining[0]?.id ?? null)
            : manifest.defaultConnectionId,
        connections: remaining,
      } satisfies ConnectionsManifest),
    );
    if (!stored) throw new Error('VAULT_WRITE_FAILED');
  }

  setDefault(ghostId: string, declKey: string, connectionId: string): boolean {
    const manifest = parseManifest(this.deps.vault.read(ghostId, connectionsKey(declKey)));
    if (!manifest.connections.some((c) => c.id === connectionId)) return false;
    return this.deps.vault.store(
      ghostId,
      connectionsKey(declKey),
      JSON.stringify({ ...manifest, defaultConnectionId: connectionId }),
    );
  }

  hostsOf(ghostId: string, declKey: string): string[] {
    return parseManifest(this.deps.vault.read(ghostId, connectionsKey(declKey))).connections.map(
      (c) => c.host,
    );
  }

  resolveTokenByHost(ghostId: string, declKey: string, hostname: string): string | null {
    return this.readTokenByHost(ghostId, declKey, hostname)?.token ?? null;
  }

  private readTokenByHost(ghostId: string, declKey: string, hostname: string) {
    const target = hostname.trim().toLowerCase();
    const manifest = parseManifest(this.deps.vault.read(ghostId, connectionsKey(declKey)));
    const row = manifest.connections.find((c) => c.host === target);
    if (!row) return null;
    const token = this.deps.vault.read(ghostId, tokenKey(declKey, row.id));
    return token === null ? null : { id: row.id, token };
  }

  captureTokenByHost(ghostId: string, declKey: string, hostname: string) {
    const vault = this.deps.vault;
    const manifestKey = connectionsKey(declKey);
    let manifestRevision = vault.revision?.(ghostId, manifestKey);
    const target = hostname.trim().toLowerCase();
    const readTarget = () => parseManifest(vault.read(ghostId, manifestKey)).connections.find(connection => connection.host === target);
    const row = readTarget();
    if (!row) return null;
    const key = tokenKey(declKey, row.id);
    const tokenRevision = vault.revision?.(ghostId, key);
    const token = vault.read(ghostId, key);
    if (!token) return null;
    const isCurrent = () => {
      if (!vault.revision) {
        const latest = this.readTokenByHost(ghostId, declKey, hostname);
        return latest?.id === row.id && latest.token === token;
      }
      const latestRevision = vault.revision(ghostId, manifestKey);
      if (latestRevision === null || latestRevision !== manifestRevision) {
        if (readTarget()?.id !== row.id || vault.revision(ghostId, manifestKey) !== latestRevision) return false;
        manifestRevision = latestRevision;
      }
      return tokenRevision !== null
        ? vault.revision(ghostId, key) === tokenRevision
        : vault.read(ghostId, key) === token && vault.revision(ghostId, key) === null;
    };
    return !vault.revision || isCurrent() ? { token, isCurrent } : null;
  }

  private toView(
    ghostId: string,
    declKey: string,
    row: ConnectionRow,
    defaultConnectionId: string | null,
  ): GhostConnectionView {
    return {
      id: row.id,
      host: row.host,
      label: row.label,
      isDefault: row.id === defaultConnectionId,
      tail: this.deps.vault.readTail(ghostId, tokenKey(declKey, row.id)),
    };
  }
}
