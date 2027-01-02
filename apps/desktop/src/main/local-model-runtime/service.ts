import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { assertModelWrite, checkpointSaveErrorCode, decideAbortPullFailure, matchOperation, ownerKey, shouldDiscardPausedOnAbort, shouldSaveFailedPullCheckpoint, type ModelWriteScope } from './ollamaOwnershipCore.js';
import os from 'node:os';
import path from 'node:path';

import { createLogger } from '../logger.js';
import {
  canonicalOllamaModelRef,
  findCuratedOllamaModel,
  isCuratedQwen38Tag,
  isOllamaModelName,
  normalizeOllamaPullName,
  ollamaModelRefsEqual,
  recommendForHost,
  resolveManagedOllamaAgents,
  resolveOllamaModelLists,
  type CuratedOllamaModel,
  type LocalInstalledModel,
  type LocalModelPullProgress,
  type LocalRecommendReason,
  type LocalRuntimeInstallProgress,
  type LocalRuntimeStatus,
  type RecommendedLocalModel,
} from '../../shared/localModelRuntime.js';
import {
  deleteOllamaModel,
  fetchOllamaShow,
  fetchOllamaTags,
  streamOllamaPull,
  type OllamaFetch,
} from './ollamaClient.js';
import {
  blobFileName, trackPullPartials, purgeCancelledOllamaPull,
  resolveOllamaModelsDir,
  waitForIncompleteBlobsToSettle,
} from './ollamaPurge.js';
import {
  createPausedPullStore,
  progressFromPausedRecord,
  type PausedPullRecord, type PullIdentity,
} from './pausedPullStore.js';
import {
  applyOllamaPullEvent,
  createPullSpeedTracker,
  createPullDownloadTracker,
  createThrottledEmitter,
} from './pullProgress.js';
import { detectLocalConnectPresets } from './localConnectDetect.js';
import { installOfficialSidecar } from './ollamaInstall.js';
import { supportsManagedOllamaInstall } from './ollamaRelease.js';
import { probeOllamaStatus, startOfficialOllamaApp } from './ollamaRuntime.js';
import {
  ensureManagedOllamaProvider,
  managedOllamaRemovalGeneration,
  migrateManagedOllamaOnCatalogLoad,
  readManagedOllamaProvider,
  removeManagedOllamaModel,
  toPlainRuntimeModel,
  toQwenRuntimeModel,
  upsertManagedOllamaModel,
  upsertManagedOllamaModels,
  type ManagedEnsureResult,
} from './managedOllamaProvider.js';

const log = createLogger('local-model-runtime');

export type LocalModelOwnerScope = { dataOwnerId: string | null; generation: number };

export class PullBusyError extends Error {
  readonly code = 'PULL_BUSY';
  constructor() {
    super('cannot change this model while it is downloading');
    this.name = 'PullBusyError';
  }
}

export class OwnerChangedError extends Error {
  readonly code = 'OWNER_CHANGED';
  constructor() {
    super('active account changed during local model download');
    this.name = 'OwnerChangedError';
  }
}

export interface LocalModelListResult {
  status: LocalRuntimeStatus;
  models: LocalInstalledModel[];
  recommended: RecommendedLocalModel | null;
  catalog: CuratedOllamaModel[];
  featured: CuratedOllamaModel[];
  memoryGb: number;
  recommendReason: LocalRecommendReason;
  appleSilicon: boolean;
  pull: LocalModelPullProgress | null;
  pulls: LocalModelPullProgress[];
  pausedPull: LocalModelPullProgress | null;
  detectedLocalPresetIds: string[];
  catalogDirty?: boolean;
}

export interface LocalModelService {
  status(): Promise<LocalRuntimeStatus>;
  start(scope?: ModelWriteScope): Promise<LocalRuntimeStatus>;
  list(opts?: {
    owner?: LocalModelOwnerScope | null;
    ownerStillActive?: () => boolean;
  }): Promise<LocalModelListResult>;
  pull(
    name: string,
    opts?: ModelWriteScope,
  ): Promise<void>;
  abortPull(reason: 'pause' | 'cancel', name: string, scope?: ModelWriteScope): Promise<{ ok: true }>;
  ensureProvider(opts?: {
    owner?: LocalModelOwnerScope | null;
    ownerStillActive?: () => boolean;
  }): Promise<ManagedEnsureResult>;
  setModelInPicker(
    name: string,
    enabled: boolean,
    opts?: ModelWriteScope,
  ): Promise<ManagedEnsureResult>;
  deleteInstalled(
    name: string,
    opts?: ModelWriteScope,
  ): Promise<ManagedEnsureResult>;
  discardPaused(name: string, scope?: ModelWriteScope): Promise<void>;
  installRuntime(scope?: ModelWriteScope): Promise<LocalRuntimeStatus>;
  abortInstall(scope?: ModelWriteScope): Promise<{ ok: true }>;
  recommend(): RecommendedLocalModel | null;
  activePull(): LocalModelPullProgress | null;
  activePulls(): LocalModelPullProgress[];
}

