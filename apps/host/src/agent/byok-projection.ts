import type { ProviderView } from '@cindy/model-providers';
import { byokCacheKey, parseByokCache } from '../../../desktop/src/main/model-access/byokCache.js';
import type { ByokConnection } from '../../../desktop/src/main/model-access/byokSync.js';
import { ownerStoragePrefix } from '../../../desktop/src/main/secrets/providerSecretOwnerKey.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { ByokStatus } from '../../../desktop/src/shared/modelAccess.js';

interface SnapshotSource {
  readSnapshot(key: string): Promise<string | null>;
  observeSnapshot(key: string, changed: () => void): () => void;
}

export interface HostByokMediaDirectory {
  organizationId: string;
  connections: readonly ByokConnection[];
}

export function createByokProjection(ownerId: string, store: SnapshotSource, now = Date.now) {
  let identity: object = {};
  let scope: string | null = null;
  let unwatch: (() => void) | undefined;
  let status: ByokStatus = { state: 'idle', providers: [] };
  let providers: ProviderView[] = [];
  let media: HostByokMediaDirectory | null = null;
  let reread: (() => void) | undefined;
  let retryAt = Infinity;
  let delay = 5000;
  let expiresAt = Infinity;
  let loading: PromiseWithResolvers<void> | undefined;
  async function readCurrent<Result>(project: (fresh: boolean) => Result): Promise<Result> {
    const start = identity;
    if (now() >= retryAt) reread?.();
    while (start === identity && loading) await loading.promise;
    if (start !== identity) throwIpcError('OWNER_CHANGED', 'Active account changed');
    return project(now() <= expiresAt);
  }
  return {
    get identity() { return identity; },
    setOwner(userId: string | null, realm: string | null, orgId: string | null, generation: number) {
      const cacheScope = userId && realm && orgId ? JSON.stringify([userId, realm, orgId]) : null;
      const next = cacheScope && JSON.stringify([generation, cacheScope]);
      if (next === scope) return;
      unwatch?.();
      unwatch = undefined;
      reread = undefined;
      providers = [];
      media = null;
      retryAt = Infinity;
      delay = 5000;
      scope = next;
      identity = {};
      status = { state: 'idle', providers: [] };
      expiresAt = Infinity;
      loading?.resolve();
      loading = undefined;
      if (!next || !cacheScope || !orgId) return;
      const owner = { scope: next, cacheScope, organizationId: orgId };
      const key = ownerStoragePrefix(ownerId) + byokCacheKey(owner);
      const lifetime = identity;
      const refresh = () => {
        if (lifetime !== identity) return;
        retryAt = Infinity;
        loading?.resolve();
        const pending = Promise.withResolvers<void>();
        loading = pending;
        void (async () => {
          let nextStatus: ByokStatus = { state: 'idle', providers: [] };
          let expiry = Infinity;
          let nextProviders: ProviderView[] = [];
          let nextMedia: HostByokMediaDirectory | null = null;
          let snapshotRead = false;
          try {
            const raw = await store.readSnapshot(key);
            snapshotRead = true;
            if (raw !== null) {
              const saved = parseByokCache(owner, raw, now);
              if (!saved) throw new Error();
              expiry = saved.expiresAt;
              const ready = new Set(saved.connections.map(entry => entry.provider.id));
              nextProviders = saved.catalog.providers.map(({ id, name, mediaModels }) => ({
                id, name, ...(mediaModels?.length ? { byokMediaModels: mediaModels } : {}),
                connected: false, source: 'organization', auth: { method: 'managed' },
                access: { kind: 'managed' }, agents: [], routing: {}, models: {},
              }));
              nextStatus.providers = saved.catalog.providers.map(({ id }) => ({
                providerId: id, state: ready.has(id) ? 'ready' : 'unavailable',
              }));
              const mediaConnections = saved.connections.filter(entry => entry.provider.mediaModels?.length);
              if (mediaConnections.length) nextMedia = { organizationId: saved.catalog.organizationId, connections: mediaConnections };
            }
          } catch {
            nextStatus = { state: 'failed', providers: [] };
          }
          if (loading === pending) {
            if (!snapshotRead) {
              retryAt = now() + delay;
              delay = Math.min(delay * 2, 60000);
            } else delay = 5000;
            providers = nextProviders;
            media = nextMedia;
            expiresAt = expiry;
            status = nextStatus;
            loading = undefined;
            pending.resolve();
          }
        })();
      };
      reread = refresh;
      unwatch = store.observeSnapshot(key, refresh);
      refresh();
    },
    getStatus() {
      return readCurrent(fresh => fresh ? structuredClone(status) : { state: 'failed' as const, providers: [] });
    },
    getDisplayProviders(onUnavailable?: () => void) {
      return readCurrent(fresh => {
        if (Number.isFinite(retryAt)) onUnavailable?.();
        return fresh ? structuredClone(providers) : [];
      });
    },
    readMedia() {
      return readCurrent(fresh => fresh ? media : null);
    },
    peekMedia(): HostByokMediaDirectory | null {
      if (now() >= retryAt) reread?.();
      return scope && now() <= expiresAt ? media : null;
    },
    async refreshMedia(): Promise<void> {
      const start = identity;
      reread?.();
      while (start === identity && loading) await loading.promise;
    },
    async sync() {
      throwIpcError('PRECONDITION_FAILED', 'Enterprise provider sync requires exclusive profile write access');
    },
  };
}
