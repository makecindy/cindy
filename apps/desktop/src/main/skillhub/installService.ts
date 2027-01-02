import crypto from 'node:crypto';
import { stageIo } from './installStage.js';
import {
  renameWithTransientRetry,
  TransientRetryAbortedError,
  TransientRetrySourceChangedError,
} from '../utils/renameWithTransientRetry.js';
import { runInstallTransaction, type InstallTransactionGuard } from './installTransaction.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HOST_SKILLHUB_INSTALL_DOWNLOAD_BUDGET_MS } from '@cindy/maker-shared/host-ipc-registry';
import { createDownloadProgressReporter } from '../downloader/progressReporter.js';
import { trackManualTeammateWrite } from '../maker-ipc/memoryTidyWriteActivityCore.js';
import { DownloadError, type DownloadOptions, type DownloadResult } from '../downloader/types.js';
import { isLocalSkillTargetCurrent, type LocalSkillTarget } from './localSkillTarget';
import {
  isCindySkillEnabled,
  setCindySkillEnabled,
  snapshotSkillActivation,
  clearSkillActivationSnapshot,
} from './activationPreferences';
import {
  fileIdentity,
  compareFileIdentity,
  writeUninstallCleanup,
  readUninstallCleanup,
  listUninstallCleanups,
  deleteUninstallCleanup,
  type UninstallCleanup,
  type NativeSkillTrashReceipt,
} from './uninstallJournal';
import JSZip from 'jszip';
import type { SkillhubMarketFetcher } from './marketService';
import {
  assertGhostSkillProjectionBoundaryStableForOwner,
  withSharedGlobalSkillProjectionMutation,
} from '../authBoundaryQuarantine.js';
import { registryService } from './registry';
import type { StoredInstall } from './registry/types';
import { computeFolderHash } from './folderHash';
import {
  getSkillInstallLockOwner,
  skillInstallLockKey,
  tryAcquireSkillInstallLock,
} from './installLock';
import {
  acquireSharedSkillMutationLease,
  skillMutationNames,
  type SkillMutationRelease,
} from './sharedMutationLease';
import {
  prepareSharedGlobalSkillLinks,
  prepareSharedProjectSkillLinks,
  projectWorkingDirFromSkillPath,
  shouldProjectToClaudeSkills,
} from '../maker-host/shared-global-skills.js';
import { withSkillhubCatalogScope, type SkillhubCatalogScope } from '../../shared/skillhubCatalog';
import type { DownloadProgress } from '../../shared/downloadProgress';

import { createLogger } from '../logger';

const log = createLogger('skillhub:installService');
const MAX_SKILL_ZIP = 200 * 1024 * 1024;
const MAX_SKILL_UNCOMPRESSED = 500 * 1024 * 1024;
const MAX_SKILL_ZIP_ENTRIES = 10_000;

export interface InstallParams {
  name: string;
  version?: string;
  catalogScope?: SkillhubCatalogScope;
  autoSync?: boolean;
  installPath?: string;
  force?: boolean;
  skipBackup?: boolean;
}

export type InstallErrorCode =
  | 'AUTH_REQUIRED'
  | 'NOT_FOUND'
  | 'DOWNLOAD_FAILED'
  | 'CHECKSUM_MISMATCH'
  | 'EXTRACT_FAILED'
  | 'CONFLICT_USER_OWNED'
  | 'WRITE_FAILED'
  | 'CANCELLED'
  | 'INTERNAL';

export type InstallProgressEvent =
  | { phase: 'fetching-info'; name: string }
  | { phase: 'downloading'; name: string; download?: DownloadProgress }
  | { phase: 'verifying'; name: string }
  | { phase: 'extracting'; name: string }
  | { phase: 'registering'; name: string }
  | { phase: 'done'; name: string; version: string; absolutePath: string }
  | { phase: 'failed'; name: string; errorCode: InstallErrorCode; message: string };

type ProgressCb = (e: InstallProgressEvent) => void;

interface DownloadInfoResponse {
  url: string;
  expiresAt: string;
  fileHash: string;
  fileSize: number;
  zipSha256: string;
}

interface FinalSwitchRollbackState {
  backupDir: string | null;
  finalDirCreated: boolean;
}

interface RegistryInstallSnapshot {
  installPath: string;
  entry: StoredInstall;
}

export interface ProjectSkillMutationMetadata {
  projectWorkingDir?: string;
}

export type InstallResult =
  | ({
      success: true;
      name: string;
      version: string;
      absolutePath: string;
      replacedBackupPath?: string;
    } & ProjectSkillMutationMetadata)
  | { success: false; errorCode: InstallErrorCode; message: string };

export type UninstallResult =
  | ({ success: true; cleanupToken?: string } & ProjectSkillMutationMetadata)
  | { success: false; errorCode: InstallErrorCode; message: string; cleanupToken?: string };

const inflight = new Map<string, AbortController>();

export function isInstalling(name: string): boolean {
  return inflight.has(name);
}

export function cancelInstall(name: string): boolean {
  const ac = inflight.get(name);
  if (!ac) return false;
  ac.abort();
  return true;
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.promises.access(p);
    return true;
  } catch {
    return false;
  }
}

function projectWorkingDirForSkillPaths(...skillPaths: string[]): string | undefined {
  const projectWorkingDir = skillPaths
    .map((skillPath) => projectWorkingDirFromSkillPath(skillPath))
    .find((workingDir): workingDir is string => Boolean(workingDir));
  if (!projectWorkingDir || path.resolve(projectWorkingDir) === path.resolve(os.homedir())) {
    return undefined;
  }
  return projectWorkingDir;
}

async function reconcileProjectSkillLinksForPaths(
  ...skillPaths: string[]
): Promise<string | undefined> {
  const projectWorkingDir = projectWorkingDirForSkillPaths(...skillPaths);
  if (!projectWorkingDir) return undefined;

  try {
    const linkResult = await prepareSharedProjectSkillLinks({ workingDir: projectWorkingDir });
    for (const warning of linkResult.warnings) {
      log.warn('[skillInstall] shared project skill link warning:', warning);
    }
  } catch (err) {
    log.warn('[skillInstall] prepare shared project skill links failed:', err);
  }
  return projectWorkingDir;
}

function rand(): string {
  return crypto.randomBytes(4).toString('hex');
}

export async function pathEntryExists(p: string): Promise<boolean> {
  try {
    await fs.promises.lstat(p);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code !== 'ENOENT';
  }
}

async function movePersistentBackup(tempDir: string, skillName: string, userDataDir: string): Promise<string> {
  const root = path.join(userDataDir, 'skillhub', 'backups', skillName);
  await fs.promises.mkdir(root, { recursive: true });
  const dest = path.join(root, `${Date.now()}-${rand()}`);
  try {
    await renameWithTransientRetry(tempDir, dest, {
      anchorPaths: [root],
      assertCurrent: async () => !(await pathEntryExists(dest)),
    });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
    await fs.promises.cp(tempDir, dest, { recursive: true, verbatimSymlinks: true });
    await fs.promises.rm(tempDir, { recursive: true, force: true });
  }
  return dest;
}

async function rollbackFinalSwitch(
  finalDir: string,
  state: FinalSwitchRollbackState,
): Promise<void> {
  if (!state.finalDirCreated && !state.backupDir) return;

  if (state.finalDirCreated) {
    await fs.promises.rm(finalDir, { recursive: true, force: true });
    state.finalDirCreated = false;
  }
  if (state.backupDir) {
    if (await pathEntryExists(finalDir)) {
      throw new Error(`目标目录已被占用，未覆盖原目录；旧版本备份保留在 ${state.backupDir}`);
    }
    await renameWithTransientRetry(state.backupDir, finalDir, {
      anchorPaths: [path.dirname(finalDir)],
      assertCurrent: async () => !(await pathEntryExists(finalDir)),
    });
    state.backupDir = null;
  }
}

