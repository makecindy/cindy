import { useSyncExternalStore } from 'react';
import type { TFunction } from 'i18next';
import {
  HOST_PROJECT_SETTINGS_VERSION_ASYNC_IMPORT,
  PROJECT_IMPORTS_CANCEL_CHANNEL,
  PROJECT_IMPORTS_CHANGED_CHANNEL,
  PROJECT_IMPORTS_DISMISS_CHANNEL,
  PROJECT_IMPORTS_LIST_CHANNEL,
  PROJECT_SETTINGS_SET_CHANNEL,
  mergeProjectImportJobState,
  parseProjectImportJobs,
  type ProjectCloneProgress,
  type ProjectImportFailureReason,
  type ProjectImportJob,
} from '@cindy/maker-shared/project-alias-sync';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  isDataOwnerIdCurrent,
  isDataOwnerPushCurrent,
  subscribeDataOwnerGeneration,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { remoteProjectAliases } from '../../device-link/remoteProjectAliases';

const LOCAL_SCOPE = '__local__';
const MAX_RETIRED_IDS_PER_SCOPE = 64;
const MAX_COMPLETED_RECORDS = 128;

export interface ScopedProjectImportJob {
  deviceId: string | null;
  job: ProjectImportJob;
}

export interface ProjectImportCompletedEvent {
  deviceId: string | null;
  job: ProjectImportJob;
  createdDirectory: string;
}

let activeOwner: DataOwnerGeneration | null = null;
const jobsByScope = new Map<string, ProjectImportJob[]>();
const fullPushVersionByScope = new Map<string, number>();
const inFlightRefreshByScope = new Map<string, { promise: Promise<boolean>; token: symbol }>();
const retiredJobIdsByScope = new Map<string, Set<string>>();
const completedDirectoryByKey = new Map<string, string>();
const announcedCompletions = new Set<string>();
const listeners = new Set<() => void>();
const completionListeners = new Set<(event: ProjectImportCompletedEvent) => void>();
let cachedAllJobs: readonly ScopedProjectImportJob[] = [];
const EMPTY_JOBS: readonly ScopedProjectImportJob[] = [];

function scopeKey(deviceId: string | null): string {
  return deviceId ?? LOCAL_SCOPE;
}

function completedDirectoryForJob(job: ProjectImportJob): string {
  return job.createdProjectKey?.startsWith('local:')
    ? job.createdProjectKey.slice(6)
    : job.directory;
}

function recordCompletedDirectory(key: string, directory: string): void {
  completedDirectoryByKey.delete(key);
  completedDirectoryByKey.set(key, directory);
  while (completedDirectoryByKey.size > MAX_COMPLETED_RECORDS) {
    const oldest = completedDirectoryByKey.keys().next().value;
    if (oldest === undefined) break;
    completedDirectoryByKey.delete(oldest);
  }
}

