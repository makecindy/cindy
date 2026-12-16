import { useMemo, useSyncExternalStore } from 'react';
import type { TFunction } from 'i18next';
import {
  HOST_PROJECT_SETTINGS_VERSION_ASYNC_IMPORT,
  PROJECT_IMPORTS_CANCEL_CHANNEL,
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
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
  type MobileAuthOwnerGeneration,
} from '@/auth/authOwnerGeneration';
import { remoteProjectAliasesSnapshot } from './remoteProjectAliases';

const MAX_RETIRED_IDS_PER_DEVICE = 64;
const MAX_COMPLETED_RECORDS = 128;

export interface ScopedMobileProjectImportJob {
  deviceId: string;
  job: ProjectImportJob;
}

export interface MobileProjectImportCompletedEvent {
  deviceId: string;
  job: ProjectImportJob;
  createdDirectory: string;
}

export type MobileProjectImportInvoke = (
  deviceId: string,
  channel: string,
  args: unknown[],
  options?: { background?: boolean },
) => Promise<unknown>;

let activeOwner: MobileAuthOwnerGeneration | null = null;
const jobsByDevice = new Map<string, ProjectImportJob[]>();
const fullPushVersionByDevice = new Map<string, number>();
const inFlightRefreshByDevice = new Map<string, { promise: Promise<boolean>; token: symbol }>();
const retiredJobIdsByDevice = new Map<string, Set<string>>();
const completedDirectoryByKey = new Map<string, string>();
const announcedCompletions = new Set<string>();
const listeners = new Set<() => void>();
const completionListeners = new Set<(event: MobileProjectImportCompletedEvent) => void>();
let cachedAllJobs: readonly ScopedMobileProjectImportJob[] = [];
const EMPTY_JOBS: readonly ScopedMobileProjectImportJob[] = [];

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

