import type { ByokCache } from './byokCache.js';
import { ServerApiError } from '../serverApiClient.js';
import { isDeepStrictEqual } from 'node:util';
import {
  BYOK_CREDENTIALS_PATH,
  BYOK_PLUGIN_ENGINES_CAPABILITY,
  BYOK_UPSTREAM_GUIDE_COPY_CAPABILITY,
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
  provider: ByokDirectoryProvider;
  credential: ReadyCredential;
}
export type ByokDirectoryProvider = Omit<ByokProvider, 'models'> & {
  models: (ByokProvider['models'][number] & { retainedBuiltInRoute?: true })[];
};
export interface ByokOperationFence {
  isCurrent(): boolean;
  refusal(): Error;
}
export interface ByokSyncDependencies {
  capabilities?: readonly string[];
  cache?: ByokCache;
  onDirectoryAccepted?(): void;
  onStatusChange?(status: ByokSyncStatus): void;
  onReadyCredentialsChanged?(): void;
  captureOperationFence?(): ByokOperationFence;
  fetch(
    path: string,
    options: { method: 'GET'; cache: 'no-store'; headers?: Record<string, string>; signal?: AbortSignal },
  ): Promise<unknown>;
  replace(
    owner: ByokOwner | null,
    connections: readonly ByokConnection[],
    directory?: readonly ByokDirectoryProvider[],
    liveDirectory?: boolean,
    authoritativeDirectory?: boolean,
    pausedPluginProviderIds?: ReadonlySet<string>,
  ): void;
}
import type { ByokStatus as ByokSyncStatus } from '../../shared/modelAccess.js';

const DIRECTORY_V3_CAPABILITIES = [BYOK_PLUGIN_ENGINES_CAPABILITY, BYOK_UPSTREAM_GUIDE_COPY_CAPABILITY] as const;
const TIMEOUT_MS = 20_000;
export const PENDING_RETRY_DELAY_MS = 30_000;
export const PENDING_RETRY_LIMIT = 3;
function abortReason(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error(typeof signal.reason === 'string' && signal.reason ? signal.reason : 'BYOK_SYNC_ABORTED');
  error.name = 'AbortError';
  return error;
}
function deadline<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  let onAbort: (() => void) | undefined;
  void promise.catch(() => undefined);
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      if (signal?.aborted) {
        reject(abortReason(signal));
        return;
      }
      if (signal) {
        onAbort = () => reject(abortReason(signal));
        signal.addEventListener('abort', onAbort, { once: true });
      }
      timer = setTimeout(() => reject(new Error('BYOK_SYNC_TIMEOUT')), TIMEOUT_MS);
      timer.unref?.();
    }),
  ]).finally(() => {
    clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  });
}

