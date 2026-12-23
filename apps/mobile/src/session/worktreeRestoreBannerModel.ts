import AsyncStorage from '@react-native-async-storage/async-storage';

export type WorktreeRestoreBannerVariant = 'missing' | 'pending';
export type WorktreeAutoRestoreFailureReason = 'git-error' | 'references-unverified' | 'in-use' | 'state-changed';
export type WorktreeRestoreFailureReason = 'gone' | 'no-worktree' | WorktreeAutoRestoreFailureReason | 'unknown';

export type MobileWorktreeRestoreStatus =
  | { state: 'present'; worktreePath: string; hasSnapshot?: boolean }
  | { state: 'no-worktree' }
  | {
      state: 'restorable';
      worktreePath: string;
      hasSnapshot: boolean;
      autoRestoreFailed?: boolean;
      autoRestoreFailureReason?: WorktreeAutoRestoreFailureReason;
    }
  | { state: 'gone'; worktreePath: string };

export interface MobileWorktreeRestoreResult {
  ok: boolean;
  snapshotApplied?: boolean;
  reason?: 'gone' | 'no-worktree' | WorktreeAutoRestoreFailureReason;
  detail?: string;
}

const STORAGE_KEY_PREFIX = 'cindy:worktreeRestoreDismissal:';
const dismissedMemory = new Map<string, string>();

export function worktreeNameFromPath(worktreePath: string): string {
  return worktreePath.split(/[\\/]/).filter(Boolean).pop() ?? '';
}

export function worktreeRestoreBannerSignature(
  variant: WorktreeRestoreBannerVariant,
  worktreePath: string,
): string {
  return `${variant}:${worktreePath}`;
}

export function resolveWorktreeRestoreBannerVariant(
  status: MobileWorktreeRestoreStatus | null | undefined,
): { variant: WorktreeRestoreBannerVariant; worktreePath: string; autoRestoreFailed: boolean } | null {
  if (!status || typeof status !== 'object') return null;
  if (status.state === 'restorable' && typeof status.worktreePath === 'string' && status.worktreePath) {
    if (status.autoRestoreFailed === false) return null;
    return {
      variant: 'missing',
      worktreePath: status.worktreePath,
      autoRestoreFailed: status.autoRestoreFailed === true,
    };
  }
  if (
    status.state === 'present'
    && status.hasSnapshot === true
    && typeof status.worktreePath === 'string'
    && status.worktreePath
  ) {
    return { variant: 'pending', worktreePath: status.worktreePath, autoRestoreFailed: false };
  }
  return null;
}

const RESTORE_FAILURE_BY_ERROR_CODE: ReadonlyMap<string, WorktreeAutoRestoreFailureReason> = new Map([
  ['WORKTREE_REFERENCES_UNVERIFIED', 'references-unverified'],
  ['WORKTREE_IN_USE', 'in-use'],
  ['WORKTREE_STATE_CHANGED', 'state-changed'],
]);

export function worktreeRestoreErrorReason(error: unknown): WorktreeAutoRestoreFailureReason | 'unknown' {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  if (typeof code === 'string' && code !== 'IPC_ERROR') {
    return RESTORE_FAILURE_BY_ERROR_CODE.get(code) ?? 'unknown';
  }
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  const tagged = /(?:^|: Error: )\[(WORKTREE_[A-Z_]+)\]/.exec(message)?.[1];
  return (tagged ? RESTORE_FAILURE_BY_ERROR_CODE.get(tagged) : undefined) ?? 'unknown';
}

export function worktreeRestoreFailureI18nKey(reason: string | undefined): string {
  switch (reason) {
    case 'gone':
      return 'session.worktreeRestore.failures.gone';
    case 'no-worktree':
      return 'session.worktreeRestore.failures.noWorktree';
    case 'references-unverified':
      return 'session.worktreeRestore.failures.referencesUnverified';
    case 'in-use':
      return 'session.worktreeRestore.failures.inUse';
    case 'state-changed':
      return 'session.worktreeRestore.failures.stateChanged';
    case 'git-error':
      return 'session.worktreeRestore.failures.gitError';
    default:
      return 'session.worktreeRestore.failures.unknown';
  }
}

function dismissalKey(deviceId: string, sessionId: string): string {
  return `${deviceId}:${sessionId}`;
}

export async function isWorktreeRestoreBannerDismissed(
  deviceId: string,
  sessionId: string,
  signature: string,
): Promise<boolean> {
  const key = dismissalKey(deviceId, sessionId);
  if (dismissedMemory.get(key) === signature) return true;
  try {
    const stored = await AsyncStorage.getItem(`${STORAGE_KEY_PREFIX}${key}`);
    if (stored) dismissedMemory.set(key, stored);
    return stored === signature;
  } catch {
    return false;
  }
}

export async function dismissWorktreeRestoreBanner(
  deviceId: string,
  sessionId: string,
  signature: string,
): Promise<void> {
  const key = dismissalKey(deviceId, sessionId);
  dismissedMemory.set(key, signature);
  try {
    await AsyncStorage.setItem(`${STORAGE_KEY_PREFIX}${key}`, signature);
  } catch {
  }
}

export async function clearWorktreeRestoreBannerDismissal(
  deviceId: string,
  sessionId: string,
): Promise<void> {
  const key = dismissalKey(deviceId, sessionId);
  dismissedMemory.delete(key);
  try {
    await AsyncStorage.removeItem(`${STORAGE_KEY_PREFIX}${key}`);
  } catch {
  }
}

export function resetWorktreeRestoreDismissalMemory(): void {
  dismissedMemory.clear();
}
