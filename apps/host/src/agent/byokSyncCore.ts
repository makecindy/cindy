import {
  BYOK_MEDIA_PASSTHROUGH_CAPABILITY,
  BYOK_PLUGIN_ENGINES_CAPABILITY,
  BYOK_UPSTREAM_GUIDE_COPY_CAPABILITY,
  type ByokProvider,
  type ProviderView,
} from '@cindy/model-providers';
import type { ByokCache } from '../../../desktop/src/main/model-access/byokCache.js';
import {
  createByokSync,
  type ByokConnection,
  type ByokOperationFence,
  type ByokOwner,
  type ByokSyncDependencies,
} from '../../../desktop/src/main/model-access/byokSync.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import type { ByokStatus } from '../../../desktop/src/shared/modelAccess.js';
import { createByokProjection, type HostByokMediaDirectory } from './byok-projection.js';
import { holdError, type ProfileHold } from './profile-hold.js';

export type HostByokProfileMode = 'shared' | 'exclusive';

export const HOST_BYOK_DIRECTORY_CAPABILITIES = [
  BYOK_PLUGIN_ENGINES_CAPABILITY,
  BYOK_UPSTREAM_GUIDE_COPY_CAPABILITY,
  BYOK_MEDIA_PASSTHROUGH_CAPABILITY,
] as const;

export interface HostByokSnapshotSource {
  readSnapshot(key: string): Promise<string | null>;
  observeSnapshot(key: string, changed: () => void): () => void;
}

export interface HostByokSyncExecutor {
  fetch: ByokSyncDependencies['fetch'];
  replace?: ByokSyncDependencies['replace'];
  cache?: ByokCache;
  onDirectoryAccepted?: ByokSyncDependencies['onDirectoryAccepted'];
}

export interface HostByokCoordinatorOptions {
  ownerId: string;
  store: HostByokSnapshotSource;
  profileMode: HostByokProfileMode;
  executor?: HostByokSyncExecutor | null;
  isProfileHeld?: () => boolean;
  profileHoldReason?: () => ProfileHold | null;
  profileHoldGeneration?: () => number;
  onStatusChange?: (status: ByokStatus) => void;
  onReadyCredentialsChanged?: () => void;
  now?: () => number;
}

function projectDisplayViews(
  directory: readonly ByokProvider[],
  connections: readonly ByokConnection[],
): ProviderView[] {
  const ready = new Set(connections.map((entry) => entry.provider.id));
  return directory.map(({ id, name, mediaModels }) => ({
    id,
    name,
    ...(mediaModels?.length ? { byokMediaModels: mediaModels } : {}),
    connected: ready.has(id),
    source: 'organization',
    auth: { method: 'managed' },
    access: { kind: 'managed' },
    agents: [],
    routing: {},
    models: {},
  }));
}

