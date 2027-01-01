import { constants, type BigIntStats } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { GitExecError, gitExec } from './gitExec';
import { ensureManagedWorktreeExcluded } from './managedWorktreeExclude';
import {
  buildMultiboxGitEnv,
  buildMultiboxRestoreArgs,
  isCarriedMultiboxConfig,
  logMultiboxAddResult,
  parseMultiboxAddResult,
  shouldUseMultibox,
} from './multibox';
import { withMultiboxHeavyOpQueue } from './worktreeConcurrency';
import { readRecycleRecord, writeRecycleRecord, worktreeGeneration } from './recycleJournal';
import type { WorktreeMeta } from './types';
import { hasRecordedRecovery } from './recycleRecordCore';
import { sameRestoredWorktreeFiles } from './recoveryArchiveIO';
import type * as archive from './recoveryArchive';
import { physicalWorktreeKey, withWorktreeResourceLock } from './resourceLock';
import { hasLiveSessionReference, loadLiveSessionPathKeys } from './liveSessionRefs';
import {
  assertManagedResourceLocation, assertManagedResourcePath, assertWorktreeGitIdentity,
  formatDirectoryIdentity, formatLegacyDirectoryIdentity, gitMetadataUsable, isSameDirectoryIdentity,
  isUnprovableLegacyDirectoryIdentity,
} from './resourceSafety';
import * as store from './worktreeStore';
import type { withLegacyWorktreeRuntimeGuard } from './legacyRuntimeGuard';
import { execFileWithDiagnostics } from '../utils/execFileDiagnostics';
import {
  checkoutMissingSnapshotFiles, liveConflictStateMatches,
  presentFilesMatchSnapshotTree, readWorktreeHeadRef, releaseSnapshotRef,
  restoreWorktreeConflictState, worktreeContentMatches,
} from './contentSnapshot';
import {
  assertNoUncapturedWorktreeGitState, createSparseRestoreFilter, LOSSLESS_POSIX_CHECKOUT_UMASK, LOSSLESS_POSIX_DIRECTORY_MODE,
  presentLfsRecoveryFilesMatch, verifyLosslessWorktreeCoverage,
} from './hibernateWorktreeCore';
import { lfsRecoveryEnv, releaseLfsRecovery, restoreLfsFiles } from './restoreRecoveryLfsCore';
import { restoreWorktreeHeadHistory } from './conflictSnapshot';
import {
  configureWorktreeSparseProfile, createConeSparsePathMatcher, readSparseCheckoutIgnoreCase, requireWorktreeSparseProfile,
  shouldSkipLfsSmudgeForSparseProfile, WORKTREE_SPARSE_PROFILE_GIT_CONFIG_KEY,
} from './sparseProfiles';

function restoreCheckoutPathIsSafe(value: string): boolean {
  if (!path.isAbsolute(value)) return false;
  const root = path.resolve(os.tmpdir());
  const relative = path.relative(root, value);
  const parts = relative.split(path.sep);
  return parts.length === 2
    && parts[0].startsWith('cindy-worktree-restore-')
    && /^[0-9a-f-]{36}$/i.test(parts[0].slice('cindy-worktree-restore-'.length))
    && parts[1] === 'checkout';
}

async function indexIsRestorable(
  worktreePath: string,
  indexTree: string,
  conflictTree?: string,
  { allowPartialRestore = false }: { allowPartialRestore?: boolean } = {},
): Promise<boolean> {
  const { stdout } = await gitExec(['rev-parse', '--path-format=absolute', '--git-path', 'index'], worktreePath);
  try { await fs.lstat(stdout.trim()); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw error;
  }
  if (conflictTree) {
    return liveConflictStateMatches(worktreePath, indexTree, conflictTree, conflictTree.length, {
      allowPartialRestore,
    });
  }
  try {
    await gitExec(['diff', '--cached', '--quiet', indexTree, '--'], worktreePath, { extraEnv: { GIT_OPTIONAL_LOCKS: '0' } });
    return true;
  } catch { return false; }
}

type RecycleRecord = NonNullable<Awaited<ReturnType<typeof readRecycleRecord>>>;

