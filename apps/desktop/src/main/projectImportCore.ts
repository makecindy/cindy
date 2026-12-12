import { randomUUID } from 'node:crypto';
import {
  type ProjectCloneProgress,
  type ProjectDirectory,
  type ProjectImportFailureReason,
  type ProjectImportJob,
  projectDirectoryName,
} from '@cindy/maker-shared/project-alias-sync';
import type { DataOwnerPushStamp } from '../shared/dataOwnerPush.js';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from './appSessionState.js';
import { createLogger } from './logger.js';
import {
  classifyCloneError,
  runReservedRepositoryClone,
  type ProjectCreationDeps,
  type ReservedProjectImport,
} from './projectCreation.js';
import { GitRunError, runGit } from './git-review/gitRunner.js';
import { requireObject, throwIpcError } from './utils/ipcValidate.js';

const log = createLogger('project-import');

const MAX_CONCURRENT_IMPORTS = 5;
const MAX_STORED_JOBS = 24;
const PROGRESS_THROTTLE_MS = 250;
const COMPLETED_JOB_TTL_MS = 60_000;

interface InternalImportEntry {
  owner: DataOwnerPushStamp;
  job: ProjectImportJob;
  controller: AbortController | null;
  cleanup: (() => Promise<void>) | null;
  lastProgressEmitAt: number;
  completionPromise: Promise<void> | null;
}

export interface ProjectImportChangeEvent {
  ownerStamp: DataOwnerPushStamp;
  jobs: readonly ProjectImportJob[];
}

export interface ProjectImportRegisteredEvent {
  ownerStamp: DataOwnerPushStamp;
  createdProjectKey: string;
}

const entries = new Map<string, InternalImportEntry>();
const changeListeners = new Set<(event: ProjectImportChangeEvent) => void>();
const registeredListeners = new Set<(event: ProjectImportRegisteredEvent) => void>();

function sameOwner(a: DataOwnerPushStamp, b: DataOwnerPushStamp): boolean {
  return Boolean(
    a.dataOwnerId &&
      a.dataOwnerId === b.dataOwnerId &&
      a.ownerGeneration === b.ownerGeneration,
  );
}

function isOwnerStillCurrent(owner: DataOwnerPushStamp): boolean {
  if (isAppSessionBoundaryPending() || !owner.dataOwnerId) return false;
  return sameOwner(owner, getActiveDataOwnerPushStamp());
}

function snapshotJobsForOwner(owner: DataOwnerPushStamp, now = Date.now()): ProjectImportJob[] {
  const result: ProjectImportJob[] = [];
  for (const [id, entry] of entries) {
    if (!sameOwner(entry.owner, owner)) continue;
    if (
      entry.job.status === 'completed' &&
      entry.job.finishedAt !== undefined &&
      now - entry.job.finishedAt > COMPLETED_JOB_TTL_MS
    ) {
      entries.delete(id);
      continue;
    }
    result.push({
      ...entry.job,
      ...(entry.job.progress ? { progress: { ...entry.job.progress } } : {}),
    });
  }
  result.sort((a, b) => b.startedAt - a.startedAt);
  return result;
}

function pruneOverflowForOwner(owner: DataOwnerPushStamp): void {
  const owned = [...entries.values()]
    .filter((entry) => sameOwner(entry.owner, owner))
    .sort((a, b) => a.job.updatedAt - b.job.updatedAt);
  let excess = owned.length - MAX_STORED_JOBS;
  for (const entry of owned) {
    if (excess <= 0) break;
    if (entry.job.status === 'cloning' || entry.job.status === 'cancelling') continue;
    entries.delete(entry.job.id);
    excess -= 1;
  }
}

function emitChanged(owner: DataOwnerPushStamp): void {
  const jobs = snapshotJobsForOwner(owner);
  for (const listener of changeListeners) {
    try {
      listener({ ownerStamp: owner, jobs });
    } catch {
    }
  }
}

function emitRegistered(owner: DataOwnerPushStamp, createdProjectKey: string): void {
  for (const listener of registeredListeners) {
    try {
      listener({ ownerStamp: owner, createdProjectKey });
    } catch {
    }
  }
}

export function subscribeProjectImportsChanged(
  listener: (event: ProjectImportChangeEvent) => void,
): () => void {
  changeListeners.add(listener);
  return () => {
    changeListeners.delete(listener);
  };
}

