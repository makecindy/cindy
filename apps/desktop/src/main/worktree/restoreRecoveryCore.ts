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
import { writeRecycleRecord, worktreeGeneration, type WorktreeRecycleRecord } from './recycleJournal';
import { hasRecordedRecovery } from './recycleRecordCore';
import { sameWorktreeFiles, type FileEvidence, type WorktreeRecoveryArchive } from './recoveryArchiveIO';
import { physicalWorktreeKey, withWorktreeResourceLock } from './resourceLock';
import { hasLiveSessionReference, loadLiveSessionPathKeys } from './liveSessionRefs';
import {
  assertManagedResourceLocation, assertManagedResourcePath, assertWorktreeGitIdentity,
  formatDirectoryIdentity, formatLegacyDirectoryIdentity, gitMetadataUsable, isSameDirectoryIdentity,
  isUnprovableLegacyDirectoryIdentity,
} from './resourceSafety';
import * as store from './worktreeStore';
import {
  checkoutMissingSnapshotFiles, liveConflictStateMatches,
  presentFilesMatchSnapshotTree, readWorktreeHeadRef, releaseSnapshotRef,
  restoreWorktreeConflictState, worktreeContentMatches, worktreeStagedContentMatches,
} from './contentSnapshot';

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

type RecycleRecord = WorktreeRecycleRecord;

interface RecoveryPorts {
  readRecord(worktreePath: string, sessionId: string): Promise<RecycleRecord | null>;
  withRuntimeGuard<T>(task: (isHeld: () => boolean) => Promise<T>): Promise<T>;
  archive?: {
    inventory(root: string): Promise<Record<string, FileEvidence>>;
    verify(archive: WorktreeRecoveryArchive): Promise<void>;
    extract(archive: WorktreeRecoveryArchive, root: string): Promise<void>;
  };
}

/** The worktree holds the snapshot's content again; nothing can restore from it a second time. */
async function releaseRestoredSnapshot(record: RecycleRecord): Promise<void> {
  if (record.snapshot) await releaseSnapshotRef(record.meta.baseRepo, record.snapshot);
}

function restorableRecord(record: RecycleRecord | null): record is RecycleRecord {
  return hasRecordedRecovery(record) && record.phase !== 'restored' && record.phase !== 'pending';
}

function recordedFilesMatch(record: RecycleRecord, worktreePath: string): Promise<boolean> {
  return presentFilesMatchSnapshotTree(worktreePath, record.snapshot!.tree,
    record.multiboxRestore
      ? (relative) => isCarriedMultiboxConfig(record.meta.baseRepo, worktreePath, relative)
      : undefined);
}

// An explicit restore may use the legacy comparison with content checks. A rounded
// identity still cannot authorize deletion or automatic retry.
function matchesLegacyRestoreIdentity(recorded: string, stat: BigIntStats): boolean {
  return isUnprovableLegacyDirectoryIdentity(recorded) && recorded === formatLegacyDirectoryIdentity(stat);
}

/** Clone at the final path so Multibox's cache path relocation remains valid. Only Git
 * metadata changes afterwards; saved staged, unstaged and untracked files are not overwritten.
 * The journal marker and directory identity allow a retry after either metadata step. */
