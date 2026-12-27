import type { ChatMessage } from './makerChatStore';
import type {
  WorktreeProvisioningActionResult,
  WorktreeProvisioningProgress,
  WorktreeProvisioningSnapshot,
  WorktreeProvisioningStage,
} from '../../shared/worktreeProvisioning';
import type { TFunction } from 'i18next';
import { useSyncExternalStore } from 'react';
import { subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

export type WorktreeCreationState =
  | { status: 'handing-off-first-input' }
  | {
      status: 'creating';
      name: string;
      startedAt?: number;
      message?: ChatMessage;
      stage?: WorktreeProvisioningStage;
      progress?: WorktreeProvisioningProgress;
      hostManaged?: boolean;
    }
  | {
      status: 'failed';
      name: string;
      error: string;
      canRetry?: boolean;
      interruptedOnRestart?: boolean;
    };

const states = new Map<string, WorktreeCreationState>();
const listeners = new Set<() => void>();
const EMPTY_FAILED_WORKTREE_IDS: ReadonlySet<string> = new Set();
let failedWorktreeSessionIds: ReadonlySet<string> = EMPTY_FAILED_WORKTREE_IDS;
const failedListeners = new Set<() => void>();
const subscribeNever = () => () => {};

function syncFailedWorktreeSessionIds(): void {
  const next = new Set<string>();
  for (const [sessionId, state] of states) {
    if (state.status === 'failed') next.add(sessionId);
  }
  if (
    next.size === failedWorktreeSessionIds.size
    && [...next].every((id) => failedWorktreeSessionIds.has(id))
  ) {
    return;
  }
  failedWorktreeSessionIds = next.size === 0 ? EMPTY_FAILED_WORKTREE_IDS : next;
  for (const fn of failedListeners) {
    try {
      fn();
    } catch {
    }
  }
}

function notify(): void {
  syncFailedWorktreeSessionIds();
  for (const fn of listeners) {
    try {
      fn();
    } catch {
    }
  }
}

export const worktreeCreationStore = {
  subscribe(fn: () => void): () => void {
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  },

  get(sessionId: string): WorktreeCreationState | undefined {
    return states.get(sessionId);
  },

  holdFirstInputHandoff(sessionId: string): () => void {
    const state: WorktreeCreationState = { status: 'handing-off-first-input' };
    const release = () => {
      unsubscribe();
      if (states.get(sessionId) === state) worktreeCreationStore.clear(sessionId);
    };
    const unsubscribe = subscribeDataOwnerGeneration(release);
    worktreeCreationStore.set(sessionId, state);
    return release;
  },

  set(sessionId: string, state: WorktreeCreationState): void {
    if (!sessionId) return;
    if (state.status === 'creating' && state.startedAt === undefined) {
      const previous = states.get(sessionId);
      const startedAt = previous?.status === 'creating' && previous.startedAt !== undefined
        ? previous.startedAt
        : Date.now();
      states.set(sessionId, { ...(previous?.status === 'creating' ? previous : {}), ...state, startedAt });
    } else {
      states.set(sessionId, state);
    }
    notify();
  },

  clear(sessionId: string): void {
    if (!sessionId) return;
    if (!states.has(sessionId)) return;
    states.delete(sessionId);
    notify();
  },

  updateProgress(sessionId: string, progress: WorktreeProvisioningProgress): void {
    if (!sessionId) return;
    const existing = states.get(sessionId);
    if (!existing || existing.status !== 'creating') return;
    const prev = existing.progress;
    if (
      prev &&
      prev.phase === progress.phase &&
      prev.percent === progress.percent &&
      prev.filesDone === progress.filesDone &&
      prev.filesTotal === progress.filesTotal &&
      prev.bytesText === progress.bytesText
    ) {
      return;
    }
    states.set(sessionId, { ...existing, progress });
    notify();
  },

  syncHostProvisioning(sessionId: string, snapshot: WorktreeProvisioningSnapshot | null): void {
    if (!sessionId) return;
    if (!snapshot) {
      const existing = states.get(sessionId);
      if (!existing) return;
      const isHostEntry =
        (existing.status === 'creating' && existing.hostManaged === true) ||
        (existing.status === 'failed' && existing.canRetry === true);
      if (isHostEntry) {
        states.delete(sessionId);
        notify();
      }
      return;
    }
    if (snapshot.status === 'provisioning') {
      states.set(sessionId, {
        status: 'creating',
        name: snapshot.name ?? '',
        startedAt: snapshot.startedAt,
        stage: snapshot.stage,
        ...(snapshot.progress ? { progress: snapshot.progress } : {}),
        hostManaged: true,
      });
    } else {
      states.set(sessionId, {
        status: 'failed',
        name: snapshot.name ?? '',
        error: snapshot.error ?? '',
        canRetry: true,
        ...(snapshot.interruptedOnRestart ? { interruptedOnRestart: true } : {}),
      });
    }
    notify();
  },

  replaceHostProvisioningList(snapshots: readonly WorktreeProvisioningSnapshot[]): void {
    const incomingIds = new Set(snapshots.map((item) => item.sessionId));
    let changed = false;
    for (const [id, existing] of states) {
      const isHostEntry =
        (existing.status === 'creating' && existing.hostManaged === true) ||
        (existing.status === 'failed' && existing.canRetry === true);
      if (isHostEntry && !incomingIds.has(id)) {
        states.delete(id);
        changed = true;
      }
    }
    for (const snapshot of snapshots) {
      if (!snapshot.sessionId) continue;
      if (snapshot.status === 'provisioning') {
        states.set(snapshot.sessionId, {
          status: 'creating',
          name: snapshot.name ?? '',
          startedAt: snapshot.startedAt,
          stage: snapshot.stage,
          ...(snapshot.progress ? { progress: snapshot.progress } : {}),
          hostManaged: true,
        });
      } else {
        states.set(snapshot.sessionId, {
          status: 'failed',
          name: snapshot.name ?? '',
          error: snapshot.error ?? '',
          canRetry: true,
          ...(snapshot.interruptedOnRestart ? { interruptedOnRestart: true } : {}),
        });
      }
      changed = true;
    }
    if (changed) notify();
  },

  reset(): void {
    if (states.size === 0) return;
    states.clear();
    notify();
  },
};

export function applyWorktreeProvisioningActionResult(
  sessionId: string,
  result: WorktreeProvisioningActionResult | null | undefined,
): void {
  if (!sessionId || !result) return;
  if (result.ok) {
    worktreeCreationStore.syncHostProvisioning(sessionId, result.snapshot ?? null);
    return;
  }
  if (result.snapshot) {
    worktreeCreationStore.syncHostProvisioning(sessionId, result.snapshot);
  }
}

export function formatWorktreeCreationProgress(
  progress: WorktreeProvisioningProgress | undefined,
  t: TFunction,
): string | undefined {
  if (!progress) return undefined;
  if (progress.percent !== undefined) {
    if (progress.bytesText) return `${progress.percent}% · ${progress.bytesText}`;
    if (progress.filesDone !== undefined && progress.filesTotal !== undefined) {
      return `${progress.percent}% (${progress.filesDone}/${progress.filesTotal})`;
    }
    return `${progress.percent}%`;
  }
  switch (progress.phase) {
    case 'cloning':
      return progress.filesTotal !== undefined
        ? t('newChat.worktreeCreatingOverlay.progressCloningFiles', { count: progress.filesTotal })
        : t('newChat.worktreeCreatingOverlay.progressCloning');
    case 'checkout':
      return t('newChat.worktreeCreatingOverlay.progressCheckout');
    case 'refreshing':
      return t('newChat.worktreeCreatingOverlay.progressRefreshingIndex');
  }
}

function subscribeFailedWorktrees(fn: () => void): () => void {
  failedListeners.add(fn);
  return () => {
    failedListeners.delete(fn);
  };
}

function getFailedWorktreeSessionIds(): ReadonlySet<string> {
  return failedWorktreeSessionIds;
}

function getEmptyFailedWorktreeSessionIds(): ReadonlySet<string> {
  return EMPTY_FAILED_WORKTREE_IDS;
}

export function useFailedWorktreeSessionIds(enabled = true): ReadonlySet<string> {
  return useSyncExternalStore(
    enabled ? subscribeFailedWorktrees : subscribeNever,
    enabled ? getFailedWorktreeSessionIds : getEmptyFailedWorktreeSessionIds,
    enabled ? getFailedWorktreeSessionIds : getEmptyFailedWorktreeSessionIds,
  );
}

export function useWorktreeCreation(
  sessionId: string | undefined,
): WorktreeCreationState | undefined {
  return useSyncExternalStore(
    worktreeCreationStore.subscribe,
    () => (sessionId ? worktreeCreationStore.get(sessionId) : undefined),
    () => undefined,
  );
}
