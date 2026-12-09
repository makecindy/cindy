import type { ByokCache } from './byokCache.js';
import { ServerApiError } from '../serverApiClient.js';
import { isDeepStrictEqual } from 'node:util';
import {
  BYOK_CREDENTIALS_PATH,
  BYOK_PLUGIN_ENGINES_CAPABILITY,
  BYOK_PROVIDERS_PATHS,
  parseByokCredentialsResponse,
  parseByokProvidersResponse,
  type ByokCredential,
  type ByokProvider,
  type ByokProvidersResponse,
} from '@cindy/model-providers';

export interface ByokOwner {
  scope: string;
  cacheScope?: string;
  organizationId: string;
}
type ReadyCredential = Extract<ByokCredential, { status: 'ready' }>;
export interface ByokConnection {
  provider: ByokProvider;
  credential: ReadyCredential;
}
export interface ByokSyncDependencies {
  cache?: ByokCache;
  onDirectoryAccepted?(): void;
  fetch(path: string, options: { method: 'GET'; cache: 'no-store'; headers?: Record<string, string> }): Promise<unknown>;
  replace(
    owner: ByokOwner | null,
    connections: readonly ByokConnection[],
    directory?: readonly ByokProvider[],
    liveDirectory?: boolean,
  ): void;
}
import type { ByokStatus as ByokSyncStatus } from '../../shared/modelAccess.js';

const TIMEOUT_MS = 20_000;
export const PENDING_RETRY_DELAY_MS = 30_000;
export const PENDING_RETRY_LIMIT = 3;
function deadline<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('BYOK_SYNC_TIMEOUT')), TIMEOUT_MS);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