function preserveBindingProjection(
  previous: readonly ByokProvider[],
  lastDirectory: readonly ByokProvider[],
  next: readonly ByokProvider[],
  incompatibleModels: Map<string, Set<string>>,
): ByokDirectoryProvider[] {
  const out = next.map<ByokDirectoryProvider>(({ pluginEngine: _binding, invalidPluginEngine: _invalid, ...ordinary }) => ({
    ...ordinary,
    models: ordinary.models.filter(model => model.agents?.length || model.mode === 'image_generation')
      .map(({ pluginEngine: _route, invalidPluginEngineModel: _invalidModel, ...model }) => model),
  }));
  for (const prior of previous) {
    if (!prior.pluginEngine && !prior.invalidPluginEngine) continue;
    const target = out.find(provider => provider.id === prior.id);
    const bindingModels = prior.models.filter(model => model.pluginEngine || model.invalidPluginEngineModel);
    const models = target?.models ?? [];
    const reported = next.find(provider => provider.id === prior.id);
    let incompatible = incompatibleModels.get(prior.id);
    for (const model of bindingModels) {
      const current = models.find(m => m.id === model.id);
      const { pluginEngine, newSessionDefault: _default, ...metadata } = model;
      const nativeApi = (current ?? reported?.models.find(m => m.id === model.id))?.nativeApi;
      if (pluginEngine && nativeApi !== undefined && nativeApi !== pluginEngine.wireProtocol) {
        if (!incompatible) incompatibleModels.set(prior.id, (incompatible = new Set()));
        incompatible.add(model.id);
      }
      const route = pluginEngine && !incompatible?.has(model.id)
        ? { pluginEngine }
        : { invalidPluginEngineModel: true as const };
      if (current) Object.assign(current, route);
      else models.push({ ...metadata, ...route, agents: [], perAgent: {},
        ...(model.agents?.length ? { retainedBuiltInRoute: true } : {}) });
    }
    const projection = { ...(prior.pluginEngine ? { pluginEngine: prior.pluginEngine } : {}),
      ...(prior.invalidPluginEngine ? { invalidPluginEngine: prior.invalidPluginEngine } : {}), models };
    if (target) Object.assign(target, projection);
    else {
      const { upstreamGuide: _guide, upstreamAccess: _access, ...previousProvider } = prior;
      const connectionRevision = lastDirectory.find(provider => provider.id === prior.id)?.connectionRevision
        ?? prior.connectionRevision;
      out.push({ ...previousProvider, ...projection, connectionRevision, imageBinding: undefined, mediaModels: undefined });
    }
  }
  return out.filter(provider => provider.models.length || provider.mediaModels?.length || provider.invalidPluginEngine || provider.pluginEngine);
}

