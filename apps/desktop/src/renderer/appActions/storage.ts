import type { AppActionHandlers } from '../../shared/appActions/define';
import type { storageActions } from '../../shared/appActions/storage';
import type { PendingRemotePrecreatedWorktree } from '../../shared/remotePrecreatedWorktreeLedger';
import type { WorktreeRepoStorageOverview } from '../../shared/worktreeWorkspaceClutter';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { forgetPendingRemotePrecreatedWorktree } from '@/features/cc-agent/remotePrecreatedWorktree';
import { acquireAppInteractionLock } from '@/lib/appInteractionLock';
import { awaitSlimmingRestart, isSlimmingSpaceInsufficient } from '@/lib/databaseSlimming';
import { cleanableMediaBytes, cleanScannedMedia, isLocalProtectionUnavailable, scanMediaStorage } from '@/lib/mediaStorageCleanup';
import { cleanSafeWorktrees, recoverRemoteWorktree } from '@/lib/worktreeStorageActions';
import { readWorktreeOverview } from '@/lib/worktreeStorageReads';
import { AppActionError, requireApplied, unavailable } from './error';

const api = () => window.electronAPI;
const MAX_WORKTREE_PAGES = 50;

function sameOwner(): () => boolean {
  const owner = getDataOwnerGeneration();
  return () => isDataOwnerGenerationCurrent(owner);
}

async function scanMedia(scope: 'all' | 'remote-media') {
  const scan = await scanMediaStorage(scope === 'all' ? undefined : scope);
  if (!scan.success) throw new AppActionError('STORAGE_SCAN_FAILED', '没有扫描成功。');
  return scan;
}

async function readDatabase() {
  const { databaseSizeWarning, maintenance } = api().localDb;
  const [{ disabled, ...warning }, size, lastCleanup] = await Promise.all([
    databaseSizeWarning.getSettings(), databaseSizeWarning.measure(), maintenance.getLastResult()]);
  return { ...size, warning: { enabled: !disabled, ...warning }, lastCleanup };
}

const folders = {
  conversations: () => api().dialogueWorkspace,
  teammates: () => api().buddyWorkspace ?? unavailable(),
  projects: () => api().projectsRoot,
  exports: () => api().taskExportDirectory ?? unavailable(),
};

async function readFolders() {
  const [conversations, teammates, projects, exports] = await Promise.all([
    api().dialogueWorkspace.get(), api().buddyWorkspace?.get() ?? null, api().projectsRoot.get(), api().taskExportDirectory?.get() ?? null]);
  return { conversations, teammates, projects, exports };
}

async function readPolicy() {
  return api().worktreeGetAutoCleanupPolicy?.() ?? unavailable();
}

async function readProjectWorktrees(projectPath: string) {
  if (!api().worktreeStorageOverviewV3) unavailable();
  const viewId = crypto.randomUUID();
  const repos = new Map<string, WorktreeRepoStorageOverview>();
  let cursor: string | undefined;
  let complete = true;
  try {
    for (let page = 0; page < MAX_WORKTREE_PAGES; page += 1) {
      const overview = await readWorktreeOverview(false, false, viewId, projectPath, cursor ? { cursor } : undefined);
      if (!overview || (overview.unavailableCount && overview.repos.length === 0))
        throw new AppActionError('NOT_AVAILABLE', '读不到这个项目的 worktree，请确认项目路径。');
      if (overview.probesPending || overview.unavailableCount) complete = false;
      for (const repo of overview.repos) {
        const previous = repos.get(repo.baseRepo);
        repos.set(repo.baseRepo, { ...repo, safePaths: [...new Set([...previous?.safePaths ?? [], ...repo.safePaths])] });
        if (repo.retryLater) complete = false;
      }
      cursor = overview.repos.find(repo => repo.nextCursor)?.nextCursor;
      if (!cursor) break;
    }
    return { repos: [...repos.values()], complete: complete && !cursor };
  } finally {
    await readWorktreeOverview(false, true, viewId).catch(() => null);
  }
}

const remoteId = (record: PendingRemotePrecreatedWorktree) => `${record.deviceId}:${record.sessionId}:${record.createdAt}`;

