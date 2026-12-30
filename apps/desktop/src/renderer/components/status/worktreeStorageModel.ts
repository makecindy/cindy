import type { Session } from '@/lib/ccAgent.types';
import { basename, formatBytes } from '@/features/cc-agent/workdir-browse/lib/fileMeta';
import type {
  WorktreeCleanupCandidate,
  WorktreeCleanupCandidatesResponse,
  WorktreeCurrentSize,
} from '../../../shared/worktreeWorkspaceClutter';

export const WORKTREE_RECLAIM_HIGHLIGHT_BYTES = 512 * 1024 * 1024;
export const WORKTREE_DISK_LOW_FREE_RATIO = 0.1;
export const WORKTREE_DISK_CRITICAL_FREE_RATIO = 0.05;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const GB_BYTES = 1024 * 1024 * 1024;

export type WorktreeStorageLockReason =
  | 'running'
  | 'dirty'
  | 'unpushed'
  | 'locked'
  | 'keep-sentinel'
  | 'unmanaged'
  | 'unchecked'
  | 'check-unavailable';

export interface WorktreeStorageInUseItem {
  candidate: WorktreeCleanupCandidate;
  shortName: string;
  sizeBytes: number;
  approximate: boolean;
  isCurrent: boolean;
  session: Session | null;
  displayTitle: string;
  inactiveDays: number;
  canArchive: boolean;
  canForceDelete: boolean;
  lockReason: WorktreeStorageLockReason | null;
}

export interface WorktreeStorageReclaimableItem {
  candidate: WorktreeCleanupCandidate;
  shortName: string;
  sizeBytes: number;
  approximate: boolean;
  needsUnpushedConfirm: boolean;
  needsForceClean: boolean;
}

export interface WorktreeStorageViewModel {
  repoName: string;
  baseRepo: string;
  usesMultibox: boolean;
  isMacOs: boolean;
  hasApproximateSize: boolean;
  inUseApproximate: boolean;
  reclaimableApproximate: boolean;
  mainBranch: string | null;
  defaultBranch: string | null;
  isMainOnFeatureBranch: boolean;
  currentItem: WorktreeStorageInUseItem | null;
  currentBytes: number;
  currentApproximate: boolean;
  inUseItems: WorktreeStorageInUseItem[];
  reclaimableItems: WorktreeStorageReclaimableItem[];
  inUseBytes: number;
  reclaimableBytes: number;
  totalBytes: number;
  inUsePercent: number;
  reclaimablePercent: number;
  diskFreeBytes: number | null;
  diskTotalBytes: number | null;
  diskFreePercent: number | null;
  isDiskLow: boolean;
  isDiskCritical: boolean;
  shouldShowReclaimHighlight: boolean;
  shouldRenderTrigger: boolean;
}

export function normalizeWorktreePathKey(value: string): string {
  const trimmed = value.replace(/[\\/]+$/, '');
  const unc = trimmed.startsWith('\\\\') || trimmed.startsWith('//');
  const collapsed = trimmed.replace(/[\\/]+/g, '/');
  const normalized = unc ? `/${collapsed}` : collapsed;
  return /^[a-zA-Z]:/.test(normalized) || unc ? normalized.toLowerCase() : normalized;
}

export function formatWorktreeStorageBytes(bytes: number): string {
  const safe = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  return safe >= GB_BYTES
    ? `${(safe / GB_BYTES).toFixed(1)} GB`
    : formatBytes(safe);
}

export function formatMeasuredWorktreeBytes(bytes: number, approximate: boolean, format = formatWorktreeStorageBytes): string {
  return `${approximate ? '≥ ' : ''}${format(bytes)}`;
}

