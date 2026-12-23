import { workspaceOwnerRoot } from './ownerRoot.js';
import type {
  WorkspaceMigrationStartupPhase,
  WorkspaceMigrationStartupProgress,
} from '../../shared/workspaceMigration.js';

type ProgressListener = (progress: WorkspaceMigrationStartupProgress | null) => void;

export interface WorkspaceMigrationStartupProgressJob {
  update(patch: {
    phase?: WorkspaceMigrationStartupPhase;
    progress?: number;
    copiedBytes?: number;
    totalBytes?: number;
    currentIndex?: number;
    totalCount?: number;
  }): void;
  finish(): void;
}

let activeState: WorkspaceMigrationStartupProgress | null = null;
let activeOwnerRoot: string | undefined;
const listeners = new Set<ProgressListener>();

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function emit(progress: WorkspaceMigrationStartupProgress | null): void {
  for (const listener of listeners) {
    try {
      listener(progress ? { ...progress } : null);
    } catch {
    }
  }
}

export function beginWorkspaceMigrationStartupProgress(
  requestId: string,
  totalCount: number,
  now: () => number = Date.now,
  ownerRoot?: string,
): WorkspaceMigrationStartupProgressJob {
  const startedAt = now();
  const jobState: WorkspaceMigrationStartupProgress = {
    requestId,
    phase: 'preparing',
    progress: 1,
    copiedBytes: 0,
    totalBytes: 0,
    currentIndex: 1,
    totalCount: Math.max(1, totalCount),
    startedAt,
    updatedAt: startedAt,
  };
  activeOwnerRoot = ownerRoot;
  activeState = jobState;
  emit(jobState);

  let finished = false;
  return {
    update(patch) {
      if (finished || activeState !== jobState) return;
      const nextIndex = patch.currentIndex ?? jobState.currentIndex;
      const indexAdvanced = nextIndex !== jobState.currentIndex;
      const nextProgress =
        patch.progress !== undefined
          ? clamp(
              indexAdvanced ? patch.progress : Math.max(jobState.progress, patch.progress),
              0,
              100,
            )
          : jobState.progress;
      jobState.phase = patch.phase ?? jobState.phase;
      jobState.progress = nextProgress;
      if (patch.copiedBytes !== undefined) jobState.copiedBytes = Math.max(0, patch.copiedBytes);
      if (patch.totalBytes !== undefined) jobState.totalBytes = Math.max(0, patch.totalBytes);
      jobState.currentIndex = nextIndex;
      if (patch.totalCount !== undefined) jobState.totalCount = Math.max(1, patch.totalCount);
      jobState.updatedAt = now();
      emit(jobState);
    },
    finish() {
      if (finished) return;
      finished = true;
      if (activeState !== jobState) return;
      activeState = null;
      emit(null);
    },
  };
}

export function getWorkspaceMigrationStartupProgress(ownerRoot?: string): WorkspaceMigrationStartupProgress | null {
  return activeState && (ownerRoot === undefined || workspaceOwnerRoot(ownerRoot) === activeOwnerRoot) ? { ...activeState } : null;
}

export function captureWorkspaceMigrationStartupReader(ownerRoot?: string): () => WorkspaceMigrationStartupProgress | null {
  const captured = activeState;
  return () => (captured && captured === activeState ? getWorkspaceMigrationStartupProgress(ownerRoot) : null);
}

export function subscribeWorkspaceMigrationStartupProgress(
  listener: ProgressListener,
): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
