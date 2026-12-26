import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  Archive,
  ArrowUpRight,
  Check,
  ChevronRight,
  FolderGit2,
  HardDrive,
  Info,
  Lock,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';

import {
  ConfirmDialog,
  type ConfirmDialogCheckboxItem,
} from '@/components/ui/confirm-dialog';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Select } from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { Tip } from '@/components/ui/tooltip';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useConfirmTaskArchive } from '@/features/cc-agent/hooks/useConfirmTaskArchive';
import { useSessionLifecycleActions } from '@/features/cc-agent/hooks/useSessionLifecycleActions';
import {
  archiveDeleteScheduleWarning,
  archiveScheduleWarning,
  loadActiveBoundSchedules,
  type ActiveBoundSchedule,
} from '@/features/scheduler/lib/archiveScheduleWarning';
import { useCCSessions } from '@/hooks/useCCSessions';
import type { Session } from '@/lib/ccAgent.types';
import { makerChatStore } from '@/lib/makerChatStore';
import {
  useBackgroundActivitySessionIds,
  useBackgroundCommandWorkSessionIds,
} from '@/lib/sessionBackgroundActivityStore';
import { useStartingSessionIds } from '@/lib/sessionStartingStore';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import {
  cleanupWorktreeBatches,
  selectWorktreeCleanupFailureToastKey,
} from '@/lib/worktreeCleanupBatches';
import { addReclaimedWorktreeBytes } from '../../../shared/worktreeWorkspaceClutter';
import { resolveWorktreeRemovalPreflight } from '@/lib/worktreeRemovalWarning';
import type { CheckoutStatus } from '../../../shared/worktreeCheckout';
import {
  DEFAULT_WORKTREE_AUTO_CLEANUP_POLICY,
  WORKTREE_AUTO_CLEANUP_DAYS_OPTIONS,
  type WorktreeAutoCleanupDays,
  type WorktreeAutoCleanupPolicy,
} from '../../../shared/worktreeWorkspaceClutter';
import {
  runWorktreeStorageCleanup,
  useWorktreeStorageSnapshot,
} from './useWorktreeStorageSnapshot';
import { useVisibleCurrentWorktreeSize } from './useVisibleCurrentWorktreeSize';
import {
  computeWorktreeStorageViewModel,
  formatMeasuredWorktreeBytes,
  formatWorktreeStorageBytes,
  normalizeWorktreePathKey,
  type WorktreeStorageInUseItem,
  type WorktreeStorageLockReason,
  type WorktreeStorageReclaimableItem,
  type WorktreeStorageViewModel,
} from './worktreeStorageModel';

export interface WorktreeStorageChipProps {
  baseRepo: string | null;
  isWorktreeSession: boolean;
  currentWorktreePath: string | null;
  currentSessionId: string | null;
  isRunning: boolean;
  archiveStatusPending?: boolean;
  enabled?: boolean;
  onOpenCurrentDir?: () => void;
  onArchiveSession?: (session: Session) => Promise<boolean>;
  onNavigateSession?: (session: Session) => void | Promise<void>;
}

const CHECKBOX_SWITCH_DEFAULT_BRANCH = 'switch-default-branch';
const CHECKBOX_DELETE_SCHEDULES = 'delete-schedules';

type PendingActionPrompt =
  | {
      kind: 'reclaim-batch';
      normalPaths: string[];
      residualForcePaths: string[];
      count: number;
      unpushedCount: number;
      residualCount: number;
      bytes: number;
    }
  | {
      kind: 'unpushed-one';
      path: string;
      label: string;
    }
  | {
      kind: 'residual-one';
      path: string;
      label: string;
    }
  | {
      kind: 'force';
      item: WorktreeStorageInUseItem;
    }
  | {
      kind: 'running-blocked';
      item: WorktreeStorageInUseItem;
    }
  | {
      kind: 'jump-session';
      item: WorktreeStorageInUseItem;
    };

type MainBranchSwitchMode =
  | 'auto-clean'
  | 'optional-carry'
  | 'blocked-sessions'
  | 'blocked-occupied'
  | 'blocked-dirty'
  | 'blocked-other'
  | 'already-default';

interface PendingMainBranchArchivePrompt {
  session: Session;
  baseRepo: string;
  currentBranch: string;
  targetBranch: string;
  dirtyCount: number;
  switchMode: MainBranchSwitchMode;
  status: CheckoutStatus | null;
  boundSchedules: ActiveBoundSchedule[];
}

function createOperationId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function runMainBranchSwitchToDefault(params: {
  baseRepo: string;
  targetBranch: string;
  expectedBranch: string;
  fingerprint: string;
}): Promise<boolean> {
  const checkoutApi = window.electronAPI?.worktreeCheckout;
  if (typeof checkoutApi !== 'function') return false;
  try {
    let reply = await checkoutApi({
      baseRepo: params.baseRepo,
      action: 'switch',
      branch: params.targetBranch,
      expected: params.expectedBranch,
      fingerprint: params.fingerprint,
      strategy: 'carry',
      operationId: createOperationId(),
    });
    while ('pending' in reply) {
      reply = await checkoutApi({
        baseRepo: params.baseRepo,
        action: 'result',
        operationId: reply.operationId,
      });
    }
    return !reply.blocked && reply.status.current === params.targetBranch;
  } catch {
    return false;
  }
}

function formatReclaimableReason(
  item: WorktreeStorageReclaimableItem,
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  const { candidate } = item;
  if (item.needsForceClean) {
    return candidate.dirtyFiles > 0
      ? `${t('ccAgent.worktreeStorage.reasonResidual')} · ${t('ccAgent.worktreeStorage.shortDirty', { count: candidate.dirtyFiles })}`
      : t('ccAgent.worktreeStorage.reasonResidual');
  }
  const statusLabel = item.needsUnpushedConfirm
    ? t('ccAgent.worktreeStorage.shortUnpushed', { count: candidate.unpushedCommits })
    : candidate.merged
      ? t('ccAgent.worktreeStorage.reasonMerged')
      : candidate.failedRecycle
        ? t('ccAgent.worktreeStorage.reasonResidual')
        : candidate.unpushedCommits === 0 && candidate.branch
          ? t('ccAgent.worktreeStorage.reasonPushed')
          : t('ccAgent.worktreeStorage.reasonClean');
  if (candidate.idleDays > 0) {
    return `${statusLabel} · ${t('ccAgent.worktreeStorage.daysAgo', { days: candidate.idleDays })}`;
  }
  return statusLabel;
}

function collectRiskLabels(
  item: WorktreeStorageInUseItem,
  t: (key: string, options?: Record<string, unknown>) => string,
): string[] {
  const reasons: string[] = [];
  const { candidate } = item;
  if (candidate.unchecked) reasons.push(t('ccAgent.worktreeStorage.notChecked'));
  if (candidate.failedRecycle) {
    reasons.push(t('ccAgent.worktreeStorage.reasonResidual'));
  }
  if (!candidate.managed) {
    reasons.push(t('ccAgent.worktreeStorage.shortUnmanaged'));
  }
  if (candidate.protectedReason === 'locked') {
    reasons.push(t('ccAgent.worktreeStorage.shortLocked'));
  }
  if (candidate.protectedReason === 'keep-sentinel' || candidate.hasKeepSentinel) {
    reasons.push(t('ccAgent.worktreeStorage.shortKeep'));
  }
  if (
    candidate.protectedReason === 'check-unavailable' ||
    (item.lockReason === 'check-unavailable' && candidate.dirtyFiles === 0 && candidate.unpushedCommits === 0)
  ) {
    reasons.push(t('ccAgent.worktreeStorage.shortUnavailable'));
  }
  if (candidate.dirtyFiles > 0) {
    reasons.push(t('ccAgent.worktreeStorage.shortDirty', { count: candidate.dirtyFiles }));
  }
  if (candidate.unpushedCommits > 0) {
    reasons.push(t('ccAgent.worktreeStorage.shortUnpushed', { count: candidate.unpushedCommits }));
  }
  if (item.session) {
    reasons.push(t('ccAgent.worktreeStorage.riskLinkedTask', { title: item.displayTitle }));
  }
  return reasons;
}

function formatLockTooltip(
  reason: WorktreeStorageLockReason,
  item: WorktreeStorageInUseItem,
  t: (key: string, options?: Record<string, unknown>) => string,
  canForce: boolean,
): string {
  let base: string;
  switch (reason) {
    case 'running':
      return t('ccAgent.worktreeStorage.lockRunning');
    case 'dirty':
      base = t('ccAgent.worktreeStorage.lockDirty', { count: item.candidate.dirtyFiles });
      break;
    case 'unpushed':
      base = t('ccAgent.worktreeStorage.lockUnpushed', { count: item.candidate.unpushedCommits });
      break;
    case 'locked':
      base = t('ccAgent.worktreeStorage.lockLocked');
      break;
    case 'keep-sentinel':
      base = t('ccAgent.worktreeStorage.lockKeep');
      break;
    case 'unmanaged':
      base = t('ccAgent.worktreeStorage.lockUnmanaged');
      break;
    case 'unchecked':
      return t('ccAgent.worktreeStorage.notChecked');
    case 'check-unavailable':
      base = t('ccAgent.worktreeStorage.lockUnavailable');
      break;
  }
  return canForce ? `${base} · ${t('ccAgent.worktreeStorage.lockClickForceHint')}` : base;
}

function formatShortProtectionReason(
  reason: WorktreeStorageLockReason,
  item: WorktreeStorageInUseItem,
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  const withResidualPrefix = (label: string): string =>
    item.candidate.failedRecycle ? `${t('ccAgent.worktreeStorage.reasonResidual')} · ${label}` : label;
  switch (reason) {
    case 'running':
      return t('ccAgent.worktreeStorage.statusRunning');
    case 'dirty':
      return withResidualPrefix(t('ccAgent.worktreeStorage.shortDirty', { count: item.candidate.dirtyFiles }));
    case 'unpushed':
      return withResidualPrefix(t('ccAgent.worktreeStorage.shortUnpushed', { count: item.candidate.unpushedCommits }));
    case 'locked':
      return withResidualPrefix(t('ccAgent.worktreeStorage.shortLocked'));
    case 'keep-sentinel':
      return withResidualPrefix(t('ccAgent.worktreeStorage.shortKeep'));
    case 'unmanaged': {
      const base = t('ccAgent.worktreeStorage.shortUnmanaged');
      if (item.candidate.dirtyFiles > 0) {
        return `${base} · ${t('ccAgent.worktreeStorage.shortDirty', { count: item.candidate.dirtyFiles })}`;
      }
      if (item.candidate.unpushedCommits > 0) {
        return `${base} · ${t('ccAgent.worktreeStorage.shortUnpushed', { count: item.candidate.unpushedCommits })}`;
      }
      return base;
    }
    case 'unchecked':
      return t('ccAgent.worktreeStorage.notChecked');
    case 'check-unavailable':
      return withResidualPrefix(t('ccAgent.worktreeStorage.shortUnavailable'));
  }
}