export async function readRecycle() {
  const [local, remote] = await Promise.all([api().worktreeRecycle.list(), api().remotePrecreatedWorktreeLedger.list()]);
  return {
    local: local.map(({ id, name, path, state, failures, reason }) => ({ id, name, path, state, failures, reason })),
    remote: remote.records.map(record => ({ id: remoteId(record), ...record, recoveryKey: undefined, dataOwnerId: undefined })),
    remoteReadable: remote.storageReadable,
  };
}

async function findRemote(id: string) {
  return (await api().remotePrecreatedWorktreeLedger.list()).records.find(record => remoteId(record) === id);
}

async function findLocal(id: string) {
  return (await api().worktreeRecycle.list()).find(item => item.id === id);
}

const missingRecord = () => new AppActionError('NOT_FOUND', '找不到这条 worktree 记录，可能已经处理完。');

export const storageHandlers: AppActionHandlers<typeof storageActions> = {
  'storage.read': async () => {
    const stats = await api().cindyMediaStorage.stats();
    if (!stats.success) throw new AppActionError('STORAGE_READ_FAILED', '没有读到存储占用。');
    return stats;
  },
  'storage.scan': async ({ scope }) => {
    const scan = await scanMedia(scope);
    return {
      canClean: !isLocalProtectionUnavailable(scan),
      cleanableBytes: scope === 'all' ? cleanableMediaBytes(scan) : scan.cache.evictable.reduce((sum, entry) => sum + entry.bytes, 0),
      unusedFiles: { count: scan.zeroRef.count, bytes: scan.zeroRef.bytes, protectedCount: scan.zeroRef.protectedCount },
      cache: { totalBytes: scan.cache.totalBytes, count: scan.cache.count, limitBytes: scan.cache.limitBytes, evictableCount: scan.cache.evictable.length },
      tmpFileCount: scan.tmpFileCount, oldFolders: scan.deadDirs,
    };
  },
  'storage.clean': async ({ scope }) => {
    const isCurrent = sameOwner();
    const scan = await scanMedia(scope);
    if (isLocalProtectionUnavailable(scan)) unavailable('暂时无法确认哪些文件还在使用，所以没有清理。');
    const result = await cleanScannedMedia(scan, isCurrent, scope === 'all' ? undefined : scope);
    if (result.protectionComplete === false)
      throw new AppActionError('INTERRUPTED', `清理中断，已释放 ${result.freedBytes} 字节，其余没有清理。`);
    return result;
  },
  'storage.check': async () => {
    const report = await api().cindyMediaStorage.reconcile();
    if (!report.success) throw new AppActionError('STORAGE_CHECK_FAILED', '没有检查成功。');
    return report;
  },
  'storage.open-folder': async ({ folder }) => {
    const media = api().cindyMediaStorage;
    const result = await (folder === 'legacy-images' ? media.openLegacyImagesDir() : media.openChatAttachmentsDir());
    if (!result.opened) unavailable('文件夹不存在或没有打开。');
    return result;
  },
  'storage.clear-legacy-images': async () => {
    requireApplied((await api().cindyMediaStorage.clearLegacyImagesDir()).cleared);
  },
  'storage.clear-chat-attachments': async () => {
    requireApplied((await api().cindyMediaStorage.clearChatAttachmentsDir()).cleared);
  },
  'database.read': readDatabase,
  'database.update-warning': async ({ enabled, thresholdGiB }) => {
    const next = await api().localDb.databaseSizeWarning.setSettings({
      ...(thresholdGiB === undefined ? {} : { thresholdGiB }), ...(enabled === undefined ? {} : { disabled: !enabled }) });
    requireApplied((enabled === undefined || next.disabled === !enabled) && (thresholdGiB === undefined || next.thresholdGiB === thresholdGiB));
    return readDatabase();
  },
  'database.reset-warning': async () => {
    await api().localDb.databaseSizeWarning.resetSettings();
    return readDatabase();
  },
  'database.scan-cleanup': async ({ archivedFor }) => {
    const scan = await api().localDb.maintenance.scan({ archiveAgeMonths: archivedFor });
    return { ...scan, scanId: undefined, enoughSpace: !isSlimmingSpaceInsufficient(scan) };
  },
  'database.cleanup': async ({ archivedFor }) => {
    const release = acquireAppInteractionLock();
    let holdLock = false;
    try {
      const isCurrent = sameOwner();
      const { maintenance } = api().localDb;
      const scan = await maintenance.scan({ archiveAgeMonths: archivedFor });
      if (isSlimmingSpaceInsufficient(scan)) unavailable('磁盘剩余空间不够，没有开始清理。');
      if (!isCurrent()) throw new AppActionError('OWNER_CHANGED', '账号已切换，没有开始清理。');
      const result = await maintenance.schedule({ scanId: scan.scanId, backupEnabled: true });
      if (!result.scheduled) return { scheduled: false, message: '没有可清理的内容，或没有安排清理。' };
      const outcome = result.restartAttempt ? await awaitSlimmingRestart(result.restartAttempt, () => true) : null;
      if (outcome === 'refused' || outcome === 'owner-changed') throw new AppActionError('NOT_APPLIED', 'Cindy 没有重启，数据库还没有清理。');
      holdLock = outcome === 'accepted';
      return { scheduled: true, pending: true, message: '已安排重启后清理；重启后用 database.read 查看结果，之前不要说已经完成。' };
    } finally {
      if (!holdLock) release();
    }
  },
  'folders.read': readFolders,
  'folders.choose': async ({ folder }) => {
    const before = await folders[folder]().get();
    const next = await folders[folder]().choose();
    return { changed: JSON.stringify(before) !== JSON.stringify(next), current: next };
  },
  'folders.reset': async ({ folder }) => folders[folder]().reset(),
  'worktrees.read': async ({ projectPath }) => ({ ...await readProjectWorktrees(projectPath), policy: await readPolicy() }),
  'worktrees.update-policy': async (patch) => {
    const save = api().worktreeSetAutoCleanupPolicy ?? unavailable();
    await save(patch);
    const next = await readPolicy();
    requireApplied((patch.enabled === undefined || next.enabled === patch.enabled)
      && (patch.idleDays === undefined || next.idleDays === patch.idleDays)
      && (patch.deleteMergedBranches === undefined || next.deleteMergedBranches === patch.deleteMergedBranches));
    return next;
  },
  'worktrees.clean': async ({ projectPath }) => {
    if (!api().worktreeCleanupIdle) unavailable();
    const { deleteMergedBranches } = await readPolicy();
    const { repos, complete } = await readProjectWorktrees(projectPath);
    const result = await cleanSafeWorktrees(repos, deleteMergedBranches);
    const left = result.failedCount + result.busyCount + result.lockedFileCount;
    if (left > 0 && result.removedCount === 0) throw new AppActionError('NOT_APPLIED', `有 ${left} 个 worktree 没有清理成功，可能正在使用。`);
    return { ...result, allSafeOnesRemoved: left === 0, scanComplete: complete };
  },
  'worktrees.recycle-read': readRecycle,
  'worktrees.recycle-retry': async ({ id }) => {
    const item = await findLocal(id);
    if (item) {
      await api().worktreeRecycle.control({ id, generation: item.generation, action: 'retry' });
      return readRecycle();
    }
    const record = await findRemote(id);
    if (!record) throw missingRecord();
    const result = await recoverRemoteWorktree(record, sameOwner());
    if (!result) unavailable('现在连不上那台电脑。');
    if (!result.recovered) throw new AppActionError('NOT_APPLIED', `远程 worktree 还没有回收：${result.preserveReason ?? result.failureKind ?? 'unknown'}`);
    return readRecycle();
  },
  'worktrees.recycle-keep': async ({ id }) => {
    const item = await findLocal(id);
    if (!item) throw missingRecord();
    await api().worktreeRecycle.control({ id, generation: item.generation, action: 'keep' });
    return readRecycle();
  },
  'worktrees.remote-keep': async ({ id }) => {
    const record = await findRemote(id);
    if (!record) throw missingRecord();
    requireApplied(await forgetPendingRemotePrecreatedWorktree(record, sameOwner()));
    return readRecycle();
  },
};