export function createByokSync(deps: ByokSyncDependencies) {
  interface InflightRun {
    promise: Promise<boolean>;
    generation: number;
    runId: number;
    fence: ByokOperationFence | undefined;
    controller: AbortController;
    recovery: { status: ByokSyncStatus };
    lastSyncBefore: number | undefined;
    unguardedWaiters: number;
    callerSignals: Set<AbortSignal>;
  }
  let owner: ByokOwner | null = null;
  let epoch = 0;
  let flightEpoch = 0;
  let catalog: ByokProvidersResponse | null = null;
  let connections: ByokConnection[] = [];
  let verifiedCredentials = new Set<ReadyCredential>();
  let status: ByokSyncStatus = { state: 'idle', providers: [] };
  let queue = Promise.resolve();
  let inflight: InflightRun | null = null;
  let lastSyncStartedAt: number | undefined;
  let pendingRetryTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingRetryController: AbortController | null = null;
  let pendingRetryAttempts = 0;
  let directoryVersion = 0;
  let directoryCapabilities: readonly string[] = [];
  let liveDirectory = false;
  let authoritativeDirectory = false;
  let lastResponseCatalog: ByokProvidersResponse | null = null;
  let retainedBindings: readonly ByokProvider[] = [];
  const pausedPluginProviderIds = new Set<string>();
  const incompatibleModels = new Map<string, Set<string>>();

  function current(generation: number) {
    return generation === epoch && owner !== null;
  }
  function fenceCurrent(fence?: ByokOperationFence) {
    return fence ? fence.isCurrent() : true;
  }
  function activeFlight(generation: number, runId: number, fence?: ByokOperationFence, signal?: AbortSignal) {
    return current(generation) && runId === flightEpoch && fenceCurrent(fence) && !signal?.aborted;
  }
  function setStatus(next: ByokSyncStatus, notify = true) {
    const changed = !isDeepStrictEqual(status, next);
    status = next;
    if (notify && changed) deps.onStatusChange?.(structuredClone(status));
  }
  function buildStatus(state: ByokSyncStatus['state'], pendingIds?: ReadonlySet<string>): ByokSyncStatus {
    return {
      state,
      providers: (catalog?.providers ?? []).map((provider) => {
        const ready = connections.some((entry) => entry.provider.id === provider.id);
        return {
          providerId: provider.id,
          state: ready ? 'ready' : pendingIds?.has(provider.id) ? 'pending' : 'unavailable',
        };
      }),
    };
  }
  function setVerifiedCredentials(next: Set<ReadyCredential>): void {
    const changed = (verifiedCredentials.size === 0) !== (next.size === 0);
    verifiedCredentials = next;
    if (changed) deps.onReadyCredentialsChanged?.();
  }
  function publish(
    next: ByokConnection[],
    directory = catalog?.providers ?? [],
    persist = true,
    guard?: () => boolean,
    newlyVerified?: ReadonlySet<ReadyCredential>,
  ): boolean {
    if (guard && !guard()) return false;
    try {
      deps.replace(owner, next, directory, liveDirectory, authoritativeDirectory, new Set(pausedPluginProviderIds));
    } catch (error) {
      connections = [];
      setVerifiedCredentials(new Set());
      throw error;
    }
    connections = next;
    setVerifiedCredentials(new Set(next.flatMap(({ credential }) =>
      verifiedCredentials.has(credential) || newlyVerified?.has(credential) ? [credential] : [])));
    if (persist && owner && catalog && (authoritativeDirectory || retainedBindings.length === 0)) {
      if (guard && !guard()) return false;
      deps.cache?.save(owner, { ...catalog, providers: [...directory] }, next, directoryCapabilities);
    }
    return true;
  }
  function updateStatus(state: ByokSyncStatus['state'], notify = true, pendingIds?: ReadonlySet<string>) {
    setStatus(buildStatus(state, pendingIds), notify);
  }
  function enqueue<T>(operation: () => Promise<T>) {
    const run = queue.then(operation);
    queue = run.then(() => {}, () => {});
    return run;
  }
  function clearPendingRetry() {
    if (pendingRetryTimer) clearTimeout(pendingRetryTimer);
    pendingRetryTimer = null;
    if (pendingRetryController) {
      const controller = pendingRetryController;
      pendingRetryController = null;
      if (!controller.signal.aborted) controller.abort();
    }
  }
  function abortActiveFlight(notifyRestore: boolean) {
    flightEpoch++;
    clearPendingRetry();
    const run = inflight;
    if (run) {
      inflight = null;
      if (run.generation === epoch) {
        lastSyncStartedAt = run.lastSyncBefore;
        if (status.state === 'syncing') {
          setStatus(run.recovery.status, notifyRestore && fenceCurrent(run.fence));
        }
      }
      if (!run.controller.signal.aborted) run.controller.abort();
    }
  }
  function hasPendingProvider(): boolean {
    return status.providers.some((item) => item.state === 'pending');
  }
  function schedulePendingRetry(generation: number, runId: number, fence?: ByokOperationFence) {
    clearPendingRetry();
    if (
      !current(generation) ||
      runId !== flightEpoch ||
      !fenceCurrent(fence) ||
      !hasPendingProvider() ||
      pendingRetryAttempts >= PENDING_RETRY_LIMIT
    )
      return;
    pendingRetryTimer = setTimeout(() => {
      pendingRetryTimer = null;
      if (!current(generation) || runId !== flightEpoch || !fenceCurrent(fence)) return;
      pendingRetryAttempts++;
      void enqueue(async () => {
        if (!current(generation) || runId !== flightEpoch || !fenceCurrent(fence) || !hasPendingProvider()) return;
        const retryController = new AbortController();
        pendingRetryController = retryController;
        const retryAdmitted = () => activeFlight(generation, runId, fence, retryController.signal);
        try {
          const raw = await deadline(
            deps.fetch(BYOK_CREDENTIALS_PATH, { method: 'GET', cache: 'no-store', signal: retryController.signal }),
            retryController.signal,
          );
          if (!retryAdmitted()) return;
          applyCredentials(raw, retryAdmitted);
          if (retryAdmitted() && hasPendingProvider()) schedulePendingRetry(generation, runId, fence);
        } catch {
          if (retryAdmitted() && hasPendingProvider()) schedulePendingRetry(generation, runId, fence);
        } finally {
          if (pendingRetryController === retryController) pendingRetryController = null;
        }
      }).catch(() => undefined);
    }, PENDING_RETRY_DELAY_MS);
    pendingRetryTimer.unref?.();
  }
  async function refresh(
    generation: number,
    runId: number,
    fence: ByokOperationFence | undefined,
    controller: AbortController,
    recovery: InflightRun['recovery'],
    lastSyncBefore: number | undefined,
  ) {
    const failIfFenceLost = () => {
      if (current(generation) && fence && !fence.isCurrent()) {
        if (runId === flightEpoch) {
          if (status.state === 'syncing') setStatus(recovery.status, false);
          lastSyncStartedAt = lastSyncBefore;
        }
        if (!controller.signal.aborted) controller.abort(fence.refusal());
        throw fence.refusal();
      }
    };
    const stillActive = () => activeFlight(generation, runId, fence, controller.signal);
    failIfFenceLost();
    if (!stillActive()) return false;
    setStatus({ ...status, state: 'syncing' });
    let confirmed = false;
    try {
      const requestedCapabilities = deps.capabilities ?? DIRECTORY_V3_CAPABILITIES;
      const options = { method: 'GET', cache: 'no-store', signal: controller.signal } as const;
      let version = directoryVersion;
      let raw: unknown;
      for (;;) {
        failIfFenceLost();
        if (!stillActive()) return false;
        try {
          raw = await deadline(deps.fetch(BYOK_PROVIDERS_PATHS[version]!, version === 0
            ? { ...options, headers: { "X-Cindy-Model-Capabilities": requestedCapabilities.join(",") } } : options),
            controller.signal);
          break;
        } catch (error) {
          failIfFenceLost();
          if (
            stillActive() &&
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
      failIfFenceLost();
      if (!stillActive()) return false;
      const capabilities = version === 0 ? requestedCapabilities : [];
      const parsed = parseByokProvidersResponse(raw, capabilities);
      if (!parsed.ok || parsed.value.organizationId !== owner!.organizationId)
        throw new Error('BYOK_INVALID_DIRECTORY');
      if (
        lastResponseCatalog?.revision === parsed.value.revision &&
        isDeepStrictEqual(directoryCapabilities, capabilities) &&
        isDeepStrictEqual(lastResponseCatalog.capabilities, parsed.value.capabilities) &&
        !isDeepStrictEqual(
          lastResponseCatalog.providers.map((provider) => ({ ...provider, icon: undefined })),
          parsed.value.providers.map((provider) => ({ ...provider, icon: undefined })),
        )
      ) {
        throw new Error('BYOK_DIRECTORY_REVISION_CONFLICT');
      }
      failIfFenceLost();
      if (!stillActive()) return false;
      directoryVersion = version;
      const accepted = parsed.value.schemaVersion === 3 && parsed.value.capabilities?.includes(BYOK_PLUGIN_ENGINES_CAPABILITY) === true;
      authoritativeDirectory = accepted;
      if (accepted) {
        incompatibleModels.clear();
        pausedPluginProviderIds.clear();
        liveDirectory = true;
        retainedBindings = parsed.value.providers.filter(provider => provider.pluginEngine || provider.invalidPluginEngine);
      }
      for (const provider of parsed.value.providers) {
        if (provider.upstreamAccess?.state === 'requires_application') pausedPluginProviderIds.add(provider.id);
      }
      lastResponseCatalog = parsed.value;
      const nextCatalog = accepted ? parsed.value : {
        ...parsed.value,
        providers: preserveBindingProjection(retainedBindings, catalog?.providers ?? [], parsed.value.providers, incompatibleModels),
      };
      const retained = nextCatalog.providers.flatMap((provider) => {
        const existing = connections.find(
          (entry) =>
            entry.provider.id === provider.id &&
            entry.provider.connectionRevision === provider.connectionRevision,
        );
        return existing ? [{ provider, credential: existing.credential }] : [];
      });
      directoryCapabilities = capabilities;
      if (!publish(retained, nextCatalog.providers, false, () => { failIfFenceLost(); return stillActive(); })) {
        failIfFenceLost();
        return false;
      }
      catalog = nextCatalog;
      recovery.status = buildStatus('idle');
      confirmed = accepted;
      failIfFenceLost();
      if (!stillActive()) return false;
      setStatus({ ...recovery.status, state: 'syncing' }, false);
      if (authoritativeDirectory) deps.onDirectoryAccepted?.();
      failIfFenceLost();
      if (!stillActive()) return false;
      if (owner && (authoritativeDirectory || retainedBindings.length === 0)) {
        deps.cache?.save(owner, catalog, connections, directoryCapabilities);
      } else if (owner) {
        deps.cache?.clearGuideCopy(owner);
      }
      if (catalog.providers.length === 0) {
        failIfFenceLost();
        if (!stillActive()) return false;
        updateStatus('ready');
        return confirmed;
      }
      failIfFenceLost();
      if (!stillActive()) return false;
      const rawCredentials = await deadline(
        deps.fetch(BYOK_CREDENTIALS_PATH, { method: 'GET', cache: 'no-store', signal: controller.signal }),
        controller.signal,
      );
      failIfFenceLost();
      if (!stillActive()) return false;
      applyCredentials(rawCredentials, () => { failIfFenceLost(); return stillActive(); });
      failIfFenceLost();
      if (!stillActive()) return false;
      schedulePendingRetry(generation, runId, fence);
    } catch {
      failIfFenceLost();
      if (!stillActive()) return false;
      updateStatus('failed');
    }
    failIfFenceLost();
    return confirmed && stillActive();
  }
  function applyCredentials(raw: unknown, guard?: () => boolean) {
    if (guard && !guard()) return;
    const parsed = parseByokCredentialsResponse(raw);
    if (!parsed.ok || parsed.value.organizationId !== owner!.organizationId)
      throw new Error('BYOK_INVALID_CREDENTIALS');
    const next: ByokConnection[] = [];
    const newlyVerified = new Set<ReadyCredential>();
    for (const provider of catalog!.providers) {
      const credential = parsed.value.credentials.find((entry) => entry.providerId === provider.id);
      if (!credential && !authoritativeDirectory && liveDirectory && retainedBindings.some(p => p.id === provider.id)) {
        const existing = connections.find(entry => entry.provider.id === provider.id && entry.credential.connectionRevision === provider.connectionRevision);
        if (existing) next.push({ provider, credential: existing.credential });
      }
      if (credential?.connectionRevision !== provider.connectionRevision) continue;
      if (credential.status === 'ready') {
        next.push({ provider, credential });
        newlyVerified.add(credential);
      }
    }
    if (!publish(next, catalog?.providers ?? [], true, guard, newlyVerified)) return;
    if (guard && !guard()) return;
    const pendingIds = new Set(
      parsed.value.credentials.filter((entry) => entry.status === 'pending').map((entry) => entry.providerId),
    );
    updateStatus('ready', true, pendingIds);
  }
  function attachCaller(run: InflightRun, signal?: AbortSignal): Promise<boolean> {
    if (!signal) {
      run.unguardedWaiters++;
      return run.promise;
    }
    if (signal.aborted) return Promise.reject(abortReason(signal));
    run.callerSignals.add(signal);
    return new Promise<boolean>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        run.callerSignals.delete(signal);
        if (inflight === run && run.unguardedWaiters === 0 && run.callerSignals.size === 0) {
          abortActiveFlight(true);
        }
        reject(abortReason(signal));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      run.promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          run.callerSignals.delete(signal);
          resolve(value);
        },
        (error) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          run.callerSignals.delete(signal);
          reject(error);
        },
      );
    });
  }

  return {
    setOwner(next: ByokOwner | null) {
      if (owner?.scope === next?.scope && owner?.organizationId === next?.organizationId) return;
      const priorStatus = structuredClone(status);
      epoch++;
      flightEpoch++;
      const priorRun = inflight;
      inflight = null;
      if (priorRun && !priorRun.controller.signal.aborted) priorRun.controller.abort();
      clearPendingRetry();
      setVerifiedCredentials(new Set());
      deps.replace(owner, []);
      owner = next;
      catalog = null;
      connections = [];
      status = { state: 'idle', providers: [] };
      queue = Promise.resolve();
      lastSyncStartedAt = undefined;
      pendingRetryAttempts = 0;
      directoryVersion = 0;
      directoryCapabilities = [];
      liveDirectory = false;
      authoritativeDirectory = false;
      retainedBindings = [];
      pausedPluginProviderIds.clear();
      incompatibleModels.clear();
      lastResponseCatalog = null;
      if (next) {
        const cached = deps.cache?.load(next);
        if (cached) {
          catalog = cached.catalog;
          lastResponseCatalog = cached.catalog;
          retainedBindings = cached.catalog.providers.filter(provider => provider.pluginEngine || provider.invalidPluginEngine);
          for (const provider of retainedBindings) {
            if (provider.upstreamAccess?.state === 'requires_application') pausedPluginProviderIds.add(provider.id);
          }
          directoryCapabilities = cached.capabilities ?? [];
          try {
            publish(cached.connections, cached.catalog.providers, false);
            updateStatus('idle', false);
          } catch {
            catalog = null;
            connections = [];
            updateStatus('failed', false);
          }
        }
      }
      if (!isDeepStrictEqual(priorStatus, status)) deps.onStatusChange?.(structuredClone(status));
    },
    sync(minimumIntervalMs = 0, signal?: AbortSignal): Promise<boolean> {
      if (signal?.aborted) return Promise.reject(abortReason(signal));
      const fence = deps.captureOperationFence?.();
      if (fence && !fence.isCurrent()) return Promise.reject(fence.refusal());
      if (!owner) return Promise.resolve(false);
      if (inflight) {
        if (
          inflight.generation === epoch &&
          inflight.runId === flightEpoch &&
          fenceCurrent(inflight.fence) &&
          !inflight.controller.signal.aborted
        ) {
          return attachCaller(inflight, signal);
        }
        abortActiveFlight(false);
      }
      const now = Date.now();
      if (lastSyncStartedAt !== undefined && now >= lastSyncStartedAt && now - lastSyncStartedAt < minimumIntervalMs) {
        return Promise.resolve(false);
      }
      const recovery = { status: structuredClone(status) };
      const lastSyncBefore = lastSyncStartedAt;
      lastSyncStartedAt = now;
      const generation = epoch;
      clearPendingRetry();
      pendingRetryAttempts = 0;
      const runId = ++flightEpoch;
      const controller = new AbortController();
      const promise = enqueue(() =>
        refresh(generation, runId, fence, controller, recovery, lastSyncBefore),
      );
      const run: InflightRun = {
        promise,
        generation,
        runId,
        fence,
        controller,
        recovery,
        lastSyncBefore,
        unguardedWaiters: 0,
        callerSignals: new Set(),
      };
      inflight = run;
      void promise
        .finally(() => {
          if (inflight === run) inflight = null;
        })
        .catch(() => undefined);
      return attachCaller(run, signal);
    },
    cancel(notify = true) {
      abortActiveFlight(notify);
    },
    hasReadyCredentials: () => verifiedCredentials.size > 0,
    getStatus(): ByokSyncStatus {
      return structuredClone(status);
    },
  };
}