function markRetiredJobId(deviceId: string, jobId: string): void {
  let set = retiredJobIdsByDevice.get(deviceId);
  if (!set) {
    set = new Set<string>();
    retiredJobIdsByDevice.set(deviceId, set);
  }
  set.delete(jobId);
  set.add(jobId);
  while (set.size > MAX_RETIRED_IDS_PER_DEVICE) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

function clearDeviceState(deviceId: string): void {
  fullPushVersionByDevice.delete(deviceId);
  inFlightRefreshByDevice.delete(deviceId);
  retiredJobIdsByDevice.delete(deviceId);
  jobsByDevice.delete(deviceId);
}

function clearAllState(): void {
  jobsByDevice.clear();
  fullPushVersionByDevice.clear();
  inFlightRefreshByDevice.clear();
  retiredJobIdsByDevice.clear();
  completedDirectoryByKey.clear();
  announcedCompletions.clear();
}

function rebuildAllSnapshot(): void {
  const next: ScopedMobileProjectImportJob[] = [];
  for (const [deviceId, list] of jobsByDevice) {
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

function ensureOwner(owner = getMobileAuthOwner()): boolean {
  if (!owner.accountKey) {
    if (jobsByDevice.size > 0 || activeOwner !== null) {
      clearAllState();
      activeOwner = null;
      notify();
    }
    return false;
  }
  if (!activeOwner || !isMobileAuthOwnerCurrent(activeOwner)) {
    clearAllState();
    activeOwner = owner;
    notify();
  }
  return true;
}

subscribeMobileAuthOwner(() => {
  ensureOwner();
});

function emitCompletions(
  deviceId: string,
  previous: readonly ProjectImportJob[],
  incoming: readonly ProjectImportJob[],
): void {
  const prevById = new Map(previous.map((job) => [job.id, job]));
  for (const job of incoming) {
    if (job.status !== 'completed') continue;
    const key = `${deviceId}:${job.id}`;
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

export function subscribeMobileProjectImportCompletion(
  listener: (event: MobileProjectImportCompletedEvent) => void,
): () => void {
  completionListeners.add(listener);
  return () => {
    completionListeners.delete(listener);
  };
}

function upsertMobileImportResponse(
  deviceId: string,
  incoming: ProjectImportJob,
  replaceImportId?: string,
): ProjectImportJob | null {
  if (!deviceId || !ensureOwner()) return null;
  const existingList = jobsByDevice.get(deviceId) ?? [];
  const existing = existingList.find((item) => item.id === incoming.id);
  const completionKey = `${deviceId}:${incoming.id}`;
  const completedDir = completedDirectoryByKey.get(completionKey);
  const retired = retiredJobIdsByDevice.get(deviceId)?.has(incoming.id) === true;
  if (replaceImportId !== undefined && replaceImportId !== incoming.id) {
    markRetiredJobId(deviceId, replaceImportId);
  }
  const hasReplaced =
    replaceImportId !== undefined &&
    replaceImportId !== incoming.id &&
    existingList.some((item) => item.id === replaceImportId);

  if (!existing && (retired || completedDir !== undefined)) {
    if (hasReplaced) {
      const remaining = existingList.filter((item) => item.id !== replaceImportId);
      if (remaining.length === 0) jobsByDevice.delete(deviceId);
      else jobsByDevice.set(deviceId, remaining);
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
  jobsByDevice.set(
    deviceId,
    [merged, ...rest].sort((a, b) => b.startedAt - a.startedAt),
  );
  notify();
  return merged;
}

export function upsertMobileProjectImport(
  deviceId: string,
  job: ProjectImportJob,
): ProjectImportJob | null {
  return upsertMobileImportResponse(deviceId, job);
}

function applyMobileSnapshotInternal(
  deviceId: string,
  rawJobs: unknown,
  source: 'push' | 'refresh',
  knownIdsAtRefreshStart?: ReadonlySet<string>,
): void {
  if (source === 'push') {
    fullPushVersionByDevice.set(deviceId, (fullPushVersionByDevice.get(deviceId) ?? 0) + 1);
  }
  const previous = jobsByDevice.get(deviceId) ?? [];
  const prevById = new Map(previous.map((job) => [job.id, job]));
  const retiredSet = retiredJobIdsByDevice.get(deviceId);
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
        markRetiredJobId(deviceId, prev.id);
      }
    }
  }
  emitCompletions(deviceId, previous, parsed);
  if (parsed.length === 0) jobsByDevice.delete(deviceId);
  else jobsByDevice.set(deviceId, parsed);
  notify();
}

export function applyMobileProjectImportsSnapshot(deviceId: string, rawJobs: unknown): void {
  if (!deviceId || !ensureOwner()) return;
  applyMobileSnapshotInternal(deviceId, rawJobs, 'push');
}

export function removeMobileDeviceProjectImports(deviceId: string): void {
  const hadJobs = jobsByDevice.has(deviceId);
  clearDeviceState(deviceId);
  if (hadJobs) notify();
}

export function refreshMobileProjectImports(
  deviceId: string,
  invoke: MobileProjectImportInvoke,
): Promise<boolean> {
  const owner = getMobileAuthOwner();
  if (!deviceId || !ensureOwner(owner)) return Promise.resolve(false);
  const snapshot = remoteProjectAliasesSnapshot().get(deviceId);
  if ((snapshot?.settingsVersion ?? 0) < HOST_PROJECT_SETTINGS_VERSION_ASYNC_IMPORT) {
    return Promise.resolve(false);
  }
  const existing = inFlightRefreshByDevice.get(deviceId);
  if (existing) return existing.promise;

  const pushVersionAtStart = fullPushVersionByDevice.get(deviceId) ?? 0;
  const knownIdsAtStart = new Set((jobsByDevice.get(deviceId) ?? []).map((job) => job.id));
  const token = Symbol('mobile-project-import-refresh');
  let settled = false;
  const promise = (async (): Promise<boolean> => {
    try {
      const raw = await invoke(deviceId, PROJECT_IMPORTS_LIST_CHANNEL, [], { background: true });
      if (!isMobileAuthOwnerCurrent(owner)) return false;
      if (inFlightRefreshByDevice.get(deviceId)?.token !== token) return false;
      if ((fullPushVersionByDevice.get(deviceId) ?? 0) !== pushVersionAtStart) return true;
      if (!ensureOwner(owner)) return false;
      applyMobileSnapshotInternal(deviceId, raw, 'refresh', knownIdsAtStart);
      return true;
    } catch {
      return false;
    } finally {
      settled = true;
      if (inFlightRefreshByDevice.get(deviceId)?.token === token) {
        inFlightRefreshByDevice.delete(deviceId);
      }
    }
  })();

  if (!settled) {
    inFlightRefreshByDevice.set(deviceId, { promise, token });
  }
  return promise;
}

export async function cancelMobileProjectImportJob(
  deviceId: string,
  importId: string,
  invoke: MobileProjectImportInvoke,
  ownerStamp: { dataOwnerId: string | null; ownerGeneration: number },
): Promise<boolean> {
  const owner = getMobileAuthOwner();
  if (!deviceId || !ensureOwner(owner) || !ownerStamp.dataOwnerId) return false;

  const reply = (await invoke(deviceId, PROJECT_IMPORTS_CANCEL_CHANNEL, [
    { importId, ...ownerStamp },
  ])) as { ok?: boolean } | undefined;
  if (!isMobileAuthOwnerCurrent(owner)) return false;
  if (reply?.ok !== true) return false;

  const current = jobsByDevice.get(deviceId) ?? [];
  const existing = current.find((job) => job.id === importId);
  if (existing && existing.status === 'cloning') {
    const nextJob = mergeProjectImportJobState(existing, {
      ...existing,
      status: 'cancelling',
      updatedAt: Math.max(existing.updatedAt, Date.now()),
    });
    if (nextJob !== existing) {
      jobsByDevice.set(
        deviceId,
        current.map((job) => (job.id === importId ? nextJob : job)),
      );
      notify();
    }
  }
  return true;
}

export async function dismissMobileProjectImportJob(
  deviceId: string,
  importId: string,
  invoke: MobileProjectImportInvoke,
  ownerStamp: { dataOwnerId: string | null; ownerGeneration: number },
): Promise<boolean> {
  const owner = getMobileAuthOwner();
  if (!deviceId || !ensureOwner(owner) || !ownerStamp.dataOwnerId) return false;

  const reply = (await invoke(deviceId, PROJECT_IMPORTS_DISMISS_CHANNEL, [
    { importId, ...ownerStamp },
  ])) as { ok?: boolean } | undefined;
  if (!isMobileAuthOwnerCurrent(owner)) return false;
  if (reply?.ok !== true) return false;

  markRetiredJobId(deviceId, importId);
  const current = jobsByDevice.get(deviceId) ?? [];
  if (current.some((job) => job.id === importId)) {
    const next = current.filter((job) => job.id !== importId);
    if (next.length === 0) jobsByDevice.delete(deviceId);
    else jobsByDevice.set(deviceId, next);
    notify();
  }
  return true;
}

export async function retryMobileProjectImportJob(
  deviceId: string,
  job: ProjectImportJob,
  invoke: MobileProjectImportInvoke,
  ownerStamp: { dataOwnerId: string | null; ownerGeneration: number },
): Promise<ProjectImportJob | null> {
  const owner = getMobileAuthOwner();
  if (!deviceId || !owner.accountKey || !ownerStamp.dataOwnerId) return null;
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
    ...ownerStamp,
  };
  const reply = (await invoke(deviceId, PROJECT_SETTINGS_SET_CHANNEL, [request])) as
    | { importJob?: ProjectImportJob }
    | undefined;
  if (!isMobileAuthOwnerCurrent(owner)) return null;
  if (reply?.importJob) {
    return upsertMobileImportResponse(deviceId, reply.importJob, job.id);
  }
  return null;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getAllSnapshot(): readonly ScopedMobileProjectImportJob[] {
  const owner = getMobileAuthOwner();
  if (!owner.accountKey || !activeOwner || !isMobileAuthOwnerCurrent(activeOwner)) {
    return EMPTY_JOBS;
  }
  return cachedAllJobs;
}

export function useMobileProjectImports(
  deviceId?: string | null,
): readonly ScopedMobileProjectImportJob[] {
  const all = useSyncExternalStore(subscribe, getAllSnapshot, () => EMPTY_JOBS);
  return useMemo(() => {
    if (!deviceId) return all;
    return all.filter((entry) => entry.deviceId === deviceId);
  }, [all, deviceId]);
}

export function formatMobileProjectCloneProgress(
  progress: ProjectCloneProgress | undefined,
  t: TFunction,
): string {
  if (!progress || progress.phase === 'connecting') {
    return t('settings.projectInfo.importProgress.connecting');
  }
  const phaseLabel = t(`settings.projectInfo.importProgress.phase.${progress.phase}`);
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

export function formatMobileProjectImportFailure(
  errorCode: ProjectImportFailureReason | undefined,
  t: TFunction,
): string {
  switch (errorCode) {
    case 'git_missing':
      return t('settings.projectInfo.importErrors.gitMissing');
    case 'stalled_timeout':
      return t('settings.projectInfo.importErrors.stalledTimeout');
    case 'timeout':
      return t('settings.projectInfo.importErrors.timeout');
    case 'auth_failed':
      return t('settings.projectInfo.importErrors.authFailed');
    case 'not_found':
      return t('settings.projectInfo.importErrors.notFound');
    case 'network_error':
      return t('settings.projectInfo.importErrors.networkError');
    case 'disk_full':
      return t('settings.projectInfo.importErrors.diskFull');
    case 'directory_not_empty':
      return t('settings.projectInfo.importErrors.directoryNotEmpty');
    default:
      return t('settings.projectInfo.importErrors.unknown');
  }
}

export function resetMobileProjectImportStoreForTests(): void {
  clearAllState();
  activeOwner = null;
  cachedAllJobs = [];
}