function sessionMatchesWorktree(session: Session, candidateKey: string): boolean {
  if (session.remoteHostId || session.deviceLinkDeviceId) return false;
  if (session.status === 'archived' || session.status === 'deleted') return false;
  const candidatePrefix = `${candidateKey}/`;
  for (const rawPath of [session.worktreePath, session.workingDir]) {
    if (!rawPath) continue;
    const key = normalizeWorktreePathKey(rawPath);
    if (key === candidateKey || key.startsWith(candidatePrefix)) return true;
  }
  return false;
}

function computeInactiveDays(session: Session | null, candidate: WorktreeCleanupCandidate, nowMs: number): number {
  if (session?.updatedAt) {
    const updatedMs = Date.parse(session.updatedAt);
    if (Number.isFinite(updatedMs) && updatedMs > 0) {
      return Math.max(0, Math.floor((nowMs - updatedMs) / MS_PER_DAY));
    }
  }
  return Math.max(0, candidate.idleDays);
}

function resolveLockReason(
  candidate: WorktreeCleanupCandidate,
  isRunning: boolean,
): WorktreeStorageLockReason | null {
  if (isRunning || candidate.protectedReason === 'running-session') return 'running';
  if (candidate.unchecked) return 'unchecked';
  if (!candidate.managed) return 'unmanaged';
  if (candidate.protectedReason === 'locked') return 'locked';
  if (candidate.protectedReason === 'keep-sentinel' || candidate.hasKeepSentinel) return 'keep-sentinel';
  if (candidate.protectedReason === 'check-unavailable') return 'check-unavailable';
  if (candidate.dirtyFiles > 0) return 'dirty';
  if (candidate.unpushedCommits > 0) return 'unpushed';
  if (candidate.category === 'caution') return 'check-unavailable';
  return null;
}

function pickMatchedSession(
  sessions: readonly Session[],
  candidateKey: string,
  currentSessionId: string | null,
): Session | null {
  let fallback: Session | null = null;
  for (const session of sessions) {
    if (!sessionMatchesWorktree(session, candidateKey)) continue;
    if (currentSessionId && session.id === currentSessionId) return session;
    if (!fallback) fallback = session;
  }
  return fallback;
}