async function restoreMultiboxSnapshot(record: RecycleRecord, worktreePath: string, guardHeld: () => boolean): Promise<boolean> {
  const snapshot = record.snapshot!;
  if (!(await gitMetadataUsable(worktreePath))) {
    if ((await fs.readdir(worktreePath)).length !== 0 || !guardHeld()) return false;
    await gitExec(['worktree', 'prune'], record.meta.baseRepo);
    const { stdout } = await withMultiboxHeavyOpQueue(
      () => {
        if (!guardHeld()) throw new Error('Worktree recovery write access is unavailable');
        return gitExec(buildMultiboxRestoreArgs(worktreePath, snapshot.commit, { detach: true }), record.meta.baseRepo, { extraEnv: buildMultiboxGitEnv() });
      },
      { baseRepo: record.meta.baseRepo },
    );
    const parsed = parseMultiboxAddResult(stdout);
    logMultiboxAddResult(worktreePath, stdout, parsed);
    // An empty, successfully parsed summary means the previous warning is resolved.
    // If parsing failed, retain the previous value rather than silently erasing recovery
    // evidence while still allowing a later retry to repair the metadata.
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
    worktreePath, snapshot.indexTree, snapshot.conflictTree, { allowPartialRestore: true },
  );
  if (!indexReadyForTarget && !(await indexIsRestorable(worktreePath, snapshot.tree))) return false;
  if (!guardHeld()) return false;
  if (head === snapshot.commit && snapshot.commit !== snapshot.head) {
    if (headRef !== null || await readWorktreeHeadRef(worktreePath) !== null) return false;
    // Never dereference a branch a user switched to after the probe. CAS rejects a
    // changed commit; --no-deref guarantees this write cannot move any branch ref.
    await gitExec(['update-ref', '--no-deref', 'HEAD', snapshot.head, snapshot.commit], worktreePath);
  }
  if (!indexReadyForTarget) {
    await gitExec(['read-tree', snapshot.indexTree], worktreePath);
  }
  if (snapshot.headRef && headRef === null) {
    // Cloning can take minutes. Recheck the original branch immediately before attach;
    // switch to the same commit preserves WIP and Git still rejects an occupied branch.
    const { stdout: branchHead } = await gitExec(['rev-parse', '--verify', `${snapshot.headRef}^{commit}`], record.meta.baseRepo);
    if (branchHead.trim() !== snapshot.head || !guardHeld()) return false;
    await gitExec(['switch', '--no-guess', snapshot.headRef.slice('refs/heads/'.length)], worktreePath);
    headRef = await readWorktreeHeadRef(worktreePath);
  }
  if (snapshot.headRef !== undefined && headRef !== snapshot.headRef) return false;
  record.directoryIdentity = currentIdentity;
  return true;
}

/**
 * Restore recorded recycles; return null to retain compatibility with older stash/branch recovery.
 * Records from older clients carry an encrypted archive; newer ones rebuild files from the Git
 * snapshot, which holds tracked and new files but not ignored ones.
 */