export function createHostByokCoordinator(options: HostByokCoordinatorOptions) {
  const now = options.now ?? Date.now;
  const heldReason = (): ProfileHold | null => {
    const explicit = options.profileHoldReason?.() ?? null;
    if (explicit !== null) return explicit;
    return options.isProfileHeld?.() ? 'Profile is currently held for desktop' : null;
  };
  const isHeld = () => heldReason() !== null;
  const holdGeneration = () => options.profileHoldGeneration?.() ?? 0;

  if (options.profileMode !== 'exclusive' || !options.executor) {
    const projection = createByokProjection(options.ownerId, options.store, now);
    let closed = false;
    return {
      get identity() {
        return projection.identity;
      },
      setOwner(userId: string | null, realm: string | null, orgId: string | null, generation: number) {
        if (closed) return;
        projection.setOwner(userId, realm, orgId, generation);
      },
      hasReadyCredentials: () => false,
      getStatus() {
        return projection.getStatus();
      },
      getDisplayProviders(onUnavailable?: () => void) {
        return projection.getDisplayProviders(onUnavailable);
      },
      readMedia(): HostByokMediaDirectory | null {
        return closed ? null : projection.peekMedia();
      },
      awaitMedia(): Promise<HostByokMediaDirectory | null> {
        return closed ? Promise.resolve(null) : projection.readMedia();
      },
      refreshMedia(): Promise<void> {
        return closed ? Promise.resolve() : projection.refreshMedia();
      },
      async sync(_signal?: AbortSignal, _minimumIntervalMs = 0): Promise<boolean> {
        if (closed) throwIpcError('OWNER_CHANGED', 'Active account unavailable');
        const hold = heldReason();
        if (hold !== null) throw holdError(hold);
        if (options.profileMode === 'exclusive') {
          throwIpcError('PRECONDITION_FAILED', 'Enterprise provider sync executor is unavailable');
        }
        await projection.sync();
        return false;
      },
      cancel() {},
      notifyWriteAuthorityLost() {},
      close() {
        closed = true;
        projection.setOwner(null, null, null, 0);
      },
    };
  }

  const executor = options.executor;
  let identity: object = {};
  let scope: string | null = null;
  let closed = false;
  let providers: ProviderView[] = [];
  let media: HostByokMediaDirectory | null = null;
  let activeFence: ByokOperationFence | null = null;

  const captureFence = (): ByokOperationFence => {
    const startIdentity = identity;
    const startGeneration = holdGeneration();
    const fence: ByokOperationFence = {
      isCurrent: () => !closed && identity === startIdentity && !isHeld() && holdGeneration() === startGeneration,
      refusal: () => {
        if (closed || identity !== startIdentity) {
          return createIpcError('OWNER_CHANGED', 'Active account changed');
        }
        return holdError(heldReason() ?? 'Profile write authority changed');
      },
    };
    activeFence = fence;
    return fence;
  };

  const syncEngine = createByokSync({
    capabilities: HOST_BYOK_DIRECTORY_CAPABILITIES,
    cache: executor.cache,
    onDirectoryAccepted: () => {
      if (closed || isHeld() || activeFence?.isCurrent() === false) return;
      executor.onDirectoryAccepted?.();
    },
    onStatusChange: (nextStatus) => {
      if (closed) return;
      options.onStatusChange?.(nextStatus);
    },
    onReadyCredentialsChanged: () => { if (!closed) options.onReadyCredentialsChanged?.(); },
    captureOperationFence: captureFence,
    fetch: executor.fetch,
    replace: (owner, connections, directory = connections.map((entry) => entry.provider), live, authoritative, paused) => {
      executor.replace?.(owner, connections, directory, live, authoritative, paused);
      providers = !closed && owner ? projectDisplayViews(directory, connections) : [];
      const mediaConnections = connections.filter((entry) => entry.provider.mediaModels?.length);
      media = !closed && owner && mediaConnections.length
        ? { organizationId: owner.organizationId, connections: mediaConnections }
        : null;
    },
  });

  return {
    get identity() {
      return identity;
    },
    setOwner(userId: string | null, realm: string | null, orgId: string | null, generation: number) {
      if (closed) return;
      const cacheScope = userId && realm && orgId ? JSON.stringify([userId, realm, orgId]) : null;
      const next = cacheScope && JSON.stringify([generation, cacheScope]);
      if (next === scope) return;
      scope = next;
      identity = {};
      activeFence = null;
      providers = [];
      media = null;
      const owner: ByokOwner | null =
        next && cacheScope && orgId
          ? { scope: next, cacheScope, organizationId: orgId }
          : null;
      syncEngine.setOwner(owner);
    },
    hasReadyCredentials: () => !closed && syncEngine.hasReadyCredentials(),
    async getStatus(): Promise<ByokStatus> {
      return syncEngine.getStatus();
    },
    async getDisplayProviders(_onUnavailable?: () => void): Promise<ProviderView[]> {
      return structuredClone(providers);
    },
    readMedia(): HostByokMediaDirectory | null {
      return closed ? null : media;
    },
    awaitMedia(): Promise<HostByokMediaDirectory | null> {
      return Promise.resolve(closed ? null : media);
    },
    async refreshMedia(): Promise<void> {
      if (closed || isHeld()) return;
      await syncEngine.sync(0).catch(() => false);
    },
    async sync(signal?: AbortSignal, minimumIntervalMs = 0): Promise<boolean> {
      if (closed) throwIpcError('OWNER_CHANGED', 'Active account unavailable');
      const hold = heldReason();
      if (hold !== null) throw holdError(hold);
      const confirmed = await syncEngine.sync(minimumIntervalMs, signal);
      if (closed) throwIpcError('OWNER_CHANGED', 'Active account unavailable');
      return confirmed;
    },
    cancel() {
      syncEngine.cancel(true);
    },
    notifyWriteAuthorityLost() {
      syncEngine.cancel(false);
    },
    close() {
      closed = true;
      identity = {};
      scope = null;
      activeFence = null;
      providers = [];
      media = null;
      syncEngine.cancel(false);
      syncEngine.setOwner(null);
    },
  };
}
