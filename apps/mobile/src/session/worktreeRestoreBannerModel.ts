import AsyncStorage from '@react-native-async-storage/async-storage';

export type WorktreeRestoreBannerVariant = 'missing' | 'pending';
export type WorktreeRestoreFailureReason = 'gone' | 'no-worktree' | 'git-error' | 'unknown';

export type MobileWorktreeRestoreStatus =
  | { state: 'present'; worktreePath: string; hasSnapshot?: boolean }
  | { state: 'no-worktree' }
  | {
      state: 'restorable';
      worktreePath: string;
      hasSnapshot: boolean;
      /** The computer's send-time automatic rebuild failed. Older computers omit it. */
      autoRestoreFailed?: boolean;
    }
  | { state: 'gone'; worktreePath: string };

export interface MobileWorktreeRestoreResult {
  ok: boolean;
  snapshotApplied?: boolean;
  reason?: 'gone' | 'no-worktree' | 'git-error';
  detail?: string;
}

const STORAGE_KEY_PREFIX = 'cindy:worktreeRestoreDismissal:';
const dismissedMemory = new Map<string, string>();

/** Extract managed worktree folder name from POSIX or Windows absolute path. */
export function worktreeNameFromPath(worktreePath: string): string {
  return worktreePath.split(/[\\/]/).filter(Boolean).pop() ?? '';
}

export function worktreeRestoreBannerSignature(
  variant: WorktreeRestoreBannerVariant,
  worktreePath: string,
): string {
  return `${variant}:${worktreePath}`;
}

/**
 * A missing worktree alone needs no prompt on current computers: sending a message rebuilds it.
 * Only a failed automatic rebuild is shown. Computers without `autoRestoreFailed` keep the
 * older behaviour of prompting whenever the directory is missing.
 */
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

export function worktreeRestoreFailureI18nKey(reason: string | undefined): string {
  switch (reason) {
    case 'gone':
      return 'session.worktreeRestore.failures.gone';
    case 'no-worktree':
      return 'session.worktreeRestore.failures.noWorktree';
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
    // Memory cache still suppresses repeat prompts for this session.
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
    // Non-fatal storage cleanup failure.
  }
}

export function resetWorktreeRestoreDismissalMemory(): void {
  dismissedMemory.clear();
}