export async function restoreRecordedWorktreeCore(
  sessionId: string, worktreePath: string, ports: RecoveryPorts,
): Promise<boolean | null> {
  // Keep ordinary present/legacy lookups free of Windows helper processes.
  const pending = await ports.readRecord(worktreePath, sessionId);
  if (!restorableRecord(pending)) return null;
  return withWorktreeResourceLock(worktreePath, () => ports.withRuntimeGuard(async (legacyGuardHeld) => {
    const record = await ports.readRecord(worktreePath, sessionId);
    if (!record?.snapshot || !restorableRecord(record)) return null;
    const archive = record.archive ? ports.archive : undefined;
    if (record.archive && !archive) return false;
    const assertHeld = () => {
      if (!legacyGuardHeld()) throw new Error('Worktree recovery write access is unavailable');
    };
    const persist = () => {
      assertHeld();
      return writeRecycleRecord(record);
    };
    if ([record.snapshot.head, record.snapshot.tree, record.snapshot.indexTree, record.snapshot.commit]
      .some((value) => typeof value !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value))
      || (record.snapshot.conflictTree !== undefined
        && (typeof record.snapshot.conflictTree !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(record.snapshot.conflictTree)))) return false;
    const headRef = record.snapshot.headRef;
    if (headRef != null && (typeof headRef !== 'string' || !headRef.startsWith('refs/heads/'))) return false;
    if (await physicalWorktreeKey(record.meta.path) !== await physicalWorktreeKey(worktreePath)) return false;
    const registered = store.get(sessionId);
    if (registered && worktreeGeneration(registered) === record.restoredGeneration) {
      // Registration preceded the journal update. Only finalize if the same
      // recovered directory still holds the snapshot.
      if (await physicalWorktreeKey(registered.path) !== await physicalWorktreeKey(worktreePath)) return false;
      const stat = await fs.lstat(worktreePath, { bigint: true, throwIfNoEntry: false });
      if (!stat?.isDirectory() || stat.isSymbolicLink() || !record.directoryIdentity
        || !(await isSameDirectoryIdentity(record.directoryIdentity, formatDirectoryIdentity(stat), record.meta.baseRepo))) return false;
      await assertManagedResourcePath(record.meta, [worktreePath]);
      await assertWorktreeGitIdentity(record.meta);
      const sameContent = record.archive && archive
        ? sameWorktreeFiles(await archive.inventory(worktreePath), record.archive.files)
        : record.multiboxRestore
          ? await worktreeStagedContentMatches(worktreePath, record.snapshot)
            && await presentFilesMatchSnapshotTree(worktreePath, record.snapshot.tree,
              relative => isCarriedMultiboxConfig(record.meta.baseRepo, worktreePath, relative), true)
            && await worktreeStagedContentMatches(worktreePath, record.snapshot)
          : await worktreeContentMatches(worktreePath, record.snapshot);
      if (!sameContent) return false;
      record.phase = 'restored';
      delete record.multiboxRestore;
      await persist();
      assertHeld();
      await releaseRestoredSnapshot(record);
      return true;
    }
    if (registered && worktreeGeneration(registered) !== record.generation) return false;
    for (const entry of store.getAll()) {
      if (await physicalWorktreeKey(entry.path) === await physicalWorktreeKey(worktreePath)
        && worktreeGeneration(entry) !== record.generation) return false;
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
      return false;
    }
    if (identity !== null && !reservedRecoveryDirectory && record.directoryIdentity && identity !== record.directoryIdentity) {
      record.directoryIdentity = identity;
    }
    if (identity !== null && reservedRecoveryDirectory) {
      // A crash may have happened after mkdir and before its identity was journaled.
      // Only an empty directory can be adopted; user bytes always stop recovery.
      if ((await fs.readdir(worktreePath)).length !== 0) return false;
      record.directoryIdentity = identity;
      await persist();
    }
    if (identity !== null) {
      if (record.phase === 'snapshotted') {
        // Snapshotting never mutates the live checkout. Cancelling recycling needs no apply.
        if (legacyIdentityMatched) {
          // A rounded identity alone cannot authorize releasing the only saved copy.
          await assertWorktreeGitIdentity(record.meta);
          const sameContent = record.archive && archive
            ? sameWorktreeFiles(await archive.inventory(worktreePath), record.archive.files)
            : await worktreeContentMatches(worktreePath, record.snapshot);
          if (!sameContent || !legacyGuardHeld()) return false;
        }
        record.phase = 'restored';
        await persist();
        assertHeld();
        await releaseRestoredSnapshot(record);
        return true;
      }
      await assertManagedResourcePath(record.meta, [worktreePath]);
      if (record.archive && archive) {
        if (!sameWorktreeFiles(await archive.inventory(worktreePath), record.archive.files, true)) return false;
      } else if (await gitMetadataUsable(worktreePath)
        && !(await recordedFilesMatch(record, worktreePath))) {
        return false;
      }
    }
    if (hasLiveSessionReference(record.meta, await loadLiveSessionPathKeys({ excludeSessionId: sessionId }))) return false;
    if (record.archive && archive) await archive.verify(record.archive);
    if (!legacyGuardHeld()) return false;
    if (headRef) {
      try {
        await gitExec(['show-ref', '--verify', '--quiet', headRef], record.meta.baseRepo);
      } catch (error) {
        if (!(error instanceof GitExecError) || error.exitCode !== 1) throw error;
        // Recreate only a missing ref. A concurrent creator must never be overwritten,
        // nor may a symbolic ref redirect this write to another branch.
        assertHeld();
        await gitExec(['update-ref', '--no-deref', headRef, record.snapshot.head, '0'.repeat(record.snapshot.head.length)], record.meta.baseRepo);
      }
      // Never reset a branch that advanced or was replaced while this task was archived.
      const { stdout: branchHead } = await gitExec(['rev-parse', '--verify', `${headRef}^{commit}`], record.meta.baseRepo);
      if (branchHead.trim() !== record.snapshot.head) return false;
    }
    if (!legacyGuardHeld()) return false;
    if (identity === null) {
      await ensureManagedWorktreeExcluded(record.meta.baseRepo, worktreePath);
      record.phase = 'restoring';
      record.restoredGeneration ??= randomUUID();
      record.directoryIdentity = null;
      if (!record.archive && !record.restoreCheckoutPath && await shouldUseMultibox(record.meta.baseRepo, { purpose: 'restore' })) {
        record.multiboxRestore = true;
      }
      await persist();
      assertHeld();
      await fs.mkdir(worktreePath, { recursive: false });
      const stat = await fs.lstat(worktreePath, { bigint: true });
      record.directoryIdentity = formatDirectoryIdentity(stat);
    }
    record.phase = 'restoring';
    record.restoredGeneration ??= randomUUID();
    await persist();
    if (record.multiboxRestore && !(await restoreMultiboxSnapshot(record, worktreePath, legacyGuardHeld))) return false;
    const gitLink = path.join(worktreePath, '.git');
    // A gitfile left pointing at deleted metadata is repaired like a missing one.
    if (!(await gitMetadataUsable(worktreePath)) || record.restoreCheckoutPath) {
      // Repair a partially deleted worktree without deleting any remaining user file.
      // Persist the temporary checkout before creating it so a crash after `worktree add`
      // can resume the same checkout instead of leaving its branch permanently occupied.
      const checkout = record.restoreCheckoutPath ?? path.join(
        os.tmpdir(), `cindy-worktree-restore-${randomUUID()}`, 'checkout',
      );
      if (!restoreCheckoutPathIsSafe(checkout)) return false;
      if (record.restoreCheckoutPath !== checkout) {
        record.restoreCheckoutPath = checkout;
        await persist();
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
      assertHeld();
      await gitExec(['worktree', 'prune'], record.meta.baseRepo);
      // Git checks branch occupancy itself; no --force/-B may bypass another checkout.
      const target = headRef ? headRef.slice('refs/heads/'.length) : record.snapshot.head;
      if (checkoutEntries === null || checkoutEntries.length === 0) {
        assertHeld();
        await fs.mkdir(checkoutRoot, { recursive: true });
        assertHeld();
        await gitExec(['worktree', 'add', '--no-checkout', ...(headRef ? [] : ['--detach']), checkout, target], record.meta.baseRepo);
      } else if (!checkoutEntries.includes('.git')) {
        // Never delete or adopt an unexpected non-empty temporary directory.
        return false;
      }
      // Only a link to removed metadata is replaced; it holds no user bytes.
      if (!(await gitMetadataUsable(worktreePath))) {
        assertHeld();
        await fs.rm(gitLink, { force: true });
      }
      try {
        assertHeld();
        await fs.copyFile(path.join(checkout, '.git'), gitLink, constants.COPYFILE_EXCL);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      assertHeld();
      await gitExec(['worktree', 'repair', worktreePath], record.meta.baseRepo);
      assertHeld();
      await fs.rm(checkoutRoot, { recursive: true, force: true });
      record.restoreCheckoutPath = undefined;
      await persist();
    }
    await assertManagedResourcePath(record.meta, [worktreePath]);
    await assertWorktreeGitIdentity(record.meta);
    if (!legacyGuardHeld()) return false;
    const { stdout: head } = await gitExec(['rev-parse', 'HEAD'], worktreePath);
    if (head.trim() !== record.snapshot.head) return false;
    if (headRef !== undefined && await readWorktreeHeadRef(worktreePath) !== headRef) return false;
    const allowPartialRestore = record.phase === 'restoring';
    if (!(await indexIsRestorable(worktreePath, record.snapshot.indexTree, record.snapshot.conflictTree, { allowPartialRestore }))) return false;
    if (record.archive && archive) {
      assertHeld();
      await archive.extract(record.archive, worktreePath);
    } else {
      // Recheck after the Git link was repaired: surviving files must still be snapshot bytes.
      if (!(await recordedFilesMatch(record, worktreePath))) return false;
      assertHeld();
      await checkoutMissingSnapshotFiles(worktreePath, record.snapshot.tree);
    }
    if (hasLiveSessionReference(record.meta, await loadLiveSessionPathKeys({ excludeSessionId: sessionId }))) return false;
    await assertManagedResourcePath(record.meta, [worktreePath]);
    await assertWorktreeGitIdentity(record.meta);
    if (!legacyGuardHeld()) return false;
    const { stdout: currentHead } = await gitExec(['rev-parse', 'HEAD'], worktreePath);
    if (currentHead.trim() !== record.snapshot.head) return false;
    if (headRef !== undefined && await readWorktreeHeadRef(worktreePath) !== headRef) return false;
    if (!(await indexIsRestorable(worktreePath, record.snapshot.indexTree, record.snapshot.conflictTree, { allowPartialRestore }))) return false;
    assertHeld();
    if (record.snapshot.conflictTree) {
      await restoreWorktreeConflictState(worktreePath, record.snapshot.indexTree, record.snapshot.conflictTree);
    } else {
      await gitExec(['read-tree', record.snapshot.indexTree], worktreePath);
    }
    await store.set(sessionId, { ...record.meta, sessionId,
      ...(headRef ? { branch: headRef.slice('refs/heads/'.length) } : {}),
      generation: record.restoredGeneration, quarantinePath: undefined }, async () => assertHeld());
    record.phase = 'restored';
    delete record.multiboxRestore;
    await persist();
    assertHeld();
    await releaseRestoredSnapshot(record);
    return true;
  }));
}