function recordedHeadHistory(record: RecycleRecord): string | undefined {
  return record.losslessVerify?.preserveBranch ? record.snapshot?.conflictTree : undefined;
}

function restoreGitConfig(record: RecycleRecord): string[] {
  return recordedHeadHistory(record) ? ['-c', 'core.logAllRefUpdates=false'] : [];
}

async function clearInheritedSparseMetadata(
  checkoutPath: string,
  baseRepo: string,
  legacyGuardHeld: () => boolean,
): Promise<boolean> {
  if (!legacyGuardHeld()) return false;
  const link = await fs.lstat(path.join(checkoutPath, '.git'));
  if (!link.isFile() || link.isSymbolicLink()) return false;
  const [{ stdout: checkoutGit }, { stdout: baseCommon }] = await Promise.all([
    gitExec(['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'], checkoutPath),
    gitExec(['rev-parse', '--path-format=absolute', '--git-common-dir'], baseRepo),
  ]);
  const [gitDir, commonDir] = checkoutGit.trim().split(/\r?\n/);
  const baseCommonDir = baseCommon.trim();
  if (!gitDir || !commonDir || !baseCommonDir) return false;
  const resolvedBaseCommon = await physicalWorktreeKey(baseCommonDir);
  if (await physicalWorktreeKey(commonDir) !== resolvedBaseCommon) return false;
  const gitDirStat = await fs.lstat(gitDir);
  if (!gitDirStat.isDirectory() || gitDirStat.isSymbolicLink()) return false;
  if (path.dirname(await physicalWorktreeKey(gitDir)) !== path.join(resolvedBaseCommon, 'worktrees')) return false;
  if (!legacyGuardHeld()) return false;
  await fs.rm(path.join(gitDir, 'config.worktree'), { force: true });
  const infoDir = path.join(gitDir, 'info');
  const infoStat = await fs.lstat(infoDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (infoStat) {
    if (!infoStat.isDirectory() || infoStat.isSymbolicLink()) return false;
    if (!legacyGuardHeld()) return false;
    await fs.rm(path.join(infoDir, 'sparse-checkout'), { force: true });
  }
  return true;
}

function restoreCheckoutUmask(record: RecycleRecord): number | undefined {
  return process.platform !== 'win32' && record.standardPosixCheckoutPermissions
    ? LOSSLESS_POSIX_CHECKOUT_UMASK
    : undefined;
}

async function createRestoreRoot(worktreePath: string, posixUmask?: number): Promise<void> {
  if (posixUmask === undefined) {
    await fs.mkdir(worktreePath);
    return;
  }
  await execFileWithDiagnostics({
    source: 'worktree.restore.mkdir',
    file: '/bin/sh',
    args: ['-c', 'umask "$1" && exec /bin/mkdir "$2"', 'cindy-mkdir', posixUmask.toString(8), worktreePath],
    options: { timeout: 10_000 },
  });
}

async function finishRestore(record: RecycleRecord, guardHeld: () => boolean): Promise<boolean> {
  if (!guardHeld()) return false;
  record.phase = 'restored';
  delete record.multiboxRestore;
  await writeRecycleRecord(record);
  if (!guardHeld()) return false;
  if (record.snapshot && await releaseSnapshotRef(record.meta.baseRepo, record.snapshot) && record.losslessVerify?.lfsTree) {
    await releaseLfsRecovery(record.snapshot).catch(() => undefined);
  }
  return true;
}

function restorableRecord(record: RecycleRecord | null): record is RecycleRecord {
  return hasRecordedRecovery(record) && record.phase !== 'restored' && record.phase !== 'pending';
}

async function recordedFilesMatch(record: RecycleRecord, worktreePath: string): Promise<boolean> {
  if (record.losslessVerify?.lfsTree) {
    return presentLfsRecoveryFilesMatch(
      worktreePath, record.meta.baseRepo, record.losslessVerify.lfsTree, fs, restoreCheckoutUmask(record) !== undefined,
      await lfsRecoveryEnv(record.meta.baseRepo, record.snapshot!, record.losslessVerify.lfsTree),
    );
  }
  return presentFilesMatchSnapshotTree(worktreePath, record.snapshot!.tree,
    record.multiboxRestore
      ? (relative) => isCarriedMultiboxConfig(record.meta.baseRepo, worktreePath, relative)
      : undefined);
}

function matchesLegacyRestoreIdentity(recorded: string, stat: BigIntStats): boolean {
  return isUnprovableLegacyDirectoryIdentity(recorded) && recorded === formatLegacyDirectoryIdentity(stat);
}

async function restoreMultiboxSnapshot(record: RecycleRecord, worktreePath: string, guardHeld: () => boolean): Promise<boolean> {
  const snapshot = record.snapshot!;
  if (!(await gitMetadataUsable(worktreePath))) {
    if ((await fs.readdir(worktreePath)).length !== 0 || !guardHeld()) return false;
    await gitExec(['worktree', 'prune'], record.meta.baseRepo);
    const added = await withMultiboxHeavyOpQueue(
      () => guardHeld()
        ? gitExec([...restoreGitConfig(record), ...buildMultiboxRestoreArgs(worktreePath, snapshot.commit, { detach: true })], record.meta.baseRepo, {
          extraEnv: buildMultiboxGitEnv(), posixUmask: restoreCheckoutUmask(record),
        })
        : Promise.resolve(null),
      { baseRepo: record.meta.baseRepo },
    );
    if (!added) return false;
    const { stdout } = added;
    const parsed = parseMultiboxAddResult(stdout);
    logMultiboxAddResult(worktreePath, stdout, parsed);
    const multiboxWarnings = parsed
      ? (parsed.warnings.length ? parsed.warnings : undefined)
      : record.meta.multiboxWarnings;
    if (parsed && Object.keys(parsed.environment).length > 0) {
      record.meta = {
        ...record.meta,
        multibox: true,
        multiboxEnv: parsed.environment,
        multiboxWarnings,
      };
    } else {
      record.meta = {
        ...record.meta,
        multibox: true,
        multiboxWarnings,
      };
    }
    if (!guardHeld()) return false;
    await writeRecycleRecord(record);
  }
  const identity = await fs.lstat(worktreePath, { bigint: true });
  const currentIdentity = formatDirectoryIdentity(identity);
  if (!identity.isDirectory() || identity.isSymbolicLink()
    || !record.directoryIdentity
    || (!matchesLegacyRestoreIdentity(record.directoryIdentity, identity)
      && !(await isSameDirectoryIdentity(record.directoryIdentity, currentIdentity, record.meta.baseRepo)))) {
    return false;
  }
  await assertWorktreeGitIdentity(record.meta);
  if (!(await recordedFilesMatch(record, worktreePath))) return false;
  let headRef = await readWorktreeHeadRef(worktreePath);
  const { stdout: headOutput } = await gitExec(['rev-parse', 'HEAD'], worktreePath);
  const head = headOutput.trim();
  if (headRef !== null && headRef !== snapshot.headRef) return false;
  if (head !== snapshot.commit && head !== snapshot.head) return false;
  const indexReadyForTarget = await indexIsRestorable(
    worktreePath, snapshot.indexTree, recordedHeadHistory(record) ? undefined : snapshot.conflictTree, { allowPartialRestore: true },
  );
  if (!indexReadyForTarget && !(await indexIsRestorable(worktreePath, snapshot.tree))) return false;
  if (!guardHeld()) return false;
  if (head === snapshot.commit && snapshot.commit !== snapshot.head) {
    if (headRef !== null || await readWorktreeHeadRef(worktreePath) !== null) return false;
    if (!guardHeld()) return false;
    await gitExec([...restoreGitConfig(record), 'update-ref', '--no-deref', 'HEAD', snapshot.head, snapshot.commit], worktreePath);
  }
  if (!indexReadyForTarget) {
    if (!guardHeld()) return false;
    await gitExec(['read-tree', snapshot.indexTree], worktreePath);
  }
  if (snapshot.headRef && headRef === null) {
    const { stdout: branchHead } = await gitExec(['rev-parse', '--verify', `${snapshot.headRef}^{commit}`], record.meta.baseRepo);
    if (branchHead.trim() !== snapshot.head || !guardHeld()) return false;
    await gitExec([...restoreGitConfig(record), 'switch', '--no-guess', snapshot.headRef.slice('refs/heads/'.length)], worktreePath, {
      posixUmask: restoreCheckoutUmask(record),
    });
    headRef = await readWorktreeHeadRef(worktreePath);
  }
  if (snapshot.headRef !== undefined && headRef !== snapshot.headRef) return false;
  record.directoryIdentity = currentIdentity;
  return true;
}

export type RecordedWorktreeRestoreResult = boolean | null | 'references-unverified' | 'in-use';

async function checkRestoreReferences(meta: WorktreeMeta, sessionId: string): Promise<true | 'references-unverified' | 'in-use'> {
  const paths = await loadLiveSessionPathKeys({
    excludeSessionId: sessionId,
    excludeOwnRuntimeLeases: true,
    excludeNonOwningCurrentDbWorkingDirRefs: true,
  });
  if (!hasLiveSessionReference(meta, paths)) return true;
  return paths === null ? 'references-unverified' : 'in-use';
}

async function isCleanRecordedSnapshot(record: RecycleRecord): Promise<boolean> {
  if (!record.snapshot || record.snapshot.untracked !== true || record.archive || record.losslessVerify?.lfsTree || record.snapshot.conflictTree) {
    return false;
  }
  try {
    const { stdout } = await gitExec(['rev-parse', '--verify', `${record.snapshot.head}^{tree}`], record.meta.baseRepo);
    const headTree = stdout.trim();
    return headTree.length > 0 && record.snapshot.tree === headTree && record.snapshot.indexTree === headTree;
  } catch {
    return false;
  }
}

async function isRecordedHeadReachableWithoutRecoveryRef(
  baseRepo: string,
  worktreePath: string,
  recordedHead: string,
): Promise<boolean> {
  try {
    await gitExec(['merge-base', '--is-ancestor', recordedHead, 'HEAD'], worktreePath);
    return true;
  } catch (error) {
    if (!(error instanceof GitExecError) || error.exitCode !== 1) return false;
  }
  try {
    const { stdout } = await gitExec(
      ['for-each-ref', '--contains', recordedHead, '--format=%(refname)', 'refs/heads', 'refs/remotes', 'refs/tags'],
      baseRepo,
    );
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

async function assertWorktreeMetadataBacklink(worktreePath: string): Promise<void> {
  const { stdout } = await gitExec(['rev-parse', '--path-format=absolute', '--git-dir'], worktreePath);
  const gitDir = stdout.trim();
  if (!gitDir) throw new Error('missing worktree Git metadata');
  const backlinkFile = path.join(gitDir, 'gitdir');
  const backlinkStat = await fs.lstat(backlinkFile);
  if (!backlinkStat.isFile() || backlinkStat.isSymbolicLink()) {
    throw new Error('invalid worktree Git backlink');
  }
  const rawBacklink = (await fs.readFile(backlinkFile, 'utf8')).replace(/[\r\n]+$/, '');
  if (!rawBacklink) throw new Error('missing worktree Git backlink');
  const resolvedBacklink = path.resolve(gitDir, rawBacklink);
  const targetStat = await fs.lstat(resolvedBacklink);
  if (!targetStat.isFile() || targetStat.isSymbolicLink()) {
    throw new Error('redirected worktree Git backlink');
  }
  if (
    await physicalWorktreeKey(path.dirname(resolvedBacklink)) !== await physicalWorktreeKey(worktreePath)
    || await physicalWorktreeKey(resolvedBacklink) !== await physicalWorktreeKey(path.join(worktreePath, '.git'))
  ) {
    throw new Error('worktree Git backlink mismatch');
  }
}

async function tryAdoptManuallyRecreatedWorktree(
  record: RecycleRecord,
  sessionId: string,
  worktreePath: string,
  identity: string,
  legacyGuardHeld: () => boolean,
): Promise<RecordedWorktreeRestoreResult> {
  if (!record.snapshot || record.archive || record.losslessVerify?.lfsTree) return false;
  try {
    await assertManagedResourcePath(record.meta, [worktreePath]);
    await assertWorktreeGitIdentity(record.meta);
    await assertWorktreeMetadataBacklink(worktreePath);
  } catch {
    return false;
  }
  const refCheck = await checkRestoreReferences(record.meta, sessionId);
  if (refCheck !== true) return refCheck;
  const exactMatch = await worktreeContentMatches(worktreePath, record.snapshot).catch(() => false);
  if (!exactMatch) {
    if (!(await isCleanRecordedSnapshot(record))) {
      return false;
    }
    if (!(await isRecordedHeadReachableWithoutRecoveryRef(record.meta.baseRepo, worktreePath, record.snapshot.head))) {
      return false;
    }
  }
  const actualHeadRef = await readWorktreeHeadRef(worktreePath).catch(() => null);
  try {
    const currentStat = await fs.lstat(worktreePath, { bigint: true });
    if (!currentStat.isDirectory() || currentStat.isSymbolicLink() || formatDirectoryIdentity(currentStat) !== identity) {
      return false;
    }
  } catch {
    return false;
  }
  if (!legacyGuardHeld()) return false;
  record.restoredGeneration ??= randomUUID();
  await writeRecycleRecord(record);
  if (!legacyGuardHeld()) return false;
  await store.set(sessionId, {
    ...record.meta,
    sessionId,
    ...(actualHeadRef ? { branch: actualHeadRef.slice('refs/heads/'.length) } : {}),
    generation: record.restoredGeneration,
    quarantinePath: undefined,
  }, () => {
    if (!legacyGuardHeld()) throw new Error('Worktree recovery lost write admission');
  });
  record.directoryIdentity = identity;
  return finishRestore(record, legacyGuardHeld);
}

export async function restoreRecordedWorktreeWith(
  sessionId: string, worktreePath: string,
  { extractRecoveryArchive, inventoryWorktree, verifyRecoveryArchive, withRuntimeGuard }: Pick<typeof archive,
    'extractRecoveryArchive' | 'inventoryWorktree' | 'verifyRecoveryArchive'
  > & { withRuntimeGuard: typeof withLegacyWorktreeRuntimeGuard },
): Promise<RecordedWorktreeRestoreResult> {
  const pending = await readRecycleRecord(worktreePath, sessionId);
  if (!restorableRecord(pending)) return null;
  return withWorktreeResourceLock(worktreePath, () => withRuntimeGuard(async (legacyGuardHeld) => {
    const record = await readRecycleRecord(worktreePath, sessionId);
    if (!record?.snapshot || !restorableRecord(record)) return null;
    const posixUmask = restoreCheckoutUmask(record);
    if ([record.snapshot.head, record.snapshot.tree, record.snapshot.indexTree, record.snapshot.commit]
      .some((value) => typeof value !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value))
      || (record.snapshot.conflictTree !== undefined
        && (typeof record.snapshot.conflictTree !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(record.snapshot.conflictTree)))) return false;
    const lfsTree = record.losslessVerify?.lfsTree;
    let recoveryEnv: Record<string, string> | undefined;
    if (lfsTree) {
      if (record.archive || record.multiboxRestore) return false;
      try {
        recoveryEnv = await lfsRecoveryEnv(record.meta.baseRepo, record.snapshot, lfsTree);
      } catch { return false; }
    }
    const headRef = record.snapshot.headRef;
    if (headRef != null && (typeof headRef !== 'string' || !headRef.startsWith('refs/heads/'))) return false;
    if (await physicalWorktreeKey(record.meta.path) !== await physicalWorktreeKey(worktreePath)) return false;
    const registered = store.get(sessionId);
    if (registered && worktreeGeneration(registered) === record.restoredGeneration) {
      if (record.phase === 'removed') {
        const stat = await fs.lstat(worktreePath, { bigint: true }).catch(() => null);
        if (stat?.isDirectory() && !stat.isSymbolicLink()) {
          record.directoryIdentity = formatDirectoryIdentity(stat);
        }
      }
      return finishRestore(record, legacyGuardHeld);
    }
    if (registered && worktreeGeneration(registered) !== record.generation) return false;
    for (const entry of store.getAll()) {
      if (await physicalWorktreeKey(entry.path) === await physicalWorktreeKey(worktreePath)
        && worktreeGeneration(entry) !== record.generation) return 'in-use';
    }
    await assertManagedResourceLocation(record.meta, [worktreePath]);
    let identity: string | null = null;
    let legacyIdentityMatched = false;
    try {
      const stat = await fs.lstat(worktreePath, { bigint: true });
      if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
      identity = formatDirectoryIdentity(stat);
      legacyIdentityMatched = !!record.directoryIdentity && matchesLegacyRestoreIdentity(record.directoryIdentity, stat);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const reservedRecoveryDirectory = record.phase === 'restoring' && record.directoryIdentity == null;
    if (identity !== null && !reservedRecoveryDirectory
      && !legacyIdentityMatched
      && (!record.directoryIdentity || !(await isSameDirectoryIdentity(record.directoryIdentity, identity, record.meta.baseRepo)))) {
      if (record.phase === 'removed') {
        return tryAdoptManuallyRecreatedWorktree(record, sessionId, worktreePath, identity, legacyGuardHeld);
      }
      return false;
    }
    if (identity !== null && !reservedRecoveryDirectory && record.directoryIdentity && identity !== record.directoryIdentity) {
      record.directoryIdentity = identity;
    }
    if (identity !== null && reservedRecoveryDirectory) {
      if ((await fs.readdir(worktreePath)).length !== 0) return false;
      record.directoryIdentity = identity;
      if (!legacyGuardHeld()) return false;
      await writeRecycleRecord(record);
    }
    if (identity !== null) {
      if (record.phase === 'snapshotted') {
        await assertWorktreeGitIdentity(record.meta);
        const sameContent = record.archive
          ? sameRestoredWorktreeFiles(await inventoryWorktree(worktreePath), record.archive.files)
          : await worktreeContentMatches(worktreePath, record.snapshot);
        if (!sameContent) return false;
        return finishRestore(record, legacyGuardHeld);
      }
      if (posixUmask !== undefined) {
        const stat = await fs.lstat(worktreePath, { bigint: true });
        if ((stat.mode & 0o7777n) !== BigInt(LOSSLESS_POSIX_DIRECTORY_MODE)) return false;
      }
      await assertManagedResourcePath(record.meta, [worktreePath]);
      if (record.archive) {
        if (!sameRestoredWorktreeFiles(await inventoryWorktree(worktreePath), record.archive.files, true)) return false;
      } else if (await gitMetadataUsable(worktreePath)
        && !(await recordedFilesMatch(record, worktreePath))) {
        return false;
      }
    }
    const beforeRestore = await checkRestoreReferences(record.meta, sessionId);
    if (beforeRestore !== true) return beforeRestore;
    const pinnedSparseProfile = record.losslessSparseProfile;
    const sparseProfile = pinnedSparseProfile ?? (record.meta.sparseProfile === undefined
      ? undefined
      : await requireWorktreeSparseProfile(record.meta.baseRepo, record.meta.sparseProfile));
    const pinnedSparseStateMatches = async () => !pinnedSparseProfile || (await assertNoUncapturedWorktreeGitState(
      worktreePath, fs, { sparseProfile: pinnedSparseProfile },
    )).ok;
    if (record.archive) await verifyRecoveryArchive(record.archive);
    if (!legacyGuardHeld()) return false;
    if (headRef) {
      try {
        await gitExec(['show-ref', '--verify', '--quiet', headRef], record.meta.baseRepo);
      } catch (error) {
        if (!(error instanceof GitExecError) || error.exitCode !== 1) throw error;
        if (!legacyGuardHeld()) return false;
        await gitExec(['update-ref', '--no-deref', headRef, record.snapshot.head, '0'.repeat(record.snapshot.head.length)], record.meta.baseRepo);
      }
      const { stdout: branchHead } = await gitExec(['rev-parse', '--verify', `${headRef}^{commit}`], record.meta.baseRepo);
      if (branchHead.trim() !== record.snapshot.head) return false;
    }
    if (identity === null) {
      if (!legacyGuardHeld()) return false;
      await ensureManagedWorktreeExcluded(record.meta.baseRepo, worktreePath);
      record.phase = 'restoring';
      record.restoredGeneration ??= randomUUID();
      record.directoryIdentity = null;
      if (!lfsTree && !record.archive && !record.restoreCheckoutPath && !sparseProfile && await shouldUseMultibox(record.meta.baseRepo, { purpose: 'restore' })) {
        record.multiboxRestore = true;
      }
      if (!legacyGuardHeld()) return false;
      await writeRecycleRecord(record);
      if (!legacyGuardHeld()) return false;
      await createRestoreRoot(worktreePath, posixUmask);
      const stat = await fs.lstat(worktreePath, { bigint: true });
      if (!stat.isDirectory() || (posixUmask !== undefined && (stat.mode & 0o7777n) !== BigInt(LOSSLESS_POSIX_DIRECTORY_MODE))) return false;
      record.directoryIdentity = formatDirectoryIdentity(stat);
    }
    record.phase = 'restoring';
    record.restoredGeneration ??= randomUUID();
    if (!legacyGuardHeld()) return false;
    await writeRecycleRecord(record);
    if (record.multiboxRestore && !(await restoreMultiboxSnapshot(record, worktreePath, legacyGuardHeld))) return false;
    const gitLink = path.join(worktreePath, '.git');
    if (!(await gitMetadataUsable(worktreePath)) || record.restoreCheckoutPath) {
      const checkout = record.restoreCheckoutPath ?? path.join(
        os.tmpdir(), `cindy-worktree-restore-${randomUUID()}`, 'checkout',
      );
      if (!restoreCheckoutPathIsSafe(checkout)) return false;
      if (record.restoreCheckoutPath !== checkout) {
        record.restoreCheckoutPath = checkout;
        if (!legacyGuardHeld()) return false;
        await writeRecycleRecord(record);
      }
      const checkoutRoot = path.dirname(checkout);
      let checkoutEntries: string[] | null = null;
      try {
        const stat = await fs.lstat(checkout);
        if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
        checkoutEntries = await fs.readdir(checkout);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      if (!legacyGuardHeld()) return false;
      await gitExec(['worktree', 'prune'], record.meta.baseRepo);
      const target = headRef ? headRef.slice('refs/heads/'.length) : record.snapshot.head;
      if (checkoutEntries === null || checkoutEntries.length === 0) {
        if (!legacyGuardHeld()) return false;
        await fs.mkdir(checkoutRoot, { recursive: true });
        if (!legacyGuardHeld()) return false;
        await gitExec([...restoreGitConfig(record), 'worktree', 'add', '--no-checkout', ...(headRef ? [] : ['--detach']), checkout, target], record.meta.baseRepo);
      } else if (!checkoutEntries.includes('.git')) {
        return false;
      }
      if (!(await gitMetadataUsable(worktreePath))) {
        if (sparseProfile && !(await clearInheritedSparseMetadata(checkout, record.meta.baseRepo, legacyGuardHeld))) return false;
        if (!legacyGuardHeld()) return false;
        await fs.rm(gitLink, { force: true });
      }
      try {
        if (!legacyGuardHeld()) return false;
        await fs.copyFile(path.join(checkout, '.git'), gitLink, constants.COPYFILE_EXCL);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      if (!legacyGuardHeld()) return false;
      await gitExec(['worktree', 'repair', worktreePath], record.meta.baseRepo);
      if (!legacyGuardHeld()) return false;
      await fs.rm(checkoutRoot, { recursive: true, force: true });
      record.restoreCheckoutPath = undefined;
      if (!legacyGuardHeld()) return false;
      await writeRecycleRecord(record);
    }
    await assertManagedResourcePath(record.meta, [worktreePath]);
    await assertWorktreeGitIdentity(record.meta);
    if (!legacyGuardHeld()) return false;
    const { stdout: head } = await gitExec(['rev-parse', 'HEAD'], worktreePath);
    if (head.trim() !== record.snapshot.head) return false;
    if (headRef !== undefined && await readWorktreeHeadRef(worktreePath) !== headRef) return false;
    const allowPartialRestore = record.phase === 'restoring';
    const headHistory = recordedHeadHistory(record);
    const indexConflict = headHistory ? undefined : record.snapshot.conflictTree;
    if (!(await indexIsRestorable(worktreePath, record.snapshot.indexTree, indexConflict, { allowPartialRestore }))) return false;
    if (sparseProfile) {
      const configured = await gitExec(
        ['config', '--worktree', '--get', WORKTREE_SPARSE_PROFILE_GIT_CONFIG_KEY], worktreePath,
      ).catch((error: unknown) => {
        if (error instanceof GitExecError && error.exitCode === 1) return null;
        throw error;
      });
      if (configured?.stdout.trim() !== sparseProfile.id) {
        if (!legacyGuardHeld()) return false;
        await configureWorktreeSparseProfile(worktreePath, sparseProfile, {
          assertBeforeSpawn: () => {
            if (!legacyGuardHeld()) throw new Error('Worktree recovery lost write admission');
          },
        });
      }
      if (!(await pinnedSparseStateMatches())) return false;
    }
    if (record.archive) {
      if (!legacyGuardHeld()) return false;
      await extractRecoveryArchive(record.archive, worktreePath, true);
    } else {
      if (!(await recordedFilesMatch(record, worktreePath))) return false;
      if (!legacyGuardHeld()) return false;
      if (lfsTree) {
        const shouldRestore = sparseProfile && await createSparseRestoreFilter(
          record.meta.baseRepo, record.snapshot,
          createConeSparsePathMatcher(sparseProfile.sparsePaths, await readSparseCheckoutIgnoreCase(worktreePath)),
        );
        await restoreLfsFiles(worktreePath, lfsTree, recoveryEnv!, posixUmask, legacyGuardHeld, shouldRestore);
      } else await checkoutMissingSnapshotFiles(
        worktreePath, record.snapshot.tree, posixUmask,
        sparseProfile ? {
          baselines: [record.snapshot.head, record.snapshot.indexTree],
          skipLfsSmudge: shouldSkipLfsSmudgeForSparseProfile(sparseProfile),
        } : undefined,
      );
      if (record.losslessVerify) {
        if (!legacyGuardHeld()) return false;
        const verified = await verifyLosslessWorktreeCoverage(
          worktreePath,
          record.meta.baseRepo,
          lfsTree ?? record.snapshot.tree,
          record.snapshot.head.length,
          fs,
          {
            mode: 'restore',
            recoveryEnv,
            checkPermissions: posixUmask !== undefined,
            ...(sparseProfile ? { sparseProfile, sparseSnapshot: record.snapshot } : {}),
            ...(record.multiboxRestore
              ? { allowExtraFile: (relative) => isCarriedMultiboxConfig(record.meta.baseRepo, worktreePath, relative) }
              : {}),
          },
        );
        if (!verified.ok) return false;
      }
    }
    const beforeIndexRestore = await checkRestoreReferences(record.meta, sessionId);
    if (beforeIndexRestore !== true) return beforeIndexRestore;
    await assertManagedResourcePath(record.meta, [worktreePath]);
    await assertWorktreeGitIdentity(record.meta);
    if (!legacyGuardHeld()) return false;
    const { stdout: currentHead } = await gitExec(['rev-parse', 'HEAD'], worktreePath);
    if (currentHead.trim() !== record.snapshot.head) return false;
    if (headRef !== undefined && await readWorktreeHeadRef(worktreePath) !== headRef) return false;
    if (!(await indexIsRestorable(worktreePath, record.snapshot.indexTree, indexConflict, { allowPartialRestore }))) return false;
    if (pinnedSparseProfile && !(await pinnedSparseStateMatches())) return false;
    if (indexConflict) {
      if (!legacyGuardHeld()) return false;
      await restoreWorktreeConflictState(worktreePath, record.snapshot.indexTree, indexConflict);
    } else {
      if (!legacyGuardHeld()) return false;
      await gitExec(['read-tree', ...(sparseProfile ? ['--reset', '-i'] : []), record.snapshot.indexTree], worktreePath);
    }
    if (headHistory && !(await restoreWorktreeHeadHistory(worktreePath, headHistory, legacyGuardHeld))) return false;
    if (!legacyGuardHeld()) return false;
    await store.set(sessionId, { ...record.meta, sessionId,
      ...(headRef ? { branch: headRef.slice('refs/heads/'.length) } : {}),
      generation: record.restoredGeneration, quarantinePath: undefined }, () => {
      if (!legacyGuardHeld()) throw new Error('Worktree recovery lost write admission');
    });
    return finishRestore(record, legacyGuardHeld);
  }));
}