export interface LocalModelServiceDeps {
  getLocalCatalog?: () => unknown;
  platform?: NodeJS.Platform;
  arch?: string;
  totalmem?: () => number;
  fetchImpl?: OllamaFetch;
  installTransport?: (check: () => void) => Pick<NonNullable<Parameters<typeof installOfficialSidecar>[1]>, 'fetchImpl' | 'request' | 'extract'>;
  runtime?: Pick<import('./ollamaRuntime.js').OllamaRuntimeDeps, 'openApp' | 'appExists' | 'spawnSidecar'>;
  probePreset?: (url: string) => Promise<boolean>;
  streamPull?: typeof streamOllamaPull;
  deleteModel?: (name: string) => Promise<void>;
  purgeCancelledPull?: (opts: {
    name: string;
    digests: readonly string[];
    deleteAllIncomplete?: boolean;
    pruneUnreferenced?: boolean;
    deleteManifest?: boolean;
    keepDigests?: readonly string[];
    touchedSinceMs?: number;
  }) => Promise<unknown>;
  waitForCancelledBlobs?: (opts?: { digests?: readonly string[] }) => Promise<void>;
  onStatus?: (status: LocalRuntimeStatus) => void;
  onPullProgress?: (progress: LocalModelPullProgress) => void;
  onInstallProgress?: (progress: LocalRuntimeInstallProgress) => void;
  pausedPullStore?: ReturnType<typeof createPausedPullStore>;
  userDataDir?: string;
}

interface ActivePull {
  name: string;
  owner: LocalModelOwnerScope | null;
  scope?: ModelWriteScope;
  promise: Promise<void>;
  lastProgress: LocalModelPullProgress;
  removalGeneration: number;
  abort: AbortController;
  stopReason: 'pause' | 'cancel' | null;
  digests: Set<string>;
  downloading: boolean;
}

export class PullAbortedError extends Error {
  readonly reason: 'pause' | 'cancel';
  constructor(reason: 'pause' | 'cancel') {
    super(reason === 'pause' ? 'download paused' : 'download cancelled');
    this.name = 'PullAbortedError';
    this.reason = reason;
  }
}