interface DefaultArchiveHandlers {
  archiveWorktree: (session: Session, worktreeSizeBytes?: number) => Promise<boolean>;
  archiveDirect: (
    session: Session,
    deleteSchedules?: readonly ActiveBoundSchedule[],
  ) => Promise<boolean>;
}

function useDefaultArchiveHandlers(currentSessionId: string | null): DefaultArchiveHandlers {
  const { t } = useTranslation();
  const confirmTaskArchive = useConfirmTaskArchive();
  const { runSessionAction } = useSessionLifecycleActions({ includeArchived: 'active' });

  const archiveWorktree = useCallback(
    async (target: Session, worktreeSizeBytes?: number): Promise<boolean> => {
      const archived = await runSessionAction(target.id, 'archive', {
        activeSessionId: currentSessionId,
        prepareArchive: async (isCurrent) => {
          const [boundSchedules, preflight] = await Promise.all([
            loadActiveBoundSchedules([
              {
                id: target.id,
                deviceLinkDeviceId: target.deviceLinkDeviceId,
                orcaRole: target.orcaRole,
              },
            ]).then((map) => map.get(target.id) ?? []),
            resolveWorktreeRemovalPreflight(target.id, target.deviceLinkDeviceId),
          ]);
          if (!isCurrent()) return false;
          const description =
            typeof worktreeSizeBytes === 'number' && worktreeSizeBytes > 0
              ? t('ccAgent.worktreeStorage.archiveReleaseConfirmDesc', {
                  size: formatWorktreeStorageBytes(worktreeSizeBytes),
                })
              : t('ccAgent.worktreeStorage.archiveReleaseConfirmDescPlain');
          return confirmTaskArchive(preflight, boundSchedules, {
            title: target.title?.trim() || target.id,
            description,
          });
        },
      });
      return Boolean(archived);
    },
    [confirmTaskArchive, currentSessionId, runSessionAction, t],
  );

  const archiveDirect = useCallback(
    async (
      target: Session,
      deleteSchedules: readonly ActiveBoundSchedule[] = [],
    ): Promise<boolean> => {
      const archived = await runSessionAction(target.id, 'archive', {
        activeSessionId: currentSessionId,
        prepareArchive: async () =>
          deleteSchedules.length > 0 ? { deleteSchedules } : true,
      });
      return Boolean(archived);
    },
    [currentSessionId, runSessionAction],
  );

  return useMemo(
    () => ({ archiveWorktree, archiveDirect }),
    [archiveWorktree, archiveDirect],
  );
}

interface DefaultArchiveBinderProps {
  currentSessionId: string | null;
  onReady: (handlers: DefaultArchiveHandlers) => void;
}

function DefaultArchiveBinder({ currentSessionId, onReady }: DefaultArchiveBinderProps) {
  const handlers = useDefaultArchiveHandlers(currentSessionId);
  useEffect(() => {
    onReady(handlers);
  }, [handlers, onReady]);
  return null;
}

interface PopoverBodyProps {
  model: WorktreeStorageViewModel;
  aliasRepo: string | null;
  isWorktreeSession: boolean;
  isRefreshing: boolean;
  isMeasuring: boolean;
  hasMeasurement: boolean;
  measurementProgress?: string;
  retryLater?: boolean;
  onRefresh: () => void;
  onNextPage?: () => void;
  initialTab?: 'inUse' | 'reclaimable' | null;
  activeCleanAction: string | null;
  archiveBusyAction: string | null;
  onOpenCurrentDir?: () => void;
  onArchiveItem: (item: WorktreeStorageInUseItem) => Promise<boolean>;
  onNavigateSession?: (session: Session) => void | Promise<void>;
  onModalActiveChange: (active: boolean) => void;
  onClose: () => void;
}

