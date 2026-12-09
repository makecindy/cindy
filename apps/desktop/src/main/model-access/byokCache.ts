import { createHash } from 'node:crypto';
import {
  parseByokProvidersResponse,
  parseByokCredentialsResponse,
  type ByokProvidersResponse,
} from '@cindy/model-providers';
import type { ByokOwner, ByokConnection } from './byokSync.js';

export interface ByokCache {
  load(owner: ByokOwner): { catalog: ByokProvidersResponse; connections: ByokConnection[] } | null;
  save(
    owner: ByokOwner,
    catalog: ByokProvidersResponse,
    connections: readonly ByokConnection[],
  ): void;
}
export const byokCacheKey = (owner: ByokOwner) =>
  `byok_cache_${createHash('sha256').update(JSON.stringify([owner.cacheScope, owner.organizationId])).digest('hex')}`;

export function parseByokCache(owner: ByokOwner, raw: string, now = Date.now) {
  const saved = JSON.parse(raw);
  if (
    saved.scope !== owner.cacheScope ||
    saved.organizationId !== owner.organizationId ||
    !Number.isFinite(saved.savedAt) ||
    now() - saved.savedAt > 86400000 ||
    saved.savedAt > now()
  )
    return null;
  const catalog = parseByokProvidersResponse(saved.catalog);
  const credentials = parseByokCredentialsResponse(saved.credentials);
  if (
    !catalog.ok ||
    !credentials.ok ||
    catalog.value.organizationId !== owner.organizationId ||
    credentials.value.organizationId !== owner.organizationId
  )
    return null;
  const connections = catalog.value.providers.flatMap((provider) => {
    const credential = credentials.value.credentials.find(
      (item) =>
        item.providerId === provider.id &&
        item.connectionRevision === provider.connectionRevision,
    );
    return credential?.status === 'ready' ? [{ provider, credential }] : [];
  });
  return { catalog: catalog.value, connections, expiresAt: saved.savedAt + 86400000 };
}

export function createByokCache(
  io: { read(key: string): string | null; write(key: string, value: string): boolean },
  now = Date.now,
): ByokCache {
  return {
    load(owner) {
      if (!owner.cacheScope) return null;
      try {
        const raw = io.read(byokCacheKey(owner));
        if (!raw) return null;
        const saved = parseByokCache(owner, raw, now);
        return saved && { catalog: saved.catalog, connections: saved.connections };
      } catch {
        return null;
      }
    },
    save(owner, catalog, connections) {
      if (!owner.cacheScope) return;
      try {
        io.write(
          byokCacheKey(owner),
          JSON.stringify({
            scope: owner.cacheScope,
            organizationId: owner.organizationId,
            savedAt: now(),
            catalog,
            credentials: {
              schemaVersion: 1,
              organizationId: owner.organizationId,
              credentials: connections.map((entry) => entry.credential),
            },
          }),
        );
      } catch {
      }
    },
  };
}