export function createLocalModelService(deps: LocalModelServiceDeps = {}): LocalModelService {
  const platform = deps.platform ?? process.platform;
  const arch = (deps.arch ?? process.arch) as NodeJS.Architecture;
  const fetchImpl = deps.fetchImpl ?? ((url, init) => fetch(url, init));
  const streamPull = deps.streamPull ?? streamOllamaPull;
  const deleteModel = deps.deleteModel ?? ((name: string) => deleteOllamaModel(fetchImpl, name));
  const modelsDir = () => resolveOllamaModelsDir();
  const purgeCancelledPull = (opts: Parameters<NonNullable<LocalModelServiceDeps['purgeCancelledPull']>>[0], verify: () => void, partials?: string[]) =>
    deps.purgeCancelledPull ? deps.purgeCancelledPull(opts) : purgeCancelledOllamaPull({
      ...opts, modelsDir: modelsDir(), verify, partials,
      inUse: base => otherPullDigests(opts.name).some(digest => blobFileName(digest) === base),
    });
  const waitForCancelledBlobs =
    deps.waitForCancelledBlobs ??
    ((opts?: { digests?: readonly string[] }) =>
      waitForIncompleteBlobsToSettle({ modelsDir: modelsDir(), digests: opts?.digests }));
  const pausedPullStore =
    deps.pausedPullStore ??
    createPausedPullStore(
      path.join(deps.userDataDir ?? os.tmpdir(), 'local-model-paused-pull.json'),
    );
  const cleaning = new Set<string>();
  const actives = new Map<string, ActivePull>();
  const pausedByName = new Map<string, LocalModelPullProgress>();
  const unclaimedByName = new Map<string, LocalModelOwnerScope>();

  function findActive(name: string): ActivePull | undefined {
    const direct = actives.get(name);
    if (direct) return direct;
    for (const op of actives.values()) {
      if (ollamaModelRefsEqual(op.name, name)) return op;
    }
    return undefined;
  }

  function unclaimedOwner(name: string): LocalModelOwnerScope | undefined {
    const direct = unclaimedByName.get(name);
    if (direct) return direct;
    for (const [key, owner] of unclaimedByName) {
      if (ollamaModelRefsEqual(key, name)) return owner;
    }
    return undefined;
  }

  function recordUnclaimed(name: string, owner: LocalModelOwnerScope, overwrite = true): void {
    if (!overwrite && unclaimedOwner(name)) return;
    clearUnclaimed(name);
    unclaimedByName.set(canonicalOllamaModelRef(name), owner);
  }

  function clearUnclaimed(name: string): void {
    for (const key of [...unclaimedByName.keys()]) {
      if (ollamaModelRefsEqual(key, name)) unclaimedByName.delete(key);
    }
  }

  function tagsIncludeModel(tags: readonly { name: string }[], name: string): boolean {
    return tags.some((tag) => ollamaModelRefsEqual(tag.name, name));
  }

  let startInFlight: { result: Promise<LocalRuntimeStatus>; scope?: ModelWriteScope } | null = null;
  let installInFlight: Promise<LocalRuntimeStatus> | null = null;
  let installer: ModelWriteScope | undefined;
  let installAbort: AbortController | null = null;

  const runtimeDeps = () => ({
    platform,
    arch,
    fetchImpl,
    userDataDir: deps.userDataDir,
    ...deps.runtime,
  });

  async function installRuntime(scope?: ModelWriteScope): Promise<LocalRuntimeStatus> {
    assertModelWrite(scope);
    if (installInFlight) {
      matchOperation(installer?.owner ?? null, scope);
      return installInFlight;
    }
    if (!supportsManagedOllamaInstall(platform, arch)) {
      throw new Error('managed ollama install is not available on this system');
    }
    if (!deps.userDataDir) {
      throw new Error('managed ollama install needs a userData directory');
    }
    const userDataDir = deps.userDataDir;
    installer = scope;
    const publish = scope?.installation ?? deps.onInstallProgress;
    installAbort = new AbortController();
    const signal = scope?.signal ? AbortSignal.any([installAbort.signal, scope.signal]) : installAbort.signal;
    const run = (async () => {
      deps.onStatus?.({
        runtime: 'ollama',
        kind: 'starting',
        appInstalled: false,
        canInstallRuntime: true,
      });
      try {
        await installOfficialSidecar(userDataDir, {
          ...deps.installTransport?.(() => { signal.throwIfAborted(); assertModelWrite(scope); }),
          platform,
          arch,
          signal,
          check: scope?.beforeDispatch,
          onProgress: progress => {
            if (scope?.ownerStillActive?.() !== false) publish?.(progress);
          },
        });
        if (signal.aborted) throw new Error('aborted');
        assertModelWrite(scope);
        publish?.({ phase: 'starting', done: false });
        const next = await startOfficialOllamaApp({ ...runtimeDeps(), signal, check: scope?.beforeDispatch });
        if (signal.aborted) throw new Error('aborted');
        assertModelWrite(scope);
        deps.onStatus?.(next);
        if (next.kind === 'ready') {
          publish?.({ phase: 'success', version: next.version, done: true });
        } else if (!signal.aborted) {
          publish?.({
            phase: 'error',
            done: true,
            error: next.message ?? next.kind,
          });
        }
        return next;
      } catch (error) {
        assertModelWrite(scope);
        const aborted = signal.aborted || (error instanceof Error && /abort/i.test(error.message));
        const message = error instanceof Error ? error.message : String(error);
        publish?.({
          phase: aborted ? 'cancelled' : 'error',
          done: true,
          error: aborted ? undefined : message,
        });
        const next = await probeStatus();
        deps.onStatus?.(next);
        if (aborted) throw new PullAbortedError('cancel');
        throw error;
      }
    })().finally(() => {
      installInFlight = null;
      installer = undefined;
      installAbort = null;
    });
    installInFlight = run;
    return run;
  }

  async function abortInstall(scope?: ModelWriteScope): Promise<{ ok: true }> {
    if (installInFlight) {
      matchOperation(installer?.owner ?? null, scope);
      assertModelWrite(installer);
      installAbort?.abort();
    }
    if (installInFlight) await installInFlight.catch(() => undefined);
    return { ok: true };
  }

  async function loadPausedRecords(): Promise<PausedPullRecord[]> {
    if (pausedPullStore.readAll) return pausedPullStore.readAll();
    const one = await pausedPullStore.read();
    return one ? [one] : [];
  }

  function loadPausedRecordsSync(): PausedPullRecord[] {
    if (pausedPullStore.readAllSync) return pausedPullStore.readAllSync();
    const one = pausedPullStore.readSync?.() ?? null;
    return one ? [one] : [];
  }

  async function rememberedPaused(owner?: LocalModelOwnerScope | null): Promise<LocalModelPullProgress[]> {
    const records = await loadPausedRecords();
    const key = owner?.dataOwnerId ? ownerKey(owner) : undefined;
    return records.filter(record => !record.identity || record.identity.ownerKey === key)
      .map(record => pausedByName.get(record.name) ?? progressFromPausedRecord(record));
  }

  async function rememberPaused(
    progress: LocalModelPullProgress,
    digests: readonly string[],
    identity?: PullIdentity,
    check?: () => void,
  ): Promise<void> {
    const next: LocalModelPullProgress = {
      ...progress,
      phase: 'paused',
      status: 'paused',
      done: true,
      bytesPerSecond: undefined,
      ...(progress.download
        ? {
            download: {
              ...progress.download,
              phase: 'paused' as const,
              speedBps: 0,
              etaSeconds: null,
              retryReason: undefined,
            },
          }
        : {}),
    };
    await pausedPullStore.write(next, digests, identity, check);
    pausedByName.set(next.name, next);
  }

  function paused(name: string) {
    const matches = loadPausedRecordsSync().filter(item => ollamaModelRefsEqual(item.name, name));
    if (matches.length > 1) throw new PullBusyError();
    return matches[0];
  }

  async function forgetPaused(name: string, check: () => void) {
    check();
    await pausedPullStore.remove(name, check);
    for (const key of pausedByName.keys()) {
      if (ollamaModelRefsEqual(key, name)) pausedByName.delete(key);
    }
  }

  function visiblePulls(
    extraPaused: readonly LocalModelPullProgress[] = [],
  ): LocalModelPullProgress[] {
    const byName = new Map<string, LocalModelPullProgress>();
    for (const item of extraPaused) byName.set(canonicalOllamaModelRef(item.name), item);
    for (const op of actives.values())
      byName.set(canonicalOllamaModelRef(op.name), op.lastProgress);
    return [...byName.values()];
  }

  async function probeStatus(): Promise<LocalRuntimeStatus> {
    return probeOllamaStatus(runtimeDeps());
  }

  async function status(): Promise<LocalRuntimeStatus> {
    if (actives.size > 0) {
      const next: LocalRuntimeStatus = {
        runtime: 'ollama',
        kind: 'pulling',
        appInstalled: true,
      };
      deps.onStatus?.(next);
      return next;
    }
    const next = await probeStatus();
    deps.onStatus?.(next);
    return next;
  }

  async function start(scope?: ModelWriteScope): Promise<LocalRuntimeStatus> {
    assertModelWrite(scope);
    const pending = startInFlight;
    if (pending) {
      try {
        const result = await pending.result;
        assertModelWrite(scope);
        return result;
      } catch (error) {
        if (pending.scope === scope || (!pending.scope?.signal?.aborted && pending.scope?.ownerStillActive?.() !== false)) throw error;
        scope?.signal?.throwIfAborted();
        return start(scope);
      }
    }
    const run = (async () => {
      deps.onStatus?.({ runtime: 'ollama', kind: 'starting', appInstalled: true });
      const next = await startOfficialOllamaApp({ ...runtimeDeps(), signal: scope?.signal, check: scope?.beforeDispatch });
      assertModelWrite(scope);
      deps.onStatus?.(next);
      return next;
    })().finally(() => {
      startInFlight = null;
    });
    startInFlight = { result: run, scope };
    return run;
  }

  function recommend(): RecommendedLocalModel | null {
    const input = {
      platform,
      arch: deps.arch ?? process.arch,
      totalmemBytes: (deps.totalmem ?? os.totalmem)(),
    };
    const primary = recommendForHost(input, deps.getLocalCatalog?.()).primary;
    return primary ? { ...primary, id: primary.libraryName } : null;
  }

  async function cindyModelIds(): Promise<Set<string>> {
    const existing = await readManagedOllamaProvider();
    return new Set(
      (existing?.runtimes.pi?.models ?? []).map((model) => canonicalOllamaModelRef(model.id)),
    );
  }

  function listsForHost() {
    return resolveOllamaModelLists(
      {
        platform,
        arch: deps.arch ?? process.arch,
        totalmemBytes: (deps.totalmem ?? os.totalmem)(),
      },
      deps.getLocalCatalog?.(),
    );
  }

  async function list(opts?: {
    owner?: LocalModelOwnerScope | null;
    ownerStillActive?: () => boolean;
  }): Promise<LocalModelListResult> {
    const detectedLocalPresetIdsPromise = detectLocalConnectPresets({ platform, probe: deps.probePreset, appExists: deps.runtime?.appExists }).catch(() => []);
    const current = await status();
    const { catalog, featured, memoryGb, recommendReason, appleSilicon } = listsForHost();
    const recommended = recommend() ?? featured[0] ?? null;
    const pulls = visiblePulls(await rememberedPaused(opts?.owner)).filter(item => {
      const active = findActive(item.name);
      return !active?.owner || active.owner.dataOwnerId === opts?.owner?.dataOwnerId && active.owner.generation === opts.owner.generation;
    });
    const pull = pulls[0] ?? null;
    const pausedPull = pulls.find((item) => item.phase === 'paused') ?? null;
    const signedOut = opts?.owner?.dataOwnerId === null;
    const catalogDirty = !signedOut && await migrateManagedOllamaOnCatalogLoad(opts?.ownerStillActive).catch(
      () => false,
    );
    const detectedLocalPresetIds = await detectedLocalPresetIdsPromise;
    if (current.kind !== 'ready' && current.kind !== 'pulling') {
      return {
        status: current,
        models: [],
        recommended,
        catalog,
        featured,
        memoryGb,
        recommendReason,
        appleSilicon,
        pull,
        pulls,
        pausedPull,
        detectedLocalPresetIds,
        catalogDirty,
      };
    }
    let tags: Awaited<ReturnType<typeof fetchOllamaTags>> = [];
    let tagsOk = false;
    try {
      tags = await fetchOllamaTags(fetchImpl);
      tagsOk = true;
    } catch (error) {
      log.warn('ollama tags failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    const imported = tagsOk && !signedOut
      ? await importLocalOllamaTags(tags, opts).catch((error) => {
          log.warn('import local ollama tags failed', {
            error: error instanceof Error ? error.message : String(error),
          });
          return false;
        })
      : false;
    const inCindy = await cindyModelIds();
    const models: LocalInstalledModel[] = [];
    for (const tag of tags) {
      let contextLength: number | undefined;
      try {
        contextLength = (await fetchOllamaShow(fetchImpl, tag.name)).contextLength;
      } catch (error) {
        log.warn('ollama show failed', {
          name: tag.name,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      models.push({
        name: tag.name,
        sizeBytes: tag.size,
        digest: tag.digest,
        contextLength,
        inCindy: inCindy.has(canonicalOllamaModelRef(tag.name)),
      });
    }
    return {
      status: current,
      models,
      recommended,
      catalog,
      featured,
      memoryGb,
      recommendReason,
      appleSilicon,
      pull,
      pulls,
      catalogDirty: catalogDirty || imported,
      detectedLocalPresetIds,
      pausedPull,
    };
  }

  async function pull(
    name: string,
    opts?: ModelWriteScope,
  ): Promise<void> {
    const pullName = typeof name === 'string' ? normalizeOllamaPullName(name) : null;
    if (!pullName) {
      throw new Error('invalid ollama model name');
    }
    name = pullName;
    if (cleaning.has(canonicalOllamaModelRef(name))) throw new PullBusyError();
    const existing = findActive(name);
    if (existing) {
      matchOperation(existing.owner, opts);
      return existing.promise;
    }
    const key = ownerKey(opts?.owner);
    const restored = paused(name);
    if (restored?.identity && restored.identity.ownerKey !== key) throw new OwnerChangedError();
    const partials = key && trackPullPartials(modelsDir(), restored?.identity?.partials);
    const identity: PullIdentity | undefined = key ? { ownerKey: key, attempt: randomUUID() } : undefined;
    const check = () => {
      assertModelWrite(opts);
      const record = paused(name);
      if (identity && !isDeepStrictEqual(record, restored) && record?.identity?.attempt !== identity.attempt) {
        throw new OwnerChangedError();
      }
    };
    const removalGeneration = managedOllamaRemovalGeneration();
    const owner = opts?.owner ?? null;
    const op: ActivePull = {
      name,
      owner, scope: opts,
      promise: Promise.resolve(),
      lastProgress: { name, status: 'starting', phase: 'starting', done: false },
      removalGeneration,
      abort: new AbortController(),
      stopReason: null,
      digests: new Set<string>(restored?.digests ?? []),
      downloading: false,
    };
    actives.set(name, op);
    let checkpointTimer: ReturnType<typeof setTimeout> | null = null;
    let persistCheckpoints = true;
    let pendingCheckpoint = Promise.resolve();
    const disarmCheckpoint = () => {
      persistCheckpoints = false;
      if (checkpointTimer) {
        clearTimeout(checkpointTimer);
        checkpointTimer = null;
      }
    };
    const checkpoint = (force = false) => {
      const write = () => {
        checkpointTimer = null;
        if (!persistCheckpoints) return;
        pendingCheckpoint = rememberPaused(op.lastProgress, [...op.digests], identity && partials ? { ...identity, partials: partials([...op.digests]) } : identity, check).catch((error) => {
          log.warn('checkpoint in-flight pull failed', {
            name,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      };
      if (force) {
        if (checkpointTimer) clearTimeout(checkpointTimer);
        write();
        return;
      }
      if (!checkpointTimer) checkpointTimer = setTimeout(write, 1_000);
    };
    checkpoint(true);
    let pulled = false;
    let confirmedAbsent = false;
    let sawSuccess = false;
    let settled = false;
    const run = (async () => {
      deps.onStatus?.({ runtime: 'ollama', kind: 'pulling', appInstalled: true });
      const layers = new Map<string, { completed: number; total: number }>();
      const speed = createPullSpeedTracker();
      const withDownload = createPullDownloadTracker();
      const publish = (progress: LocalModelPullProgress) => {
        if (opts?.ownerStillActive?.() === false) return;
        op.lastProgress = withDownload(progress);
        (opts?.pulling ?? deps.onPullProgress)?.(op.lastProgress);
      };
      const emitter = createThrottledEmitter((progress) => {
        publish(progress);
        checkpoint();
      });
      emitter.push(op.lastProgress, true);
      try {
        let alreadyLocal = false;
        try {
          const tags = await fetchOllamaTags(fetchImpl);
          alreadyLocal = tagsIncludeModel(tags, name);
          confirmedAbsent = !alreadyLocal;
        } catch {
          alreadyLocal = false;
        }
        opts?.beforeDispatch?.();
        if (!alreadyLocal) {
          op.downloading = true;
          await streamPull(
            name,
            (event) => {
              if (!event.error && typeof event.status === 'string' && event.status.toLowerCase() === 'success') {
                sawSuccess = true;
                if (confirmedAbsent) clearUnclaimed(name);
              }
              if (event.digest) op.digests.add(event.digest);
              const fromStatus = /sha256:([a-f0-9]{64})/i.exec(event.status ?? '');
              if (fromStatus) op.digests.add(`sha256:${fromStatus[1]}`);
              emitter.push(applyOllamaPullEvent(name, layers, event, speed), Boolean(event.error));
            },
            opts?.signal ? AbortSignal.any([op.abort.signal, opts.signal]) : op.abort.signal,
          );
          pulled = true;
          if (confirmedAbsent) clearUnclaimed(name);
        }
        disarmCheckpoint();
        await pendingCheckpoint;
        opts?.beforeDispatch?.();
        if (opts?.ownerStillActive?.() !== false) await forgetPaused(name, check);
        const { model, agents } = await describePulledModel(name);
        if (managedOllamaRemovalGeneration() !== removalGeneration) {
          if (opts?.ownerStillActive?.() === false) {
            if (opts?.owner && pulled) recordUnclaimed(name, opts.owner, confirmedAbsent);
            opts?.beforeDispatch?.();
            throw new OwnerChangedError();
          }
          log.info('skip managed upsert after provider removed during pull', { name });
          settled = true;
          return;
        }
        const upserted = await upsertManagedOllamaModel(model, agents, {
          stillActive: opts?.ownerStillActive,
        });
        if (!upserted.ok) {
          if (upserted.code === 'OWNER_CHANGED') {
            if (opts?.owner) recordUnclaimed(name, opts.owner, pulled && confirmedAbsent);
            throw new OwnerChangedError();
          }
          throw new Error('MANAGED_ID_CONFLICT');
        }
        const held = unclaimedOwner(name);
        if ((pulled && confirmedAbsent) || !held || (opts?.owner && held.dataOwnerId === opts.owner.dataOwnerId)) {
          clearUnclaimed(name);
        }
        settled = true;
        emitter.flush();
        const done: LocalModelPullProgress = {
          name,
          status: 'success',
          phase: 'success',
          percent: 100,
          done: true,
        };
        publish(done);
      } catch (error) {
        const shouldCheckpoint = persistCheckpoints;
        disarmCheckpoint();
        const ownerInactive = opts?.ownerStillActive?.() === false || error instanceof OwnerChangedError;
        if (opts?.owner && ownerInactive && (pulled || sawSuccess)) {
          recordUnclaimed(name, opts.owner, confirmedAbsent);
        }
        const aborted = !pulled ? (op.stopReason ?? (isAbortError(error) ? 'cancel' : null)) : null;
        if (aborted) {
          emitter.flush();
          const stopped: LocalModelPullProgress = {
            ...op.lastProgress,
            name,
            status: aborted,
            phase: aborted === 'pause' ? 'paused' : 'cancelled',
            done: true,
            bytesPerSecond: undefined,
          };
          publish(stopped);
          await pendingCheckpoint;
          if (identity && partials) identity.partials = partials([...op.digests]);
          await rememberPaused(op.lastProgress, [...op.digests], identity, check);
          throw new PullAbortedError(aborted);
        }
        const message = error instanceof Error ? error.message : String(error);
        emitter.flush();
        const progress = op.lastProgress;
        const failed: LocalModelPullProgress = {
          name,
          status: 'error',
          phase: 'error',
          done: true,
          error: message,
        };
        publish(failed);
        await pendingCheckpoint;
        if (shouldSaveFailedPullCheckpoint({ checkpointArmed: shouldCheckpoint, ownerChanged: error instanceof OwnerChangedError, ownerStillActive: opts?.ownerStillActive })) {
          const nextIdentity = identity && partials ? { ...identity, partials: partials([...op.digests]) } : identity;
          await rememberPaused(progress, [...op.digests], nextIdentity, check).catch((checkpointError) => {
            log.warn('checkpoint save failed after pull failed', {
              name,
              stage: 'save_paused_pull',
              code: checkpointSaveErrorCode(checkpointError),
            });
          });
        }
        throw error;
      }
    })().finally(async () => {
      disarmCheckpoint();
      await pendingCheckpoint;
      if (!settled && (pulled || sawSuccess) && opts?.owner && opts.ownerStillActive?.() === false) {
        recordUnclaimed(name, opts.owner, confirmedAbsent);
      }
      if (actives.get(name) === op) actives.delete(name);
    });
    op.promise = run;
    return run;
  }

  async function abortPull(reason: 'pause' | 'cancel', name: string, scope?: ModelWriteScope): Promise<{ ok: true }> {
    const pullName = normalizeOllamaPullName(name);
    if (!pullName) throw new Error('invalid ollama model name');
    const op = findActive(pullName);
    if (!op) {
      if (shouldDiscardPausedOnAbort(reason, () => Boolean(paused(pullName)))) await discardPaused(pullName, scope);
      return { ok: true };
    }
    matchOperation(op.owner, scope);
    assertModelWrite(op.scope);
    const key = canonicalOllamaModelRef(op.name);
    if (op.stopReason || cleaning.has(key)) throw new PullBusyError();
    cleaning.add(key);
    try {
      op.stopReason = reason;
      op.abort.abort();
      try {
        await op.promise;
      } catch (error) {
        const decision = decideAbortPullFailure({
          ownerChanged: error instanceof OwnerChangedError,
          aborted: error instanceof PullAbortedError,
          reason,
          hasPaused: () => Boolean(paused(op.name)),
        });
        if (decision === 'rethrow') throw error;
        if (decision === 'cleanup') {
          await cleanupCheckpoint(op.name, scope);
          return { ok: true };
        }
      }
      return { ok: true };
    } finally {
      cleaning.delete(key);
    }
  }

  async function cleanupCheckpoint(name: string, scope?: ModelWriteScope) {
    const record = paused(name);
    if (!record || record.identity?.ownerKey !== ownerKey(scope?.owner)) throw new OwnerChangedError();
    const verify = () => {
      assertModelWrite(scope);
      if (findActive(name) || !isDeepStrictEqual(paused(name), record)) throw new OwnerChangedError();
    };
    verify();
    await removeCancelledDownload(record.name, record.digests, verify, record.identity);
    await forgetPaused(name, verify);
  }

  async function removeCancelledDownload(name: string, digests: readonly string[], verify: () => void, identity?: PullIdentity): Promise<void> {
    let keepInstalled = true;
    try {
      const tags = await fetchOllamaTags(fetchImpl);
      keepInstalled = tagsIncludeModel(tags, name);
    } catch {
      keepInstalled = true;
    }
    verify();
    if (!keepInstalled && !identity) {
      try {
        await deleteModel(name);
      } catch (error) {
        log.warn('delete cancelled ollama pull failed', {
          name,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    verify();
    try {
      await waitForCancelledBlobs({ digests });
    } catch (error) {
      if (identity) throw error;
      log.warn('wait for cancelled ollama blobs failed', {
        name,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    verify();
    try {
      await purgeCancelledPull({
        name,
        digests,
        deleteAllIncomplete: false,
        pruneUnreferenced: false,
        deleteManifest: !keepInstalled && !identity,
        keepDigests: otherPullDigests(name),
      }, verify, identity && (identity.partials ?? []));
    } catch (error) {
      verify();
      if (identity) throw error;
      log.warn('purge cancelled ollama blobs failed', {
        name,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  function otherPullDigests(exceptName: string): string[] {
    const kept = new Set<string>();
    for (const [name, op] of actives) {
      if (ollamaModelRefsEqual(name, exceptName)) continue;
      for (const digest of op.digests) kept.add(digest);
    }
    for (const record of loadPausedRecordsSync()) {
      if (ollamaModelRefsEqual(record.name, exceptName)) continue;
      for (const digest of record.digests) kept.add(digest);
    }
    return [...kept];
  }

  function isAbortError(error: unknown): boolean {
    return error instanceof Error && /abort/i.test(error.message);
  }

  async function setModelInPicker(
    name: string,
    enabled: boolean,
    opts?: ModelWriteScope,
  ): Promise<ManagedEnsureResult> {
    const pullName = normalizeOllamaPullName(name);
    if (!pullName) {
      throw new Error('invalid ollama model name');
    }
    name = pullName;
    const writeOpts = { stillActive: opts?.ownerStillActive };
    if (!enabled) return removeManagedOllamaModel(name, writeOpts);
    const { model, agents } = await describePulledModel(name);
    return upsertManagedOllamaModel(model, agents, writeOpts);
  }

  async function deleteInstalled(
    name: string,
    opts?: ModelWriteScope,
  ): Promise<ManagedEnsureResult> {
    const pullName = normalizeOllamaPullName(name);
    if (!pullName) {
      throw new Error('invalid ollama model name');
    }
    name = pullName;
    const key = canonicalOllamaModelRef(name);
    if (findActive(name) || cleaning.has(key)) throw new PullBusyError();
    if (opts?.ownerStillActive?.() === false) return { ok: false, code: 'OWNER_CHANGED' };
    assertModelWrite(opts);
    const record = paused(name);
    cleaning.add(key);
    try {
      if (record && record.identity?.ownerKey !== ownerKey(opts?.owner)) {
        const tags = await fetchOllamaTags(fetchImpl);
        assertModelWrite(opts);
        if (!tagsIncludeModel(tags, name) || !isDeepStrictEqual(paused(name), record)) throw new OwnerChangedError();
      }
      await deleteModel(name);
      clearUnclaimed(name);
      return await removeManagedOllamaModel(name, { stillActive: opts?.ownerStillActive });
    } finally {
      cleaning.delete(key);
    }
  }

  async function discardPaused(name: string, scope?: ModelWriteScope): Promise<void> {
    const pullName = normalizeOllamaPullName(name);
    if (!pullName) {
      throw new Error('invalid ollama model name');
    }
    name = pullName;
    const key = canonicalOllamaModelRef(name);
    if (findActive(name) || cleaning.has(key)) throw new PullBusyError();
    cleaning.add(key);
    try {
      await cleanupCheckpoint(name, scope);
    } finally {
      cleaning.delete(key);
    }
  }

  async function importLocalOllamaTags(
    tags: readonly { name: string }[],
    opts?: ModelWriteScope,
  ): Promise<boolean> {
    const owner = opts?.owner;
    if (!(opts?.ownerStillActive?.() ?? true)) return false;
    const current = await readManagedOllamaProvider();
    if (!current) return false;
    const named = tags.filter((tag) => {
      if (!isOllamaModelName(tag.name)) return false;
      const active = findActive(tag.name);
      if (active?.downloading && active.owner && (!owner || active.owner.dataOwnerId !== owner.dataOwnerId)) return false;
      const held = unclaimedOwner(tag.name);
      if (!held) return true;
      return Boolean(owner && held.dataOwnerId === owner.dataOwnerId);
    });
    const entries = [];
    for (const tag of named) {
      const entry = await describePulledModel(tag.name);
      if (!entry.showFailed || !current.runtimes.pi?.models.some(model => ollamaModelRefsEqual(model.id, tag.name))) {
        entries.push(entry);
      }
    }
    const retainCanonicalIds = new Set([
      ...tags.filter((tag) => isOllamaModelName(tag.name)).map((tag) => canonicalOllamaModelRef(tag.name)),
      ...keepPullNames().map((name) => canonicalOllamaModelRef(name)),
    ]);
    const result = await upsertManagedOllamaModels(entries, {
      stillActive: opts?.ownerStillActive,
      retainCanonicalIds,
    });
    if (result.ok) {
      for (const tag of named) clearUnclaimed(tag.name);
    }
    return result.ok && result.changed === true;
  }

  function keepPullNames(): string[] {
    const names: string[] = [];
    for (const name of actives.keys()) names.push(name);
    for (const record of loadPausedRecordsSync()) names.push(record.name);
    return names;
  }

  async function describePulledModel(name: string) {
    const probed = await probeStatus();
    let contextLength: number | undefined;
    let capabilities: string[] | undefined;
    let showFailed = false;
    let thinking: Awaited<ReturnType<typeof fetchOllamaShow>>['thinking'];
    let requires: string | undefined;
    try {
      const show = await fetchOllamaShow(fetchImpl, name);
      contextLength = show.contextLength;
      capabilities = show.capabilities;
      thinking = show.thinking;
      requires = show.requires;
    } catch {
      showFailed = true;
    }
    const curated = findCuratedOllamaModel(name, deps.getLocalCatalog?.());
    const model = isCuratedQwen38Tag(name)
      ? toQwenRuntimeModel(name, contextLength)
      : toPlainRuntimeModel(name, contextLength, thinking);
    if (curated) model.name = curated.name;
    return {
      model,
      showFailed,
      agents: resolveManagedOllamaAgents({
        version: probed.version,
        capabilities,
        requires,
      }),
    };
  }

  function activePulls(): LocalModelPullProgress[] {
    if (actives.size > 0) return [...actives.values()].map((op) => op.lastProgress);
    if (pausedByName.size > 0) return [...pausedByName.values()];
    for (const record of loadPausedRecordsSync()) {
      pausedByName.set(record.name, progressFromPausedRecord(record));
    }
    return [...pausedByName.values()];
  }

  return {
    status,
    start,
    list,
    pull,
    abortPull,
    ensureProvider: async (opts?: {
      owner?: LocalModelOwnerScope | null;
      ownerStillActive?: () => boolean;
    }) => {
      const ensured = await ensureManagedOllamaProvider({
        stillActive: opts?.ownerStillActive,
      });
      if (ensured.ok) {
        try {
          const tags = await fetchOllamaTags(fetchImpl);
          await importLocalOllamaTags(tags, opts);
        } catch (error) {
          log.warn('import local ollama tags after ensure failed', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      return ensured;
    },
    setModelInPicker,
    deleteInstalled,
    discardPaused,
    installRuntime,
    abortInstall,
    recommend,
    activePull: () => activePulls()[0] ?? null,
    activePulls,
  };
}