export function createByokSync(deps: ByokSyncDependencies) {
  let owner: ByokOwner | null = null;
  let epoch = 0;
  let catalog: ByokProvidersResponse | null = null;
  let connections: ByokConnection[] = [];
  let status: ByokSyncStatus = { state: 'idle', providers: [] };
  let queue = Promise.resolve();
  let inflight: Promise<void> | null = null;
  let pendingRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingRetryAttempts = 0;
  let directoryVersion = 0;
  let directoryCapabilities: readonly string[] = [];
  let liveDirectory = false;

  function current(generation: number) {
    return generation === epoch && owner !== null;
  }
  function publish(next: ByokConnection[], directory = catalog?.providers ?? [], persist = true) {
    try {
      deps.replace(owner, next, directory, liveDirectory);
    } catch (error) {
      connections = [];
      throw error;
    }
    connections = next;
    if (persist && owner && catalog)
      deps.cache?.save(owner, { ...catalog, providers: [...directory] }, next, directoryCapabilities);
  }
  function updateStatus(state: ByokSyncStatus['state']) {
    status = {
      state,
      providers: (catalog?.providers ?? []).map((provider) => ({
        providerId: provider.id,
        state: connections.some((entry) => entry.provider.id === provider.id)
          ? 'ready'
          : 'unavailable',
      })),
    };
  }
  function enqueue(operation: () => Promise<void>) {
    const run = queue.then(operation);
    queue = run.catch(() => undefined);
    return run;
  }
  function clearPendingRetry() {
    if (pendingRetryTimer) clearTimeout(pendingRetryTimer);
    pendingRetryTimer = null;
  }
  function hasPendingProvider(): boolean {
    return status.providers.some((item) => item.state === 'pending');
  }
  function schedulePendingRetry(generation: number) {
    clearPendingRetry();
    if (
      !current(generation) ||
      !hasPendingProvider() ||
      pendingRetryAttempts >= PENDING_RETRY_LIMIT
    )
      return;
    pendingRetryTimer = setTimeout(() => {
      pendingRetryTimer = null;
      if (!current(generation)) return;
      pendingRetryAttempts++;
      void enqueue(async () => {
        if (!current(generation) || !hasPendingProvider()) return;
        try {
          const raw = await deadline(
            deps.fetch(BYOK_CREDENTIALS_PATH, { method: 'GET', cache: 'no-store' }),
          );
          if (!current(generation)) return;
          applyCredentials(raw);
          if (hasPendingProvider()) schedulePendingRetry(generation);
        } catch {
          if (current(generation) && hasPendingProvider()) schedulePendingRetry(generation);
        }
      }).catch(() => undefined);
    }, PENDING_RETRY_DELAY_MS);
    pendingRetryTimer.unref?.();
  }
  async function refresh(generation: number) {
    if (!current(generation)) return;
    status = { ...status, state: 'syncing' };
    try {
      const options = { method: 'GET', cache: 'no-store' } as const;
      let version = directoryVersion;
      let raw: unknown;
      for (;;) {
        try {
          raw = await deadline(deps.fetch(BYOK_PROVIDERS_PATHS[version]!, version === 0
            ? { ...options, headers: { "X-Cindy-Model-Capabilities": BYOK_PLUGIN_ENGINES_CAPABILITY } } : options));
          break;
        } catch (error) {
          if (
            current(generation) &&
            version + 1 < BYOK_PROVIDERS_PATHS.length &&
            error instanceof ServerApiError &&
            error.statusCode === 400
          ) {
            version++;
            continue;
          }
          throw error;
        }
      }
      if (!current(generation)) return;
      const capabilities = version === 0 ? [BYOK_PLUGIN_ENGINES_CAPABILITY] : [];
      const parsed = parseByokProvidersResponse(raw, capabilities);
      if (!parsed.ok || parsed.value.organizationId !== owner!.organizationId)
        throw new Error('BYOK_INVALID_DIRECTORY');
      directoryVersion = version;
      if (
        catalog?.revision === parsed.value.revision &&
        isDeepStrictEqual(directoryCapabilities, capabilities) &&
        !isDeepStrictEqual(
          catalog.providers.map((provider) => ({ ...provider, icon: undefined })),
          parsed.value.providers.map((provider) => ({ ...provider, icon: undefined })),
        )
      ) {
        throw new Error('BYOK_DIRECTORY_REVISION_CONFLICT');
      }
      const nextCatalog = parsed.value;
      const retained = nextCatalog.providers.flatMap((provider) => {
        const existing = connections.find(
          (entry) =>
            entry.provider.id === provider.id &&
            entry.provider.connectionRevision === provider.connectionRevision,
        );
        return existing ? [{ provider, credential: existing.credential }] : [];
      });
      directoryCapabilities = capabilities;
      liveDirectory = parsed.value.schemaVersion === 3 && capabilities.includes(BYOK_PLUGIN_ENGINES_CAPABILITY);
      publish(retained, nextCatalog.providers, false);
      catalog = nextCatalog;
      deps.onDirectoryAccepted?.();
      if (owner) deps.cache?.save(owner, catalog, connections, directoryCapabilities);
      if (catalog.providers.length === 0) {
        updateStatus('ready');
        return;
      }
      const rawCredentials = await deadline(
        deps.fetch(BYOK_CREDENTIALS_PATH, { method: 'GET', cache: 'no-store' }),
      );
      if (!current(generation)) return;
      applyCredentials(rawCredentials);
      schedulePendingRetry(generation);
    } catch {
      if (current(generation)) updateStatus('failed');
    }
  }
  function applyCredentials(raw: unknown) {
    const parsed = parseByokCredentialsResponse(raw);
    if (!parsed.ok || parsed.value.organizationId !== owner!.organizationId)
      throw new Error('BYOK_INVALID_CREDENTIALS');
    const next: ByokConnection[] = [];
    for (const provider of catalog!.providers) {
      const credential = parsed.value.credentials.find((entry) => entry.providerId === provider.id);
      if (credential?.connectionRevision !== provider.connectionRevision) continue;
      if (credential.status === 'ready') next.push({ provider, credential });
    }
    publish(next);
    updateStatus('ready');
    status.providers = status.providers.map((item) => {
      const credential = parsed.value.credentials.find(
        (entry) => entry.providerId === item.providerId,
      );
      return item.state !== 'ready' && credential?.status === 'pending'
        ? { ...item, state: 'pending' }
        : item;
    });
  }

  return {
    setOwner(next: ByokOwner | null) {
      if (owner?.scope === next?.scope && owner?.organizationId === next?.organizationId) return;
      epoch++;
      deps.replace(owner, []);
      owner = next;
      catalog = null;
      connections = [];
      status = { state: 'idle', providers: [] };
      queue = Promise.resolve();
      inflight = null;
      clearPendingRetry();
      pendingRetryAttempts = 0;
      directoryVersion = 0;
      directoryCapabilities = [];
      liveDirectory = false;
      if (next) {
        const cached = deps.cache?.load(next);
        if (cached) {
          catalog = cached.catalog;
          directoryCapabilities = cached.capabilities ?? [];
          try {
            publish(cached.connections, cached.catalog.providers, false);
            updateStatus('idle');
          } catch {
            catalog = null;
            connections = [];
            updateStatus('failed');
          }
        }
      }
    },
    sync(): Promise<void> {
      if (!owner) return Promise.resolve();
      if (inflight) return inflight;
      const generation = epoch;
      clearPendingRetry();
      pendingRetryAttempts = 0;
      const run = enqueue(() => refresh(generation));
      inflight = run;
      void run
        .finally(() => {
          if (inflight === run) inflight = null;
        })
        .catch(() => undefined);
      return run;
    },
    getStatus(): ByokSyncStatus {
      return structuredClone(status);
    },
  };
}
