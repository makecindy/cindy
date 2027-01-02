import { worktreeRecycleCardSettings } from './WorktreeRecycleCard.settings-search';
import { ErrorNotice } from '@/components/ui/error-notice';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { createOwnerScopedLruCache } from '@/lib/ownerScopedCache';
import {
  isDeviceLinkDirectoryStopped,
  isDeviceLinkPermissionDeniedError,
} from '@/features/device-link/deviceLinkDirectoryGuard';
import {
  forgetPendingRemotePrecreatedWorktree,
  getRemoteWorktreeCleanupPendingMessage,
  isRemotePrecreatedWorktreeOwnerChangedError,
  recoverSinglePendingRemotePrecreatedWorktree,
  type PendingRemotePrecreatedWorktree,
} from '@/features/cc-agent/remotePrecreatedWorktree';
import { deviceDisplayName } from '@/lib/deviceName';
import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { onRepositoryTrusted } from '@/lib/repositoryTrust';
import { useRecentWorkdirs } from '@/hooks/useRecentWorkdirs';
import { useWorktreeStorageVisibility } from '@/hooks/useWorktreeStorageVisibility';
import { readWorktreeOverview } from '@/lib/worktreeStorageReads';
import { useTranslation } from 'react-i18next';
import { ChevronDown, Folder, RefreshCw } from 'lucide-react';
import type { DeviceNameSource } from '@cindy/maker-shared/device-list';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Select } from '@/components/ui/select';
import { SettingsBlock, SettingsCard, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import { Switch } from '@/components/ui/switch';
import { Tip } from '@/components/ui/tooltip';
import { formatBytes } from '@/features/cc-agent/workdir-browse/lib/fileMeta';
import { confirmWorktreeSubmoduleDelete } from '@/lib/confirmWorktreeSubmoduleDelete';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import {
  cleanupWorktreeBatches,
  selectWorktreeCleanupFailureToastKey,
} from '@/lib/worktreeCleanupBatches';
import { shouldShowOpenPathError } from '../../../shared/openPathResult';
import { addReclaimedWorktreeBytes } from '../../../shared/worktreeWorkspaceClutter';
import {
  isSubmoduleDiscardReason,
  type WorktreeRecycleAction,
  type WorktreeRecycleStatus,
} from '../../../shared/worktreeRecycle';
import {
  DEFAULT_WORKTREE_AUTO_CLEANUP_POLICY,
  WORKTREE_AUTO_CLEANUP_DAYS_OPTIONS,
  type WorktreeAutoCleanupDays,
  type WorktreeAutoCleanupPolicy,
  type WorktreeRepoStorageOverview,
  type WorktreeStorageOverviewResponse,
} from '../../../shared/worktreeWorkspaceClutter';

function remoteRecordKey(record: PendingRemotePrecreatedWorktree): string {
  return `${record.deviceId}:${record.sessionId}:${record.createdAt}`;
}

const worktreeRecycleOverviewCache = createOwnerScopedLruCache<
  string,
  { policy?: WorktreeAutoCleanupPolicy; overview?: WorktreeStorageOverviewResponse }
>(16);
const WORKTREE_RECYCLE_CACHE_KEY = 'local';
const overviewCacheKey = (project: string | undefined) => `overview:${project ?? ''}`;

export function WorktreeRecycleCard() {
  const { t, i18n } = useTranslation();
  const confirmDialog = useOptionalConfirmDialog();
  const cachedGovernance = worktreeRecycleOverviewCache.get(WORKTREE_RECYCLE_CACHE_KEY);
  const [rows, setRows] = useState<WorktreeRecycleStatus[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [remoteRecords, setRemoteRecords] = useState<PendingRemotePrecreatedWorktree[]>([]);
  const [remoteStorageReadable, setRemoteStorageReadable] = useState(true);
  const [knownDevices, setKnownDevices] = useState<readonly DeviceNameSource[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const loading = useRef(false);
  const refreshQueued = useRef<{ scope: 'local' | 'all'; done: PromiseWithResolvers<void> } | null>(null);
  const localControl = useRef<'pending' | 'changed' | null>(null);
  const controlBusy = useRef(false);
  const mountedRef = useRef(true);
  const deviceLinkDirectoryBlockedRef = useRef(false);
  const statusRevisionRef = useRef(0);

  const [policy, setPolicy] = useState<WorktreeAutoCleanupPolicy>(() => cachedGovernance?.policy ?? {
    ...DEFAULT_WORKTREE_AUTO_CLEANUP_POLICY,
    customized: false,
  });
  const [overview, setOverview] = useState<WorktreeStorageOverviewResponse | null>(null);
  const [showsLaterBatch, setShowsLaterBatch] = useState(false);
  const [overviewFailed, setOverviewFailed] = useState(false);
  const [cleaningRepo, setCleaningRepo] = useState<string | null>(null);
  const overviewBusy = useRef(false);
  const viewRef = useRef<{ id: string; project?: string; cursor?: string } | null>(null);
  const visible = useWorktreeStorageVisibility();
  const storageOwner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration, getDataOwnerGeneration);
  const { entries: recentProjects, isLoading: projectsLoading } = useRecentWorkdirs();
  const projects = recentProjects.filter(project => project.exists !== false);
  const [selectedProject, setSelectedProject] = useState('');
  const project = projects.find(entry => entry.path === selectedProject)?.path ?? projects[0]?.path;
  const governanceQueued = useRef<boolean | null>(null);
  const policyWriteEpoch = useRef(0);

  const refreshPolicy = useCallback(async () => {
    const epochAtStart = policyWriteEpoch.current;
    const owner = getDataOwnerGeneration();
    const nextPolicy = await window.electronAPI?.worktreeGetAutoCleanupPolicy?.().catch(() => undefined);
    if (nextPolicy && policyWriteEpoch.current === epochAtStart && isDataOwnerGenerationCurrent(owner)) {
      const previous = worktreeRecycleOverviewCache.get(WORKTREE_RECYCLE_CACHE_KEY, owner);
      worktreeRecycleOverviewCache.set(WORKTREE_RECYCLE_CACHE_KEY, { ...previous, policy: nextPolicy }, owner);
      setPolicy(nextPolicy);
    }
  }, []);

  const refreshGovernance = useCallback(async (refreshSizes = false, nextCursor?: string): Promise<void> => {
    const api = window.electronAPI;
    const view = viewRef.current;
    if (!api || !view) return;
    if (overviewBusy.current) {
      governanceQueued.current = refreshSizes || governanceQueued.current === true;
      return;
    }
    overviewBusy.current = true;
    const owner = getDataOwnerGeneration();
    try {
      const overviewPromise =
        typeof api.worktreeStorageOverview === 'function'
          ? readWorktreeOverview(refreshSizes, false, view.id, view.project, { cursor: nextCursor ?? view.cursor, forceRefresh: refreshSizes }).then((nextOverview) => {
              if (nextOverview && mountedRef.current && viewRef.current === view && isDataOwnerGenerationCurrent(owner)) {
                if (nextCursor) view.cursor = nextCursor;
                if (view.cursor === undefined) worktreeRecycleOverviewCache.set(overviewCacheKey(view.project), { overview: nextOverview }, owner);
                setShowsLaterBatch(view.cursor !== undefined);
                setOverview(nextOverview);
                setOverviewFailed(false);
              }
            }).catch(() => {
              if (!nextCursor && mountedRef.current && viewRef.current === view && isDataOwnerGenerationCurrent(owner)) {
                setOverview(null);
                setOverviewFailed(true);
              }
            })
          : Promise.resolve();
      await Promise.all([refreshPolicy(), overviewPromise]);
    } finally {
      overviewBusy.current = false;
      const queued = governanceQueued.current;
      governanceQueued.current = null;
      if (queued !== null && mountedRef.current) {
        void refreshGovernance(queued);
      }
    }
  }, [refreshPolicy]);
  useEffect(() => {
    if (!visible || (projectsLoading && !project)) return;
    setShowsLaterBatch(false);
    setOverviewFailed(false);
    if (!project && window.electronAPI?.worktreeStorageOverviewV3) {
      setOverview(null);
      void refreshPolicy();
      return;
    }
    setOverview(worktreeRecycleOverviewCache.get(overviewCacheKey(project))?.overview ?? null);
    const viewId = crypto.randomUUID();
    viewRef.current = { id: viewId, project };
    void refreshGovernance();
    const unsubscribeTrust = onRepositoryTrusted(() => void refreshGovernance());
    return () => {
      unsubscribeTrust();
      viewRef.current = null;
      void readWorktreeOverview(false, true, viewId).catch(() => {});
    };
  }, [visible, storageOwner, project, projectsLoading, refreshGovernance, refreshPolicy]);

  const updatePolicy = useCallback(
    async (patch: Partial<Pick<WorktreeAutoCleanupPolicy, 'enabled' | 'idleDays' | 'deleteMergedBranches'>>) => {
      const setter = window.electronAPI?.worktreeSetAutoCleanupPolicy;
      if (typeof setter !== 'function') return;
      const writeEpoch = ++policyWriteEpoch.current;
      try {
        const next = await setter(patch);
        if (policyWriteEpoch.current === writeEpoch) {
          setPolicy(next);
        }
      } catch {
        toast.error(t('settings.worktreeStorage.policySaveFailed'));
      }
    },
    [t],
  );

  const cleanRepos = useCallback(
    async (repos: readonly WorktreeRepoStorageOverview[], lockKey: string) => {
      const cleanFn = window.electronAPI?.worktreeCleanupIdle;
      const targets = repos.filter((repo) => repo.safePaths.length > 0);
      if (typeof cleanFn !== 'function' || targets.length === 0 || cleaningRepo !== null) return;
      setCleaningRepo(lockKey);
      try {
        let totalRemoved = 0;
        let totalBytes: number | null = 0;
        let totalFailed = 0;
        let totalBusy = 0;
        let totalLockedFile = 0;
        for (const repo of targets) {
          const res = await cleanupWorktreeBatches(cleanFn, {
            baseRepo: repo.baseRepo,
            paths: repo.safePaths,
            allowUnpushed: false,
            deleteMergedBranches: policy.deleteMergedBranches,
          });
          totalRemoved += res.removedCount;
          totalBytes = addReclaimedWorktreeBytes(totalBytes, res.reclaimedBytes);
          totalFailed += res.failedCount;
          totalBusy += res.busyCount;
          totalLockedFile += res.lockedFileCount;
        }
        const failureToastKey = selectWorktreeCleanupFailureToastKey({
          failedCount: totalFailed,
          busyCount: totalBusy,
          lockedFileCount: totalLockedFile,
        });
        if (totalRemoved > 0) {
          toast.success(
            t('settings.worktreeStorage.cleanedToast', {
              count: totalRemoved,
              size: totalBytes === null ? t('ccAgent.worktreeStorage.notMeasured') : formatBytes(totalBytes),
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
      } finally {
        await refreshGovernance();
        setCleaningRepo(null);
      }
    },
    [cleaningRepo, policy.deleteMergedBranches, refreshGovernance, t],
  );

  const refresh = useCallback(async (scope: 'local' | 'all' = 'all'): Promise<void> => {
    if (loading.current) {
      refreshQueued.current ??= { scope, done: Promise.withResolvers<void>() };
      const queued = refreshQueued.current;
      if (scope === 'all') queued.scope = 'all';
      return queued.done.promise;
    }
    loading.current = true;
    try {
      const localPromise = window.electronAPI.worktreeRecycle.list()
        .then((nextRows) => {
          setRows(nextRows);
          setFailed(false);
        })
        .catch(() => {
          setFailed(true);
        });

      const remoteLedgerApi = scope === 'all' ? window.electronAPI?.remotePrecreatedWorktreeLedger : undefined;
      const remotePromise = remoteLedgerApi?.list
        ? remoteLedgerApi.list()
          .then(async (snapshot) => {
            setRemoteRecords(snapshot.records);
            setRemoteStorageReadable(snapshot.storageReadable);
            if (
              snapshot.records.length > 0 &&
              window.electronAPI?.deviceLink?.listDevices &&
              !deviceLinkDirectoryBlockedRef.current
            ) {
              const ownerAtStart = getDataOwnerGeneration();
              const statusRevAtStart = statusRevisionRef.current;
              const canMutateDirectoryGate = () =>
                mountedRef.current &&
                statusRevAtStart === statusRevisionRef.current &&
                isDataOwnerGenerationCurrent(ownerAtStart);
              if (await isDeviceLinkDirectoryStopped()) {
                if (canMutateDirectoryGate()) {
                  deviceLinkDirectoryBlockedRef.current = true;
                  setKnownDevices([]);
                }
                return;
              }
              if (!canMutateDirectoryGate()) return;
              try {
                const listed = await window.electronAPI.deviceLink.listDevices();
                if (canMutateDirectoryGate() && Array.isArray(listed?.devices)) {
                  setKnownDevices(listed.devices);
                }
              } catch (err) {
                if (canMutateDirectoryGate() && isDeviceLinkPermissionDeniedError(err)) {
                  deviceLinkDirectoryBlockedRef.current = true;
                  setKnownDevices([]);
                }
              }
            }
          })
          .catch(() => {
            setRemoteRecords([]);
            setRemoteStorageReadable(false);
          })
        : Promise.resolve();

      await Promise.all([localPromise, remotePromise]);
    } finally {
      loading.current = false;
      const queued = refreshQueued.current;
      refreshQueued.current = null;
      if (queued) void refresh(queued.scope).then(queued.done.resolve, queued.done.reject);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    deviceLinkDirectoryBlockedRef.current = false;
    statusRevisionRef.current += 1;
    void refresh();
    const onFocus = () => {
      void refresh();
      void refreshPolicy();
    };
    let lastLinkStatus: 'stopped' | 'connecting' | 'online' | undefined;
    const offStatus = window.electronAPI?.deviceLink?.onStatusChanged?.((p) => {
      const wasBlocked = deviceLinkDirectoryBlockedRef.current;
      if (p.status !== 'stopped' && !wasBlocked && (p.dataPathChangedDeviceId || p.status === lastLinkStatus)) {
        return;
      }
      lastLinkStatus = p.status;
      statusRevisionRef.current += 1;
      if (p.status === 'stopped') {
        deviceLinkDirectoryBlockedRef.current = true;
        setKnownDevices([]);
      } else {
        deviceLinkDirectoryBlockedRef.current = false;
        if (wasBlocked || p.status === 'online') void refresh();
      }
    });
    const offOwner = subscribeDataOwnerGeneration(() => {
      lastLinkStatus = undefined;
      statusRevisionRef.current += 1;
      deviceLinkDirectoryBlockedRef.current = false;
      setKnownDevices([]);
      setOverview(null);
      if (getDataOwnerGeneration().dataOwnerId !== null) {
        void refresh();
      }
    });
    const offWorktree = window.electronAPI?.onWorktreeChanged?.(() => {
      if (localControl.current) localControl.current = 'changed';
      else void refresh('local');
    });
    window.addEventListener('focus', onFocus);
    return () => {
      mountedRef.current = false;
      refreshQueued.current?.done.resolve();
      refreshQueued.current = null;
      offWorktree?.();
      offStatus?.();
      offOwner();
      window.removeEventListener('focus', onFocus);
    };
  }, [refresh, refreshGovernance, refreshPolicy]);

  const finishLocalControl = () => {
    const changed = localControl.current === 'changed';
    localControl.current = null;
    return changed;
  };

  const control = async (row: WorktreeRecycleStatus, action: WorktreeRecycleAction['action']) => {
    if (controlBusy.current) return;
    if (action === 'discard') {
      const ownerAtStart = getDataOwnerGeneration();
      const confirmed = await confirmWorktreeSubmoduleDelete(confirmDialog, t, row.name);
      if (!confirmed || !isDataOwnerGenerationCurrent(ownerAtStart) || controlBusy.current) return;
    }
    controlBusy.current = true;
    localControl.current = 'pending';
    setBusy(`local:${row.id}`);
    try {
      await window.electronAPI.worktreeRecycle.control({ id: row.id, generation: row.generation, action });
      localControl.current = null;
      await refresh();
    } catch {
      toast.error(t('settings.worktreeRecycle.actionFailed'));
      if (finishLocalControl()) await refresh('local');
    } finally {
      controlBusy.current = false;
      setBusy(null);
    }
  };

  const recoverRemoteRecord = async (
    record: PendingRemotePrecreatedWorktree,
    isCurrent: () => boolean,
  ) => {
    const invokeRemote = window.electronAPI?.deviceLink?.invoke;
    if (!invokeRemote) return null;
    return recoverSinglePendingRemotePrecreatedWorktree({
      record,
      invoke: (channel, args) => invokeRemote(record.deviceId, channel, args),
      isCurrent,
    });
  };

  const retryRemote = async (record: PendingRemotePrecreatedWorktree) => {
    if (controlBusy.current) return;
    if (!window.electronAPI?.deviceLink?.invoke) {
      toast.error(t('settings.worktreeRecycle.actionFailed'));
      return;
    }
    const ownerAtStart = getDataOwnerGeneration();
    const isCurrent = () => isDataOwnerGenerationCurrent(ownerAtStart);
    controlBusy.current = true;
    setBusy(`remote:${remoteRecordKey(record)}`);
    try {
      const result = await recoverRemoteRecord(record, isCurrent);
      if (result?.recovered) {
        toast.success(t('settings.worktreeRecycle.remote.retrySuccess'));
      } else if (result) {
        toast.error(getRemoteWorktreeCleanupPendingMessage(result, t));
      } else {
        toast.error(t('settings.worktreeRecycle.actionFailed'));
      }
      await refresh();
    } catch (err) {
      if (!isRemotePrecreatedWorktreeOwnerChangedError(err)) {
        toast.error(t('settings.worktreeRecycle.actionFailed'));
      }
    } finally {
      controlBusy.current = false;
      setBusy(null);
    }
  };

  const keepRemote = async (record: PendingRemotePrecreatedWorktree, deviceLabel: string) => {
    if (controlBusy.current) return;
    const ownerAtStart = getDataOwnerGeneration();
    const isCurrent = () => isDataOwnerGenerationCurrent(ownerAtStart);
    if (confirmDialog) {
      const confirmed = await confirmDialog.confirm({
        title: t('settings.worktreeRecycle.remote.confirmKeepTitle'),
        description: t('settings.worktreeRecycle.remote.confirmKeepDescription', { device: deviceLabel }),
        confirmText: t('settings.worktreeRecycle.remote.confirmKeepConfirm'),
      });
      if (!confirmed || !isCurrent()) return;
    }
    if (controlBusy.current) return;
    controlBusy.current = true;
    setBusy(`remote:${remoteRecordKey(record)}`);
    try {
      const persisted = await forgetPendingRemotePrecreatedWorktree(record, isCurrent);
      if (persisted) {
        toast.success(t('settings.worktreeRecycle.remote.keepSuccess'));
      } else {
        toast.error(t('settings.worktreeRecycle.remote.keepFailed'));
      }
      await refresh();
    } catch (err) {
      if (!isRemotePrecreatedWorktreeOwnerChangedError(err)) {
        toast.error(t('settings.worktreeRecycle.remote.keepFailed'));
      }
    } finally {
      controlBusy.current = false;
      setBusy(null);
    }
  };

  const openWorktreeDirectory = async (directoryPath: string) => {
    const openPath = window.electronAPI?.openPath;
    if (typeof openPath !== 'function') return;
    try {
      const result = await openPath(directoryPath);
      if (shouldShowOpenPathError(result)) {
        toast.error(t('ccAgent.common.openFolderFailed'));
      }
    } catch {
      toast.error(t('ccAgent.common.openFolderFailed'));
    }
  };

  const needsSubmoduleDecision = (row: WorktreeRecycleStatus) =>
    row.state === 'paused' && isSubmoduleDiscardReason(row.reason);
  const isPassiveReferenceWait = (row: WorktreeRecycleStatus) =>
    row.state === 'waiting' &&
    (row.reason === 'in-use' || row.reason === 'pi-subagent-reference');
  const retryableLocalRows =
    !failed && rows !== null
      ? rows.filter(
          (row) => row.state === 'paused' || (row.state === 'waiting' && !isPassiveReferenceWait(row)),
        )
      : [];
  const keptLocalRows = !failed && rows !== null ? rows.filter((row) => row.state === 'kept') : [];
  const actionableLocalRows =
    !failed && rows !== null
      ? rows.filter(
          (row) =>
            row.state === 'paused' ||
            row.state === 'kept' ||
            (row.state === 'waiting' && !isPassiveReferenceWait(row)),
        )
      : [];
  const retryableCount = retryableLocalRows.length + remoteRecords.length;
  const hasExpandableDetails = actionableLocalRows.length > 0 || remoteRecords.length > 0;
  const hasAttentionSection = failed || !remoteStorageReadable || hasExpandableDetails;
  const canOpenPath = typeof window.electronAPI?.openPath === 'function';

  const retryAll = async () => {
    if (controlBusy.current || retryableCount === 0) return;
    const ownerAtStart = getDataOwnerGeneration();
    const isCurrent = () => isDataOwnerGenerationCurrent(ownerAtStart);
    controlBusy.current = true;
    if (retryableLocalRows.length > 0) localControl.current = 'pending';
    setBusy('all');
    let hadError = false;
    try {
      for (const row of retryableLocalRows) {
        try {
          await window.electronAPI.worktreeRecycle.control({
            id: row.id,
            generation: row.generation,
            action: 'retry',
          });
        } catch {
          hadError = true;
        }
      }
      for (const record of remoteRecords) {
        if (!isCurrent()) break;
        try {
          const result = await recoverRemoteRecord(record, isCurrent);
          if (!result?.recovered) hadError = true;
        } catch (err) {
          if (!isRemotePrecreatedWorktreeOwnerChangedError(err)) hadError = true;
        }
      }
      if (hadError) {
        toast.error(t('settings.worktreeRecycle.actionFailed'));
      }
      localControl.current = null;
      await refresh();
    } finally {
      localControl.current = null;
      controlBusy.current = false;
      setBusy(null);
    }
  };

  const totalIdleCount = overview ? overview.repos.reduce((sum, r) => sum + r.idleCount, 0) : 0;
  const totalSafeCount = overview ? overview.repos.reduce((sum, r) => sum + r.safeCount, 0) : 0;
  const hasUnavailableWorktrees = (overview?.unavailableCount ?? 0) > 0;
  const scopedOverview = Boolean(project || overview?.repos.some(repo => repo.candidateCount !== undefined));
  const incompleteScopedOverview = scopedOverview && overview !== null && (
    showsLaterBatch || overview.probesPending === true || overview.repos.some(repo =>
      repo.candidateCount === undefined || repo.candidateCount !== repo.activeCount || !!repo.nextCursor || repo.retryLater === true,
    )
  );
  const hasGovernanceApi =
    typeof window.electronAPI?.worktreeGetAutoCleanupPolicy === 'function' ||
    typeof window.electronAPI?.worktreeStorageOverview === 'function';

  return (
    <div className="mt-9">
      <SettingsSection
        title={t(worktreeRecycleCardSettings.worktreeStorageTitle.titleKey)}
        titleId={worktreeRecycleCardSettings.worktreeStorageTitle.targetId}
        description={t('settings.worktreeStorage.description')}
        action={
          overview && totalIdleCount > 0 ? (
            <span className="text-11 tabular-nums text-[var(--settings-section-sublabel)]">
              {overview.totalIdleBytes > 0 || overview.sizeMeasuredAt !== undefined
                ? formatBytes(overview.totalIdleBytes) : t('ccAgent.worktreeStorage.notMeasured')}
            </span>
          ) : undefined
        }
        headingLevel={3}
        testId="settings-worktree-storage-section"
      >
        <SettingsCard>
          <SettingsRow
            id={worktreeRecycleCardSettings.worktreeStorageAutoClean.targetId}
            title={t(worktreeRecycleCardSettings.worktreeStorageAutoClean.titleKey)}
            hint={t('settings.worktreeStorage.autoCleanDesc')}
            trailing={
              <Switch
                data-setting-id={worktreeRecycleCardSettings.worktreeStorageAutoClean.id}
                data-testid="settings-worktree-auto-clean-switch"
                checked={policy.enabled}
                disabled={!hasGovernanceApi}
                onCheckedChange={(checked) => void updatePolicy({ enabled: checked })}
                aria-label={t(worktreeRecycleCardSettings.worktreeStorageAutoClean.titleKey)}
              />
            }
          />
          <SettingsRow
            title={t('settings.worktreeStorage.idleDaysTitle')}
            hint={t('settings.worktreeStorage.idleDaysDesc')}
            trailing={
              <Select
                data-setting-id={worktreeRecycleCardSettings.worktreeStorageAutoClean.id}
                size="compact"
                width="sm"
                label={t('settings.worktreeStorage.idleDaysTitle')}
                disabled={!hasGovernanceApi}
                value={String(policy.idleDays)}
                onValueChange={(val) =>
                  void updatePolicy({ idleDays: Number(val) as WorktreeAutoCleanupDays })
                }
                options={WORKTREE_AUTO_CLEANUP_DAYS_OPTIONS.map((days) => ({
                  value: String(days),
                  label:
                    days === 14
                      ? t('settings.worktreeStorage.daysRecommended', { days })
                      : t('settings.worktreeStorage.daysOption', { days }),
                }))}
              />
            }
          />
          <SettingsRow
            title={t('settings.worktreeStorage.deleteBranchesTitle')}
            hint={t('settings.worktreeStorage.deleteBranchesDesc')}
            trailing={
              <Switch
                data-setting-id={worktreeRecycleCardSettings.worktreeStorageAutoClean.id}
                data-testid="settings-worktree-delete-branches-switch"
                checked={policy.deleteMergedBranches}
                disabled={!hasGovernanceApi}
                onCheckedChange={(checked) => void updatePolicy({ deleteMergedBranches: checked })}
                aria-label={t('settings.worktreeStorage.deleteBranchesTitle')}
              />
            }
          />
          <SettingsBlock>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0 flex-1">
                <div className="text-13 font-medium text-[var(--settings-section-sublabel)]">
                  {t('settings.worktreeStorage.overviewTitle')}
                </div>
                <p className="mt-1 text-12 leading-[1.4] tabular-nums text-[var(--text-secondary)]">
                  {overview === null
                    ? t(overviewFailed ? 'settings.worktreeStorage.overviewIncomplete' : 'settings.worktreeStorage.overviewNotScanned')
                    : totalIdleCount > 0
                      ? t('settings.worktreeStorage.overviewSummary', {
                          count: totalIdleCount,
                          size: overview.totalIdleBytes > 0 || overview.sizeMeasuredAt !== undefined
                            ? formatBytes(overview.totalIdleBytes) : t('ccAgent.worktreeStorage.notMeasured'),
                          safeCount: totalSafeCount,
                          safeSize: overview.safeReclaimableBytes > 0 || (!scopedOverview && totalSafeCount === 0)
                            ? formatBytes(overview.safeReclaimableBytes) : t('ccAgent.worktreeStorage.notMeasured'),
                        })
                      : hasUnavailableWorktrees || incompleteScopedOverview
                        ? t('settings.worktreeStorage.overviewIncomplete')
                        : t('settings.worktreeStorage.overviewEmpty')}
                </p>
                {overview?.repos[0]?.retryLater && <p role="status" className="mt-0.5 text-11 text-[var(--text-secondary)]">
                  {t('ccAgent.worktreeStorage.retryScanLater')}
                </p>}
                {overview?.sizeMeasuredAt !== undefined && (
                  <p className="mt-0.5 text-11 text-[var(--text-secondary)]">
                    {t('ccAgent.worktreeStorage.lastMeasured', {
                      time: new Date(overview.sizeMeasuredAt).toLocaleString(i18n?.resolvedLanguage),
                    })}
                  </p>
                )}
                {hasUnavailableWorktrees && totalIdleCount > 0 && (
                  <p className="mt-0.5 text-12 leading-[1.4] text-[var(--text-secondary)]">
                    {t('settings.worktreeStorage.overviewIncomplete')}
                  </p>
                )}
                {overview?.isMacOs && totalIdleCount > 0 && (
                  <p className="mt-0.5 text-11 leading-[1.4] text-[var(--text-tertiary)]">
                    {t('newChat.workspaceCleanup.apfsEstimateNote')}
                  </p>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                {projects.length > 1 && (
                  <Select
                    data-settings-search-action="Choose which project's worktree storage this card shows without changing settings"
                    size="compact"
                    width="sm"
                    label={t('newChat.folderPicker.selectProject')}
                    value={project}
                    onValueChange={setSelectedProject}
                    options={projects.map(entry => ({
                      value: entry.path, label: entry.path.split(/[\\/]/).filter(Boolean).at(-1) ?? entry.path,
                    }))}
                  />
                )}
                {overview?.repos[0]?.nextCursor && !overview.repos[0].retryLater && (
                  <Button size="sm" variant="secondary" disabled={cleaningRepo !== null}
                    data-settings-search-action="Check the next batch of idle worktrees in the selected project"
                    onClick={() => void refreshGovernance(false, overview.repos[0].nextCursor)}>
                    {t('ccAgent.worktreeStorage.nextBatch')}
                  </Button>
                )}
                <Tip text={t('settings.worktreeStorage.rescan')}>
                  <Button
                    data-setting-id={worktreeRecycleCardSettings.worktreeStorageTitle.id}
                    variant="secondary"
                    tone="quiet"
                    size="sm"
                    compact
                    className="w-7 px-0"
                    disabled={!hasGovernanceApi || cleaningRepo !== null}
                    onClick={() => void refreshGovernance(true)}
                    aria-label={t('settings.worktreeStorage.rescan')}
                  >
                    <RefreshCw className="h-3.5 w-3.5" aria-hidden />
                  </Button>
                </Tip>
                {totalSafeCount > 0 && overview && (
                  <Button
                    data-testid="settings-clean-all-safe-btn"
                    data-settings-search-action="Clean all safe idle worktrees across projects"
                    variant="primary"
                    size="sm"
                    compact
                    disabled={cleaningRepo !== null}
                    onClick={() => void cleanRepos(overview.repos, '__all__')}
                  >
                    {t(scopedOverview ? 'ccAgent.worktreeStorage.cleanBatch' : 'settings.worktreeStorage.cleanAllSafe')}
                  </Button>
                )}
              </div>
            </div>
            {overview && overview.repos.length > 0 && (
              <ul className="mt-3 divide-y divide-[var(--settings-theme-card-border)] border-t border-[var(--settings-theme-card-border)]">
                {overview.repos.map((repo) => (
                  <li
                    key={repo.baseRepo}
                    className="flex flex-wrap items-center justify-between gap-3 py-2.5"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-13 font-medium text-[var(--text-primary)]">
                        {repo.name}
                      </div>
                      <div className="truncate font-mono text-11 text-[var(--text-tertiary)]" title={repo.baseRepo}>
                        {repo.baseRepo}
                      </div>
                      <div className="mt-0.5 text-12 tabular-nums text-[var(--text-secondary)]">
                        {t('settings.worktreeStorage.repoSummary', {
                          idle: repo.idleCount,
                          size: repo.totalIdleBytes > 0 ? formatBytes(repo.totalIdleBytes) : t('ccAgent.worktreeStorage.notMeasured'),
                          safe: repo.safeCount,
                          safeSize: repo.safeReclaimableBytes > 0 || (!scopedOverview && repo.safeCount === 0)
                            ? formatBytes(repo.safeReclaimableBytes) : t('ccAgent.worktreeStorage.notMeasured'),
                        })}
                      </div>
                      {repo.candidateCount !== undefined && (
                        <p className="mt-0.5 text-11 tabular-nums text-[var(--text-secondary)]">
                          {t('ccAgent.worktreeStorage.measurementProgress', { measured: repo.measuredCount ?? 0, total: repo.candidateCount })}
                        </p>
                      )}
                    </div>
                    {repo.safeCount > 0 && (
                      <Button
                        data-settings-search-action="Clean safe idle worktrees in this project"
                        variant="secondary"
                        size="sm"
                        compact
                        disabled={cleaningRepo !== null}
                        onClick={() => void cleanRepos([repo], repo.baseRepo)}
                      >
                        {t('settings.worktreeStorage.cleanRepoSafe')}
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </SettingsBlock>

          {hasAttentionSection && (
            <SettingsBlock id={worktreeRecycleCardSettings.worktreeRecycleTitle.targetId}>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="text-13 font-medium text-[var(--settings-section-sublabel)]">
                      {t('settings.worktreeRecycle.attentionTitle')}
                    </span>
                    {retryableCount > 0 ? (
                      <Badge className="tabular-nums text-[var(--warning-fg)]">
                        {retryableCount}
                      </Badge>
                    ) : keptLocalRows.length > 0 ? (
                      <Badge className="tabular-nums">
                        {keptLocalRows.length}
                      </Badge>
                    ) : null}
                  </div>
                  {retryableCount > 0 ? (
                    <p className="mt-1 text-12 leading-[1.4] tabular-nums text-[var(--text-secondary)]">
                      {t('settings.worktreeRecycle.attentionSummary', { count: retryableCount })}
                    </p>
                  ) : keptLocalRows.length > 0 ? (
                    <p className="mt-1 text-12 leading-[1.4] tabular-nums text-[var(--text-secondary)]">
                      {t('settings.worktreeRecycle.attentionKeptSummary', { count: keptLocalRows.length })}
                    </p>
                  ) : null}
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <Tip text={t('settings.worktreeRecycle.refresh')}>
                    <Button
                      data-setting-id={worktreeRecycleCardSettings.worktreeRecycleTitle.id}
                      variant="secondary"
                      tone="quiet"
                      size="sm"
                      compact
                      className="w-7 px-0"
                      disabled={busy !== null}
                      onClick={() => void refresh()}
                      aria-label={t('settings.worktreeRecycle.refresh')}
                    >
                      <RefreshCw className="h-3.5 w-3.5" aria-hidden />
                    </Button>
                  </Tip>
                  {retryableCount > 0 && (
                    <Button
                      data-settings-search-action="Retry recycling all failed worktrees"
                      variant="secondary"
                      size="sm"
                      compact
                      disabled={busy !== null}
                      onClick={() => void retryAll()}
                    >
                      {t('settings.worktreeRecycle.retryAll')}
                    </Button>
                  )}
                  {hasExpandableDetails && (
                    <Button
                      data-settings-search-action="Toggle worktree recycle attention details"
                      variant="secondary"
                      tone="quiet"
                      size="sm"
                      compact
                      aria-expanded={detailsOpen}
                      onClick={() => setDetailsOpen((open) => !open)}
                    >
                      {t(
                        detailsOpen
                          ? 'settings.worktreeRecycle.hideDetails'
                          : 'settings.worktreeRecycle.showDetails',
                      )}
                      <ChevronDown
                        size={13}
                        className={cn(
                          'transition-transform duration-[var(--motion-fast)] ease-[var(--motion-ease-out)]',
                          detailsOpen && 'rotate-180',
                        )}
                        aria-hidden
                      />
                    </Button>
                  )}
                </div>
              </div>

              {failed && (
                <ErrorNotice
                  role="alert"
                  className="mt-3"
                  message={t('settings.worktreeRecycle.loadFailed')}
                />
              )}
              {!remoteStorageReadable && (
                <ErrorNotice
                  role="alert"
                  className="mt-3"
                  message={t('settings.worktreeRecycle.remote.storageUnreadable')}
                />
              )}

              {detailsOpen && hasExpandableDetails && (
                <div className="mt-3 border-t border-[var(--settings-theme-card-border)] pt-1">
                  {actionableLocalRows.length > 0 && (
                    <ul className="divide-y divide-[var(--settings-theme-card-border)]">
                      {actionableLocalRows.map((row) => (
                        <RecycleDetailRow
                          key={`${row.id}:${row.generation}`}
                          title={row.name}
                          titleTooltip={row.path}
                          status={`${t(`settings.worktreeRecycle.state.${row.state}`)} · ${t(`settings.worktreeRecycle.reason.${row.reason}`)}`}
                          detail={row.path}
                          actions={
                            <>
                              {canOpenPath && (
                                <Tip text={t('settings.worktreeRecycle.openDirectory')}>
                                  <Button
                                    data-settings-search-action="Open worktree directory in file manager"
                                    variant="secondary"
                                    tone="quiet"
                                    size="sm"
                                    compact
                                    className="w-7 px-0"
                                    disabled={busy !== null}
                                    onClick={() => void openWorktreeDirectory(row.path)}
                                    aria-label={t('settings.worktreeRecycle.openDirectory')}
                                  >
                                    <Folder className="h-3.5 w-3.5" aria-hidden />
                                  </Button>
                                </Tip>
                              )}
                              <Button
                                data-settings-search-action="Retry recycling or keep the selected worktree"
                                variant="secondary"
                                size="sm"
                                compact
                                disabled={busy !== null}
                                onClick={() => void control(row, needsSubmoduleDecision(row) ? 'discard' : 'retry')}
                              >
                                {t(
                                  needsSubmoduleDecision(row)
                                    ? 'settings.worktreeRecycle.delete'
                                    : 'settings.worktreeRecycle.retry',
                                )}
                              </Button>
                              <Button
                                data-settings-search-action="Retry recycling or keep the selected worktree"
                                variant="secondary"
                                tone="quiet"
                                size="sm"
                                compact
                                disabled={busy !== null || row.state === 'kept'}
                                onClick={() => void control(row, 'keep')}
                              >
                                {t('settings.worktreeRecycle.keep')}
                              </Button>
                            </>
                          }
                        />
                      ))}
                    </ul>
                  )}

                  {remoteRecords.length > 0 && (
                    <div
                      className={cn(
                        actionableLocalRows.length > 0 &&
                          'mt-2 border-t border-[var(--settings-theme-card-border)] pt-3',
                      )}
                    >
                      <p className="text-12 font-medium text-[var(--text-primary)]">
                        {t('settings.worktreeRecycle.remote.title')}
                      </p>
                      <p className="mt-0.5 text-11 text-[var(--text-secondary)]">
                        {t('settings.worktreeRecycle.remote.description')}
                      </p>
                      <ul className="mt-1 divide-y divide-[var(--settings-theme-card-border)]">
                        {remoteRecords.map((record) => {
                          const deviceLabel = deviceDisplayName(
                            record.deviceId,
                            record.deviceName,
                            knownDevices,
                          );
                          const detailLabel =
                            record.path ??
                            t('settings.worktreeRecycle.remote.sessionLabel', {
                              id: record.sessionId.slice(0, 8),
                            });
                          const phaseLabel = t(`settings.worktreeRecycle.remote.phase.${record.phase}`);
                          const reasonLabel = record.lastFailureReason
                            ? t(`settings.worktreeRecycle.remote.preserveReason.${record.lastFailureReason}`)
                            : record.lastFailureKind
                              ? t(`settings.worktreeRecycle.remote.failure.${record.lastFailureKind}`)
                              : null;
                          return (
                            <RecycleDetailRow
                              key={remoteRecordKey(record)}
                              title={deviceLabel}
                              status={reasonLabel ? `${phaseLabel} · ${reasonLabel}` : phaseLabel}
                              detail={detailLabel}
                              detailTooltip={record.path ?? record.sessionId}
                              actions={
                                <>
                                  <Button
                                    data-settings-search-action="Retry recycling or keep the selected worktree"
                                    variant="secondary"
                                    size="sm"
                                    compact
                                    disabled={busy !== null}
                                    onClick={() => void retryRemote(record)}
                                  >
                                    {t('settings.worktreeRecycle.retry')}
                                  </Button>
                                  <Button
                                    data-settings-search-action="Retry recycling or keep the selected worktree"
                                    variant="secondary"
                                    tone="quiet"
                                    size="sm"
                                    compact
                                    disabled={busy !== null}
                                    onClick={() => void keepRemote(record, deviceLabel)}
                                  >
                                    {t('settings.worktreeRecycle.remote.keepUnblock')}
                                  </Button>
                                </>
                              }
                            />
                          );
                        })}
                      </ul>
                    </div>
                  )}
                </div>
              )}
            </SettingsBlock>
          )}
        </SettingsCard>
      </SettingsSection>
    </div>
  );
}

function RecycleDetailRow({
  title,
  titleTooltip,
  status,
  detail,
  detailTooltip,
  actions,
}: {
  title: string;
  titleTooltip?: string;
  status: string;
  detail: string;
  detailTooltip?: string;
  actions: ReactNode;
}) {
  return (
    <li className="flex flex-wrap items-center justify-between gap-3 py-2.5">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <span className="truncate text-13 font-medium text-[var(--text-primary)]" title={titleTooltip ?? title}>
            {title}
          </span>
          <span className="text-11 text-[var(--text-secondary)]">{status}</span>
        </div>
        <p className="mt-0.5 truncate font-mono text-11 text-[var(--text-tertiary)]" title={detailTooltip ?? detail}>
          {detail}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">{actions}</div>
    </li>
  );
}
