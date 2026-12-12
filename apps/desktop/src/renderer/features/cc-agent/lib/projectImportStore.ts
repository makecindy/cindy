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
const scopeVersions = new Map<string, number>();
const refreshSeqByScope = new Map<string, number>();
const retiredJobIdsByScope = new Map<string, Set<string>>();
const announcedCompletions = new Set<string>();
const listeners = new Set<() => void>();
const completionListeners = new Set<(event: ProjectImportCompletedEvent) => void>();
let cachedAllJobs: readonly ScopedProjectImportJob[] = [];
const EMPTY_JOBS: readonly ScopedProjectImportJob[] = [];
const MAX_RETIRED_IDS_PER_SCOPE = 64;

function scopeKey(deviceId: string | null): string {
  return deviceId ?? LOCAL_SCOPE;
}

function bumpScopeVersion(scope: string): number {
  const next = (scopeVersions.get(scope) ?? 0) + 1;
  scopeVersions.set(scope, next);
  return next;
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

function clearScopeTracking(scope: string): void {
  refreshSeqByScope.delete(scope);
  retiredJobIdsByScope.delete(scope);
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
      jobsByScope.clear();
      scopeVersions.clear();
      refreshSeqByScope.clear();
      retiredJobIdsByScope.clear();
      announcedCompletions.clear();
      activeOwner = null;
      notify();
    }
    return false;
  }
  if (!activeOwner || !isDataOwnerIdCurrent(activeOwner) || activeOwner.generation !== owner.generation) {
    jobsByScope.clear();
    scopeVersions.clear();
    refreshSeqByScope.clear();
    retiredJobIdsByScope.clear();
    announcedCompletions.clear();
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
    const prev = prevById.get(job.id);
    if (!prev || prev.status === 'completed') continue;
    const key = `${scopeKey(deviceId)}:${job.id}`;
    if (announcedCompletions.has(key)) continue;
    announcedCompletions.add(key);
    const createdDirectory = job.createdProjectKey?.startsWith('local:')
      ? job.createdProjectKey.slice(6)
      : job.directory;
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
  const retired = retiredJobIdsByScope.get(scope)?.has(incoming.id) === true;
  const alreadyCompleted = announcedCompletions.has(completionKey) && incoming.status !== 'completed';
  const hasReplaced =
    replaceImportId !== undefined &&
    replaceImportId !== incoming.id &&
    existingList.some((item) => item.id === replaceImportId);

  if (!existing && (retired || alreadyCompleted)) {
    if (hasReplaced) {
      bumpScopeVersion(scope);
      const remaining = existingList.filter((item) => item.id !== replaceImportId);
      if (remaining.length === 0) jobsByScope.delete(scope);
      else jobsByScope.set(scope, remaining);
      notify();
    }
    return incoming;
  }

  const merged = mergeProjectImportJobState(existing, incoming);
  if (existing && merged === existing && !hasReplaced) {
    return existing;
  }

  bumpScopeVersion(scope);
  if (merged.status === 'completed' && existing && existing.status !== 'completed') {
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

export function upsertProjectImport(deviceId: string | null, job: ProjectImportJob): void {
  upsertImportResponse(deviceId, job);
}

export function applyProjectImportsSnapshot(
  deviceId: string | null,
  rawJobs: unknown,
  localOwnerStamp?: unknown,
): void {
  if (localOwnerStamp !== undefined && !isDataOwnerPushCurrent(localOwnerStamp)) return;
  if (!ensureOwner()) return;
  const scope = scopeKey(deviceId);
  bumpScopeVersion(scope);
  const previous = jobsByScope.get(scope) ?? [];
  const parsed = parseProjectImportJobs(rawJobs);
  const incomingIds = new Set(parsed.map((job) => job.id));
  const retiredSet = retiredJobIdsByScope.get(scope);
  for (const job of parsed) {
    retiredSet?.delete(job.id);
  }
  for (const prev of previous) {
    if (!incomingIds.has(prev.id)) {
      markRetiredJobId(scope, prev.id);
    }
  }
  emitCompletions(deviceId, previous, parsed);
  if (parsed.length === 0) jobsByScope.delete(scope);
  else jobsByScope.set(scope, parsed);
  notify();
}

export function removeRemoteDeviceProjectImports(deviceId: string): void {
  if (!jobsByScope.has(deviceId)) return;
  bumpScopeVersion(deviceId);
  clearScopeTracking(deviceId);
  jobsByScope.delete(deviceId);
  notify();
}

export function pruneRemoteDeviceProjectImports(onlineDeviceIds: ReadonlySet<string>): void {
  let removed = false;
  for (const scope of [...jobsByScope.keys()]) {
    if (scope === LOCAL_SCOPE || onlineDeviceIds.has(scope)) continue;
    bumpScopeVersion(scope);
    clearScopeTracking(scope);
    jobsByScope.delete(scope);
    removed = true;
  }
  if (removed) notify();
}

function isBrowserHostClient(): boolean {
  return typeof window !== 'undefined' && window.electronAPI?.hostConnection?.client === 'browser';
}

export async function refreshProjectImports(
  deviceId: string | null,
  expectedVersion?: number,
): Promise<boolean> {
  const owner = getDataOwnerGeneration();
  if (!owner.dataOwnerId) return false;
  if (deviceId) {
    const remoteSnapshot = remoteProjectAliases.getSnapshot().get(deviceId);
    if ((remoteSnapshot?.settingsVersion ?? 0) < HOST_PROJECT_SETTINGS_VERSION_ASYNC_IMPORT) {
      return false;
    }
  } else {
    if (isBrowserHostClient()) return false;
    if (!window.electronAPI?.localDb?.projectAliases?.listImports) return false;
  }
  const scope = scopeKey(deviceId);
  const targetVersion = expectedVersion ?? (scopeVersions.get(scope) ?? 0);
  if ((scopeVersions.get(scope) ?? 0) !== targetVersion) return true;
  const requestSeq = (refreshSeqByScope.get(scope) ?? 0) + 1;
  refreshSeqByScope.set(scope, requestSeq);
  try {
    const raw = deviceId
      ? await window.electronAPI.deviceLink.invoke(deviceId, PROJECT_IMPORTS_LIST_CHANNEL, [])
      : await window.electronAPI.localDb.projectAliases.listImports!();
    if (!isDataOwnerGenerationCurrent(owner)) return false;
    if ((scopeVersions.get(scope) ?? 0) !== targetVersion) return true;
    if (refreshSeqByScope.get(scope) !== requestSeq) return true;
    applyProjectImportsSnapshot(deviceId, raw);
    return true;
  } catch {
    return false;
  }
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

  const scope = scopeKey(deviceId);
  const current = jobsByScope.get(scope) ?? [];
  const previousJob = current.find((job) => job.id === importId);
  const optimisticallyUpdated = previousJob?.status === 'cloning';
  const versionAtStart = optimisticallyUpdated
    ? bumpScopeVersion(scope)
    : (scopeVersions.get(scope) ?? 0);
  if (optimisticallyUpdated) {
    jobsByScope.set(
      scope,
      current.map((job) =>
        job.id === importId && job.status === 'cloning'
          ? { ...job, status: 'cancelling', updatedAt: Date.now() }
          : job,
      ),
    );
    notify();
  }

  const restoreIfUnchanged = () => {
    if (
      !optimisticallyUpdated ||
      !previousJob ||
      !isDataOwnerGenerationCurrent(owner) ||
      (scopeVersions.get(scope) ?? 0) !== versionAtStart
    ) {
      return;
    }
    const list = jobsByScope.get(scope) ?? [];
    jobsByScope.set(
      scope,
      list.map((job) => (job.id === importId ? previousJob : job)),
    );
    notify();
  };

  const payload = { importId, ...ownerStamp };
  try {
    const reply = (
      deviceId
        ? await window.electronAPI.deviceLink.invoke(deviceId, PROJECT_IMPORTS_CANCEL_CHANNEL, [payload])
        : await localCancel!(payload)
    ) as { ok?: boolean } | undefined;
    if (!isDataOwnerGenerationCurrent(owner)) return false;
    if (reply?.ok === true) return true;
    if ((scopeVersions.get(scope) ?? 0) === versionAtStart) {
      await refreshProjectImports(deviceId, versionAtStart);
      restoreIfUnchanged();
    }
    return false;
  } catch (error) {
    restoreIfUnchanged();
    if (isDataOwnerGenerationCurrent(owner) && (scopeVersions.get(scope) ?? 0) === versionAtStart) {
      void refreshProjectImports(deviceId, versionAtStart);
    }
    throw error;
  }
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

  const scope = scopeKey(deviceId);
  const current = jobsByScope.get(scope) ?? [];
  const previousJob = current.find((job) => job.id === importId);
  const versionAtStart = previousJob ? bumpScopeVersion(scope) : (scopeVersions.get(scope) ?? 0);
  if (previousJob) {
    const next = current.filter((job) => job.id !== importId);
    if (next.length === 0) jobsByScope.delete(scope);
    else jobsByScope.set(scope, next);
    notify();
  }

  const restoreIfUnchanged = () => {
    if (
      !previousJob ||
      !isDataOwnerGenerationCurrent(owner) ||
      (scopeVersions.get(scope) ?? 0) !== versionAtStart
    ) {
      return;
    }
    const list = jobsByScope.get(scope) ?? [];
    if (!list.some((job) => job.id === importId)) {
      jobsByScope.set(
        scope,
        [previousJob, ...list].sort((a, b) => b.startedAt - a.startedAt),
      );
      notify();
    }
  };

  const payload = { importId, ...ownerStamp };
  try {
    const reply = (
      deviceId
        ? await window.electronAPI.deviceLink.invoke(deviceId, PROJECT_IMPORTS_DISMISS_CHANNEL, [payload])
        : await localDismiss!(payload)
    ) as { ok?: boolean } | undefined;
    if (!isDataOwnerGenerationCurrent(owner)) return false;
    if (reply?.ok === true) return true;
    if ((scopeVersions.get(scope) ?? 0) === versionAtStart) {
      await refreshProjectImports(deviceId, versionAtStart);
      restoreIfUnchanged();
    }
    return false;
  } catch (error) {
    restoreIfUnchanged();
    if (isDataOwnerGenerationCurrent(owner) && (scopeVersions.get(scope) ?? 0) === versionAtStart) {
      void refreshProjectImports(deviceId, versionAtStart);
    }
    throw error;
  }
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
  jobsByScope.clear();
  scopeVersions.clear();
  refreshSeqByScope.clear();
  retiredJobIdsByScope.clear();
  announcedCompletions.clear();
  activeOwner = null;
  cachedAllJobs = [];
}
