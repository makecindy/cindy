import { useMemo, useSyncExternalStore } from 'react';
import type { TFunction } from 'i18next';
import {
  HOST_PROJECT_SETTINGS_VERSION_ASYNC_IMPORT,
  PROJECT_IMPORTS_CANCEL_CHANNEL,
  PROJECT_IMPORTS_DISMISS_CHANNEL,
  PROJECT_IMPORTS_LIST_CHANNEL,
  PROJECT_SETTINGS_SET_CHANNEL,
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
const deviceVersions = new Map<string, number>();
const announcedCompletions = new Set<string>();
const listeners = new Set<() => void>();
const completionListeners = new Set<(event: MobileProjectImportCompletedEvent) => void>();
let cachedAllJobs: readonly ScopedMobileProjectImportJob[] = [];
const EMPTY_JOBS: readonly ScopedMobileProjectImportJob[] = [];

function bumpDeviceVersion(deviceId: string): number {
  const next = (deviceVersions.get(deviceId) ?? 0) + 1;
  deviceVersions.set(deviceId, next);
  return next;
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
      jobsByDevice.clear();
      deviceVersions.clear();
      announcedCompletions.clear();
      activeOwner = null;
      notify();
    }
    return false;
  }
  if (!activeOwner || !isMobileAuthOwnerCurrent(activeOwner)) {
    jobsByDevice.clear();
    deviceVersions.clear();
    announcedCompletions.clear();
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
    const prev = prevById.get(job.id);
    if (!prev || prev.status === 'completed') continue;
    const key = `${deviceId}:${job.id}`;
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

export function subscribeMobileProjectImportCompletion(
  listener: (event: MobileProjectImportCompletedEvent) => void,
): () => void {
  completionListeners.add(listener);
  return () => {
    completionListeners.delete(listener);
  };
}

export function upsertMobileProjectImport(deviceId: string, job: ProjectImportJob): void {
  if (!deviceId || !ensureOwner()) return;
  bumpDeviceVersion(deviceId);
  const existing = jobsByDevice.get(deviceId) ?? [];
  jobsByDevice.set(deviceId, [job, ...existing.filter((item) => item.id !== job.id)]);
  notify();
}

export function applyMobileProjectImportsSnapshot(deviceId: string, rawJobs: unknown): void {
  if (!deviceId || !ensureOwner()) return;
  bumpDeviceVersion(deviceId);
  const previous = jobsByDevice.get(deviceId) ?? [];
  const parsed = parseProjectImportJobs(rawJobs);
  emitCompletions(deviceId, previous, parsed);
  if (parsed.length === 0) jobsByDevice.delete(deviceId);
  else jobsByDevice.set(deviceId, parsed);
  notify();
}

export function removeMobileDeviceProjectImports(deviceId: string): void {
  if (!jobsByDevice.has(deviceId)) return;
  bumpDeviceVersion(deviceId);
  jobsByDevice.delete(deviceId);
  notify();
}

export async function refreshMobileProjectImports(
  deviceId: string,
  invoke: MobileProjectImportInvoke,
): Promise<boolean> {
  const owner = getMobileAuthOwner();
  if (!deviceId || !owner.accountKey) return false;
  const snapshot = remoteProjectAliasesSnapshot().get(deviceId);
  if ((snapshot?.settingsVersion ?? 0) < HOST_PROJECT_SETTINGS_VERSION_ASYNC_IMPORT) {
    return false;
  }
  try {
    const raw = await invoke(deviceId, PROJECT_IMPORTS_LIST_CHANNEL, [], { background: true });
    if (!isMobileAuthOwnerCurrent(owner)) return false;
    applyMobileProjectImportsSnapshot(deviceId, raw);
    return true;
  } catch {
    return false;
  }
}

export async function cancelMobileProjectImportJob(
  deviceId: string,
  importId: string,
  invoke: MobileProjectImportInvoke,
  ownerStamp: { dataOwnerId: string | null; ownerGeneration: number },
): Promise<boolean> {
  const owner = getMobileAuthOwner();
  if (!deviceId || !ensureOwner(owner) || !ownerStamp.dataOwnerId) return false;
  const versionAtStart = deviceVersions.get(deviceId) ?? 0;
  const current = jobsByDevice.get(deviceId) ?? [];
  const previousJob = current.find((job) => job.id === importId);
  const optimisticallyUpdated = previousJob?.status === 'cloning';
  if (optimisticallyUpdated) {
    jobsByDevice.set(
      deviceId,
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
      !isMobileAuthOwnerCurrent(owner) ||
      (deviceVersions.get(deviceId) ?? 0) !== versionAtStart
    ) {
      return;
    }
    const list = jobsByDevice.get(deviceId) ?? [];
    jobsByDevice.set(
      deviceId,
      list.map((job) => (job.id === importId ? previousJob : job)),
    );
    notify();
  };

  try {
    const reply = (await invoke(deviceId, PROJECT_IMPORTS_CANCEL_CHANNEL, [
      { importId, ...ownerStamp },
    ])) as { ok?: boolean } | undefined;
    if (!isMobileAuthOwnerCurrent(owner)) return false;
    if (reply?.ok === true) return true;
    if ((deviceVersions.get(deviceId) ?? 0) === versionAtStart) {
      await refreshMobileProjectImports(deviceId, invoke);
      restoreIfUnchanged();
    }
    return false;
  } catch (error) {
    restoreIfUnchanged();
    if (isMobileAuthOwnerCurrent(owner)) {
      void refreshMobileProjectImports(deviceId, invoke);
    }
    throw error;
  }
}

export async function dismissMobileProjectImportJob(
  deviceId: string,
  importId: string,
  invoke: MobileProjectImportInvoke,
  ownerStamp: { dataOwnerId: string | null; ownerGeneration: number },
): Promise<boolean> {
  const owner = getMobileAuthOwner();
  if (!deviceId || !ensureOwner(owner) || !ownerStamp.dataOwnerId) return false;
  const versionAtStart = deviceVersions.get(deviceId) ?? 0;
  const current = jobsByDevice.get(deviceId) ?? [];
  const previousJob = current.find((job) => job.id === importId);
  if (previousJob) {
    const next = current.filter((job) => job.id !== importId);
    if (next.length === 0) jobsByDevice.delete(deviceId);
    else jobsByDevice.set(deviceId, next);
    notify();
  }

  const restoreIfUnchanged = () => {
    if (
      !previousJob ||
      !isMobileAuthOwnerCurrent(owner) ||
      (deviceVersions.get(deviceId) ?? 0) !== versionAtStart
    ) {
      return;
    }
    const list = jobsByDevice.get(deviceId) ?? [];
    if (!list.some((job) => job.id === importId)) {
      jobsByDevice.set(
        deviceId,
        [previousJob, ...list].sort((a, b) => b.startedAt - a.startedAt),
      );
      notify();
    }
  };

  try {
    const reply = (await invoke(deviceId, PROJECT_IMPORTS_DISMISS_CHANNEL, [
      { importId, ...ownerStamp },
    ])) as { ok?: boolean } | undefined;
    if (!isMobileAuthOwnerCurrent(owner)) return false;
    if (reply?.ok === true) return true;
    if ((deviceVersions.get(deviceId) ?? 0) === versionAtStart) {
      await refreshMobileProjectImports(deviceId, invoke);
      restoreIfUnchanged();
    }
    return false;
  } catch (error) {
    restoreIfUnchanged();
    if (isMobileAuthOwnerCurrent(owner)) {
      void refreshMobileProjectImports(deviceId, invoke);
    }
    throw error;
  }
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
    bumpDeviceVersion(deviceId);
    const current = jobsByDevice.get(deviceId) ?? [];
    jobsByDevice.set(deviceId, [
      reply.importJob,
      ...current.filter((item) => item.id !== job.id && item.id !== reply.importJob!.id),
    ]);
    notify();
    return reply.importJob;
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
  jobsByDevice.clear();
  deviceVersions.clear();
  announcedCompletions.clear();
  activeOwner = null;
  cachedAllJobs = [];
}