async function restoreRegistryAfterFinalSwitchRollback(
  skillName: string,
  physicalFinalDir: string,
  mutatedRegistryPaths: string[],
  previousEntries: RegistryInstallSnapshot[],
): Promise<void> {
  try {
    for (const installPath of mutatedRegistryPaths) {
      await registryService.removeInstall(skillName, installPath);
    }
    for (const { installPath, entry } of previousEntries) {
      await registryService.addInstall(skillName, installPath, entry);
    }
  } catch (err) {
    try {
      const quarantinePath = await quarantineRolledBackInstall(physicalFinalDir, skillName);
      log.warn(
        '[skillInstall] quarantined rolled back install after registry restore failed:',
        quarantinePath,
      );
    } catch (quarantineErr) {
      log.error('[skillInstall] quarantine after registry restore failed:', quarantineErr);
    }
    throw err;
  }
}

async function quarantineRolledBackInstall(finalDir: string, skillName: string): Promise<string> {
  if (!(await pathExists(finalDir))) return finalDir;
  const dest = path.join(
    path.dirname(finalDir),
    `.xdt-rollback-registry-failed-${skillName}-${Date.now()}-${rand()}`,
  );
  await renameWithTransientRetry(finalDir, dest, {
    anchorPaths: [path.dirname(finalDir)],
    assertCurrent: async () => !(await pathEntryExists(dest)),
  });
  return dest;
}

