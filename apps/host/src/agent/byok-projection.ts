import { byokCacheKey, parseByokCache } from '../../../desktop/src/main/model-access/byokCache.js';
import { ownerStoragePrefix } from '../../../desktop/src/main/secrets/providerSecretOwnerKey.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { ByokStatus } from '../../../desktop/src/shared/modelAccess.js';

interface SnapshotSource {
  readSnapshot(key: string): Promise<string | null>;
  observeSnapshot(key: string, changed: () => void): () => void;
}

export function createByokProjection(ownerId: string, store: SnapshotSource) {
  let identity: object = {};
  let scope: string | null = null;
  let unwatch: (() => void) | undefined;
  let status: ByokStatus = { state: 'idle', providers: [] };
  let expiresAt = Infinity;
  let loading: Promise<void> = Promise.resolve();
  let version = 0;
  return {
    get identity() { return identity; },
    setOwner(userId: string | null, realm: string | null, orgId: string | null, generation: number) {
      const cacheScope = userId && realm && orgId ? JSON.stringify([userId, realm, orgId]) : null;
      const next = cacheScope && JSON.stringify([generation, cacheScope]);
      if (next === scope) return;
      unwatch?.();
      unwatch = undefined;
      scope = next;
      identity = {};
      version++;
      status = { state: 'idle', providers: [] };
      expiresAt = Infinity;
      loading = Promise.resolve();
      if (!next || !cacheScope || !orgId) return;
      const owner = { scope: next, cacheScope, organizationId: orgId };
      const key = ownerStoragePrefix(ownerId) + byokCacheKey(owner);
      const lifetime = identity;
      const refresh = () => {
        if (lifetime !== identity) return;
        const original = ++version;
        loading = (async () => {
          let nextStatus: ByokStatus = { state: 'idle', providers: [] };
          let expiry = Infinity;
          try {
            const raw = await store.readSnapshot(key);
            if (raw !== null) {
              const saved = parseByokCache(owner, raw);
              if (!saved) throw new Error();
              expiry = saved.expiresAt;
              const ready = new Set(saved.connections.map(entry => entry.provider.id));
              nextStatus.providers = saved.catalog.providers.map(({ id }) => ({
                providerId: id, state: ready.has(id) ? 'ready' : 'unavailable',
              }));
            }
          } catch {
            nextStatus = { state: 'failed', providers: [] };
          }
          if (original === version) {
            expiresAt = expiry;
            status = nextStatus;
          }
        })();
      };
      unwatch = store.observeSnapshot(key, refresh);
      refresh();
    },
    async getStatus() {
      const start = identity;
      await loading;
      if (start !== identity) throwIpcError('OWNER_CHANGED', 'Active account changed');
      return Date.now() > expiresAt ? { state: 'failed' as const, providers: [] } : structuredClone(status);
    },
    async sync() {
      throwIpcError('PRECONDITION_FAILED', 'Enterprise provider sync requires exclusive profile write access');
    },
  };
}