export function subscribeProjectImportRegistered(
  listener: (event: ProjectImportRegisteredEvent) => void,
): () => void {
  registeredListeners.add(listener);
  return () => {
    registeredListeners.delete(listener);
  };
}

export function listProjectImports(): ProjectImportJob[] {
  const owner = getActiveDataOwnerPushStamp();
  if (!owner.dataOwnerId || isAppSessionBoundaryPending()) return [];
  return snapshotJobsForOwner(owner);
}

function parseImportActionInput(input: unknown): {
  importId: string;
  owner: DataOwnerPushStamp;
} {
  const body = requireObject(input, 'input');
  const importId = typeof body.importId === 'string' ? body.importId.trim() : '';
  if (!importId || importId.length > 128) {
    throwIpcError('INVALID_PARAMS', 'Invalid project import identifier');
  }
  const current = getActiveDataOwnerPushStamp();
  if (
    isAppSessionBoundaryPending() ||
    !current.dataOwnerId ||
    body.dataOwnerId !== current.dataOwnerId ||
    body.ownerGeneration !== current.ownerGeneration
  ) {
    throwIpcError('PRECONDITION_FAILED', 'Project account changed');
  }
  return { importId, owner: current };
}

export function cancelProjectImport(input: unknown): { ok: boolean } {
  const { importId, owner } = parseImportActionInput(input);
  const entry = entries.get(importId);
  if (!entry || !sameOwner(entry.owner, owner)) return { ok: false };
  if (entry.job.status !== 'cloning' && entry.job.status !== 'cancelling') {
    return { ok: false };
  }
  if (entry.job.status === 'cloning') {
    entry.job = {
      ...entry.job,
      status: 'cancelling',
      updatedAt: Date.now(),
    };
    emitChanged(owner);
  }
  entry.controller?.abort();
  return { ok: true };
}

export function dismissProjectImport(input: unknown): { ok: boolean } {
  const { importId, owner } = parseImportActionInput(input);
  const entry = entries.get(importId);
  if (!entry || !sameOwner(entry.owner, owner)) return { ok: false };
  if (entry.job.status === 'cloning' || entry.job.status === 'cancelling') {
    return { ok: false };
  }
  entries.delete(importId);
  emitChanged(owner);
  return { ok: true };
}

export async function abortAllProjectImports(): Promise<void> {
  const pending: Promise<void>[] = [];
  for (const entry of entries.values()) {
    if (entry.controller && !entry.controller.signal.aborted) {
      entry.controller.abort();
    }
    if (entry.completionPromise) {
      pending.push(entry.completionPromise);
    }
  }
  if (pending.length) {
    await Promise.allSettled(pending);
  }
}

export function resetProjectImportsForTests(): void {
  for (const entry of entries.values()) {
    entry.controller?.abort();
  }
  entries.clear();
}

export interface StartAsyncProjectImportInput {
  owner: DataOwnerPushStamp;
  reserved: ReservedProjectImport;
  name?: string;
  icon?: string | null;
  explicitDirectory?: string;
  directories?: readonly ProjectDirectory[];
  notificationsMuted?: boolean;
  shallow?: boolean;
  replaceImportId?: string;
  assertBackgroundCurrent: () => void;
  finalize: () => Promise<{ createdProjectKey?: string }>;
  deps?: Pick<ProjectCreationDeps, 'git'>;
}