function markRetiredJobId(scope: string, jobId: string): void {
  let set = retiredJobIdsByScope.get(scope);
  if (!set) {
    set = new Set<string>();
    retiredJobIdsByScope.set(scope, set);
  }
  set.delete(jobId);
  set.add(jobId);
  while (set.size > MAX_RETIRED_IDS_PER_SCOPE) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

function clearScopeState(scope: string): void {
  fullPushVersionByScope.delete(scope);
  inFlightRefreshByScope.delete(scope);
  retiredJobIdsByScope.delete(scope);
  jobsByScope.delete(scope);
}

function clearAllState(): void {
  jobsByScope.clear();
  fullPushVersionByScope.clear();
  inFlightRefreshByScope.clear();
  retiredJobIdsByScope.clear();
  completedDirectoryByKey.clear();
  announcedCompletions.clear();
}

function rebuildAllSnapshot(): void {
  const next: ScopedProjectImportJob[] = [];
  for (const [scope, list] of jobsByScope) {
    const deviceId = scope === LOCAL_SCOPE ? null : scope;
    for (const job of list) {
      if (job.status === 'completed') continue;
      next.push({ deviceId, job });
    }
  }
  next.sort((a, b) => b.job.startedAt - a.job.startedAt);
  cachedAllJobs = next;
}

function notify(): void {
  rebuildAllSnapshot();
  for (const listener of listeners) {
    try {
      listener();
    } catch {
    }
  }
}

function ensureOwner(owner = getDataOwnerGeneration()): boolean {
  if (!owner.dataOwnerId) {
    if (jobsByScope.size > 0 || activeOwner !== null) {
      clearAllState();
      activeOwner = null;
      notify();
    }
    return false;
  }
  if (!activeOwner || !isDataOwnerIdCurrent(activeOwner) || activeOwner.generation !== owner.generation) {
    clearAllState();
    activeOwner = owner;
    notify();
  }
  return true;
}

subscribeDataOwnerGeneration(() => {
  ensureOwner();
});

function emitCompletions(
  deviceId: string | null,
  previous: readonly ProjectImportJob[],
  incoming: readonly ProjectImportJob[],
): void {
  const prevById = new Map(previous.map((job) => [job.id, job]));
  for (const job of incoming) {
    if (job.status !== 'completed') continue;
    const key = `${scopeKey(deviceId)}:${job.id}`;
    const createdDirectory = completedDirectoryForJob(job);
    recordCompletedDirectory(key, createdDirectory);
    const prev = prevById.get(job.id);
    if (!prev || prev.status === 'completed') continue;
    if (announcedCompletions.has(key)) continue;
    announcedCompletions.add(key);
    for (const listener of completionListeners) {
      try {
        listener({ deviceId, job, createdDirectory });
      } catch {
      }
    }
  }
}

export function subscribeProjectImportCompletion(
  listener: (event: ProjectImportCompletedEvent) => void,
): () => void {
  completionListeners.add(listener);
  return () => {
    completionListeners.delete(listener);
  };
}

function upsertImportResponse(
  deviceId: string | null,
  incoming: ProjectImportJob,
  replaceImportId?: string,
): ProjectImportJob | null {
  if (!ensureOwner()) return null;
  const scope = scopeKey(deviceId);
  const existingList = jobsByScope.get(scope) ?? [];
  const existing = existingList.find((item) => item.id === incoming.id);
  const completionKey = `${scope}:${incoming.id}`;
  const completedDir = completedDirectoryByKey.get(completionKey);
  const retired = retiredJobIdsByScope.get(scope)?.has(incoming.id) === true;
  if (replaceImportId !== undefined && replaceImportId !== incoming.id) {
    markRetiredJobId(scope, replaceImportId);
  }
  const hasReplaced =
    replaceImportId !== undefined &&
    replaceImportId !== incoming.id &&
    existingList.some((item) => item.id === replaceImportId);

  if (!existing && (retired || completedDir !== undefined)) {
    if (hasReplaced) {
      const remaining = existingList.filter((item) => item.id !== replaceImportId);
      if (remaining.length === 0) jobsByScope.delete(scope);
      else jobsByScope.set(scope, remaining);
      notify();
    }
    if (completedDir !== undefined) {
      return {
        ...incoming,
        status: 'completed',
        createdProjectKey: `local:${completedDir}`,
      };
    }
    return null;
  }

  const merged = mergeProjectImportJobState(existing, incoming);
  if (existing && merged === existing && !hasReplaced) {
    return existing;
  }

  if (merged.status === 'completed') {
    emitCompletions(deviceId, existingList, [merged]);
  }
  const rest = existingList.filter(
    (item) => item.id !== incoming.id && (replaceImportId === undefined || item.id !== replaceImportId),
  );
  const next = [merged, ...rest].sort((a, b) => b.startedAt - a.startedAt);
  jobsByScope.set(scope, next);
  notify();
  return merged;
}

export function upsertProjectImport(
  deviceId: string | null,
  job: ProjectImportJob,
): ProjectImportJob | null {
  return upsertImportResponse(deviceId, job);
}

function applySnapshotInternal(
  deviceId: string | null,
  rawJobs: unknown,
  source: 'push' | 'refresh',
  knownIdsAtRefreshStart?: ReadonlySet<string>,
): void {
  const scope = scopeKey(deviceId);
  if (source === 'push') {
    fullPushVersionByScope.set(scope, (fullPushVersionByScope.get(scope) ?? 0) + 1);
  }
  const previous = jobsByScope.get(scope) ?? [];
  const prevById = new Map(previous.map((job) => [job.id, job]));
  const retiredSet = retiredJobIdsByScope.get(scope);
  const parsedRaw = parseProjectImportJobs(rawJobs);
  let parsed: ProjectImportJob[];
  if (source === 'refresh') {
    const mergedFromRefresh = parsedRaw
      .filter((job) => !retiredSet?.has(job.id))
      .map((job) => mergeProjectImportJobState(prevById.get(job.id), job));
    const refreshIds = new Set(mergedFromRefresh.map((job) => job.id));
    const addedDuringRefresh = previous.filter(
      (job) =>
        !refreshIds.has(job.id) &&
        !knownIdsAtRefreshStart?.has(job.id) &&
        !retiredSet?.has(job.id),
    );
    parsed =
      addedDuringRefresh.length > 0
        ? [...mergedFromRefresh, ...addedDuringRefresh].sort((a, b) => b.startedAt - a.startedAt)
        : mergedFromRefresh;
  } else {
    parsed = parsedRaw;
    const incomingIds = new Set(parsed.map((job) => job.id));
    for (const job of parsed) {
      retiredSet?.delete(job.id);
    }
    for (const prev of previous) {
      if (!incomingIds.has(prev.id)) {
        markRetiredJobId(scope, prev.id);
      }
    }
  }
  emitCompletions(deviceId, previous, parsed);
  if (parsed.length === 0) jobsByScope.delete(scope);
  else jobsByScope.set(scope, parsed);
  notify();
}

export function applyProjectImportsSnapshot(
  deviceId: string | null,
  rawJobs: unknown,
  localOwnerStamp?: unknown,
): void {
  if (localOwnerStamp !== undefined && !isDataOwnerPushCurrent(localOwnerStamp)) return;
  if (!ensureOwner()) return;
  applySnapshotInternal(deviceId, rawJobs, 'push');
}

export function removeRemoteDeviceProjectImports(deviceId: string): void {
  const hadJobs = jobsByScope.has(deviceId);
  clearScopeState(deviceId);
  if (hadJobs) notify();
}

export function pruneRemoteDeviceProjectImports(onlineDeviceIds: ReadonlySet<string>): void {
  let removed = false;
  const scopes = new Set<string>([
    ...jobsByScope.keys(),
    ...fullPushVersionByScope.keys(),
    ...inFlightRefreshByScope.keys(),
    ...retiredJobIdsByScope.keys(),
  ]);
  for (const scope of scopes) {
    if (scope === LOCAL_SCOPE || onlineDeviceIds.has(scope)) continue;
    if (jobsByScope.has(scope)) removed = true;
    clearScopeState(scope);
  }
  if (removed) notify();
}

function isBrowserHostClient(): boolean {
  return typeof window !== 'undefined' && window.electronAPI?.hostConnection?.client === 'browser';
}

export function refreshProjectImports(deviceId: string | null): Promise<boolean> {
  const owner = getDataOwnerGeneration();
  if (!ensureOwner(owner)) return Promise.resolve(false);
  if (deviceId) {
    const remoteSnapshot = remoteProjectAliases.getSnapshot().get(deviceId);
    if ((remoteSnapshot?.settingsVersion ?? 0) < HOST_PROJECT_SETTINGS_VERSION_ASYNC_IMPORT) {
      return Promise.resolve(false);
    }
  } else {
    if (isBrowserHostClient()) return Promise.resolve(false);
    if (!window.electronAPI?.localDb?.projectAliases?.listImports) return Promise.resolve(false);
  }
  const scope = scopeKey(deviceId);
  const existing = inFlightRefreshByScope.get(scope);
  if (existing) return existing.promise;

  const pushVersionAtStart = fullPushVersionByScope.get(scope) ?? 0;
  const knownIdsAtStart = new Set((jobsByScope.get(scope) ?? []).map((job) => job.id));
  const token = Symbol('project-import-refresh');
  let settled = false;
  const promise = (async (): Promise<boolean> => {
    try {
      const raw = deviceId
        ? await window.electronAPI.deviceLink.invoke(deviceId, PROJECT_IMPORTS_LIST_CHANNEL, [])
        : await window.electronAPI.localDb.projectAliases.listImports!();
      if (!isDataOwnerGenerationCurrent(owner)) return false;
      if (inFlightRefreshByScope.get(scope)?.token !== token) return false;
      if ((fullPushVersionByScope.get(scope) ?? 0) !== pushVersionAtStart) return true;
      if (!ensureOwner(owner)) return false;
      applySnapshotInternal(deviceId, raw, 'refresh', knownIdsAtStart);
      return true;
    } catch {
      return false;
    } finally {
      settled = true;
      if (inFlightRefreshByScope.get(scope)?.token === token) {
        inFlightRefreshByScope.delete(scope);
      }
    }
  })();

  if (!settled) {
    inFlightRefreshByScope.set(scope, { promise, token });
  }
  return promise;
}

export async function cancelProjectImportJob(
  deviceId: string | null,
  importId: string,
  ownerStamp: { dataOwnerId: string | null; ownerGeneration: number },
): Promise<boolean> {
  const owner = getDataOwnerGeneration();
  if (!ensureOwner(owner) || !ownerStamp.dataOwnerId) return false;
  const localCancel = !deviceId ? window.electronAPI?.localDb?.projectAliases?.cancelImport : undefined;
  if (!deviceId && !localCancel) return false;

  const payload = { importId, ...ownerStamp };
  const reply = (
    deviceId
      ? await window.electronAPI.deviceLink.invoke(deviceId, PROJECT_IMPORTS_CANCEL_CHANNEL, [payload])
      : await localCancel!(payload)
  ) as { ok?: boolean } | undefined;
  if (!isDataOwnerGenerationCurrent(owner)) return false;
  if (reply?.ok !== true) return false;

  const scope = scopeKey(deviceId);
  const current = jobsByScope.get(scope) ?? [];
  const existing = current.find((job) => job.id === importId);
  if (existing && existing.status === 'cloning') {
    const nextJob = mergeProjectImportJobState(existing, {
      ...existing,
      status: 'cancelling',
      updatedAt: Math.max(existing.updatedAt, Date.now()),
    });
    if (nextJob !== existing) {
      jobsByScope.set(
        scope,
        current.map((job) => (job.id === importId ? nextJob : job)),
      );
      notify();
    }
  }
  return true;
}

export async function dismissProjectImportJob(
  deviceId: string | null,
  importId: string,
  ownerStamp: { dataOwnerId: string | null; ownerGeneration: number },
): Promise<boolean> {
  const owner = getDataOwnerGeneration();
  if (!ensureOwner(owner) || !ownerStamp.dataOwnerId) return false;
  const localDismiss = !deviceId ? window.electronAPI?.localDb?.projectAliases?.dismissImport : undefined;
  if (!deviceId && !localDismiss) return false;

  const payload = { importId, ...ownerStamp };
  const reply = (
    deviceId
      ? await window.electronAPI.deviceLink.invoke(deviceId, PROJECT_IMPORTS_DISMISS_CHANNEL, [payload])
      : await localDismiss!(payload)
  ) as { ok?: boolean } | undefined;
  if (!isDataOwnerGenerationCurrent(owner)) return false;
  if (reply?.ok !== true) return false;

  const scope = scopeKey(deviceId);
  markRetiredJobId(scope, importId);
  const current = jobsByScope.get(scope) ?? [];
  if (current.some((job) => job.id === importId)) {
    const next = current.filter((job) => job.id !== importId);
    if (next.length === 0) jobsByScope.delete(scope);
    else jobsByScope.set(scope, next);
    notify();
  }
  return true;
}

export async function retryProjectImportJob(
  deviceId: string | null,
  job: ProjectImportJob,
  ownerStamp: { dataOwnerId: string | null; ownerGeneration: number },
): Promise<ProjectImportJob | null> {
  const owner = getDataOwnerGeneration();
  if (!owner.dataOwnerId || !ownerStamp.dataOwnerId) return null;
  const value: Record<string, unknown> = {
    name: job.name,
  };
  if (job.icon !== null) value.icon = job.icon;
  if (job.directories?.length) value.directories = job.directories;
  if (job.notificationsMuted !== undefined) value.notificationsMuted = job.notificationsMuted;
  const request = {
    create: true,
    asyncImport: true,
    replaceImportId: job.id,
    projectKey: job.explicitDirectory ? `local:${job.explicitDirectory}` : 'local:',
    repositoryUrl: job.repositoryUrl,
    ...(job.shallow ? { shallow: true } : {}),
    field: 'profile' as const,
    value,
    projectGrantScope: crypto.randomUUID(),
    ...ownerStamp,
  };
  const reply = (
    deviceId
      ? await window.electronAPI.deviceLink.invoke(deviceId, PROJECT_SETTINGS_SET_CHANNEL, [request])
      : await window.electronAPI.localDb.projectAliases.updateInfo(request)
  ) as { importJob?: ProjectImportJob } | undefined;
  if (!isDataOwnerGenerationCurrent(owner)) return null;
  if (reply?.importJob) {
    return upsertImportResponse(deviceId, reply.importJob, job.id);
  }
  return null;
}

export function startProjectImportsSubscription(): () => void {
  const cleanups: Array<() => void> = [];
  const localApi = isBrowserHostClient() ? undefined : window.electronAPI?.localDb?.projectAliases;
  if (localApi?.onImportsChanged) {
    cleanups.push(
      localApi.onImportsChanged((payload, ownerStamp) => {
        applyProjectImportsSnapshot(null, payload?.jobs ?? [], ownerStamp);
      }),
    );
    let lastLocalOwnerKey = '';
    const refreshLocalForCurrentOwner = () => {
      const current = getDataOwnerGeneration();
      const key = current.dataOwnerId ? `${current.dataOwnerId}:${current.generation}` : '';
      if (!key || key === lastLocalOwnerKey) {
        if (!key) lastLocalOwnerKey = '';
        return;
      }
      lastLocalOwnerKey = key;
      void refreshProjectImports(null);
    };
    refreshLocalForCurrentOwner();
    cleanups.push(subscribeDataOwnerGeneration(refreshLocalForCurrentOwner));
  }
  const deviceLinkApi = window.electronAPI?.deviceLink;
  if (deviceLinkApi?.onRemotePush) {
    cleanups.push(
      deviceLinkApi.onRemotePush((push, localOwnerStamp) => {
        if (push.channel !== PROJECT_IMPORTS_CHANGED_CHANNEL) return;
        const payload = push.payload as { jobs?: unknown } | undefined;
        applyProjectImportsSnapshot(push.deviceId, payload?.jobs ?? [], localOwnerStamp);
      }),
    );
  }
  return () => {
    for (const cleanup of cleanups) cleanup();
  };
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getAllSnapshot(): readonly ScopedProjectImportJob[] {
  const owner = getDataOwnerGeneration();
  if (!owner.dataOwnerId || !activeOwner || activeOwner.dataOwnerId !== owner.dataOwnerId || activeOwner.generation !== owner.generation) {
    return EMPTY_JOBS;
  }
  return cachedAllJobs;
}

export function useAllProjectImports(): readonly ScopedProjectImportJob[] {
  return useSyncExternalStore(subscribe, getAllSnapshot, () => EMPTY_JOBS);
}

export function formatProjectCloneProgress(
  progress: ProjectCloneProgress | undefined,
  t: TFunction,
): string {
  if (!progress || progress.phase === 'connecting') {
    return t('projectSettings.importProgress.connecting');
  }
  const phaseLabel = t(`projectSettings.importProgress.phase.${progress.phase}`);
  const parts: string[] = [];
  if (progress.percent !== undefined) {
    parts.push(`${phaseLabel} ${progress.percent}%`);
  } else if (progress.done !== undefined && progress.done > 0) {
    parts.push(`${phaseLabel} ${progress.done.toLocaleString()}`);
  } else {
    parts.push(phaseLabel);
  }
  if (progress.bytesText) parts.push(progress.bytesText);
  if (progress.rateText) parts.push(progress.rateText);
  return parts.join(' · ');
}

export function formatProjectImportFailure(
  errorCode: ProjectImportFailureReason | undefined,
  t: TFunction,
): string {
  switch (errorCode) {
    case 'git_missing':
      return t('projectSettings.importErrors.gitMissing');
    case 'stalled_timeout':
      return t('projectSettings.importErrors.stalledTimeout');
    case 'timeout':
      return t('projectSettings.importErrors.timeout');
    case 'auth_failed':
      return t('projectSettings.importErrors.authFailed');
    case 'not_found':
      return t('projectSettings.importErrors.notFound');
    case 'network_error':
      return t('projectSettings.importErrors.networkError');
    case 'disk_full':
      return t('projectSettings.importErrors.diskFull');
    case 'directory_not_empty':
      return t('projectSettings.importErrors.directoryNotEmpty');
    default:
      return t('projectSettings.importErrors.unknown');
  }
}

export function resetProjectImportStoreForTests(): void {
  clearAllState();
  activeOwner = null;
  cachedAllJobs = [];
}