function isSubPathOrSame(parent: string, child: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function globalSkillsDir(): string {
  return path.join(os.homedir(), '.agents', 'skills');
}

interface DirectSkillDiscoveryPath {
  workingDir: string;
  discoveryRoot: '.agents' | '.claude';
}

function pathTextEquals(actual: string, expected: string): boolean {
  return process.platform === 'win32'
    ? actual.toLowerCase() === expected.toLowerCase()
    : actual === expected;
}

function resolvedPathEquals(actual: string, expected: string): boolean {
  const normalize = (value: string) => {
    let resolved = path.resolve(value);
    if (process.platform === 'win32') {
      resolved = resolved
        .replace(/^\\\\\?\\UNC\\/i, '\\\\')
        .replace(/^\\\\\?\\/i, '')
        .toLowerCase();
    }
    return resolved;
  };
  return normalize(actual) === normalize(expected);
}

function uniqueNormalizedPaths(paths: string[]): string[] {
  const result: string[] = [];
  for (const candidate of paths.map((value) => path.normalize(value))) {
    if (!result.some((existing) => pathTextEquals(existing, candidate))) {
      result.push(candidate);
    }
  }
  return result;
}

function parseDirectSkillDiscoveryPath(skillPath: string): DirectSkillDiscoveryPath | null {
  const absolutePath = path.resolve(skillPath);
  const skillsDir = path.dirname(absolutePath);
  if (!pathTextEquals(path.basename(skillsDir), 'skills')) return null;

  const discoveryDir = path.dirname(skillsDir);
  const discoveryRoot = path.basename(discoveryDir);
  if (!pathTextEquals(discoveryRoot, '.agents') && !pathTextEquals(discoveryRoot, '.claude')) {
    return null;
  }

  return {
    workingDir: path.dirname(discoveryDir),
    discoveryRoot: pathTextEquals(discoveryRoot, '.agents') ? '.agents' : '.claude',
  };
}

async function hasUnlinkedDiscoveryRoot(shape: DirectSkillDiscoveryPath): Promise<boolean> {
  let current = shape.workingDir;
  for (const segment of [shape.discoveryRoot, 'skills']) {
    current = path.join(current, segment);
    try {
      if ((await fs.promises.lstat(current)).isSymbolicLink()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

async function resolvePhysicalInstallDir(
  logicalFinalDir: string,
  skillName: string,
): Promise<string> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(logicalFinalDir);
  } catch {
    return logicalFinalDir;
  }
  if (!stat.isSymbolicLink()) return logicalFinalDir;

  const logicalShape = parseDirectSkillDiscoveryPath(logicalFinalDir);
  if (!logicalShape) return logicalFinalDir;

  let rawTarget: string;
  try {
    rawTarget = await fs.promises.readlink(logicalFinalDir);
  } catch {
    return logicalFinalDir;
  }
  const target = path.isAbsolute(rawTarget)
    ? path.normalize(rawTarget)
    : path.resolve(path.dirname(logicalFinalDir), rawTarget);
  const targetShape = parseDirectSkillDiscoveryPath(target);
  if (!targetShape) return logicalFinalDir;

  const sameWorkingDir = resolvedPathEquals(logicalShape.workingDir, targetShape.workingDir);
  const isOppositeRoot = logicalShape.discoveryRoot !== targetShape.discoveryRoot;
  const isSameSkill = pathTextEquals(path.basename(target), skillName);
  if (!sameWorkingDir || !isOppositeRoot || !isSameSkill) return logicalFinalDir;
  return (await hasUnlinkedDiscoveryRoot(targetShape)) ? target : logicalFinalDir;
}

async function readRegistryInstallSnapshots(
  skillName: string,
  logicalFinalDir: string,
  physicalFinalDir: string,
  preSwitchPhysicalRealDir?: string,
): Promise<RegistryInstallSnapshot[]> {
  const candidates = [logicalFinalDir];
  if (!pathTextEquals(path.normalize(logicalFinalDir), path.normalize(physicalFinalDir))) {
    candidates.push(physicalFinalDir);
    const realPhysicalDir = await fs.promises
      .realpath(physicalFinalDir)
      .catch(() => physicalFinalDir);
    candidates.push(realPhysicalDir);
    if (preSwitchPhysicalRealDir) candidates.push(preSwitchPhysicalRealDir);
  }

  const snapshots: RegistryInstallSnapshot[] = [];
  for (const installPath of uniqueNormalizedPaths(candidates)) {
    const entry = await Promise.resolve(registryService.getInstall(skillName, installPath)).catch(
      () => null,
    );
    if (entry) snapshots.push({ installPath, entry });
  }
  return snapshots;
}

function skillLockBusyMessage(skillName: string): string {
  const owner = getSkillInstallLockOwner(skillName);
  if (owner === 'learn-apply') return `${skillName} 正在被 learn 提案应用，请等待当前任务完成`;
  if (owner === 'market-uninstall') return `${skillName} 正在卸载中，请等待当前任务完成`;
  if (owner === 'local-import') return `${skillName} 正在导入中，请等待当前任务完成`;
  return `${skillName} 正在安装中，请等待当前任务完成`;
}

function resolveTargetDir(
  p: InstallParams,
): { finalDir: string } | { error: InstallErrorCode; message: string } {
  if (p.installPath) {
    const finalDir = path.normalize(p.installPath);
    if (path.basename(finalDir) !== p.name) {
      return {
        error: 'INTERNAL',
        message: `installPath 的 basename "${path.basename(finalDir)}" 与 name "${p.name}" 不符`,
      };
    }
    return { finalDir };
  }
  const finalDir = path.join(globalSkillsDir(), p.name);
  return { finalDir };
}

export async function ensureSymlinkToShared(linkPath: string, target: string, check?: () => void): Promise<void> {
  if (check) {
    const stat = fs.lstatSync(linkPath, { throwIfNoEntry: false });
    if (stat && (!stat.isSymbolicLink() || path.resolve(path.dirname(linkPath), fs.readlinkSync(linkPath)) === path.normalize(target))) return;
    check();
    if (stat) fs.unlinkSync(linkPath);
    fs.mkdirSync(path.dirname(linkPath), { recursive: true });
    fs.symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    return;
  }
  try {
    const stat = await fs.promises.lstat(linkPath);
    if (stat.isSymbolicLink()) {
      const existing = path.resolve(path.dirname(linkPath), await fs.promises.readlink(linkPath));
      if (path.normalize(existing) === path.normalize(target)) return;
      await fs.promises.unlink(linkPath);
    } else {
      return;
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return;
  }
  await fs.promises.mkdir(path.dirname(linkPath), { recursive: true });
  await fs.promises.symlink(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
}

function safeJoin(dest: string, relPath: string): string | null {
  const normalized = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const resolved = path.resolve(dest, normalized);
  return isSubPathOrSame(dest, resolved) ? resolved : null;
}

class MarketSkillExtractError extends Error {}

function rethrowMarketSkillDecodeError(error: unknown): never {
  throw new MarketSkillExtractError(error instanceof Error ? error.message : String(error), { cause: error });
}

async function unpackMarketSkill(bytes: Uint8Array, stagingDir: string, signal: AbortSignal, check?: () => void) {
  const io = stageIo(check);
  await io.mkdir(stagingDir);
  const zip = await JSZip.loadAsync(bytes).catch(rethrowMarketSkillDecodeError);
  const entries = Object.values(zip.files);
  if (entries.length > MAX_SKILL_ZIP_ENTRIES) {
    throw new MarketSkillExtractError(`zip entry 数量超过上限：${entries.length}/${MAX_SKILL_ZIP_ENTRIES}`);
  }
  let totalUncompressedBytes = 0;
  for (const entry of entries) {
    if (signal.aborted) throw new Error('CANCELLED');
    if (entry.name.startsWith('__MACOSX/')) continue;
    const dest = safeJoin(stagingDir, entry.name);
    if (!dest) {
      throw new MarketSkillExtractError(`非法 zip entry 路径：${entry.name}`);
    }
    if (entry.dir) {
      await io.mkdir(dest);
      continue;
    }
    await io.mkdir(path.dirname(dest));
    const buf = await entry.async('nodebuffer').catch(rethrowMarketSkillDecodeError);
    totalUncompressedBytes += buf.byteLength;
    if (totalUncompressedBytes > MAX_SKILL_UNCOMPRESSED) {
      throw new MarketSkillExtractError(`zip 解压后大小超过上限：${MAX_SKILL_UNCOMPRESSED} bytes`);
    }
    await io.write(dest, buf);
  }
}

async function marketAuthor(ports: SkillInstallPorts, p: InstallParams, signal: AbortSignal): Promise<string> {
  try {
    const resp = await ports.fetch<{
      items: Array<{ slug: string; owner: { slug: string }; isMine: boolean }>;
    }>(withSkillhubCatalogScope('/api/skills-hub/skills/batch-detail', p.catalogScope), {
      method: 'POST', body: { slugs: [p.name] }, signal,
    });
    return resp.items?.find(item => item.slug === p.name)?.owner.slug ?? '';
  } catch (error) {
    log.warn('[skillInstall] batch-detail after install warn:', error);
    return '';
  }
}

export interface SkillInstallPorts {
  userDataDir(): string;
  getCurrentDataOwnerId(): string | null;
  getCurrentUserId(): string | null;
  canUseSkillHubCloud(): boolean;
  fetch: SkillhubMarketFetcher;
  download(options: DownloadOptions, beforeRequest?: () => void): Promise<DownloadResult>;
  clearIgnoredAutoSyncSkill(name: string, userId?: string): Promise<void>;
}

export interface SkillUninstallPorts extends Pick<SkillInstallPorts,
  'getCurrentDataOwnerId' | 'getCurrentUserId'> {
  clearIgnoredAutoSyncSkill(name: string, userId?: string, check?: () => boolean): Promise<void>;
  trashItem?(path: string): Promise<void>;
  listIgnoredAutoSyncSkills(userId?: string, readOnly?: boolean): Promise<Set<string>>;
  ignoreAutoSyncSkill(name: string, userId?: string, check?: () => boolean): Promise<void>;
  isKnownAutoSyncCandidateSkill(name: string, userId?: string): Promise<boolean>;
}

export async function install(
  ports: SkillInstallPorts,
  p: InstallParams,
  onProgress: ProgressCb,
  remoteGuard?: { current(): boolean; beforeCommit(): Promise<boolean> },
  transaction?: { target: string; guard: InstallTransactionGuard; signal: AbortSignal; committed(): void },
): Promise<InstallResult> {
  const userId = ports.getCurrentUserId();
  if (!userId) {
    onProgress({ phase: 'failed', name: p.name, errorCode: 'AUTH_REQUIRED', message: '未登录' });
    return { success: false, errorCode: 'AUTH_REQUIRED', message: '未登录' };
  }
  const installOwnerId = ports.getCurrentDataOwnerId();
  if (!installOwnerId) {
    onProgress({
      phase: 'failed',
      name: p.name,
      errorCode: 'AUTH_REQUIRED',
      message: '无可用数据空间',
    });
    return { success: false, errorCode: 'AUTH_REQUIRED', message: '无可用数据空间' };
  }

  const resolved = resolveTargetDir(p);
  if ('error' in resolved) {
    onProgress({
      phase: 'failed',
      name: p.name,
      errorCode: resolved.error,
      message: resolved.message,
    });
    return { success: false, errorCode: resolved.error, message: resolved.message };
  }
  const logicalFinalDir = transaction?.target ?? resolved.finalDir;

  const releaseLock = tryAcquireSkillInstallLock(p.name, 'market-install');
  if (!releaseLock) {
    const msg = skillLockBusyMessage(p.name);
    onProgress({ phase: 'failed', name: p.name, errorCode: 'INTERNAL', message: msg });
    return { success: false, errorCode: 'INTERNAL', message: msg };
  }

  const ac = new AbortController();
  const signal = transaction ? AbortSignal.any([ac.signal, transaction.signal]) : ac.signal;
  inflight.set(p.name, ac);

  const isAborted = (): boolean =>
    signal.aborted ||
    (remoteGuard !== undefined && !remoteGuard.current()) ||
    !ports.canUseSkillHubCloud() ||
    ports.getCurrentDataOwnerId() !== installOwnerId;

  const checkAbort = (): boolean => {
    if (isAborted()) {
      ac.abort();
      onProgress({ phase: 'failed', name: p.name, errorCode: 'CANCELLED', message: '已取消' });
      return true;
    }
    return false;
  };

  let releaseShared: SkillMutationRelease | null = null;
  try {
    if (checkAbort()) return { success: false, errorCode: 'CANCELLED', message: '已取消' };
    releaseShared = await acquireSharedSkillMutationLease([p.name], undefined, {
      beforeAttempt: transaction?.guard.check,
      beforeSettlement: transaction?.guard.settle,
    });
    if (!releaseShared) {
      const message = skillLockBusyMessage(p.name);
      onProgress({ phase: 'failed', name: p.name, errorCode: 'INTERNAL', message });
      return { success: false, errorCode: 'INTERNAL', message };
    }
    const finalDir = transaction ? logicalFinalDir : await resolvePhysicalInstallDir(logicalFinalDir, p.name);
    const stagingDir = path.join(path.dirname(finalDir), `.xdt-installing-${p.name}-${rand()}`);

    onProgress({ phase: 'fetching-info', name: p.name });
    if (checkAbort()) return { success: false, errorCode: 'CANCELLED', message: '已取消' };

    let info: DownloadInfoResponse;
    let downloadVersion: string = p.version ?? '';
    try {
      if (!downloadVersion) {
        const detail = await ports.fetch<{ version: string }>(
          withSkillhubCatalogScope(
            `/api/skills-hub/skills/${encodeURIComponent(p.name)}`,
            p.catalogScope,
          ),
          { signal },
        );
        if (checkAbort()) return { success: false, errorCode: 'CANCELLED', message: '已取消' };
        downloadVersion = detail.version;
      }
      const versionQs = downloadVersion ? `?version=${encodeURIComponent(downloadVersion)}` : '';
      info = await ports.fetch<DownloadInfoResponse>(
        withSkillhubCatalogScope(
          `/api/skills-hub/skills/${encodeURIComponent(p.name)}/download${versionQs}`,
          p.catalogScope,
        ),
        { signal },
      );
    } catch (err) {
      if (checkAbort()) return { success: false, errorCode: 'CANCELLED', message: '已取消' };
      const message = err instanceof Error ? err.message : String(err);
      const code: InstallErrorCode =
        (err as { statusCode?: number }).statusCode === 404 ? 'NOT_FOUND' : 'DOWNLOAD_FAILED';
      onProgress({ phase: 'failed', name: p.name, errorCode: code, message });
      return { success: false, errorCode: code, message };
    }

    if (checkAbort()) return { success: false, errorCode: 'CANCELLED', message: '已取消' };

    if (
      !Number.isSafeInteger(info.fileSize) ||
      info.fileSize <= 0 ||
      info.fileSize > MAX_SKILL_ZIP
    ) {
      const message = 'Skill archive size is invalid';
      onProgress({ phase: 'failed', name: p.name, errorCode: 'DOWNLOAD_FAILED', message });
      return { success: false, errorCode: 'DOWNLOAD_FAILED', message };
    }
    const reporter = createDownloadProgressReporter({
      initialPhase: 'downloading',
      total: info.fileSize,
      emit: (download) => {
        if (download.phase === 'downloading' || download.phase === 'retrying')
          onProgress({ phase: 'downloading', name: p.name, download });
      },
    });
    onProgress({ phase: 'downloading', name: p.name, download: reporter.snapshot() });
    let zipBuf: Uint8Array;
    let downloadDir: string | undefined;
    const assertDownloadWritable = transaction && (() => {
      transaction.guard.check();
      signal.throwIfAborted();
    });
    try {
      const scratch = path.join(os.tmpdir(), 'cindy-skill-download-');
      assertDownloadWritable?.();
      downloadDir = transaction ? fs.mkdtempSync(scratch) : await fs.promises.mkdtemp(scratch);
      const archive = path.join(downloadDir, 'skill.zip');
      const options: DownloadOptions = {
        url: info.url,
        targetPath: archive,
        sha256: info.zipSha256,
        expectedSize: info.fileSize,
        maxBytes: MAX_SKILL_ZIP,
        signal: transaction
          ? AbortSignal.any([signal, AbortSignal.timeout(HOST_SKILLHUB_INSTALL_DOWNLOAD_BUDGET_MS)])
          : signal,
        resume: false,
        retry: { maxAttempts: 3 },
        onProgress: reporter.callbacks.onProgress,
        onRetry: reporter.callbacks.onRetry,
      };
      if (assertDownloadWritable) await ports.download(options, assertDownloadWritable);
      else await ports.download(options);
      assertDownloadWritable?.();
      zipBuf = await fs.promises.readFile(archive);
    } catch (error) {
      if (checkAbort()) return { success: false, errorCode: 'CANCELLED', message: '已取消' };
      transaction?.guard.check();
      const checksum = error instanceof DownloadError && ['CHECKSUM', 'SIZE'].includes(error.code);
      const errorCode = checksum ? 'CHECKSUM_MISMATCH' : 'DOWNLOAD_FAILED';
      const message = checksum ? '下载校验失败：大小或 sha256 不匹配' : 'Skill download failed';
      if (checksum) onProgress({ phase: 'verifying', name: p.name });
      log.warn('[skillInstall] download failed', { errorCode });
      onProgress({ phase: 'failed', name: p.name, errorCode, message });
      return { success: false, errorCode, message };
    } finally {
      if (downloadDir)
        await fs.promises.rm(downloadDir, { recursive: true, force: true }).catch(() => undefined);
    }
    if (checkAbort()) return { success: false, errorCode: 'CANCELLED', message: '已取消' };
    onProgress({ phase: 'verifying', name: p.name });

    if (transaction ? transaction.guard.original !== null : await pathExists(finalDir)) {
      if (!p.force) {
        const msg = `目标位置已存在 ${p.name}/`;
        onProgress({
          phase: 'failed',
          name: p.name,
          errorCode: 'CONFLICT_USER_OWNED',
          message: msg,
        });
        return { success: false, errorCode: 'CONFLICT_USER_OWNED', message: msg };
      }
    }

    onProgress({ phase: 'extracting', name: p.name });
    if (transaction) {
      const guard = transaction.guard;
      const checked = { ...guard, check: () => { guard.check(); signal.throwIfAborted(); } };
      const version = downloadVersion || info.fileHash.slice(0, 8);
      const now = Math.floor(Date.now() / 1000);
      let authorId = '';
      try {
        const replacedBackupPath = await runInstallTransaction(checked, releaseShared, finalDir,
          async (stage, check) => {
            await unpackMarketSkill(zipBuf, stage, signal, check);
            check();
            onProgress({ phase: 'registering', name: p.name });
            authorId = await marketAuthor(ports, p, signal);
          }, (folderHash, previous) => {
            const published = previous?.origin === 'published' && previous.catalogScope === p.catalogScope;
            return {
              version, authorId: authorId || (published ? previous.authorId : ''), folderHash,
              installedAt: now, updatedAt: now, origin: published ? 'published' : 'installed',
              autoSynced: previous?.autoSynced ?? false,
              ...(p.catalogScope ? { catalogScope: p.catalogScope } : {}),
            };
          }, { ...p, cloudUserId: userId, onCommit: transaction.committed });
        onProgress({ phase: 'done', name: p.name, version, absolutePath: logicalFinalDir });
        return { success: true, name: p.name, version, absolutePath: logicalFinalDir,
          ...(replacedBackupPath ? { replacedBackupPath } : {}) };
      } catch (error) {
        guard.check();
        if (checkAbort()) return { success: false, errorCode: 'CANCELLED', message: '已取消' };
        if (error instanceof MarketSkillExtractError) {
          onProgress({ phase: 'failed', name: p.name, errorCode: 'EXTRACT_FAILED', message: error.message });
          return { success: false, errorCode: 'EXTRACT_FAILED', message: error.message };
        }
        throw error;
      }
    }
    try {
      await unpackMarketSkill(zipBuf, stagingDir, signal);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      const code: InstallErrorCode = message === 'CANCELLED' ? 'CANCELLED' : 'EXTRACT_FAILED';
      onProgress({ phase: 'failed', name: p.name, errorCode: code, message });
      return { success: false, errorCode: code, message };
    }

    if (checkAbort()) {
      await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      return { success: false, errorCode: 'CANCELLED', message: '已取消' };
    }

    if (remoteGuard && !(await remoteGuard.beforeCommit())) {
      await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      return { success: false, errorCode: 'CANCELLED', message: '已取消' };
    }
    const preSwitchPhysicalRealDir = !pathTextEquals(
      path.normalize(logicalFinalDir),
      path.normalize(finalDir),
    )
      ? await fs.promises.realpath(finalDir).catch(() => finalDir)
      : undefined;
    const rollbackState: FinalSwitchRollbackState = {
      backupDir: null,
      finalDirCreated: false,
    };
    const switchParentDir = path.dirname(finalDir);
    let hadBackup = false;
    let cancelledDuringSwitch = false;
    let restoreError: unknown = null;
    const assertSwitchDestinationFree = (dest: string) => async (): Promise<boolean> => {
      if (
        signal.aborted ||
        (remoteGuard !== undefined && !(remoteGuard.current() && await remoteGuard.beforeCommit())) ||
        !ports.canUseSkillHubCloud() ||
        ports.getCurrentDataOwnerId() !== installOwnerId
      ) {
        cancelledDuringSwitch = true;
        return false;
      }
      if (await pathEntryExists(dest)) {
        throw new Error(`目标路径已被占用：${dest}`);
      }
      return true;
    };
    const failRollbackResult = (restoreErr: unknown, cancelled: boolean): InstallResult => {
      const reason = restoreErr instanceof Error ? restoreErr.message : String(restoreErr);
      let message: string;
      if (rollbackState.backupDir) {
        const backupHint = !reason.includes(rollbackState.backupDir)
          ? `；旧版本备份保留在 ${rollbackState.backupDir}`
          : '';
        message = cancelled
          ? `安装已取消，但旧目录未能还原：${reason}${backupHint}`
          : `安装失败，且旧目录未能还原：${reason}${backupHint}`;
      } else {
        message = cancelled
          ? `安装已取消，但新目录清理失败：${reason}`
          : `安装失败，且新目录清理失败：${reason}`;
      }
      onProgress({ phase: 'failed', name: p.name, errorCode: 'WRITE_FAILED', message });
      return { success: false, errorCode: 'WRITE_FAILED', message };
    };
    const abortAndRollbackAfterSwitch = async (logLabel: string, cleanStaging = false): Promise<InstallResult> => {
      ac.abort();
      let rollbackErr: unknown = null;
      try {
        await rollbackFinalSwitch(finalDir, rollbackState);
      } catch (err) {
        rollbackErr = err;
        log.error(`[skillInstall] ${logLabel}:`, err);
      }
      if (cleanStaging) {
        await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      }
      if (rollbackErr) {
        return failRollbackResult(rollbackErr, true);
      }
      onProgress({ phase: 'failed', name: p.name, errorCode: 'CANCELLED', message: '已取消' });
      return { success: false, errorCode: 'CANCELLED', message: '已取消' };
    };
    try {
      if (await pathExists(finalDir)) {
        const replaceDir = path.join(switchParentDir, `.xdt-replacing-${p.name}-${rand()}`);
        await renameWithTransientRetry(finalDir, replaceDir, {
          anchorPaths: [switchParentDir],
          assertCurrent: assertSwitchDestinationFree(replaceDir),
        });
        rollbackState.backupDir = replaceDir;
        hadBackup = true;
        try {
          if (await pathEntryExists(finalDir)) {
            throw new Error(`目标路径已被占用：${finalDir}`);
          }
          await renameWithTransientRetry(stagingDir, finalDir, {
            anchorPaths: [switchParentDir],
            assertCurrent: assertSwitchDestinationFree(finalDir),
          });
          rollbackState.finalDirCreated = true;
        } catch (err) {
          try {
            await rollbackFinalSwitch(finalDir, rollbackState);
          } catch (rollbackErr) {
            restoreError = rollbackErr;
            log.error('[skillInstall] restore replaced dir failed:', rollbackErr);
          }
          throw err;
        }
      } else {
        await renameWithTransientRetry(stagingDir, finalDir, {
          anchorPaths: [switchParentDir],
          assertCurrent: assertSwitchDestinationFree(finalDir),
        });
        rollbackState.finalDirCreated = true;
      }
    } catch (err) {
      await fs.promises.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      if (restoreError) {
        return failRollbackResult(restoreError, cancelledDuringSwitch);
      }
      if (cancelledDuringSwitch && err instanceof TransientRetryAbortedError && !(err instanceof TransientRetrySourceChangedError)) {
        ac.abort();
        onProgress({ phase: 'failed', name: p.name, errorCode: 'CANCELLED', message: '已取消' });
        return { success: false, errorCode: 'CANCELLED', message: '已取消' };
      }
      const prefix = hadBackup ? '安装失败，已尝试恢复旧目录' : '安装失败';
      const message = `${prefix}：${err instanceof Error ? err.message : String(err)}`;
      onProgress({ phase: 'failed', name: p.name, errorCode: 'WRITE_FAILED', message });
      return { success: false, errorCode: 'WRITE_FAILED', message };
    }

    if (isAborted()) {
      return abortAndRollbackAfterSwitch('rollback after owner change failed', true);
    }

    onProgress({ phase: 'registering', name: p.name });
    if (isAborted()) {
      return abortAndRollbackAfterSwitch('rollback before registry commit failed');
    }

    let authorId = await marketAuthor(ports, p, signal);

    const folderHash = (await computeFolderHash(finalDir).catch(() => null)) ?? '';
    const nowSec = Math.floor(Date.now() / 1000);
    const versionStr = downloadVersion || info.fileHash.slice(0, 8);
    const registrySnapshots = await readRegistryInstallSnapshots(
      p.name,
      logicalFinalDir,
      finalDir,
      preSwitchPhysicalRealDir,
    );
    const logicalRegistrySnapshot = registrySnapshots.find(({ installPath }) =>
      pathTextEquals(path.normalize(installPath), path.normalize(logicalFinalDir)),
    );
    const physicalRegistrySnapshots = registrySnapshots.filter(
      ({ installPath }) =>
        !pathTextEquals(path.normalize(installPath), path.normalize(logicalFinalDir)),
    );
    const existingRegistryEntry =
      logicalRegistrySnapshot?.entry ?? physicalRegistrySnapshots[0]?.entry ?? null;
    const preservePublication =
      existingRegistryEntry?.origin === 'published' &&
      existingRegistryEntry.catalogScope === p.catalogScope;
    if (preservePublication && !authorId) authorId = existingRegistryEntry.authorId;
    const previousRegistrySnapshots = registrySnapshots;
    const mutatedRegistryPaths = uniqueNormalizedPaths([
      logicalFinalDir,
      ...physicalRegistrySnapshots.map(({ installPath }) => installPath),
    ]);
    const nextAutoSynced =
      p.autoSync === true ? true : existingRegistryEntry ? existingRegistryEntry.autoSynced : false;

    if (isAborted()) {
      return abortAndRollbackAfterSwitch('rollback before registry metadata commit failed');
    }

    let logicalRegistryWritten = false;
    try {
      await registryService.addInstall(p.name, logicalFinalDir, {
        version: versionStr,
        authorId,
        folderHash,
        installedAt: nowSec,
        updatedAt: nowSec,
        origin: preservePublication ? 'published' : 'installed',
        autoSynced: nextAutoSynced,
        ...(p.catalogScope ? { catalogScope: p.catalogScope } : {}),
      });
      logicalRegistryWritten = true;
      for (const { installPath } of physicalRegistrySnapshots) {
        await registryService.removeInstall(p.name, installPath);
      }
      if (!rollbackState.backupDir && !isCindySkillEnabled(finalDir)) {
        await setCindySkillEnabled(finalDir, true, () => !checkAbort());
      }
    } catch (err) {
      log.error('[skillInstall] registry sync failed:', err);
      const registryMessage = err instanceof Error ? err.message : String(err);
      let message = `注册失败，已回滚安装文件：${registryMessage}`;
      let fileRollbackFailed = false;
      try {
        await rollbackFinalSwitch(finalDir, rollbackState);
      } catch (restoreErr) {
        fileRollbackFailed = true;
        message = `注册失败，且安装文件回滚失败：${registryMessage}；回滚错误：${restoreErr instanceof Error ? restoreErr.message : String(restoreErr)}`;
        log.error('[skillInstall] rollback after registry.addInstall failed:', restoreErr);
      }
      if (logicalRegistryWritten) {
        try {
          await restoreRegistryAfterFinalSwitchRollback(
            p.name,
            finalDir,
            mutatedRegistryPaths,
            previousRegistrySnapshots,
          );
        } catch (restoreErr) {
          message = fileRollbackFailed
            ? `注册失败，且安装文件 / registry 回滚失败：${registryMessage}；registry 错误：${restoreErr instanceof Error ? restoreErr.message : String(restoreErr)}`
            : `注册失败，已回滚安装文件，但 registry 回滚失败：${registryMessage}；registry 错误：${restoreErr instanceof Error ? restoreErr.message : String(restoreErr)}`;
          log.error(
            '[skillInstall] registry rollback after registry migration failed:',
            restoreErr,
          );
        }
      }
      onProgress({ phase: 'failed', name: p.name, errorCode: 'WRITE_FAILED', message });
      return { success: false, errorCode: 'WRITE_FAILED', message };
    }

    let replacedBackupPath: string | undefined;
    if (rollbackState.backupDir) {
      if (p.skipBackup) {
        await fs.promises
          .rm(rollbackState.backupDir, { recursive: true, force: true })
          .catch((cleanupErr) => {
            log.warn('[skillInstall] cleanup replaced dir failed:', cleanupErr);
          });
      } else {
        try {
          replacedBackupPath = await movePersistentBackup(rollbackState.backupDir, p.name, ports.userDataDir());
        } catch (backupErr) {
          log.warn('[skillInstall] move persistent backup failed:', backupErr);
          const backupMessage = backupErr instanceof Error ? backupErr.message : String(backupErr);
          let message = `备份旧目录失败，已回滚安装文件：${backupMessage}`;
          let fileRollbackFailed = false;
          try {
            await rollbackFinalSwitch(finalDir, rollbackState);
          } catch (restoreErr) {
            fileRollbackFailed = true;
            message = `备份旧目录失败，且安装文件回滚失败：${backupMessage}；回滚错误：${restoreErr instanceof Error ? restoreErr.message : String(restoreErr)}`;
            log.error('[skillInstall] rollback after backup move failed:', restoreErr);
          }
          try {
            await restoreRegistryAfterFinalSwitchRollback(
              p.name,
              finalDir,
              mutatedRegistryPaths,
              previousRegistrySnapshots,
            );
          } catch (restoreErr) {
            message = fileRollbackFailed
              ? `备份旧目录失败，且安装文件 / registry 回滚失败：${backupMessage}；registry 错误：${restoreErr instanceof Error ? restoreErr.message : String(restoreErr)}`
              : `备份旧目录失败，已回滚安装文件，但 registry 回滚失败：${backupMessage}；registry 错误：${restoreErr instanceof Error ? restoreErr.message : String(restoreErr)}`;
            log.error('[skillInstall] registry rollback after backup move failed:', restoreErr);
          }
          onProgress({ phase: 'failed', name: p.name, errorCode: 'WRITE_FAILED', message });
          return { success: false, errorCode: 'WRITE_FAILED', message };
        }
      }
      rollbackState.backupDir = null;
    }

    if (p.autoSync !== true) {
      await ports.clearIgnoredAutoSyncSkill(p.name, userId).catch((err) => {
        log.warn('[skillInstall] clear auto-sync ignore failed:', err);
      });
    }

    if (!p.installPath && await shouldProjectToClaudeSkills()) {
      const claudeLink = path.join(os.homedir(), '.claude', 'skills', p.name);
      try {
        await ensureSymlinkToShared(claudeLink, finalDir);
      } catch (err) {
        log.warn('[skillInstall] claude symlink failed (non-fatal):', claudeLink, err);
      }
    }
    const projectWorkingDir = await releaseShared.run(() =>
      reconcileProjectSkillLinksForPaths(logicalFinalDir, finalDir),
    );
    try {
      const ownerId = ports.getCurrentDataOwnerId();
      const linkResult = await withSharedGlobalSkillProjectionMutation(ownerId, () =>
        releaseShared!.run(() =>
          prepareSharedGlobalSkillLinks({
            assertOwnerStable: () => assertGhostSkillProjectionBoundaryStableForOwner(ownerId),
          }),
        ),
      );
      for (const warning of linkResult.warnings) {
        log.warn('[skillInstall] shared global skill link warning:', warning);
      }
    } catch (err) {
      log.warn('[skillInstall] prepare shared global skill links failed:', err);
    }

    onProgress({ phase: 'done', name: p.name, version: versionStr, absolutePath: logicalFinalDir });
    return {
      success: true,
      name: p.name,
      version: versionStr,
      absolutePath: logicalFinalDir,
      ...(replacedBackupPath ? { replacedBackupPath } : {}),
      ...(projectWorkingDir ? { projectWorkingDir } : {}),
    };
  } finally {
    await releaseShared?.();
    inflight.delete(p.name);
    releaseLock();
  }
}

export async function uninstall(
  ports: SkillUninstallPorts,
  absolutePath: string,
  target?: LocalSkillTarget,
  canMutate: () => boolean = () => true,
  beforeCommit?: () => boolean | Promise<boolean>,
  nativeTrash?: NativeSkillTrashReceipt,
): Promise<UninstallResult> {
  if (nativeTrash ? !target || target.linkOnly : !ports.trashItem) {
    return { success: false, errorCode: 'INTERNAL', message: 'Native trash is unavailable' };
  }
  let resolved: string;
  try {
    resolved = fs.realpathSync.native(absolutePath);
  } catch {
    resolved = path.resolve(absolutePath);
  }
  const normResolved = resolved.replace(/\\/g, '/');
  if (
    !target &&
    !/\/(\.(claude|agents|codex)\/skills|codex-home\/skills)\/[^/.][^/]*$/.test(normResolved)
  ) {
    return { success: false, errorCode: 'INTERNAL', message: 'absolutePath 不在合法 skill 目录下' };
  }

  const skillName = path.basename(resolved);

  const releaseLocks: Array<() => void> = [];
  const lockNames = skillMutationNames([
    skillName,
    path.basename(absolutePath),
    path.basename(target?.operationPath ?? absolutePath),
    ...(target?.aliases ?? []).map((alias) => path.basename(alias)),
    ...(target?.pendingAliases ?? []).map((alias) => path.basename(alias)),
  ]);
  for (const lockName of lockNames) {
    const release = tryAcquireSkillInstallLock(lockName, 'market-uninstall');
    if (!release) {
      for (const unlock of releaseLocks) unlock();
      return { success: false, errorCode: 'INTERNAL', message: skillLockBusyMessage(lockName) };
    }
    releaseLocks.push(release);
  }
  let releaseShared: SkillMutationRelease | null = null;
  try {
    const check = () => { if (!canMutate()) throw new Error('Skill mutation context changed'); };
    releaseShared = await acquireSharedSkillMutationLease(lockNames, undefined, { beforeAttempt: check });
    if (!releaseShared)
      return { success: false, errorCode: 'INTERNAL', message: skillLockBusyMessage(skillName) };
    const registryMatch = target?.linkOnly
      ? ((await registryService.listAllInstalls()).find(
          (record) =>
            [skillName, path.basename(target.operationPath)].some(
              (name) => skillInstallLockKey(name) === skillInstallLockKey(record.skillName),
            ) &&
            target.aliases.some((alias) =>
              pathTextEquals(path.resolve(alias), path.resolve(record.installPath)),
            ),
        ) ?? null)
      : await findRegistryInstallForPath(skillName, absolutePath, resolved, Boolean(nativeTrash));
    if (!registryMatch && !target) {
      return {
        success: false,
        errorCode: 'INTERNAL',
        message: 'No installation record or current local Skill grant',
      };
    }
    if (target && (target.sourcePath !== resolved || !isLocalSkillTargetCurrent(target))) {
      return {
        success: false,
        errorCode: 'INTERNAL',
        message: 'Skill source changed; refresh and retry',
      };
    }

    if (beforeCommit && !(await beforeCommit())) {
      return { success: false, errorCode: 'INTERNAL', message: 'Skill source changed; refresh and retry' };
    }
    const cloudUserId = ports.getCurrentUserId();
    return await uninstallLocked(
      ports,
      absolutePath,
      resolved,
      registryMatch?.skillName ?? skillName,
      cloudUserId,
      registryMatch,
      releaseShared,
      lockNames,
      target,
      canMutate,
      nativeTrash,
    );
  } finally {
    await releaseShared?.();
    for (const unlock of releaseLocks) unlock();
  }
}

interface RegistryInstallMatch {
  skillName: string;
  installPath: string;
  entry: StoredInstall;
}

async function findRegistryInstallForPath(
  skillName: string,
  absolutePath: string,
  resolved: string,
  readOnly = false,
): Promise<RegistryInstallMatch | null> {
  const candidatePaths = uniqueNormalizedPaths([
    resolved,
    absolutePath,
    ...[resolved, absolutePath].flatMap((candidate) => {
      try {
        return [fs.realpathSync(candidate)];
      } catch {
        return [];
      }
    }),
  ]);
  if (!readOnly) for (const installPath of candidatePaths) {
    const entry = await registryService.getInstall(skillName, installPath).catch(() => null);
    if (entry) return { skillName, installPath, entry };
  }

  const manifest = await registryService.readManifest(skillName, { readOnly }).catch(() => null);
  for (const [installPath, entry] of Object.entries(manifest?.installs ?? {})) {
    let realInstallPath: string;
    try {
      realInstallPath = fs.realpathSync(installPath);
    } catch {
      if (
        candidatePaths.some((candidate) => pathTextEquals(path.normalize(installPath), candidate))
      ) {
        return { skillName, installPath, entry };
      }
      continue;
    }
    if (candidatePaths.some((candidate) => resolvedPathEquals(realInstallPath, candidate))) {
      return { skillName, installPath, entry };
    }
  }
  const installs = await registryService.listAllInstalls({ readOnly });
  for (const record of installs) {
    if (skillInstallLockKey(record.skillName) !== skillInstallLockKey(skillName)) continue;
    try {
      if (fs.realpathSync.native(record.installPath) === resolved) return record;
    } catch {
    }
  }
  return null;
}

async function uninstallLocked(
  ports: SkillUninstallPorts,
  absolutePath: string,
  resolved: string,
  skillName: string,
  cloudUserId: string | null,
  registryMatch: RegistryInstallMatch | null,
  lease: SkillMutationRelease,
  lockNames: string[],
  target?: LocalSkillTarget,
  canMutate: () => boolean = () => true,
  nativeTrash?: NativeSkillTrashReceipt,
): Promise<UninstallResult> {
  const ownerId = ports.getCurrentDataOwnerId();
  if (!ownerId || !canMutate())
    return { success: false, errorCode: 'CANCELLED', message: 'Skill mutation context changed' };
  const allowed = () => ownerId === ports.getCurrentDataOwnerId() && canMutate();
  const recordIgnore = !!(
    registryMatch &&
    (await shouldRecordAutoSyncIgnore(ports, skillName, registryMatch.entry, cloudUserId ?? undefined))
  );
  const wasIgnored =
    recordIgnore && (await ports.listIgnoredAutoSyncSkills(cloudUserId ?? undefined, Boolean(nativeTrash))).has(skillName);
  const knownEntries = [
    ...(target?.aliases ?? []),
    ...(target?.pendingAliases ?? []),
    absolutePath,
    resolved,
    ...(registryMatch ? [registryMatch.installPath] : []),
  ];
  const compatibilityEntries = knownEntries.flatMap((entry) => {
    if (!/\/\.(?:agents|claude|codex)\/skills\/[^/]+$/.test(entry.replace(/\\/g, '/'))) return [];
    const base = path.dirname(path.dirname(path.dirname(entry)));
    return ['.agents', '.claude', '.codex'].map((root) =>
      path.join(base, root, 'skills', path.basename(entry)),
    );
  });
  const candidates = target?.linkOnly
    ? [...new Set([...target.aliases, ...(target.pendingAliases ?? []), target.operationPath])]
    : [
        ...new Set([
          ...knownEntries,
          ...compatibilityEntries,
          path.join(os.homedir(), '.claude', 'skills', skillName),
          path.join(os.homedir(), '.codex', 'skills', skillName),
          path.join(os.homedir(), '.agents', 'skills', skillName),
        ]),
      ];
  const operationPath = target?.operationPath ?? resolved;
  let cleanup: UninstallCleanup;
  try {
    const sourceIdentity = fileIdentity(resolved, true);
    const operationIdentity = fileIdentity(operationPath);
    if (
      !allowed() ||
      !sourceIdentity ||
      !operationIdentity ||
      (target && !isLocalSkillTargetCurrent(target)) ||
      candidates.some(
        (candidate) => !lockNames.includes(skillInstallLockKey(path.basename(candidate))),
      )
    ) {
      throw new Error('Skill source changed; refresh and retry');
    }
    const links = candidates.flatMap((candidate) => {
      try {
        return fs.lstatSync(candidate, { bigint: true }).isSymbolicLink() &&
          fs.realpathSync.native(candidate) === resolved
          ? [
              {
                path: candidate,
                value: fs.readlinkSync(candidate),
                identity: fileIdentity(candidate)!,
              },
            ]
          : [];
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
      }
    });
    cleanup = {
      version: 2,
      token: crypto.randomUUID(),
      ownerId,
      phase: nativeTrash ? 'pending-trash' : 'prepared',
      ...(nativeTrash ? { nativeTrash } : {}),
      lockNames,
      skillName,
      resolved,
      sourceIdentity,
      operationPath,
      operationIdentity,
      registryMatch,
      links,
      linkOnly: target?.linkOnly ?? false,
      activation: target?.linkOnly ? null : snapshotSkillActivation(resolved),
      undoIgnore: recordIgnore && !wasIgnored,
      deferIgnore: true,
      cloudUserId,
    };
    if (!allowed()) throw new Error('Skill mutation context changed');
    lease.retainUntilComplete(cleanup.token, () => writeUninstallCleanup(cleanup));
  } catch (error) {
    return {
      success: false,
      errorCode: 'WRITE_FAILED',
      message: error instanceof Error ? error.message : String(error),
    };
  }

  if (nativeTrash) return { success: true, cleanupToken: cleanup.token };

  let trashError: unknown;
  let trashAttempted = false;
  try {
    if (
      !allowed() ||
      (target && !isLocalSkillTargetCurrent(target)) ||
      compareFileIdentity(operationPath, cleanup.operationIdentity) !== 'same' ||
      compareFileIdentity(resolved, cleanup.sourceIdentity, true) !== 'same'
    )
      throw new Error('Skill source changed; refresh and retry');
    trashAttempted = true;
    await trackManualTeammateWrite(
      { paths: [operationPath, resolved] },
      () => ports.trashItem!(operationPath),
    );
    cleanup.phase = 'removed';
    writeUninstallCleanup(cleanup);
  } catch (error) {
    trashError = error;
  }

  if (!trashAttempted) {
    cleanup.cancelledBeforeTrash = true;
  }

  const complete = await finishUninstallCleanup(ports, cleanup, lease, allowed);
  if (
    !trashAttempted ||
    (trashError && cleanup.phase === 'completed' &&
      compareFileIdentity(operationPath, cleanup.operationIdentity) === 'same')
  ) {
    return {
      success: false,
      errorCode: 'WRITE_FAILED',
      message: trashError instanceof Error ? trashError.message : String(trashError),
      ...(!complete ? { cleanupToken: cleanup.token } : {}),
    };
  }
  const projectWorkingDir = projectWorkingDirForSkillPaths(operationPath, resolved, absolutePath);
  return {
    success: true,
    ...(!complete ? { cleanupToken: cleanup.token } : {}),
    ...(projectWorkingDir ? { projectWorkingDir } : {}),
  };
}

export function listPendingUninstallCleanups(ports: Pick<SkillUninstallPorts, 'getCurrentDataOwnerId'>): Array<{ token: string; name: string }> {
  const ownerId = ports.getCurrentDataOwnerId();
  return listUninstallCleanups()
    .filter((record) => record.ownerId === ownerId)
    .map((record) => ({ token: record.token, name: record.skillName }));
}

function compareUninstallEntryIdentity(
  file: string,
  identity: string,
  savedLink?: UninstallCleanup['links'][number],
) {
  const state = compareFileIdentity(file, identity);
  if (
    (state === 'same' || state === 'unknown') &&
    savedLink &&
    fs.readlinkSync(file) !== savedLink.value
  ) return 'different';
  return state;
}

async function finishUninstallCleanup(
  ports: SkillUninstallPorts,
  cleanup: UninstallCleanup,
  lease: SkillMutationRelease,
  canMutate: () => boolean,
  guarded = Boolean(cleanup.nativeTrash),
): Promise<boolean> {
  if (!canMutate()) return false;
  try {
    if (cleanup.phase !== 'completed') {
      lease.retainUntilComplete(cleanup.token);
      const operationLink = cleanup.links.find((link) => link.path === cleanup.operationPath);
      const compareOperation = () => compareUninstallEntryIdentity(
        cleanup.operationPath, cleanup.operationIdentity, operationLink,
      );
      const operationState = cleanup.cancelledBeforeTrash
        ? null
        : compareOperation();
      if (!cleanup.cancelledBeforeTrash && (
        operationState === 'unknown' ||
        compareFileIdentity(cleanup.resolved, cleanup.sourceIdentity, true) === 'unknown' ||
        cleanup.links.some((link) =>
          compareUninstallEntryIdentity(link.path, link.identity, link) === 'unknown')
      ))
        return false;
      if (cleanup.nativeTrash && operationState === 'different') return false;
      if (
        cleanup.cancelledBeforeTrash ||
        ((cleanup.phase === 'prepared' || cleanup.phase === 'pending-trash') &&
          (operationState === 'same' || (cleanup.deferIgnore && operationState === 'different')))
      ) {
        if (cleanup.undoIgnore && !cleanup.deferIgnore)
          await ports.clearIgnoredAutoSyncSkill(cleanup.skillName, cleanup.cloudUserId ?? undefined, guarded ? canMutate : undefined);
      } else {
        if (cleanup.deferIgnore && cleanup.undoIgnore && (
          cleanup.phase === 'removed' ||
          operationState === 'missing'
        )) {
          cleanup.phase = 'removed';
          writeUninstallCleanup(cleanup);
          await ports.ignoreAutoSyncSkill(cleanup.skillName, cleanup.cloudUserId ?? undefined, guarded ? canMutate : undefined);
          if (!canMutate()) return false;
        }
        for (const link of cleanup.links) {
          if (!canMutate()) return false;
          const linkIdentity = compareUninstallEntryIdentity(link.path, link.identity, link);
          if (linkIdentity === 'unknown') return false;
          if (linkIdentity !== 'same') continue;
          const currentTarget = compareFileIdentity(link.path, cleanup.sourceIdentity, true);
          if (currentTarget === 'unknown') return false;
          const currentOperation = cleanup.linkOnly && currentTarget === 'same'
            ? compareOperation()
            : null;
          if (currentOperation === 'unknown') return false;
          if (
            (cleanup.linkOnly &&
              currentTarget === 'same' &&
              currentOperation !== 'same') ||
            (currentTarget === 'missing' && fileIdentity(cleanup.resolved, true) === null)
          )
            fs.unlinkSync(link.path);
        }
        const { registryMatch } = cleanup;
        if (registryMatch && fileIdentity(registryMatch.installPath) === null) {
          await registryService.removeInstall(registryMatch.skillName, registryMatch.installPath, {
            expected: registryMatch.entry,
            canMutate,
            guarded,
            shouldRemove: () => fileIdentity(registryMatch.installPath) === null,
          });
        }
        if (cleanup.activation && fileIdentity(cleanup.resolved, true) === null) {
          await clearSkillActivationSnapshot(
            cleanup.activation,
            () => canMutate() && fileIdentity(cleanup.resolved, true) === null,
          );
        }
      }
      if (!canMutate()) return false;
      writeUninstallCleanup({ ...cleanup, phase: 'completed' });
      cleanup.phase = 'completed';
    }
    if (!canMutate()) return false;
    lease.complete(cleanup.token);
    deleteUninstallCleanup(cleanup.token);
    return true;
  } catch (error) {
    log.warn('[skillInstall] uninstall cleanup remains pending:', error);
    return false;
  }
}

export async function retryUninstallCleanup(
  ports: SkillUninstallPorts,
  token: string,
  canMutate: () => boolean,
  native = false,
  guarded = native,
  abandonLegacyLink = false,
): Promise<boolean> {
  const cleanup = readUninstallCleanup(token, false);
  if (!cleanup) return true;
  if (Boolean(cleanup.nativeTrash) !== native) return false;
  const allowed = () => cleanup.ownerId === ports.getCurrentDataOwnerId() && canMutate();
  if (!allowed()) return false;
  const releases: Array<() => void> = [];
  let lease: SkillMutationRelease | null = null;
  try {
    for (const name of cleanup.lockNames) {
      const release = tryAcquireSkillInstallLock(name, 'market-uninstall');
      if (!release) return false;
      releases.push(release);
    }
    lease = await acquireSharedSkillMutationLease(cleanup.lockNames, token, { beforeAttempt: () => {
      if (!allowed()) throw new Error('Skill mutation context changed');
    } });
    if (!lease) return false;
    const current = readUninstallCleanup(token, false);
    if (!current) return true;
    if (current.ownerId !== cleanup.ownerId || Boolean(current.nativeTrash) !== native) return false;
    if (abandonLegacyLink && !current.nativeTrash && current.linkOnly && current.phase === 'prepared') {
      if (!allowed()) return false;
      return await finishUninstallCleanup(ports, { ...current, version: 2, cancelledBeforeTrash: true }, lease, allowed, guarded);
    }
    return await finishUninstallCleanup(ports, current, lease, allowed, guarded);
  } finally {
    await lease?.();
    for (const release of releases) release();
  }
}

async function shouldRecordAutoSyncIgnore(
  ports: SkillUninstallPorts,
  skillName: string,
  registryEntry: StoredInstall,
  userId?: string,
): Promise<boolean> {
  if (registryEntry.autoSynced === true) return true;
  if (registryEntry.origin !== 'installed' || registryEntry.autoSynced !== undefined) return false;
  return ports.isKnownAutoSyncCandidateSkill(skillName, userId).catch(() => false);
}