export function startAsyncProjectImport(input: StartAsyncProjectImportInput): ProjectImportJob {
  const { owner, reserved } = input;
  if (!reserved.repository) {
    throwIpcError('INVALID_PARAMS', 'Repository URL is required for async import');
  }
  const activeCount = [...entries.values()].filter(
    (entry) =>
      sameOwner(entry.owner, owner) &&
      (entry.job.status === 'cloning' || entry.job.status === 'cancelling'),
  ).length;
  if (activeCount >= MAX_CONCURRENT_IMPORTS) {
    throwIpcError('PRECONDITION_FAILED', 'Too many repository imports are already running');
  }
  if (input.replaceImportId) {
    const previous = entries.get(input.replaceImportId);
    if (
      previous &&
      sameOwner(previous.owner, owner) &&
      previous.job.status !== 'cloning' &&
      previous.job.status !== 'cancelling'
    ) {
      entries.delete(input.replaceImportId);
    }
  }

  const now = Date.now();
  const id = randomUUID();
  const displayName =
    input.name?.trim() || reserved.repository.name || projectDirectoryName(reserved.directory);
  const controller = new AbortController();
  const job: ProjectImportJob = {
    id,
    name: displayName,
    icon: input.icon ?? null,
    repositoryUrl: reserved.repository.url,
    directory: reserved.directory,
    ...(input.explicitDirectory ? { explicitDirectory: input.explicitDirectory } : {}),
    ...(input.directories?.length ? { directories: input.directories } : {}),
    ...(input.notificationsMuted !== undefined
      ? { notificationsMuted: input.notificationsMuted }
      : {}),
    ...(input.shallow === true ? { shallow: true } : {}),
    status: 'cloning',
    startedAt: now,
    updatedAt: now,
    progress: { phase: 'connecting' },
  };
  const entry: InternalImportEntry = {
    owner,
    job,
    controller,
    cleanup: reserved.cleanup,
    lastProgressEmitAt: 0,
    completionPromise: null,
  };
  entries.set(id, entry);
  pruneOverflowForOwner(owner);
  emitChanged(owner);

  const safeCleanup = async () => {
    const cleanup = entry.cleanup;
    entry.cleanup = null;
    if (!cleanup) return;
    try {
      await cleanup();
    } catch (cleanupError) {
      const busy = (cleanupError as NodeJS.ErrnoException).code === 'EBUSY';
      log.warn('Could not clean up the allocated directory after async project import failed', {
        busy,
      });
    }
  };

  const onProgress = (progress: ProjectCloneProgress) => {
    if (entries.get(id) !== entry) return;
    if (entry.job.status !== 'cloning') return;
    const prev = entry.job.progress;
    const phaseChanged = prev?.phase !== progress.phase;
    const finishedPhase = progress.percent === 100 && prev?.percent !== 100;
    const nowMs = Date.now();
    entry.job = {
      ...entry.job,
      progress,
      updatedAt: nowMs,
    };
    if (phaseChanged || finishedPhase || nowMs - entry.lastProgressEmitAt >= PROGRESS_THROTTLE_MS) {
      entry.lastProgressEmitAt = nowMs;
      emitChanged(owner);
    }
  };

  const run = async () => {
    try {
      await runReservedRepositoryClone(
        reserved,
        {
          shallow: input.shallow,
          signal: controller.signal,
          onProgress,
          assertCurrent: () => {
            if (!isOwnerStillCurrent(owner)) {
              throwIpcError('PRECONDITION_FAILED', 'Project account changed');
            }
            input.assertBackgroundCurrent();
          },
        },
        input.deps ?? { git: runGit },
      );
      if (controller.signal.aborted) {
        await safeCleanup();
        entries.delete(id);
        emitChanged(owner);
        return;
      }
      if (!isOwnerStillCurrent(owner)) {
        await safeCleanup();
        entries.delete(id);
        return;
      }
      input.assertBackgroundCurrent();
      const result = await input.finalize();
      entry.cleanup = null;
      entry.controller = null;
      const createdProjectKey = result.createdProjectKey ?? `local:${reserved.directory}`;
      const finishedAt = Date.now();
      entry.job = {
        ...entry.job,
        status: 'completed',
        createdProjectKey,
        updatedAt: finishedAt,
        finishedAt,
      };
      emitChanged(owner);
      if (isOwnerStillCurrent(owner)) {
        emitRegistered(owner, createdProjectKey);
      }
    } catch (error) {
      entry.controller = null;
      await safeCleanup();
      const cancelled =
        controller.signal.aborted || (error instanceof GitRunError && error.aborted === true);
      if (cancelled || !isOwnerStillCurrent(owner)) {
        entries.delete(id);
        if (isOwnerStillCurrent(owner)) emitChanged(owner);
        return;
      }
      const classified = classifyCloneError(error);
      const errorCode: ProjectImportFailureReason =
        classified.reason === 'cancelled' ? 'unknown' : classified.reason;
      const finishedAt = Date.now();
      entry.job = {
        ...entry.job,
        status: 'failed',
        errorCode,
        ...(classified.detail ? { errorDetail: classified.detail } : {}),
        updatedAt: finishedAt,
        finishedAt,
      };
      emitChanged(owner);
    }
  };

  entry.completionPromise = run();
  return { ...job, ...(job.progress ? { progress: { ...job.progress } } : {}) };
}