function WorktreeStoragePopoverBody({
  model,
  aliasRepo,
  isWorktreeSession,
  isRefreshing,
  isMeasuring,
  hasMeasurement,
  measurementProgress,
  retryLater,
  onRefresh,
  onNextPage,
  initialTab,
  activeCleanAction,
  archiveBusyAction,
  onOpenCurrentDir,
  onArchiveItem,
  onNavigateSession,
  onModalActiveChange,
  onClose,
}: PopoverBodyProps) {
  const { t } = useTranslation();
  const missingSizeLabel = isMeasuring ? t('ccAgent.worktreeStorage.measuring') : t('ccAgent.worktreeStorage.notMeasured');

  const reclaimableUnpushedCount = useMemo(
    () => model.reclaimableItems.filter((item) => !item.needsForceClean && item.needsUnpushedConfirm).length,
    [model.reclaimableItems],
  );
  const reclaimableResidualCount = useMemo(
    () => model.reclaimableItems.filter((item) => item.needsForceClean).length,
    [model.reclaimableItems],
  );

  const [selectedTab, setSelectedTab] = useState<'reclaimable' | 'inUse'>(() => {
    if (initialTab === 'reclaimable' && model.reclaimableItems.length > 0) return 'reclaimable';
    if (initialTab === 'inUse' && model.inUseItems.length > 0) return 'inUse';
    if (activeCleanAction === 'all' && model.reclaimableItems.length > 0) return 'reclaimable';
    return model.inUseItems.length > 0 ? 'inUse' : 'reclaimable';
  });
  const [doneNotice, setDoneNotice] = useState<string | null>(null);
  const [openingMultiboxUi, setOpeningMultiboxUi] = useState(false);
  const [pendingPrompt, setPendingPrompt] = useState<PendingActionPrompt | null>(null);
  const [autoPolicy, setAutoPolicy] = useState<WorktreeAutoCleanupPolicy>({
    ...DEFAULT_WORKTREE_AUTO_CLEANUP_POLICY,
    customized: false,
  });
  const hasPolicyApi = typeof window.electronAPI?.worktreeGetAutoCleanupPolicy === 'function';
  const mountedRef = useRef(true);
  const policyWriteEpochRef = useRef(0);
  const busyAction = activeCleanAction ?? archiveBusyAction;

  useEffect(() => {
    onModalActiveChange(pendingPrompt !== null || Boolean(archiveBusyAction));
    return () => onModalActiveChange(false);
  }, [pendingPrompt, archiveBusyAction, onModalActiveChange]);

  useEffect(() => {
    mountedRef.current = true;
    const readPolicy = window.electronAPI?.worktreeGetAutoCleanupPolicy;
    if (typeof readPolicy === 'function') {
      const epoch = policyWriteEpochRef.current;
      void readPolicy()
        .then((next) => {
          if (!mountedRef.current || !next || policyWriteEpochRef.current !== epoch) return;
          setAutoPolicy(next);
        })
        .catch(() => undefined);
    }
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const activeTab: 'reclaimable' | 'inUse' =
    selectedTab === 'reclaimable' && model.reclaimableItems.length === 0 && !doneNotice
      ? 'inUse'
      : selectedTab;

  const canClean = typeof window.electronAPI?.worktreeCleanupIdle === 'function';
  const canUpdatePolicy = typeof window.electronAPI?.worktreeSetAutoCleanupPolicy === 'function';
  const canOpenMultiboxUi = typeof window.electronAPI?.worktreeOpenMultiboxUi === 'function';
  const isCleaningAll = busyAction === 'all';

  const handleOpenMultiboxUi = useCallback(async () => {
    const openUi = window.electronAPI?.worktreeOpenMultiboxUi;
    if (typeof openUi !== 'function' || openingMultiboxUi) return;
    setOpeningMultiboxUi(true);
    try {
      const result = await openUi({ baseRepo: model.baseRepo });
      if (result?.ok) {
        onClose();
        return;
      }
      if (result?.reason === 'missing-ui') {
        toast.warning(t('ccAgent.worktreeStorage.openMultiboxUiMissing'));
      } else {
        toast.error(t('ccAgent.worktreeStorage.openMultiboxUiFailed'));
      }
    } catch {
      toast.error(t('ccAgent.worktreeStorage.openMultiboxUiFailed'));
    } finally {
      if (mountedRef.current) setOpeningMultiboxUi(false);
    }
  }, [model.baseRepo, onClose, openingMultiboxUi, t]);

  const runCleanPaths = useCallback(
    async (
      paths: string[],
      actionKey: string,
      options?: { allowUnpushed?: boolean; force?: boolean; deleteMergedBranches?: boolean },
    ) => {
      const cleanFn = window.electronAPI?.worktreeCleanupIdle;
      if (!cleanFn || paths.length === 0 || busyAction !== null) return;
      setDoneNotice(null);
      setPendingPrompt(null);
      try {
        const result = await runWorktreeStorageCleanup({
          baseRepo: model.baseRepo,
          aliasRepo,
          actionKey,
          task: () =>
            cleanupWorktreeBatches(cleanFn, {
              baseRepo: model.baseRepo,
              paths,
              allowUnpushed: options?.allowUnpushed === true,
              ...(options?.force === true ? { force: true } : {}),
              deleteMergedBranches: options?.deleteMergedBranches ?? autoPolicy.deleteMergedBranches,
            }),
        });
        if (!mountedRef.current) return;
        const failureToastKey = selectWorktreeCleanupFailureToastKey(result);
        if (result.removedCount > 0) {
          setDoneNotice(
            t('ccAgent.worktreeStorage.cleanedDone', {
              count: result.removedCount,
              size: result.reclaimedBytes === null ? t('ccAgent.worktreeStorage.notMeasured') : formatWorktreeStorageBytes(result.reclaimedBytes),
            }),
          );
          if (failureToastKey) {
            toast.error(t(failureToastKey));
          }
        } else if (failureToastKey) {
          toast.error(t(failureToastKey));
        } else {
          toast.info(t('settings.worktreeStorage.nothingCleanedToast'));
        }
      } catch {
        toast.error(t('settings.worktreeStorage.cleanFailed'));
      }
    },
    [aliasRepo, autoPolicy.deleteMergedBranches, busyAction, model.baseRepo, t],
  );

  const runCleanReclaimBatch = useCallback(
    async (params: {
      normalPaths: string[];
      residualForcePaths: string[];
      allowUnpushed: boolean;
    }) => {
      const cleanFn = window.electronAPI?.worktreeCleanupIdle;
      if (
        !cleanFn ||
        (params.normalPaths.length === 0 && params.residualForcePaths.length === 0) ||
        busyAction !== null
      ) {
        return;
      }
      setDoneNotice(null);
      setPendingPrompt(null);
      try {
        const result = await runWorktreeStorageCleanup({
          baseRepo: model.baseRepo,
          aliasRepo,
          actionKey: 'all',
          task: async () => {
            let removedCount = 0;
            let reclaimedBytes: number | null = 0;
            let failedCount = 0;
            let busyCount = 0;
            let lockedFileCount = 0;
            if (params.normalPaths.length > 0) {
              const normalRes = await cleanupWorktreeBatches(cleanFn, {
                baseRepo: model.baseRepo,
                paths: params.normalPaths,
                allowUnpushed: params.allowUnpushed,
                deleteMergedBranches: autoPolicy.deleteMergedBranches,
              });
              removedCount += normalRes.removedCount;
              reclaimedBytes = addReclaimedWorktreeBytes(reclaimedBytes, normalRes.reclaimedBytes);
              failedCount += normalRes.failedCount;
              busyCount += normalRes.busyCount;
              lockedFileCount += normalRes.lockedFileCount;
            }
            if (params.residualForcePaths.length > 0) {
              const residualRes = await cleanupWorktreeBatches(cleanFn, {
                baseRepo: model.baseRepo,
                paths: params.residualForcePaths,
                allowUnpushed: true,
                force: true,
                deleteMergedBranches: false,
              });
              removedCount += residualRes.removedCount;
              reclaimedBytes = addReclaimedWorktreeBytes(reclaimedBytes, residualRes.reclaimedBytes);
              failedCount += residualRes.failedCount;
              busyCount += residualRes.busyCount;
              lockedFileCount += residualRes.lockedFileCount;
            }
            return { removedCount, reclaimedBytes, failedCount, busyCount, lockedFileCount };
          },
        });
        if (!mountedRef.current) return;
        const failureToastKey = selectWorktreeCleanupFailureToastKey(result);
        if (result.removedCount > 0) {
          setDoneNotice(
            t('ccAgent.worktreeStorage.cleanedDone', {
              count: result.removedCount,
              size: result.reclaimedBytes === null ? t('ccAgent.worktreeStorage.notMeasured') : formatWorktreeStorageBytes(result.reclaimedBytes),
            }),
          );
          if (failureToastKey) {
            toast.error(t(failureToastKey));
          }
        } else if (failureToastKey) {
          toast.error(t(failureToastKey));
        } else {
          toast.info(t('settings.worktreeStorage.nothingCleanedToast'));
        }
      } catch {
        toast.error(t('settings.worktreeStorage.cleanFailed'));
      }
    },
    [aliasRepo, autoPolicy.deleteMergedBranches, busyAction, model.baseRepo, t],
  );

  const handleArchiveItem = useCallback(
    async (item: WorktreeStorageInUseItem) => {
      if (!item.session || busyAction !== null) return;
      setDoneNotice(null);
      setPendingPrompt(null);
      const archived = await onArchiveItem(item);
      if (archived && !item.isCurrent && mountedRef.current) {
        setDoneNotice(
          t('ccAgent.worktreeStorage.archivedDone', {
            size: formatWorktreeStorageBytes(item.sizeBytes),
          }),
        );
      }
    },
    [busyAction, onArchiveItem, t],
  );

  const handlePolicyPatch = useCallback(
    async (patch: { enabled?: boolean; idleDays?: WorktreeAutoCleanupDays }) => {
      const savePolicy = window.electronAPI?.worktreeSetAutoCleanupPolicy;
      if (typeof savePolicy !== 'function') return;
      const previous = autoPolicy;
      const epoch = ++policyWriteEpochRef.current;
      setAutoPolicy((prev) => ({ ...prev, ...patch, customized: true }));
      try {
        const updated = await savePolicy(patch);
        if (mountedRef.current && updated && policyWriteEpochRef.current === epoch) {
          setAutoPolicy(updated);
        }
      } catch {
        if (mountedRef.current && policyWriteEpochRef.current === epoch) {
          setAutoPolicy(previous);
        }
        toast.error(t('settings.worktreeStorage.policySaveFailed'));
      }
    },
    [autoPolicy, t],
  );

  const infoTooltip = useMemo(() => {
    const base = model.usesMultibox
      ? t('ccAgent.worktreeStorage.infoMultibox')
      : t('ccAgent.worktreeStorage.infoGit');
    if (model.isMacOs && !model.usesMultibox) {
      return `${base} ${t('ccAgent.worktreeStorage.infoMacOsNote')}`;
    }
    return base;
  }, [model.isMacOs, model.usesMultibox, t]);

  const daysOptions = useMemo(
    () =>
      WORKTREE_AUTO_CLEANUP_DAYS_OPTIONS.map((days) => ({
        value: String(days),
        label: t('settings.worktreeStorage.daysOption', { days }),
      })),
    [t],
  );

  return (
    <div data-testid="worktree-storage-popover" className="flex flex-col">
      <div className="px-4 pb-3.5 pt-3.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-13 font-semibold text-[var(--text-primary)]" title={model.repoName}>
              {model.repoName}
            </span>
            {model.usesMultibox &&
              (canOpenMultiboxUi ? (
                <Tip text={t('ccAgent.worktreeStorage.openMultiboxUiTip')} side="top">
                  <button
                    type="button"
                    data-testid="worktree-storage-multibox-badge"
                    aria-label={t('ccAgent.worktreeStorage.openMultiboxUiTip')}
                    disabled={openingMultiboxUi}
                    onClick={() => void handleOpenMultiboxUi()}
                    className={cn(
                      'inline-flex h-[18px] shrink-0 cursor-pointer items-center gap-0.5 rounded-full bg-[var(--surface-chip)] px-1.5 text-10 font-medium leading-none text-[var(--text-secondary)] transition-colors',
                      'hover:bg-[var(--button-secondary-hover)] hover:text-[var(--text-primary)]',
                      'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                      'disabled:cursor-not-allowed disabled:opacity-60',
                    )}
                  >
                    <span>multibox</span>
                    {openingMultiboxUi ? (
                      <Spinner size={9.5} className="shrink-0" />
                    ) : (
                      <ArrowUpRight size={10} strokeWidth={2} aria-hidden className="shrink-0 opacity-75" />
                    )}
                  </button>
                </Tip>
              ) : (
                <span
                  data-testid="worktree-storage-multibox-badge"
                  className="inline-flex h-[18px] shrink-0 items-center rounded-full bg-[var(--surface-chip)] px-1.5 text-10 font-medium leading-none text-[var(--text-secondary)]"
                >
                  multibox
                </span>
              ))}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {isRefreshing && (
              <Spinner
                size={12}
                data-testid="worktree-storage-refreshing"
                className="shrink-0 text-[var(--text-tertiary)]"
              />
            )}
            <button
              type="button"
              aria-label={t('settings.worktreeStorage.rescan')}
              disabled={isRefreshing || activeCleanAction !== null}
              onClick={onRefresh}
              className="rounded p-1 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
            >
              <RefreshCw size={12} aria-hidden />
            </button>
            {onNextPage && !retryLater && <button type="button" onClick={onNextPage} disabled={isRefreshing || activeCleanAction !== null}
              className="rounded px-1 text-11 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]">
              {t('ccAgent.worktreeStorage.nextBatch')}
            </button>}
            <span
              data-testid="worktree-storage-total"
              className="text-18 font-semibold leading-tight tracking-tight tabular-nums text-[var(--text-primary)]"
            >
              {hasMeasurement ? formatMeasuredWorktreeBytes(model.totalBytes, model.hasApproximateSize) : missingSizeLabel}
            </span>
          </div>
        </div>
        {retryLater && <p role="status" className="mt-1 text-11 text-[var(--text-secondary)]">
          {t('ccAgent.worktreeStorage.retryScanLater')}
        </p>}
        {measurementProgress && (
          <p className="mt-1 text-11 tabular-nums text-[var(--text-secondary)]">{measurementProgress}</p>
        )}
        <div className="mt-1 flex items-center gap-1.5 text-11 text-[var(--text-secondary)]">
          {isWorktreeSession && model.currentItem ? (
            <>
              <span className="min-w-0 truncate tabular-nums">
                {t('ccAgent.worktreeStorage.currentSummary', {
                  name: model.currentItem.shortName,
                  size: model.currentItem.candidate.sizeBytes === undefined ? missingSizeLabel : formatMeasuredWorktreeBytes(model.currentBytes, model.currentApproximate),
                })}
              </span>
              {onOpenCurrentDir && (
                <button
                  type="button"
                  onClick={() => {
                    onOpenCurrentDir();
                    onClose();
                  }}
                  className="inline-flex shrink-0 cursor-pointer items-center gap-0.5 text-11 text-[var(--text-tertiary)] transition-colors hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                >
                  <span>{t('ccAgent.worktreeStorage.openDir')}</span>
                  <ChevronRight size={11} aria-hidden />
                </button>
              )}
            </>
          ) : (
            <span
              className="min-w-0 truncate tabular-nums"
              title={
                model.isMainOnFeatureBranch && model.mainBranch
                  ? t('ccAgent.worktreeStorage.mainBranchSummary', {
                      branch: model.mainBranch,
                    })
                  : undefined
              }
            >
              {model.isMainOnFeatureBranch && model.mainBranch
                ? t('ccAgent.worktreeStorage.mainBranchSummary', {
                    branch: model.mainBranch,
                  })
                : t('ccAgent.worktreeStorage.repoCountSummary', {
                    count: model.inUseItems.length + model.reclaimableItems.length,
                  })}
            </span>
          )}
        </div>
        {model.isDiskLow && model.diskFreeBytes !== null && model.diskFreePercent !== null && (
          <div
            data-testid="worktree-storage-disk-low-note"
            className={cn(
              'mt-1.5 inline-flex items-center gap-1 text-11 font-medium tabular-nums',
              model.isDiskCritical ? 'text-[var(--error-fg)]' : 'text-[var(--warning-fg)]',
            )}
          >
            <HardDrive size={11} aria-hidden className="shrink-0" />
            <span>
              {t('ccAgent.worktreeStorage.diskLowSummary', {
                free: formatWorktreeStorageBytes(model.diskFreeBytes),
                percent: model.diskFreePercent,
              })}
            </span>
          </div>
        )}

        <div className="mt-3.5">
          <div className="flex h-1.5 w-full gap-0.5 overflow-hidden rounded-full bg-[var(--surface-chip)]">
            {model.inUsePercent > 0 && (
              <div
                data-testid="worktree-storage-bar-inuse"
                className="h-full rounded-full bg-[var(--info-700)] transition-[width] duration-[var(--motion-base)] motion-reduce:transition-none"
                style={{ width: `${model.inUsePercent}%` }}
              />
            )}
            {model.reclaimablePercent > 0 && (
              <div
                data-testid="worktree-storage-bar-reclaimable"
                className="h-full rounded-full bg-[var(--usage-model-1)] transition-[width] duration-[var(--motion-base)] motion-reduce:transition-none"
                style={{ width: `${model.reclaimablePercent}%` }}
              />
            )}
          </div>

          <div role="tablist" className="mt-2.5 grid grid-cols-2 gap-1.5">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'inUse'}
              data-testid="worktree-storage-tab-inuse"
              disabled={isCleaningAll}
              onClick={() => {
                setSelectedTab('inUse');
                setDoneNotice(null);
                setPendingPrompt(null);
              }}
              className={cn(
                'flex cursor-pointer items-center justify-between gap-1.5 rounded-lg border px-2 py-1.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:cursor-not-allowed disabled:opacity-60',
                activeTab === 'inUse'
                  ? 'border-[var(--border-default)] bg-[var(--surface)] text-[var(--text-primary)]'
                  : 'border-transparent text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]',
              )}
            >
              <span className="flex min-w-0 items-center gap-1.5 text-11 font-medium">
                <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-[var(--info-700)]" />
                <span className="truncate tabular-nums">
                  {t('ccAgent.worktreeStorage.tabInUse', { count: model.inUseItems.length })}
                </span>
              </span>
              <span className="shrink-0 text-11 font-medium tabular-nums text-[var(--text-primary)]">
                {model.inUseItems.some(item => item.candidate.sizeBytes !== undefined) ? formatMeasuredWorktreeBytes(model.inUseBytes, model.inUseItems.some(item => item.approximate)) : missingSizeLabel}
              </span>
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'reclaimable'}
              data-testid="worktree-storage-tab-reclaimable"
              disabled={isCleaningAll}
              onClick={() => {
                setSelectedTab('reclaimable');
                setDoneNotice(null);
                setPendingPrompt(null);
              }}
              className={cn(
                'flex cursor-pointer items-center justify-between gap-1.5 rounded-lg border px-2 py-1.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:cursor-not-allowed disabled:opacity-60',
                activeTab === 'reclaimable'
                  ? 'border-[var(--border-default)] bg-[var(--surface)] text-[var(--text-primary)]'
                  : 'border-transparent text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]',
              )}
            >
              <span className="flex min-w-0 items-center gap-1.5 text-11 font-medium">
                <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-[var(--usage-model-1)]" />
                <span className="truncate tabular-nums">
                  {t('ccAgent.worktreeStorage.tabReclaimable', { count: model.reclaimableItems.length })}
                </span>
              </span>
              <span className="shrink-0 text-11 font-medium tabular-nums text-[var(--text-primary)]">
                {model.reclaimableItems.some(item => item.candidate.sizeBytes !== undefined) ? formatMeasuredWorktreeBytes(model.reclaimableBytes, model.reclaimableItems.some(item => item.approximate)) : model.reclaimableItems.length > 0 ? missingSizeLabel : t('ccAgent.worktreeStorage.notMeasured')}
              </span>
            </button>
          </div>
        </div>
      </div>

      <div
        aria-busy={isCleaningAll || undefined}
        className="relative border-t border-[var(--border-default)] py-2"
      >
        {doneNotice && (
          <div
            role="status"
            data-testid="worktree-storage-done-banner"
            className="mx-2 mb-2 flex items-center gap-1.5 rounded-lg bg-[color-mix(in_srgb,var(--status-success)_12%,transparent)] px-2.5 py-1.5 text-11 font-medium text-[var(--status-success)]"
          >
            <Check size={13} strokeWidth={2.2} aria-hidden className="shrink-0" />
            <span className="min-w-0">{doneNotice}</span>
          </div>
        )}

        {activeTab === 'reclaimable' ? (
          model.reclaimableItems.length > 0 ? (
            <div
              className={cn(
                'scrollbar-hide max-h-[216px] space-y-0.5 overflow-y-auto px-2 transition-opacity',
                isCleaningAll && 'pointer-events-none select-none opacity-35',
              )}
            >
                {model.reclaimableItems.map((item) => {
                  const rowBusy = busyAction === `one:${item.candidate.path}`;
                  return (
                    <div
                      key={item.candidate.path}
                      className="group flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 transition-colors hover:bg-[var(--surface-hover)]"
                    >
                      <div className="min-w-0 flex-1">
                        <div
                          className="truncate font-mono text-12 font-medium text-[var(--text-primary)]"
                          title={item.candidate.name}
                        >
                          {item.candidate.name}
                        </div>
                        <div className="truncate text-11 tabular-nums text-[var(--text-tertiary)]">
                          {formatReclaimableReason(item, t)}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <span className="text-12 font-medium tabular-nums text-[var(--text-secondary)]">
                          {item.candidate.sizeBytes === undefined ? missingSizeLabel : formatMeasuredWorktreeBytes(item.sizeBytes, item.approximate)}
                        </span>
                        {canClean && (
                          <Tip
                            text={
                              item.needsForceClean
                                ? t('ccAgent.worktreeStorage.cleanResidualTip')
                                : item.needsUnpushedConfirm
                                  ? t('ccAgent.worktreeStorage.cleanUnpushedTip')
                                  : t('ccAgent.worktreeStorage.cleanOne')
                            }
                            side="top"
                          >
                            <button
                              type="button"
                              data-testid="worktree-storage-clean-one-btn"
                              aria-label={t('ccAgent.worktreeStorage.cleanOne')}
                              disabled={busyAction !== null}
                              onClick={() => {
                                if (item.needsForceClean) {
                                  setDoneNotice(null);
                                  setPendingPrompt({
                                    kind: 'residual-one',
                                    path: item.candidate.path,
                                    label: item.shortName,
                                  });
                                } else if (item.needsUnpushedConfirm) {
                                  setDoneNotice(null);
                                  setPendingPrompt({
                                    kind: 'unpushed-one',
                                    path: item.candidate.path,
                                    label: item.shortName,
                                  });
                                } else {
                                  void runCleanPaths(
                                    [item.candidate.path],
                                    `one:${item.candidate.path}`,
                                  );
                                }
                              }}
                              className={cn(
                                'inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-lg text-[var(--text-tertiary)] transition-all',
                                'opacity-45 group-hover:opacity-100 focus-visible:opacity-100',
                                'hover:bg-[color-mix(in_srgb,var(--text-danger)_12%,transparent)] hover:text-[var(--text-danger)]',
                                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                                'disabled:cursor-not-allowed disabled:opacity-40',
                                rowBusy && 'opacity-100',
                              )}
                            >
                              {rowBusy ? (
                                <Spinner size={12} />
                              ) : (
                                <Trash2 size={13} strokeWidth={1.85} aria-hidden />
                              )}
                            </button>
                          </Tip>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
          ) : (
            <div className="px-4 py-3 text-center text-12 text-[var(--text-secondary)]">
              {t('ccAgent.worktreeStorage.emptyReclaimable')}
            </div>
          )
        ) : model.inUseItems.length > 0 ? (
          <div className="scrollbar-hide max-h-[216px] space-y-0.5 overflow-y-auto px-2">
              {model.inUseItems.map((item) => {
                const archiving = busyAction === `archive:${item.candidate.path}`;
                const rowCleaning =
                  busyAction === `one:${item.candidate.path}` ||
                  busyAction === `force:${item.candidate.path}`;
                const hasLinkedSession = item.session !== null;
                const timeMeta =
                  item.lockReason === 'running'
                    ? t('ccAgent.worktreeStorage.statusRunning')
                    : item.inactiveDays > 0
                      ? t('ccAgent.worktreeStorage.inactiveDays', { days: item.inactiveDays })
                      : t('ccAgent.worktreeStorage.activeRecently');
                const nonSessionReason = item.lockReason
                  ? formatShortProtectionReason(item.lockReason, item, t)
                  : null;
                const canClickForceLock = item.canForceDelete && canClean;
                const canJumpSession = Boolean(item.session && !item.isCurrent && onNavigateSession);
                const rowTextContent = (
                  <>
                    <div className="flex items-center gap-1.5">
                      <span
                        className={cn(
                          'truncate text-12 font-medium text-[var(--text-primary)]',
                          !hasLinkedSession && 'font-mono',
                          canJumpSession &&
                            'decoration-[var(--border-default)] underline-offset-2 group-hover/jump:underline',
                        )}
                        title={item.displayTitle}
                      >
                        {item.displayTitle}
                      </span>
                      {canJumpSession && (
                        <ArrowUpRight
                          size={12}
                          strokeWidth={2}
                          aria-hidden
                          className="shrink-0 text-[var(--text-tertiary)] opacity-0 transition-opacity group-hover/jump:opacity-100 group-focus-visible/jump:opacity-100"
                        />
                      )}
                      {item.isCurrent && (
                        <span
                          data-testid="worktree-storage-current-badge"
                          className="inline-flex h-[18px] shrink-0 items-center gap-1 rounded-full border border-[color-mix(in_srgb,var(--status-success)_28%,transparent)] bg-[color-mix(in_srgb,var(--status-success)_14%,transparent)] px-1.5 text-10 font-medium leading-none text-[var(--status-success)]"
                        >
                          <span
                            aria-hidden
                            className="size-1.5 shrink-0 rounded-full bg-[var(--status-success)]"
                          />
                          <span>{t('ccAgent.worktreeStorage.currentBadge')}</span>
                        </span>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5 truncate text-11 text-[var(--text-tertiary)]">
                      {hasLinkedSession ? (
                        <>
                          <span className="truncate font-mono">{item.shortName}</span>
                          <span aria-hidden>·</span>
                          <span className="shrink-0 tabular-nums">{timeMeta}</span>
                        </>
                      ) : nonSessionReason ? (
                        <>
                          <span className="truncate">{nonSessionReason}</span>
                          {item.lockReason !== 'unchecked' && <>
                            <span aria-hidden>·</span>
                            <span className="shrink-0 tabular-nums">{timeMeta}</span>
                          </>}
                        </>
                      ) : (
                        <span className="shrink-0 tabular-nums">{timeMeta}</span>
                      )}
                    </div>
                  </>
                );
                return (
                  <div
                    key={item.candidate.path}
                    className="group flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 transition-colors hover:bg-[var(--surface-hover)]"
                  >
                    {canJumpSession ? (
                      <Tip text={t('ccAgent.worktreeStorage.jumpSessionTip')} side="top">
                        <button
                          type="button"
                          data-testid="worktree-storage-jump-btn"
                          disabled={busyAction !== null}
                          onClick={() => {
                            setDoneNotice(null);
                            setPendingPrompt({ kind: 'jump-session', item });
                          }}
                          className="group/jump min-w-0 flex-1 cursor-pointer rounded-lg text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:cursor-not-allowed disabled:opacity-60"
                        >
                          {rowTextContent}
                        </button>
                      </Tip>
                    ) : (
                      <div className="min-w-0 flex-1">{rowTextContent}</div>
                    )}

                    <div className="flex shrink-0 items-center gap-1.5">
                      <span className="text-12 font-medium tabular-nums text-[var(--text-secondary)]">
                        {item.candidate.sizeBytes === undefined ? missingSizeLabel : formatMeasuredWorktreeBytes(item.sizeBytes, item.approximate)}
                      </span>
                      {item.canArchive ? (
                        <Tip
                          text={
                            item.isCurrent
                              ? t('ccAgent.worktreeStorage.archiveCurrentTip')
                              : t('ccAgent.worktreeStorage.archiveRelease')
                          }
                          side="top"
                        >
                          <button
                            type="button"
                            data-testid="worktree-storage-archive-btn"
                            aria-label={
                              item.isCurrent
                                ? t('ccAgent.worktreeStorage.archiveCurrentTip')
                                : t('ccAgent.worktreeStorage.archiveRelease')
                            }
                            disabled={busyAction !== null}
                            onClick={() => void handleArchiveItem(item)}
                            className={cn(
                              'inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-lg text-[var(--text-tertiary)] transition-all',
                              'opacity-50 group-hover:opacity-100 focus-visible:opacity-100',
                              'hover:bg-[var(--button-secondary-hover)] hover:text-[var(--text-primary)]',
                              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                              'disabled:cursor-not-allowed disabled:opacity-40',
                              archiving && 'opacity-100',
                            )}
                          >
                            {archiving ? (
                              <Spinner size={12} />
                            ) : (
                              <Archive size={13} strokeWidth={1.85} aria-hidden />
                            )}
                          </button>
                        </Tip>
                      ) : !item.isCurrent && item.lockReason ? (
                        <Tip
                          text={formatLockTooltip(item.lockReason, item, t, canClickForceLock)}
                          side="top"
                        >
                          <button
                            type="button"
                            data-testid="worktree-storage-lock-btn"
                            aria-label={formatLockTooltip(item.lockReason, item, t, canClickForceLock)}
                            disabled={busyAction !== null}
                            onClick={() => {
                              setDoneNotice(null);
                              if (item.lockReason === 'running') {
                                setPendingPrompt({ kind: 'running-blocked', item });
                              } else if (canClickForceLock) {
                                setPendingPrompt({ kind: 'force', item });
                              }
                            }}
                            className={cn(
                              'inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-lg text-[var(--text-tertiary)] transition-all',
                              'opacity-65 group-hover:opacity-100 focus-visible:opacity-100',
                              canClickForceLock
                                ? 'hover:bg-[var(--warning-bg-soft)] hover:text-[var(--warning-fg)]'
                                : 'hover:bg-[var(--button-secondary-hover)] hover:text-[var(--text-secondary)]',
                              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                              'disabled:cursor-not-allowed disabled:opacity-40',
                              rowCleaning && 'opacity-100',
                            )}
                          >
                            {rowCleaning ? (
                              <Spinner size={12} />
                            ) : (
                              <Lock size={12.5} strokeWidth={1.9} aria-hidden />
                            )}
                          </button>
                        </Tip>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
        ) : (
          <div className="px-4 py-3 text-center text-12 text-[var(--text-secondary)]">
            {t('ccAgent.worktreeStorage.emptyInUse')}
          </div>
        )}

        {isCleaningAll && (
          <div
            role="status"
            data-testid="worktree-storage-cleaning-overlay"
            className="absolute inset-0 flex items-center justify-center"
          >
            <div className="inline-flex items-center gap-2 rounded-full border border-[var(--border-default)] bg-[var(--surface-elevated)] px-3 py-1.5 text-12 font-medium text-[var(--text-primary)] shadow-[shadow:var(--shadow-menu)]">
              <Spinner size={12.5} />
              <span>{t('ccAgent.worktreeStorage.cleaning')}</span>
            </div>
          </div>
        )}
      </div>

      {canClean && activeTab === 'reclaimable' && model.reclaimableItems.length > 0 && (
        <div className="border-t border-[color-mix(in_srgb,var(--border-default)_55%,transparent)] px-2 py-1.5">
          <button
            type="button"
            data-testid="worktree-storage-clean-all"
            aria-label={t('ccAgent.worktreeStorage.cleanAllTip')}
            disabled={busyAction !== null}
            onClick={() => {
              setDoneNotice(null);
              const normalPaths = model.reclaimableItems
                .filter((item) => !item.needsForceClean)
                .map((item) => item.candidate.path);
              const residualForcePaths = model.reclaimableItems
                .filter((item) => item.needsForceClean)
                .map((item) => item.candidate.path);
              setPendingPrompt({
                kind: 'reclaim-batch',
                normalPaths,
                residualForcePaths,
                count: model.reclaimableItems.length,
                unpushedCount: reclaimableUnpushedCount,
                residualCount: reclaimableResidualCount,
                bytes: model.reclaimableBytes,
              });
            }}
            className={cn(
              'flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-12 font-medium tabular-nums text-[var(--text-secondary)] transition-colors',
              'hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
              'disabled:cursor-not-allowed disabled:opacity-50',
            )}
          >
            <span className="min-w-0 truncate">
              {isCleaningAll
                ? t('ccAgent.worktreeStorage.cleaning')
                : t('ccAgent.worktreeStorage.batchSafeSummary', {
                    size: formatWorktreeStorageBytes(model.reclaimableBytes),
                  })}
            </span>
            <span className="inline-flex size-6 shrink-0 items-center justify-center">
              {isCleaningAll ? (
                <Spinner size={12.5} />
              ) : (
                <Trash2 size={13.5} strokeWidth={1.9} aria-hidden />
              )}
            </span>
          </button>
        </div>
      )}

      {hasPolicyApi && (
        <div className="flex items-center justify-between gap-2 border-t border-[var(--border-default)] bg-[var(--surface-hover-soft)] px-4 py-2.5">
          <div className="flex min-w-0 items-center gap-1 text-12 text-[var(--text-secondary)]">
            <span className="shrink-0">{t('ccAgent.worktreeStorage.autoCleanPrefix')}</span>
            <Select
              size="inline"
              label={t('settings.worktreeStorage.idleDaysTitle')}
              value={String(autoPolicy.idleDays)}
              disabled={!canUpdatePolicy}
              onValueChange={(val) =>
                void handlePolicyPatch({ idleDays: Number(val) as WorktreeAutoCleanupDays })
              }
              options={daysOptions}
              contentClassName="z-modal-popover-nested"
            />
            <span className="shrink-0">{t('ccAgent.worktreeStorage.autoCleanSuffix')}</span>
          </div>

          <div className="flex shrink-0 items-center gap-2.5">
            <Tip text={infoTooltip} side="top" contentClassName="max-w-[260px]">
              <button
                type="button"
                aria-label={t('ccAgent.worktreeStorage.infoAria')}
                className="inline-flex cursor-help items-center text-[var(--text-tertiary)] transition-colors hover:text-[var(--text-secondary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
              >
                <Info size={13} aria-hidden />
              </button>
            </Tip>
            <Switch
              data-testid="worktree-storage-auto-clean-switch"
              checked={autoPolicy.enabled}
              disabled={!canUpdatePolicy}
              onCheckedChange={(checked) => void handlePolicyPatch({ enabled: checked })}
              aria-label={t('settings.worktreeStorage.autoCleanTitle')}
            />
          </div>
        </div>
      )}

      {pendingPrompt && (
        <ConfirmDialog
          open={true}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setPendingPrompt(null);
          }}
          title={
            pendingPrompt.kind === 'force'
              ? t('ccAgent.worktreeStorage.forceConfirmTitle', {
                  name: pendingPrompt.item.displayTitle,
                })
              : pendingPrompt.kind === 'running-blocked'
                ? t('ccAgent.worktreeStorage.runningBlockedTitle')
                : pendingPrompt.kind === 'jump-session'
                  ? t('ccAgent.worktreeStorage.jumpSessionTitle', {
                      title: pendingPrompt.item.displayTitle,
                    })
                  : pendingPrompt.kind === 'residual-one'
                    ? t('ccAgent.worktreeStorage.confirmResidualTitleSingle', {
                        name: pendingPrompt.label,
                      })
                    : pendingPrompt.kind === 'unpushed-one'
                      ? t('ccAgent.worktreeStorage.confirmUnpushedTitleSingle', {
                          name: pendingPrompt.label,
                        })
                      : pendingPrompt.unpushedCount === pendingPrompt.count
                        ? t('ccAgent.worktreeStorage.confirmUnpushedTitleBatch', {
                            count: pendingPrompt.count,
                          })
                        : t('ccAgent.worktreeStorage.confirmSafeBatchTitle', {
                            count: pendingPrompt.count,
                          })
          }
          description={
            pendingPrompt.kind === 'force'
              ? !pendingPrompt.item.candidate.failedRecycle &&
                (pendingPrompt.item.candidate.dirtyFiles > 0 ||
                  pendingPrompt.item.candidate.unpushedCommits > 0)
                ? t('ccAgent.worktreeStorage.forceConfirmSnapshotNote', {
                    reasons: collectRiskLabels(pendingPrompt.item, t).join(' · '),
                  })
                : t('ccAgent.worktreeStorage.forceConfirmWarningNote', {
                    reasons: collectRiskLabels(pendingPrompt.item, t).join(' · '),
                  })
              : pendingPrompt.kind === 'running-blocked'
                ? t('ccAgent.worktreeStorage.runningBlockedNotice', {
                    name: pendingPrompt.item.displayTitle,
                  })
                : pendingPrompt.kind === 'jump-session'
                  ? t('ccAgent.worktreeStorage.jumpSessionDesc', {
                      title: pendingPrompt.item.displayTitle,
                    })
                  : pendingPrompt.kind === 'residual-one'
                    ? t('ccAgent.worktreeStorage.confirmResidualSingle', {
                        name: pendingPrompt.label,
                      })
                    : pendingPrompt.kind === 'unpushed-one'
                      ? t('ccAgent.worktreeStorage.confirmUnpushedSingle', {
                          name: pendingPrompt.label,
                        })
                      : pendingPrompt.residualCount > 0 && pendingPrompt.residualCount === pendingPrompt.count
                        ? t('ccAgent.worktreeStorage.confirmResidualBatchDesc', {
                            count: pendingPrompt.count,
                            size: formatWorktreeStorageBytes(pendingPrompt.bytes),
                          })
                        : pendingPrompt.residualCount > 0
                          ? t('ccAgent.worktreeStorage.confirmMixedResidualBatchDesc', {
                              count: pendingPrompt.count,
                              residualCount: pendingPrompt.residualCount,
                              size: formatWorktreeStorageBytes(pendingPrompt.bytes),
                            })
                          : pendingPrompt.unpushedCount === 0
                            ? t('ccAgent.worktreeStorage.confirmSafeBatchDesc', {
                                count: pendingPrompt.count,
                                size: formatWorktreeStorageBytes(pendingPrompt.bytes),
                              })
                            : pendingPrompt.unpushedCount === pendingPrompt.count
                              ? t('ccAgent.worktreeStorage.confirmUnpushedBatch', {
                                  count: pendingPrompt.count,
                                  size: formatWorktreeStorageBytes(pendingPrompt.bytes),
                                })
                              : t('ccAgent.worktreeStorage.confirmMixedBatchDesc', {
                                  count: pendingPrompt.count,
                                  unpushedCount: pendingPrompt.unpushedCount,
                                  size: formatWorktreeStorageBytes(pendingPrompt.bytes),
                                })
          }
          content={
            pendingPrompt.kind === 'force' && !pendingPrompt.item.candidate.managed ? (
              <div className="break-all rounded-lg border border-[var(--border-default)] bg-[var(--surface-hover)] px-3 py-2 font-mono text-12 text-[var(--text-secondary)]">
                {pendingPrompt.item.candidate.path}
              </div>
            ) : undefined
          }
          contentSelectable={pendingPrompt.kind === 'force' && !pendingPrompt.item.candidate.managed}
          showCancel={
            pendingPrompt.kind !== 'running-blocked' ||
            Boolean(pendingPrompt.item.session && onNavigateSession)
          }
          confirmVariant="default"
          confirmText={
            pendingPrompt.kind === 'force'
              ? t('ccAgent.worktreeStorage.forceDeleteAction')
              : pendingPrompt.kind === 'jump-session'
                ? t('ccAgent.worktreeStorage.jumpSessionAction')
                : pendingPrompt.kind === 'running-blocked'
                  ? pendingPrompt.item.session && onNavigateSession
                    ? t('ccAgent.worktreeStorage.jumpSessionAction')
                    : t('common.dismiss')
                  : t('ccAgent.worktreeStorage.confirmUnpushedAction')
          }
          onConfirm={() => {
            if (pendingPrompt.kind === 'force') {
              void runCleanPaths(
                [pendingPrompt.item.candidate.path],
                `force:${pendingPrompt.item.candidate.path}`,
                {
                  allowUnpushed: true,
                  force: true,
                  deleteMergedBranches: false,
                },
              );
              return;
            }
            if (pendingPrompt.kind === 'reclaim-batch') {
              void runCleanReclaimBatch({
                normalPaths: pendingPrompt.normalPaths,
                residualForcePaths: pendingPrompt.residualForcePaths,
                allowUnpushed: pendingPrompt.unpushedCount > 0,
              });
              return;
            }
            if (pendingPrompt.kind === 'residual-one') {
              void runCleanPaths([pendingPrompt.path], `one:${pendingPrompt.path}`, {
                allowUnpushed: true,
                force: true,
                deleteMergedBranches: false,
              });
              return;
            }
            if (pendingPrompt.kind === 'unpushed-one') {
              void runCleanPaths([pendingPrompt.path], `one:${pendingPrompt.path}`, {
                allowUnpushed: true,
              });
              return;
            }
            if (
              (pendingPrompt.kind === 'jump-session' || pendingPrompt.kind === 'running-blocked') &&
              pendingPrompt.item.session &&
              onNavigateSession
            ) {
              const target = pendingPrompt.item.session;
              setPendingPrompt(null);
              onClose();
              void onNavigateSession(target);
              return;
            }
            setPendingPrompt(null);
          }}
        />
      )}
    </div>
  );
}

export function WorktreeStorageChip({
  baseRepo,
  isWorktreeSession,
  currentWorktreePath,
  currentSessionId,
  isRunning,
  archiveStatusPending = false,
  enabled = true,
  onOpenCurrentDir,
  onArchiveSession,
  onNavigateSession,
}: WorktreeStorageChipProps) {
  const { t, i18n } = useTranslation();
  const { dataOwnerId, generation } = getDataOwnerGeneration();
  const panelKey = JSON.stringify([dataOwnerId, generation, baseRepo, currentSessionId]);
  const [openPanelKey, setOpenPanelKey] = useState<string | null>(null);
  const open = openPanelKey === panelKey;
  const openTargetTabRef = useRef<'inUse' | 'reclaimable' | null>(null);
  const modalActiveRef = useRef(false);
  const handleModalActiveChange = useCallback((active: boolean) => {
    modalActiveRef.current = active;
  }, []);
  const handlePopoverOpenChange = useCallback((nextOpen: boolean) => {
    if (!nextOpen) {
      openTargetTabRef.current = null;
    }
    setOpenPanelKey(nextOpen ? panelKey : null);
  }, [panelKey]);

  const canQuery =
    enabled &&
    Boolean(baseRepo) &&
    typeof window.electronAPI?.worktreeCleanupCandidates === 'function';

  const { data, hasLiveBranchState, hasSnapshot, isInitialLoading, isRefreshing, isMeasuring, isStale, activeCleanAction, refresh } =
    useWorktreeStorageSnapshot({
      baseRepo,
      sessionId: currentSessionId,
      currentPath: currentWorktreePath,
      enabled: canQuery,
      isRunning,
      popoverOpen: open,
    });

  const { sessions } = useCCSessions({ includeArchived: 'active' });
  const runningMap = useSyncExternalStore(
    makerChatStore.subscribeAll,
    makerChatStore.getRunningSnapshot,
    makerChatStore.getRunningSnapshot,
  );
  const backgroundActivitySessionIds = useBackgroundActivitySessionIds();
  const backgroundCommandWorkSessionIds = useBackgroundCommandWorkSessionIds();
  const startingSessionIds = useStartingSessionIds();
  const runningSessionIds = useMemo(() => {
    const ids = new Set<string>();
    for (const [id, info] of runningMap.entries()) {
      if (info.isRunning) ids.add(id);
    }
    for (const id of backgroundActivitySessionIds) ids.add(id);
    for (const id of backgroundCommandWorkSessionIds) ids.add(id);
    for (const id of startingSessionIds) ids.add(id);
    if (isRunning && currentSessionId) {
      ids.add(currentSessionId);
    }
    return ids;
  }, [
    runningMap,
    backgroundActivitySessionIds,
    backgroundCommandWorkSessionIds,
    startingSessionIds,
    isRunning,
    currentSessionId,
  ]);
  const isCurrentSessionBusy =
    isRunning || Boolean(currentSessionId && runningSessionIds.has(currentSessionId));
  const footerArchivePending = Boolean(archiveStatusPending);

  const [archiveBusyAction, setArchiveBusyAction] = useState<string | null>(null);
  const [pendingMainArchive, setPendingMainArchive] =
    useState<PendingMainBranchArchivePrompt | null>(null);
  const archiveBusyActionRef = useRef<string | null>(null);
  archiveBusyActionRef.current = archiveBusyAction;
  const activeCleanActionRef = useRef<string | null>(null);
  activeCleanActionRef.current = activeCleanAction;
  const defaultArchiveRef = useRef<DefaultArchiveHandlers | null>(null);
  const setDefaultArchive = useCallback((handlers: DefaultArchiveHandlers) => {
    defaultArchiveRef.current = handlers;
  }, []);
  const mountedChipRef = useRef(true);

  useEffect(() => {
    mountedChipRef.current = true;
    return () => {
      mountedChipRef.current = false;
    };
  }, []);

  useEffect(() => {
    setOpenPanelKey(null);
    setPendingMainArchive(null);
  }, [currentSessionId]);

  const { size: measuredCurrent, measuring: measuringCurrent } = useVisibleCurrentWorktreeSize(
    currentSessionId, enabled && data && isWorktreeSession ? currentWorktreePath : null,
  );
  const model = useMemo(() => {
    if (!data) return null;
    return computeWorktreeStorageViewModel({
      response: data,
      isWorktreeSession,
      currentWorktreePath,
      currentSessionId,
      activeSessions: sessions,
      runningSessionIds,
      suppressCurrentArchive: footerArchivePending,
      currentSize: measuredCurrent,
    });
  }, [
    data,
    isWorktreeSession,
    currentWorktreePath,
    currentSessionId,
    sessions,
    runningSessionIds,
    footerArchivePending,
    measuredCurrent,
  ]);

  const currentSession = useMemo(
    () => (currentSessionId ? sessions.find((s) => s.id === currentSessionId) ?? null : null),
    [sessions, currentSessionId],
  );

  const handleArchiveItem = useCallback(
    async (item: WorktreeStorageInUseItem): Promise<boolean> => {
      if (
        !item.canArchive || !item.session ||
        ((item.isCurrent || (currentWorktreePath &&
          normalizeWorktreePathKey(item.candidate.path) === normalizeWorktreePathKey(currentWorktreePath))) &&
          (item.session.id !== currentSessionId || currentSession?.id !== currentSessionId)) ||
        archiveBusyActionRef.current !== null ||
        activeCleanActionRef.current !== null
      ) {
        return false;
      }
      const actionKey = `archive:${item.candidate.path}`;
      setArchiveBusyAction(actionKey);
      try {
        const archived = onArchiveSession
          ? await onArchiveSession(item.session)
          : defaultArchiveRef.current
            ? await defaultArchiveRef.current.archiveWorktree(item.session, item.candidate.sizeBytes)
            : false;
        if (archived) {
          if (item.isCurrent) {
            setOpenPanelKey(null);
            void refresh({ force: true });
          } else {
            await refresh({ force: true });
          }
          return true;
        }
        return false;
      } finally {
        if (mountedChipRef.current) setArchiveBusyAction(null);
      }
    },
    [currentSession, currentSessionId, currentWorktreePath, onArchiveSession, refresh],
  );

  const handleStartArchiveMainBranch = useCallback(async () => {
    if (
      !currentSession ||
      !model ||
      !model.isMainOnFeatureBranch ||
      !model.mainBranch ||
      !model.defaultBranch ||
      archiveBusyActionRef.current !== null ||
      activeCleanActionRef.current !== null
    ) {
      return;
    }
    const checkoutApi = window.electronAPI?.worktreeCheckout;
    if (typeof checkoutApi !== 'function') return;

    setOpenPanelKey(null);
    setArchiveBusyAction('archive-main');
    try {
      const targetBranch = model.defaultBranch;
      const [boundSchedules, reply] = await Promise.all([
        loadActiveBoundSchedules([
          {
            id: currentSession.id,
            deviceLinkDeviceId: currentSession.deviceLinkDeviceId,
            orcaRole: currentSession.orcaRole,
          },
        ])
          .then((map) => map.get(currentSession.id) ?? [])
          .catch(() => [] as ActiveBoundSchedule[]),
        checkoutApi({
          baseRepo: model.baseRepo,
          action: 'status',
          branch: targetBranch,
        }).catch(() => null),
      ]);
      if (!mountedChipRef.current) return;

      const status = reply && 'status' in reply ? reply.status : null;
      const baseRepoKey = normalizeWorktreePathKey(model.baseRepo);
      const baseRepoPrefix = `${baseRepoKey}/`;
      const linkedKeys = [
        ...model.inUseItems.map((item) => normalizeWorktreePathKey(item.candidate.path)),
        ...model.reclaimableItems.map((item) => normalizeWorktreePathKey(item.candidate.path)),
      ];
      const otherSessionIds = new Set<string>();
      for (const s of status?.sessions ?? []) {
        if (s.id !== currentSession.id) otherSessionIds.add(s.id);
      }
      for (const s of sessions) {
        if (
          s.id === currentSession.id ||
          s.remoteHostId ||
          s.deviceLinkDeviceId ||
          s.status === 'archived' ||
          s.status === 'deleted' ||
          s.worktreePath
        ) {
          continue;
        }
        if (!s.workingDir) continue;
        const dirKey = normalizeWorktreePathKey(s.workingDir);
        const insideRepo = dirKey === baseRepoKey || dirKey.startsWith(baseRepoPrefix);
        if (!insideRepo) continue;
        const insideLinkedWorktree = linkedKeys.some(
          (wtKey) => dirKey === wtKey || dirKey.startsWith(`${wtKey}/`),
        );
        if (!insideLinkedWorktree) otherSessionIds.add(s.id);
      }

      let switchMode: MainBranchSwitchMode;
      const currentBranch = status?.current || model.mainBranch;
      const dirtyCount = status?.files.length ?? 0;
      if (!status) {
        switchMode = 'blocked-other';
      } else if (status.current === targetBranch) {
        switchMode = 'already-default';
      } else if (otherSessionIds.size > 0) {
        switchMode = 'blocked-sessions';
      } else if (status.blocked === 'occupied') {
        switchMode = 'blocked-occupied';
      } else if (status.blocked) {
        switchMode = 'blocked-other';
      } else if (dirtyCount === 0) {
        switchMode = 'auto-clean';
      } else if (status.carryAllowed) {
        switchMode = 'optional-carry';
      } else {
        switchMode = 'blocked-dirty';
      }

      setPendingMainArchive({
        session: currentSession,
        baseRepo: model.baseRepo,
        currentBranch,
        targetBranch,
        dirtyCount,
        switchMode,
        status,
        boundSchedules,
      });
    } finally {
      if (mountedChipRef.current) setArchiveBusyAction(null);
    }
  }, [currentSession, model, sessions]);

  const handleConfirmArchiveMainBranch = useCallback(
    async (prompt: PendingMainBranchArchivePrompt, checkedIds: readonly string[]) => {
      if (archiveBusyActionRef.current !== null || activeCleanActionRef.current !== null) return;
      setPendingMainArchive(null);
      setArchiveBusyAction('archive-main');
      try {
        const shouldSwitch =
          prompt.switchMode === 'auto-clean' ||
          (prompt.switchMode === 'optional-carry' &&
            checkedIds.includes(CHECKBOX_SWITCH_DEFAULT_BRANCH));
        let switchFallback = false;
        if (shouldSwitch && prompt.status) {
          const switched = await runMainBranchSwitchToDefault({
            baseRepo: prompt.baseRepo,
            targetBranch: prompt.targetBranch,
            expectedBranch: prompt.status.current,
            fingerprint: prompt.status.fingerprint,
          });
          if (!switched) switchFallback = true;
        }
        const deleteSchedules = checkedIds.includes(CHECKBOX_DELETE_SCHEDULES)
          ? prompt.boundSchedules.filter((s) => s.deletable)
          : [];
        const archived = onArchiveSession
          ? await onArchiveSession(prompt.session)
          : defaultArchiveRef.current
            ? await defaultArchiveRef.current.archiveDirect(prompt.session, deleteSchedules)
            : false;
        if (archived) {
          if (switchFallback) {
            toast.warning(
              t('ccAgent.worktreeStorage.archiveMainSwitchFallback', {
                branch: prompt.targetBranch,
              }),
            );
          }
          void refresh({ force: true });
        }
      } finally {
        if (mountedChipRef.current) setArchiveBusyAction(null);
      }
    },
    [onArchiveSession, refresh, t],
  );

  if (!data || !model) {
    return null;
  }

  const isCleaning = activeCleanAction !== null;
  const primaryBytes = isWorktreeSession
    ? model.currentBytes
    : model.inUseBytes;
  const primaryApproximate = isWorktreeSession
    ? model.currentApproximate
    : model.inUseItems.some((item) => item.approximate);
  const showPrimary = primaryBytes > 0 || (isWorktreeSession && model.currentItem?.candidate.sizeBytes === 0);
  const showReclaimable = model.reclaimableItems.length > 0 && model.reclaimableBytes > 0;
  const showDiskLow =
    model.isDiskLow && model.diskFreeBytes !== null && model.diskFreePercent !== null;
  const hasMeasurement = model.currentItem?.candidate.sizeBytes !== undefined ||
    data.items.some((item) => item.sizeBytes !== undefined);
  const showUnmeasured = !hasMeasurement && (!hasSnapshot || isStale || isWorktreeSession || data.items.length > 0 || (data.candidateCount ?? 0) > 0);
  const showStorageTrigger =
    open || isWorktreeSession || data.candidateCount !== undefined || showUnmeasured || showDiskLow || (model.shouldRenderTrigger && (showPrimary || showReclaimable));
  const footerSegment: 'cleaning' | 'disk' | 'reclaimable' | 'current' | 'measuring' | 'unmeasured' = isCleaning
    ? 'cleaning'
    : showDiskLow
      ? 'disk'
      : showReclaimable && (model.shouldShowReclaimHighlight || !showPrimary)
        ? 'reclaimable'
        : showPrimary
          ? 'current'
          : measuringCurrent
            ? 'measuring'
            : 'unmeasured';
  const footerSegmentTab: 'inUse' | 'reclaimable' =
    footerSegment === 'current' || ((footerSegment === 'measuring' || footerSegment === 'unmeasured') && model.inUseItems.length > 0)
      ? 'inUse'
      : 'reclaimable';

  const currentArchivableItem =
    isWorktreeSession &&
    !isCurrentSessionBusy &&
    !footerArchivePending &&
    model.currentItem?.canArchive
      ? model.currentItem
      : null;
  const canArchiveMainFeatureBranch = Boolean(
    !isWorktreeSession &&
    !isCurrentSessionBusy &&
    !footerArchivePending && (!isStale || hasLiveBranchState) &&
    !currentSession?.worktreePath &&
    model.isMainOnFeatureBranch &&
    model.defaultBranch &&
    currentSession &&
    typeof window.electronAPI?.worktreeCheckout === 'function',
  );

  if (!showStorageTrigger && !canArchiveMainFeatureBranch) {
    return null;
  }

  const tooltipLines: string[] = [];
  if (isCleaning) {
    tooltipLines.push(t('ccAgent.worktreeStorage.cleaning'));
  }
  if (showPrimary) {
    tooltipLines.push(
      isWorktreeSession && model.currentItem
        ? t('ccAgent.worktreeStorage.tipCurrent', {
            size: formatWorktreeStorageBytes(primaryBytes),
          })
        : t('ccAgent.worktreeStorage.tipProjectTotal', {
            count: model.inUseItems.length,
            size: formatWorktreeStorageBytes(primaryBytes),
          }),
    );
  }
  if (showReclaimable) {
    tooltipLines.push(
      t('ccAgent.worktreeStorage.tipReclaimable', {
        count: model.reclaimableItems.length,
        size: formatWorktreeStorageBytes(model.reclaimableBytes),
      }),
    );
  }
  if (showDiskLow && model.diskFreeBytes !== null && model.diskFreePercent !== null) {
    tooltipLines.push(
      t('ccAgent.worktreeStorage.tipDiskLow', {
        free: formatWorktreeStorageBytes(model.diskFreeBytes),
        percent: model.diskFreePercent,
      }),
    );
  }

  const lastMeasured = footerSegment === 'current' && isWorktreeSession
    ? model.currentItem?.candidate.sizeMeasuredAt : data.sizeMeasuredAt;
  if (lastMeasured !== undefined) {
    tooltipLines.push(t('ccAgent.worktreeStorage.lastMeasured', {
      time: new Date(lastMeasured).toLocaleString(i18n?.resolvedLanguage),
    }));
  }

  const diskLowColor = model.isDiskCritical ? 'text-[var(--error-fg)]' : 'text-[var(--warning-fg)]';
  const archivingCurrent = Boolean(
    (currentArchivableItem && archiveBusyAction === `archive:${currentArchivableItem.candidate.path}`) ||
    (canArchiveMainFeatureBranch && archiveBusyAction === 'archive-main'),
  );
  const footerBusy = activeCleanAction !== null || archiveBusyAction !== null;
  const footerArchiveTip = currentArchivableItem
    ? t('ccAgent.worktreeStorage.archiveCurrentTip')
    : t('ccAgent.worktreeStorage.archiveMainBranchTip', {
        branch: model.defaultBranch ?? '',
      });

  const renderMainArchiveDialog = () => {
    if (!pendingMainArchive) return null;
    const {
      session: target,
      currentBranch,
      targetBranch,
      dirtyCount,
      switchMode,
      boundSchedules,
    } = pendingMainArchive;
    const allScheduleNames = boundSchedules.map((s) => s.name);
    const deletableSchedules = boundSchedules.filter((s) => s.deletable);
    const deletableNames = deletableSchedules.map((s) => s.name);
    const keptNames = boundSchedules.filter((s) => !s.deletable).map((s) => s.name);
    const scheduleNotice = archiveScheduleWarning(t, allScheduleNames);

    const baseDescription =
      switchMode === 'auto-clean'
        ? t('ccAgent.worktreeStorage.archiveMainAutoDesc', {
            current: currentBranch,
            branch: targetBranch,
          })
        : switchMode === 'optional-carry'
          ? t('ccAgent.worktreeStorage.archiveMainOptionalCarryDesc', {
              count: dirtyCount,
            })
          : switchMode === 'blocked-sessions'
            ? t('ccAgent.worktreeStorage.archiveMainBlockedSessionsDesc', {
                branch: targetBranch,
              })
            : switchMode === 'blocked-occupied'
              ? t('ccAgent.worktreeStorage.archiveMainBlockedOccupiedDesc', {
                  branch: targetBranch,
                })
              : switchMode === 'blocked-dirty'
                ? t('ccAgent.worktreeStorage.archiveMainBlockedDirtyDesc', {
                    count: dirtyCount,
                    branch: targetBranch,
                  })
                : switchMode === 'already-default'
                  ? t('ccAgent.sidebar.confirmArchive.description')
                  : t('ccAgent.worktreeStorage.archiveMainBlockedOtherDesc', {
                      branch: targetBranch,
                    });

    const defaultConfirmText =
      switchMode === 'auto-clean'
        ? t('ccAgent.worktreeStorage.archiveMainConfirmSwitch', { branch: targetBranch })
        : t('ccAgent.worktreeStorage.archiveMainConfirmOnly');

    const checkboxes: ConfirmDialogCheckboxItem[] = [];
    if (switchMode === 'optional-carry') {
      checkboxes.push({
        id: CHECKBOX_SWITCH_DEFAULT_BRANCH,
        label: t('ccAgent.worktreeStorage.archiveMainCarrySwitchCheckbox', {
          branch: targetBranch,
        }),
      });
    }
    if (deletableSchedules.length > 0) {
      checkboxes.push({
        id: CHECKBOX_DELETE_SCHEDULES,
        label: t('ccAgent.sidebar.confirmArchive.deleteSchedules', {
          count: deletableNames.length,
        }),
      });
    }

    return (
      <ConfirmDialog
        open={true}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setPendingMainArchive(null);
        }}
        title={t('ccAgent.sidebar.confirmArchive.title')}
        subject={target.title?.trim() || target.id}
        description={[baseDescription, scheduleNotice].filter(Boolean).join(' ')}
        confirmText={defaultConfirmText}
        cancelText={t('ccAgent.sidebar.confirmArchive.cancel')}
        confirmVariant="default"
        checkboxes={checkboxes.length > 0 ? checkboxes : undefined}
        resolveCheckedOverrides={
          checkboxes.length > 0
            ? (checkedIds) => {
                const carrySwitch = checkedIds.has(CHECKBOX_SWITCH_DEFAULT_BRANCH);
                const deleteSchedules = checkedIds.has(CHECKBOX_DELETE_SCHEDULES);
                if (!carrySwitch && !deleteSchedules) return undefined;
                const branchPart = carrySwitch
                  ? t('ccAgent.worktreeStorage.archiveMainCarrySwitchDesc', {
                      count: dirtyCount,
                      branch: targetBranch,
                    })
                  : baseDescription;
                const schedulePart = deleteSchedules
                  ? [
                      archiveDeleteScheduleWarning(t, deletableNames),
                      archiveScheduleWarning(t, keptNames),
                    ]
                      .filter(Boolean)
                      .join(' ')
                  : scheduleNotice;
                const confirmText =
                  carrySwitch || switchMode === 'auto-clean'
                    ? t('ccAgent.worktreeStorage.archiveMainConfirmSwitch', {
                        branch: targetBranch,
                      })
                    : t('ccAgent.sidebar.confirmArchive.deleteSchedulesAndArchive');
                return {
                  description: [branchPart, schedulePart].filter(Boolean).join(' '),
                  confirmText,
                };
              }
            : undefined
        }
        onConfirm={(opts) => {
          void handleConfirmArchiveMainBranch(pendingMainArchive, opts?.checkedIds ?? []);
        }}
      />
    );
  };

  return (
    <>
      {!onArchiveSession && (
        <DefaultArchiveBinder currentSessionId={currentSessionId} onReady={setDefaultArchive} />
      )}
      <span
        aria-hidden
        className="shrink-0 select-none text-12 leading-none text-[var(--border-default)]"
      >
        |
      </span>
      <span className="inline-flex shrink-0 items-center gap-1">
        {showStorageTrigger && (
          <Popover open={open} onOpenChange={handlePopoverOpenChange}>
            <Tip
              text={footerSegment === 'measuring' ? t('ccAgent.worktreeStorage.measuringTip')
                : tooltipLines.length === 0 ? t('ccAgent.worktreeStorage.notCounted') : tooltipLines.join(' · ')}
              side="top"
              controlledOpen={open ? false : undefined}
              resetHoverOnControlChange
            >
              <PopoverTrigger asChild>
                <button
                  type="button"
                  data-testid="worktree-storage-trigger"
                  aria-label={t('ccAgent.worktreeStorage.triggerAria')}
                  onPointerDown={() => {
                    if (!open) {
                      openTargetTabRef.current = footerSegmentTab;
                    }
                  }}
                  onClick={() => {
                    if (!open) {
                      openTargetTabRef.current = footerSegmentTab;
                    }
                  }}
                  className={cn(
                    '-mx-1 -my-0.5 inline-flex shrink-0 cursor-pointer items-center gap-2 rounded-lg px-1.5 py-0.5 text-12 font-medium leading-none tabular-nums text-[var(--text-secondary)] transition-colors',
                    'hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                    open && 'bg-[var(--surface-hover)] text-[var(--text-primary)]',
                  )}
                >
                  {footerSegment === 'cleaning' && (
                    <span
                      data-testid="worktree-storage-seg-cleaning"
                      className="inline-flex items-center gap-1 text-[var(--usage-model-1)]"
                    >
                      <Spinner
                        size={11.5}
                        data-testid="worktree-storage-trigger-cleaning"
                        className="shrink-0"
                      />
                      <span>{t('ccAgent.worktreeStorage.cleaning')}</span>
                    </span>
                  )}
                  {footerSegment === 'disk' && model.diskFreeBytes !== null && (
                    <span
                      data-testid="worktree-storage-seg-disk"
                      className={cn('inline-flex items-center gap-1', diskLowColor)}
                    >
                      <HardDrive size={11.5} strokeWidth={1.9} aria-hidden className="shrink-0" />
                      <span>
                        {t('ccAgent.worktreeStorage.footerDiskLow', {
                          free: formatWorktreeStorageBytes(model.diskFreeBytes),
                        })}
                      </span>
                    </span>
                  )}
                  {footerSegment === 'reclaimable' && (
                    <span
                      data-testid="worktree-storage-seg-reclaimable"
                      className="inline-flex items-center gap-1 text-[var(--usage-model-1)]"
                    >
                      <Trash2 size={11.5} strokeWidth={1.9} aria-hidden className="shrink-0" />
                      <span>
                        {t('ccAgent.worktreeStorage.footerReclaimable', {
                          size: formatWorktreeStorageBytes(model.reclaimableBytes),
                        })}
                      </span>
                    </span>
                  )}
                  {footerSegment === 'measuring' && (
                    <span data-testid="worktree-storage-seg-measuring" className="inline-flex items-center gap-1">
                      <Spinner size={11.5} data-testid="worktree-storage-trigger-measuring" className="shrink-0" />
                      <span>{t('ccAgent.worktreeStorage.measuring')}</span>
                    </span>
                  )}
                  {footerSegment === 'unmeasured' && (
                    <span>{t('ccAgent.worktreeStorage.notCounted')}</span>
                  )}
                  {footerSegment === 'current' && (
                    <span data-testid="worktree-storage-seg-current" className="inline-flex items-center gap-1">
                      <FolderGit2
                        size={12}
                        strokeWidth={1.85}
                        aria-hidden
                        className="shrink-0 text-[var(--workingdir-icon)]"
                      />
                      <span>{formatMeasuredWorktreeBytes(primaryBytes, primaryApproximate)}</span>
                    </span>
                  )}
                </button>
              </PopoverTrigger>
            </Tip>
            <PopoverContent
              align="start"
              side="top"
              sideOffset={8}
              onInteractOutside={(event) => {
                if (modalActiveRef.current) {
                  event.preventDefault();
                  return;
                }
                if (
                  event.target instanceof Element &&
                  event.target.closest('[role="alertdialog"], .modal-scrim')
                ) {
                  event.preventDefault();
                }
              }}
              onEscapeKeyDown={(event) => {
                if (modalActiveRef.current) {
                  event.preventDefault();
                }
              }}
              className="z-float-top w-[min(352px,calc(100vw-24px))] overflow-hidden p-0"
            >
              {open && (
                <WorktreeStoragePopoverBody
                  model={model}
                  aliasRepo={baseRepo}
                  isWorktreeSession={isWorktreeSession}
                  isRefreshing={isRefreshing || isInitialLoading}
                  isMeasuring={isMeasuring}
                  hasMeasurement={hasMeasurement}
                  retryLater={data.retryLater}
                  measurementProgress={data.candidateCount === undefined ? undefined : t('ccAgent.worktreeStorage.measurementProgress', {
                    measured: data.measuredCount ?? 0, total: data.candidateCount,
                  })}
                  onRefresh={() => void refresh({ force: true, refreshSizes: true })}
                  onNextPage={data.nextCursor ? () => void refresh({ force: true, nextCursor: data.nextCursor }) : undefined}
                  initialTab={openTargetTabRef.current}
                  activeCleanAction={activeCleanAction}
                  archiveBusyAction={archiveBusyAction}
                  onOpenCurrentDir={onOpenCurrentDir}
                  onArchiveItem={handleArchiveItem}
                  onNavigateSession={onNavigateSession}
                  onModalActiveChange={handleModalActiveChange}
                  onClose={() => handlePopoverOpenChange(false)}
                />
              )}
            </PopoverContent>
          </Popover>
        )}
        {(currentArchivableItem || canArchiveMainFeatureBranch) && (
          <Tip text={footerArchiveTip} side="top">
            <button
              type="button"
              data-testid="worktree-storage-footer-archive-btn"
              aria-label={footerArchiveTip}
              disabled={footerBusy}
              onClick={() => {
                if (currentArchivableItem) {
                  setOpenPanelKey(null);
                  void handleArchiveItem(currentArchivableItem);
                } else if (canArchiveMainFeatureBranch) {
                  void handleStartArchiveMainBranch();
                }
              }}
              className={cn(
                '-my-0.5 inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-lg text-[var(--text-tertiary)] transition-colors',
                'hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                'disabled:cursor-not-allowed disabled:opacity-40',
                archivingCurrent && 'text-[var(--text-primary)] opacity-100',
              )}
            >
              {archivingCurrent ? (
                <Spinner size={11.5} />
              ) : (
                <Archive size={12} strokeWidth={1.85} aria-hidden />
              )}
            </button>
          </Tip>
        )}
      </span>
      {renderMainArchiveDialog()}
    </>
  );
}