export function computeWorktreeStorageViewModel(params: {
  response: WorktreeCleanupCandidatesResponse;
  isWorktreeSession: boolean;
  currentWorktreePath: string | null;
  currentSessionId: string | null;
  activeSessions: readonly Session[];
  runningSessionIds: ReadonlySet<string>;
  suppressCurrentArchive?: boolean;
  currentSize?: WorktreeCurrentSize | null;
  nowMs?: number;
}): WorktreeStorageViewModel {
  const {
    response,
    isWorktreeSession,
    currentWorktreePath,
    currentSessionId,
    activeSessions,
    runningSessionIds,
    suppressCurrentArchive = false,
  } = params;
  const nowMs = params.nowMs ?? Date.now();
  const currentKey = currentWorktreePath ? normalizeWorktreePathKey(currentWorktreePath) : null;

  const reclaimableItems: WorktreeStorageReclaimableItem[] = [];
  const inUseItems: WorktreeStorageInUseItem[] = [];

  const currentCandidate: WorktreeCleanupCandidate | undefined = currentSessionId && isWorktreeSession && currentWorktreePath
    && !response.items.some(item => normalizeWorktreePathKey(item.path) === currentKey)
    ? { path: currentWorktreePath, name: basename(currentWorktreePath), managed: true,
        category: 'protected', protectedReason: 'active-session', dirtyFiles: 0, unpushedCommits: 0,
        merged: false, hasKeepSentinel: false, failedRecycle: false, idleDays: 0 }
    : undefined;
  for (const item of currentCandidate ? [currentCandidate, ...response.items] : response.items) {
    const isCurrentCheckout = isWorktreeSession && currentKey === normalizeWorktreePathKey(item.path);
    const protectedItem = isCurrentCheckout && item.category === 'safe'
      ? { ...item, category: 'protected' as const, protectedReason: 'active-session' as const }
      : item;
    const currentSize = isCurrentCheckout ? params.currentSize : null;
    const candidate = currentSize && (protectedItem.sizeMeasuredAt ?? -Infinity) < currentSize.measuredAt
      ? {
          ...protectedItem,
          sizeBytes: currentSize.bytes,
          sizeMeasuredAt: currentSize.measuredAt,
          sizeApproximate: currentSize.approximate === true,
        }
      : protectedItem;
    const sizeBytes = candidate.sizeBytes ?? 0;
    const approximate = candidate.sizeApproximate === true;
    const shortName = basename(candidate.path) || candidate.name;

    if (candidate.category === 'safe' && !candidate.unchecked) {
      reclaimableItems.push({
        candidate,
        shortName,
        sizeBytes,
        approximate,
        needsUnpushedConfirm: false,
        needsForceClean: false,
      });
      continue;
    }

    const candidateKey = normalizeWorktreePathKey(candidate.path);
    const matchedSession = pickMatchedSession(activeSessions, candidateKey, currentSessionId);
    const isCurrent = Boolean(
      (currentKey && (candidateKey === currentKey || currentKey.startsWith(`${candidateKey}/`))) ||
      (currentSessionId && matchedSession?.id === currentSessionId),
    );
    const isCleanManagedUnpushed = Boolean(
      !candidate.unchecked &&
      !isCurrent &&
      !matchedSession &&
      candidate.managed &&
      candidate.category === 'caution' &&
      candidate.dirtyFiles === 0 &&
      candidate.unpushedCommits > 0 &&
      !candidate.hasKeepSentinel &&
      candidate.protectedReason === undefined,
    );
    const isFailedRecycleResidual = Boolean(
      !candidate.unchecked &&
      !isCurrent &&
      !matchedSession &&
      candidate.managed &&
      candidate.failedRecycle &&
      candidate.category === 'caution' &&
      !candidate.hasKeepSentinel &&
      candidate.protectedReason === undefined,
    );
    if (isCleanManagedUnpushed || isFailedRecycleResidual) {
      reclaimableItems.push({
        candidate,
        shortName,
        sizeBytes,
        approximate,
        needsUnpushedConfirm: isCleanManagedUnpushed || candidate.unpushedCommits > 0,
        needsForceClean: isFailedRecycleResidual && (candidate.dirtyFiles > 0 || candidate.unpushedCommits === 0),
      });
      continue;
    }

    const isRunning = Boolean(
      (matchedSession && runningSessionIds.has(matchedSession.id)) ||
      candidate.protectedReason === 'running-session',
    );
    const lockReason = resolveLockReason(candidate, isRunning);
    const canArchive = Boolean(
      matchedSession &&
      !isRunning &&
      (!isCurrent || (matchedSession.id === currentSessionId && !suppressCurrentArchive)) &&
      ((candidate.category === 'protected' && candidate.protectedReason === 'active-session' && lockReason === null)
        || (isCurrent && isWorktreeSession)),
    );
    const canForceDelete = Boolean(
      !candidate.unchecked &&
      !isCurrent &&
      !canArchive &&
      lockReason !== null &&
      lockReason !== 'running',
    );
    const displayTitle = matchedSession?.title?.trim() || candidate.name;
    const inactiveDays = computeInactiveDays(matchedSession, candidate, nowMs);

    inUseItems.push({
      candidate,
      shortName,
      sizeBytes,
      approximate,
      isCurrent,
      session: matchedSession,
      displayTitle,
      inactiveDays,
      canArchive,
      canForceDelete,
      lockReason,
    });
  }

  reclaimableItems.sort((a, b) => b.sizeBytes - a.sizeBytes);
  inUseItems.sort((a, b) => {
    if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
    return b.sizeBytes - a.sizeBytes;
  });

  const currentItem = inUseItems.find((item) => item.isCurrent) ?? null;
  const inUseBytes = inUseItems.reduce((sum, item) => sum + item.sizeBytes, 0);
  const reclaimableBytes = reclaimableItems.reduce((sum, item) => sum + item.sizeBytes, 0);
  const totalBytes = inUseBytes + reclaimableBytes;
  const incomplete = (item: WorktreeStorageInUseItem | WorktreeStorageReclaimableItem) =>
    item.approximate || item.candidate.sizeBytes === undefined;
  const inUseApproximate = inUseItems.some(incomplete);
  const reclaimableApproximate = reclaimableItems.some(incomplete);

  let inUsePercent = 0;
  let reclaimablePercent = 0;
  if (totalBytes > 0) {
    inUsePercent = inUseBytes > 0 ? Math.max(4, (inUseBytes / totalBytes) * 100) : 0;
    reclaimablePercent = reclaimableBytes > 0 ? Math.max(4, (reclaimableBytes / totalBytes) * 100) : 0;
    const sum = inUsePercent + reclaimablePercent;
    if (sum > 100) {
      inUsePercent = (inUsePercent / sum) * 100;
      reclaimablePercent = (reclaimablePercent / sum) * 100;
    }
  }

  const diskTotalBytes =
    typeof response.diskTotalBytes === 'number' &&
    Number.isFinite(response.diskTotalBytes) &&
    response.diskTotalBytes > 0
      ? response.diskTotalBytes
      : null;
  const diskFreeBytes =
    diskTotalBytes !== null &&
    typeof response.diskFreeBytes === 'number' &&
    Number.isFinite(response.diskFreeBytes) &&
    response.diskFreeBytes >= 0
      ? Math.min(response.diskFreeBytes, diskTotalBytes)
      : null;
  const freeRatio = diskFreeBytes !== null && diskTotalBytes !== null ? diskFreeBytes / diskTotalBytes : null;
  const diskFreePercent = freeRatio !== null ? Math.max(0, Math.min(100, Math.round(freeRatio * 100))) : null;
  const isDiskLow = freeRatio !== null && freeRatio < WORKTREE_DISK_LOW_FREE_RATIO;
  const isDiskCritical = freeRatio !== null && freeRatio < WORKTREE_DISK_CRITICAL_FREE_RATIO;

  const shouldShowReclaimHighlight =
    reclaimableItems.length > 0 && reclaimableBytes >= WORKTREE_RECLAIM_HIGHLIGHT_BYTES;

  const hasAnyWorktrees = inUseItems.length + reclaimableItems.length > 0;
  const shouldRenderTrigger = isWorktreeSession
    ? Boolean(currentItem) || totalBytes > 0 || isDiskLow
    : (hasAnyWorktrees && totalBytes > 0) || isDiskLow;

  const mainBranch = response.mainBranch?.trim() || null;
  const defaultBranch = response.defaultBranch?.trim() || null;
  const isMainOnFeatureBranch = Boolean(mainBranch && defaultBranch && mainBranch !== defaultBranch);

  return {
    repoName: basename(response.baseRepo) || response.baseRepo,
    baseRepo: response.baseRepo,
    usesMultibox: response.usesMultibox === true,
    isMacOs: response.isMacOs,
    hasApproximateSize: inUseApproximate || reclaimableApproximate,
    inUseApproximate,
    reclaimableApproximate,
    mainBranch,
    defaultBranch,
    isMainOnFeatureBranch,
    currentItem,
    currentBytes: currentItem?.sizeBytes ?? 0,
    currentApproximate: currentItem?.approximate ?? false,
    inUseItems,
    reclaimableItems,
    inUseBytes,
    reclaimableBytes,
    totalBytes,
    inUsePercent,
    reclaimablePercent,
    diskFreeBytes,
    diskTotalBytes,
    diskFreePercent,
    isDiskLow,
    isDiskCritical,
    shouldShowReclaimHighlight,
    shouldRenderTrigger,
  };
}
