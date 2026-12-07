import { deferRecycle, recycleFailureReason, recyclePolicy } from './recyclePolicy';
import { randomUUID } from 'node:crypto';
import originalFs from 'original-fs';
import path from 'node:path';

// Electron patches node:fs to treat .asar archives (such as node_modules/electron/.../default_app.asar)
// as virtual read-only directories. Worktree inspection and fallback removal must target physical files.
const fs = originalFs.promises;

import {
  captureUnmergedDiscardBaseline, captureWorktreeContent, discardableWorktreePaths,
  releaseSnapshotRef, SNAPSHOT_REF_PREFIX, snapshotTreePaths, unmergedDiscardBaselineMatches,
  unmergedDiscardHeadAndIndexMatches, worktreeContentMatches, worktreeStagedContentMatches,
  WorktreeUnmergedIndexError,
} from './contentSnapshot';
import { isEmptiedWorktree } from './emptiedWorktree';
import { gitExec } from './gitExec';
import { runWithLowPriorityGit } from './gitPriority';
import { buildMultiboxGitEnv, buildMultiboxRemoveArgs, probeMultiboxVersion, shouldUseMultibox } from './multibox';
import { hasLiveSessionReference, loadLiveSessionPathKeys } from './liveSessionRefs';
import { inventoryWorktree, sameWorktreeFiles, verifyRecoveryArchive } from './recoveryArchive';
import './restoreRecoveryPorts.desktop.js';
import {
  newRecycleRecord, readRecycleRecord, writeRecycleRecord, worktreeGeneration, type WorktreeRecycleRecord,
} from './recycleJournal';
import { physicalWorktreeKey, withWorktreeResourceLock } from './resourceLock';
import { isManagedWorktreePath } from './safety';
import {
  assertManagedResourcePath, assertWorktreeGitIdentity, formatDirectoryIdentity,
  gitMetadataUsable, isSameDirectoryIdentity, isUnprovableLegacyDirectoryIdentity,
} from './resourceSafety';
import { isManagedWorktreeBranchForName } from '../../shared/managedWorktreeBranches';
import * as store from './worktreeStore';
import type { WorktreeMeta } from './types';
import { withLegacyWorktreeRuntimeGuard } from './legacyRuntimeGuard';
import { withWorktreeRecycleSlot } from './recycleQueue';

export interface ManagedRecycleOptions {
  canRemove?: () => Promise<boolean>;
  isSessionRuntimeAlive?: (sessionId: string) => boolean | undefined;
  onRemoved?: () => Promise<void>;
}

/** Pool reset is destructive too: preserve the old generation before clean/reset. */
export async function checkpointWorktreeForReuse(meta: WorktreeMeta): Promise<void> {
  const current = store.get(meta.sessionId);
  if (!current || current.pendingSessionTransfer || worktreeGeneration(current) !== worktreeGeneration(meta) || await hasOtherGeneration(meta)) throw new Error('pooled generation changed');
  await assertManagedResourcePath(meta, store.getAllPaths());
  await assertWorktreeGitIdentity(meta);
  if (hasLiveSessionReference(meta, await loadLiveSessionPathKeys({ contextPath: meta.path }))) {
    throw new Error('pooled worktree is referenced');
  }
  const previous = await readRecycleRecord(meta.path);
  if (previous?.generation === worktreeGeneration(meta)
    && ['paused', 'kept'].includes(recyclePolicy(previous).state)) {
    throw new Error('pooled worktree recycling is paused');
  }
  const record = await newRecycleRecord(meta);
  record.directoryIdentity = (await directoryIdentity(meta.path)) ?? undefined;
  if (!record.directoryIdentity || !isManagedWorktreePath(meta.path, meta.baseRepo, store.getAllPaths())) {
    throw new Error('pooled worktree path is unsafe');
  }
  const gitLink = await fs.lstat(path.join(meta.path, '.git'));
  if (!gitLink.isFile() || gitLink.isSymbolicLink()) throw new Error('pooled worktree Git link is missing');
  const snapshot = await captureWorktreeContent(
    meta.path, `refs/cindy/worktree-recovery/${record.id}/${randomUUID()}`,
    { includeUntracked: true, captureConflictState: true },
  );
  record.snapshot = snapshot;
  try {
    if (hasLiveSessionReference(meta, await loadLiveSessionPathKeys({ contextPath: meta.path }))
      || !(await worktreeContentMatches(meta.path, snapshot))) {
      throw new Error('pooled worktree changed before reuse');
    }
    await assertManagedResourcePath(meta, store.getAllPaths());
    await assertWorktreeGitIdentity(meta);
    if (await directoryIdentity(meta.path) !== record.directoryIdentity) throw new Error('pooled directory replaced');
  } catch (error) {
    // Reuse is abandoned with the checkout intact, and no record names this ref yet.
    await releaseSnapshotRef(meta.baseRepo, snapshot);
    throw error;
  }
  record.phase = 'removed';
  // Keep the ref if this throws: history may already be durable before the current record fails.
  await writeRecycleRecord(record);
}

async function directoryIdentity(value: string): Promise<string | null> {
  try {
    const stat = await fs.lstat(value, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('worktree directory identity is unsafe');
    return formatDirectoryIdentity(stat);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function hasGitLink(worktreePath: string): Promise<boolean> {
  try {
    await fs.lstat(path.join(worktreePath, '.git'));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Surviving files that removal may delete: none written after `sinceMs` and, when the lists are
 * known, each one either saved in the snapshot or under a path the snapshot left out on purpose.
 * The path check catches files moved or copied in with their old timestamps; content swapped
 * into a saved path with a preserved timestamp remains undetectable. Directories are not dated
 * (deleting children updates them), nor is status-change time (Git may clear a read-only flag
 * before failing to delete a file). Discardable directories are not walked.
 */
async function residualFilesAllowed(
  root: string,
  sinceMs: number,
  saved: ReadonlySet<string> | null,
  discardable: readonly string[] | null,
): Promise<boolean> {
  const discarded = (relative: string): boolean => discardable!.some((entry) => (
    entry.endsWith('/') ? `${relative}/` === entry || relative.startsWith(entry) : relative === entry
  ));
  const walk = async (directory: string, prefix: string): Promise<boolean> => {
    let entries;
    try { entries = await fs.readdir(directory, { withFileTypes: true }); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
      throw error;
    }
    for (const entry of entries) {
      const relative = `${prefix}${entry.name}`;
      const entryPath = path.join(directory, entry.name);
      // The worktree's own Git link predates removal and is never part of a snapshot.
      if (relative === '.git') continue;
      if (entry.isDirectory()) {
        if (saved && discarded(relative)) continue;
        if (!(await walk(entryPath, `${relative}/`))) return false;
        continue;
      }
      let stat;
      try { stat = await fs.lstat(entryPath); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      if (Math.max(stat.mtimeMs, stat.birthtimeMs) > sinceMs) return false;
      if (saved && !saved.has(relative) && !discarded(relative)) return false;
    }
    return true;
  };
  return walk(root, '');
}

/**
 * A partially removed directory may only lose bytes that existed when removal began. The full
 * tree was verified against the snapshot after `removingSince` was taken and before it was
 * recorded, so every file written before that moment was saved, ignored or nested. Older
 * clients' records compare their archive inventory instead, and the archive must still be
 * readable: an integrity failure throws and pauses the request with the directory kept.
 */
async function residualFilesCovered(
  meta: WorktreeMeta,
  record: WorktreeRecycleRecord,
  snapshot: NonNullable<WorktreeRecycleRecord['snapshot']>,
): Promise<boolean> {
  if (record.archive) {
    await verifyRecoveryArchive(record.archive);
    if (!sameWorktreeFiles(await inventoryWorktree(meta.path), record.archive.files, true)) return false;
  } else {
    const since = record.removingSince;
    if (typeof since !== 'number' || !Number.isFinite(since)) return false;
    const discardable = Array.isArray(record.removalDiscardable) ? record.removalDiscardable : null;
    const saved = discardable ? await snapshotTreePaths(meta.baseRepo, snapshot.tree) : null;
    if (!(await residualFilesAllowed(meta.path, since, saved, discardable))) return false;
  }
  // While Git metadata survives, HEAD, the branch and staged content must be unchanged too.
  if (!(await gitMetadataUsable(meta.path))) return true;
  await assertWorktreeGitIdentity(meta);
  return worktreeStagedContentMatches(meta.path, snapshot);
}

/**
 * Residual-file check for an explicitly opted-in discard of an unmerged worktree.
 * Mirrors {@link residualFilesCovered}: no file written after `removingSince`, every remaining
 * file came from the frozen tree or discardable paths, and surviving Git metadata still matches
 * the frozen HEAD/index bytes.
 */
async function residualFilesCoveredForUnmergedDiscard(
  meta: WorktreeMeta,
  record: WorktreeRecycleRecord,
  baseline: NonNullable<WorktreeRecycleRecord['discardUnmerged']>,
): Promise<boolean> {
  const since = record.removingSince;
  if (typeof since !== 'number' || !Number.isFinite(since)) return false;
  const discardable = Array.isArray(record.removalDiscardable) ? record.removalDiscardable : null;
  const saved = discardable ? await snapshotTreePaths(meta.baseRepo, baseline.tree) : null;
  if (!(await residualFilesAllowed(meta.path, since, saved, discardable))) return false;
  if (!(await gitMetadataUsable(meta.path))) return true;
  await assertWorktreeGitIdentity(meta);
  return unmergedDiscardHeadAndIndexMatches(meta.path, baseline);
}

/** Written before the terminal status mutation, so a crash cannot lose the cleanup intent. */
export async function requestWorktreeRecycle(
  sessionId: string,
  resourcePaths: readonly string[] = [],
  disposition?: true | 'keep',
): Promise<void> {
  const own = store.get(sessionId);
  if (!own && !resourcePaths.length) return;
  const paths = new Set(await Promise.all(resourcePaths.map(physicalWorktreeKey)));
  const discardChanges = disposition === true;
  if (discardChanges && (!own || !paths.has(await physicalWorktreeKey(own.path)))) return;
  const keep = disposition === 'keep';
  const candidates = own && (!keep || !paths.size) ? [own] : store.getAll();
  for (const meta of candidates) {
    if (meta.ephemeral && !keep) continue;
    if (meta.sessionId !== sessionId && !paths.has(await physicalWorktreeKey(meta.path))) continue;
    await withWorktreeResourceLock(meta.path, async () => {
      const registered = store.get(meta.sessionId);
      if (keep && (!registered || registered.pendingSessionTransfer || worktreeGeneration(registered) !== worktreeGeneration(meta) || await hasOtherGeneration(meta)))
        throw new Error('Worktree registration changed while preserving files');
      if (discardChanges && (!registered || registered.pendingSessionTransfer)) return;
      if (worktreeGeneration(registered ?? meta) !== worktreeGeneration(meta) || await hasOtherGeneration(meta)) return;
      const previous = await readRecycleRecord(meta.path);
      if (keep) {
        const current = previous?.generation === worktreeGeneration(meta) && previous.phase !== 'restored' ? previous : null;
        if (current && ['removing', 'restoring'].includes(current.phase)) throw new Error('Worktree files are being moved');
        if (current?.phase === 'removed') return;
        const record = current ?? await newRecycleRecord(meta);
        if (!current) record.directoryIdentity = (await directoryIdentity(meta.path)) ?? undefined;
        delete record.discardRecovery;
        delete record.discardUnmerged;
        record.retryPolicy = { state: 'kept', failures: 0, failedWorkMs: 0 };
        record.reason = 'user-kept';
        record.attempts = 0;
        record.nextAttemptAt = 0;
        await writeRecycleRecord(record);
        return;
      }
      if (previous?.generation === worktreeGeneration(meta) && previous.phase !== 'restored') {
        if (discardChanges && (previous.phase === 'pending' || previous.phase === 'snapshotted')) {
          // Freeze the discard decision to the contents at archive time. If a borrower
          // or an editor changes them before removal, the later contents stay recoverable.
          const currentIdentity = await directoryIdentity(meta.path);
          if (meta.quarantinePath || !previous.directoryIdentity || !currentIdentity
            || !(await isSameDirectoryIdentity(previous.directoryIdentity, currentIdentity, meta.baseRepo))) return;
          previous.directoryIdentity = currentIdentity;
          await assertManagedResourcePath(meta, store.getAllPaths());
          await assertWorktreeGitIdentity(meta);
          const superseded = previous.snapshot;
          try {
            previous.snapshot = await captureWorktreeContent(
              meta.path, `refs/cindy/worktree-recovery/${previous.id}/${randomUUID()}`,
              { includeUntracked: true, captureConflictState: true },
            );
            delete previous.discardUnmerged;
            previous.archive = undefined;
            previous.phase = 'snapshotted';
            previous.discardRecovery = true;
          } catch (error) {
            if (!(error instanceof WorktreeUnmergedIndexError)) throw error;
            // Explicit discard on a merge-conflicted index: freeze exact HEAD/index/tree
            // without flattening conflicts into a synthetic recovery snapshot.
            previous.discardUnmerged = await captureUnmergedDiscardBaseline(meta.path);
            previous.snapshot = undefined;
            previous.archive = undefined;
            previous.phase = 'pending';
            previous.discardRecovery = true;
          }
          // A fresh, explicitly frozen discard decision supersedes an earlier conflict pause.
          previous.retryPolicy = { state: 'retrying', failures: 0, failedWorkMs: 0 };
          previous.reason = undefined;
          previous.attempts = 0;
          previous.nextAttemptAt = 0;
          await writeRecycleRecord(previous);
          if (superseded) await releaseSnapshotRef(meta.baseRepo, superseded);
        } else if (!discardChanges && own && (previous.discardRecovery || previous.discardUnmerged)) {
          delete previous.discardRecovery;
          delete previous.discardUnmerged;
          await writeRecycleRecord(previous);
        }
        return;
      }
      if (discardChanges) return;
      const record = await newRecycleRecord(meta);
      record.directoryIdentity = (await directoryIdentity(meta.path)) ?? undefined;
      await writeRecycleRecord(record);
    });
  }
}

/** Complete a single durable request. Failure preserves registration and retry evidence. */
export async function recycleManagedWorktree(meta: WorktreeMeta, options: ManagedRecycleOptions): Promise<boolean> {
  return withWorktreeRecycleSlot(() =>
    runWithLowPriorityGit(() => recycleManagedWorktreeInSlot(meta, options)),
  );
}

async function recycleManagedWorktreeInSlot(meta: WorktreeMeta, options: ManagedRecycleOptions): Promise<boolean> {
  return withWorktreeResourceLock(meta.path, () => withLegacyWorktreeRuntimeGuard(async (legacyGuardHeld) => {
    const registered = store.get(meta.sessionId);
    if (registered?.pendingSessionTransfer) return false;
    if (registered && worktreeGeneration(registered) !== worktreeGeneration(meta)) return false;
    if (await hasOtherGeneration(meta)) return false;
    let record = await readRecycleRecord(meta.path);
    // A restored record's snapshot ref is already released; never complete a removal on it.
    if (!record || record.generation !== worktreeGeneration(meta) || record.phase === 'restored') {
      record = await newRecycleRecord(meta);
      record.directoryIdentity = (await directoryIdentity(meta.path)) ?? undefined;
      await writeRecycleRecord(record);
    }
    const policy = recyclePolicy(record);
    if (policy.state === 'paused' || policy.state === 'kept') return false;
    const startedAt = performance.now();
    const defer = async (reason: string): Promise<false> => {
      deferRecycle(record, reason, performance.now() - startedAt);
      await writeRecycleRecord(record);
      return false;
    };
    // The owner still wants this generation gone (task archived/deleted, no newer registration).
    const ownerAllowsRemoval = async (): Promise<boolean> => {
      if (!legacyGuardHeld()) return false;
      if (!options.canRemove || !(await options.canRemove())) return false;
      const current = store.get(meta.sessionId);
      return !current || worktreeGeneration(current) === record.generation;
    };
    const canRemove = async (): Promise<boolean> => {
      if (!(await ownerAllowsRemoval())) return false;
      const refs = await loadLiveSessionPathKeys({
        contextPath: meta.path, excludeSessionId: meta.sessionId,
        isSessionRuntimeAlive: options.isSessionRuntimeAlive,
      });
      return !hasLiveSessionReference({ ...meta, path: await physicalWorktreeKey(meta.path) }, refs);
    };
    try {
      if (meta.quarantinePath) return defer('legacy-quarantine-needs-review');
      if (!(await ownerAllowsRemoval())) return defer('referenced-or-runtime-unavailable');
      const identity = await directoryIdentity(meta.path);
      if (identity === null) {
        // Prune before finishRemoval so branch occupancy sees the gone worktree as pruned.
        await gitExec(['worktree', 'prune'], meta.baseRepo).catch(() => undefined);
        // Nothing left to delete, so other references cannot keep this request waiting.
        await finishRemoval(record, record.phase === 'removing');
        await options.onRemoved?.();
        if (await canRemove()) await unregisterResource(meta);
        else await store.del(meta.sessionId);
        return true;
      }
      if (!(await canRemove())) return defer('referenced-or-runtime-unavailable');
      if (record.directoryIdentity && !(await isSameDirectoryIdentity(record.directoryIdentity, identity, meta.baseRepo))) {
        return defer(isUnprovableLegacyDirectoryIdentity(record.directoryIdentity)
          ? 'legacy-identity-unprovable' : 'directory-replaced');
      }
      if (!isManagedWorktreePath(meta.path, meta.baseRepo, store.getAllPaths())) return defer('unmanaged-path');
      const realParent = await physicalWorktreeKey(path.dirname(meta.path));
      const expectedParent = path.join(await physicalWorktreeKey(meta.baseRepo), path.basename(path.dirname(meta.path)));
      if (realParent !== expectedParent) return defer('redirected-worktree-parent');
      try {
        await fs.lstat(path.join(meta.path, '.worktree-keep'));
        return defer('keep-sentinel');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      record.directoryIdentity = identity;
      await assertManagedResourcePath(meta, store.getAllPaths());
      // Temporary-folder purges delete old files, .git included, and leave the folders behind.
      // Close the alert without deleting unverified paths or unregistering a live resource.
      if ((record.phase === 'pending' || record.phase === 'snapshotted')
        && !(await hasGitLink(meta.path)) && await isEmptiedWorktree(meta.path)) {
        if (!(await canRemove())) return defer('referenced-before-removal');
        if (await directoryIdentity(meta.path) !== identity) return defer('directory-replaced');
        if (!(await hasGitLink(meta.path)) && await isEmptiedWorktree(meta.path)) {
          record.retryPolicy = { ...policy, state: 'kept' };
          record.reason = 'git-metadata-missing';
          record.nextAttemptAt = 0;
          await writeRecycleRecord(record);
          return false;
        }
      }
      // Once deletion may have started, the directory can be partial (Windows stops at the first
      // locked file, with or without .git). Never snapshot it again: that would replace the
      // snapshot verified before deletion with a tree missing the files already deleted.
      let discardingUnmerged = Boolean(record.discardRecovery && record.discardUnmerged && !record.snapshot);
      const resumingRemoval = record.phase === 'removing' && Boolean(record.snapshot || discardingUnmerged);
      if (!resumingRemoval) {
        // A missing .git must never fall through to the parent repository.
        await assertWorktreeGitIdentity(meta);
        if (discardingUnmerged) {
          if (!(await unmergedDiscardBaselineMatches(meta.path, record.discardUnmerged!))) {
            // Content changed after the discard opt-in: revoke discard and fall back to the
            // safe snapshot path so newer edits are never silently discarded.
            delete record.discardRecovery;
            delete record.discardUnmerged;
            discardingUnmerged = false;
          }
        }
        if (!discardingUnmerged) {
          // Git keeps tracked and new files; ignored files and nested repositories are not saved.
          let superseded: WorktreeRecycleRecord['snapshot'];
          if (!record.snapshot || !(await worktreeContentMatches(meta.path, record.snapshot))) {
            superseded = record.snapshot;
            delete record.discardRecovery;
            delete record.discardUnmerged;
            record.snapshot = await captureWorktreeContent(
              meta.path, `refs/cindy/worktree-recovery/${record.id}/${randomUUID()}`,
              { includeUntracked: true, captureConflictState: true },
            );
            record.archive = undefined;
          }
          record.phase = 'snapshotted';
          await writeRecycleRecord(record);
          // The new snapshot holds everything still present; the older one can no longer be restored.
          if (superseded && superseded.ref !== record.snapshot.ref) await releaseSnapshotRef(meta.baseRepo, superseded);
        }
      }
      const snapshot = record.snapshot;
      const discardUnmerged = discardingUnmerged ? record.discardUnmerged : undefined;
      if (!snapshot && !discardUnmerged) return defer('recovery-evidence-missing');
      const verifyLiveContent = async (): Promise<boolean> => (
        discardUnmerged
          ? unmergedDiscardBaselineMatches(meta.path, discardUnmerged)
          : worktreeContentMatches(meta.path, snapshot!)
      );
      const verifyResidualFiles = async (): Promise<boolean> => (
        discardUnmerged
          ? residualFilesCoveredForUnmergedDiscard(meta, record, discardUnmerged)
          : residualFilesCovered(meta, record, snapshot!)
      );
      // Before deletion: the whole tree must still match the snapshot (or frozen unmerged discard
      // baseline). After it may have started: every surviving file must already have been covered
      // when removal began.
      const contentUnchanged = async (): Promise<boolean> => {
        if (record.phase === 'removing') return verifyResidualFiles();
        if (!(await hasGitLink(meta.path))) return false;
        await assertWorktreeGitIdentity(meta);
        return verifyLiveContent();
      };
      // Decide the removal command before the final revalidation so the probe does not widen
      // the window between that check and the destructive operation.
      const useMultiboxForRemove = meta.multibox
        ? (await probeMultiboxVersion(meta.baseRepo)).available
        : await shouldUseMultibox(meta.baseRepo, { purpose: 'remove' });
      const removeArgs = useMultiboxForRemove
        ? buildMultiboxRemoveArgs(meta.path, { force: true })
        : ['-c', 'core.longpaths=true', 'worktree', 'remove', '--force', meta.path];
      if (!(await canRemove())) return defer('referenced-before-removal');
      if (await directoryIdentity(meta.path) !== identity) return defer('directory-replaced');
      await assertManagedResourcePath(meta, store.getAllPaths());
      if (!(await contentUnchanged())) return defer(resumingRemoval ? 'residual-files-changed' : 'git-baseline-changed');
      if (!resumingRemoval) {
        // Revalidate the full tree immediately before the destructive Git operation; a late
        // editor/IDE write or a newly live reference keeps this generation protected. The
        // boundary is taken first and recorded only once the verification has completed, so
        // an interrupted verification leaves the request `snapshotted` and nothing unverified
        // can ever count as covered.
        const since = Date.now();
        if (!(await canRemove())) return defer('referenced-before-removal');
        if (await directoryIdentity(meta.path) !== identity) return defer('directory-replaced');
        await assertManagedResourcePath(meta, store.getAllPaths());
        await assertWorktreeGitIdentity(meta);
        if (!(await verifyLiveContent())) return defer('git-baseline-changed-before-removal');
        record.removalDiscardable = (await discardableWorktreePaths(meta.path)) ?? undefined;
        record.removingSince = since;
        record.phase = 'removing';
        await writeRecycleRecord(record);
      }
      try {
        if (useMultiboxForRemove) {
          await gitExec(removeArgs, meta.baseRepo, { extraEnv: buildMultiboxGitEnv() });
        } else {
          await gitExec(removeArgs, meta.baseRepo);
        }
      } catch {
        if (await directoryIdentity(meta.path) !== identity) return defer('remove-unconfirmed');
        if (!(await canRemove())) return defer('referenced-before-fallback');
        await assertManagedResourcePath(meta, store.getAllPaths());
        // Only bytes that existed when removal began (saved, ignored or nested) may be deleted.
        if (!(await verifyResidualFiles())) return defer('residual-files-changed');
        if (await directoryIdentity(meta.path) !== identity) return defer('directory-replaced');
        await fs.rm(meta.path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      }
      if (await directoryIdentity(meta.path) !== null) return defer('directory-still-present');
      await gitExec(['worktree', 'prune'], meta.baseRepo);
      await finishRemoval(record, true);
      await options.onRemoved?.();
      await unregisterResource(meta);
      return true;
    } catch (error) {
      return defer(await classifyRecycleFailure(meta, record, error));
    }
  }));
}

/**
 * Names a lost `.git` link or Git directory so the pause says what happened; retrying cannot
 * prove the directory's identity again. A removal in progress may have deleted `.git` itself.
 */
async function classifyRecycleFailure(meta: WorktreeMeta, record: WorktreeRecycleRecord, error: unknown): Promise<string> {
  const reason = recycleFailureReason(error);
  if (record.phase === 'removing' || (reason !== 'ENOENT' && reason !== 'recycle-failed')) return reason;
  try {
    return await gitMetadataUsable(meta.path) ? reason : 'git-metadata-missing';
  } catch {
    return reason;
  }
}

async function isSnapshotClean(
  baseRepo: string,
  record: WorktreeRecycleRecord,
  snapshot: NonNullable<WorktreeRecycleRecord['snapshot']>,
): Promise<boolean> {
  if (snapshot.untracked !== true || record.archive || snapshot.conflictTree) return false;
  try {
    const { stdout } = await gitExec(['rev-parse', '--verify', `${snapshot.head}^{tree}`], baseRepo);
    const headTree = stdout.trim();
    return Boolean(headTree) && snapshot.tree === headTree && snapshot.indexTree === headTree;
  } catch {
    return false;
  }
}

async function listContainingRefs(
  baseRepo: string,
  commit: string,
  namespaces: readonly string[],
): Promise<string[] | null> {
  try {
    const { stdout } = await gitExec(
      ['for-each-ref', '--contains', commit, '--format=%(refname)', ...namespaces],
      baseRepo,
    );
    return stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  } catch {
    return null;
  }
}

async function isBranchCheckedOutInWorktree(baseRepo: string, headRef: string): Promise<boolean> {
  try {
    const { stdout } = await gitExec(['worktree', 'list', '--porcelain'], baseRepo);
    return stdout.split(/\r?\n/).some((line) => line.trim() === `branch ${headRef}`);
  } catch {
    // Fail closed: preserve the branch if worktree occupancy cannot be checked.
    return true;
  }
}

/**
 * Atomically CAS-delete this worktree's own managed `cindy/*` branch when the worktree had zero
 * uncommitted diff, zero unique commits (contained in another branch/remote ref), and no other
 * worktree has it checked out. Non-managed branches and branches with unique commits stay intact.
 */
async function cleanupCleanManagedBranch(
  record: WorktreeRecycleRecord,
  snapshot: NonNullable<WorktreeRecycleRecord['snapshot']>,
): Promise<boolean> {
  const headRef = snapshot.headRef;
  if (!headRef || !headRef.startsWith('refs/heads/')) return false;
  const branchName = headRef.slice('refs/heads/'.length);
  if (!isManagedWorktreeBranchForName(branchName, record.meta.name)) return false;
  const containing = await listContainingRefs(record.meta.baseRepo, snapshot.head, ['refs/heads', 'refs/remotes']);
  if (!containing || !containing.some((ref) => ref !== headRef)) return false;
  if (await isBranchCheckedOutInWorktree(record.meta.baseRepo, headRef)) return false;
  try {
    await gitExec(['update-ref', '-d', headRef, snapshot.head], record.meta.baseRepo);
    return true;
  } catch {
    return false;
  }
}

async function finishRemoval(record: WorktreeRecycleRecord, removedByCindy: boolean): Promise<void> {
  if (removedByCindy && record.discardRecovery && record.snapshot) {
    const { ref, commit } = record.snapshot;
    record.discardedSnapshot = { ref, commit };
    delete record.snapshot;
  } else if (removedByCindy && !record.discardRecovery && record.snapshot) {
    const snapshot = record.snapshot;
    if (await isSnapshotClean(record.meta.baseRepo, record, snapshot)) {
      // Keep an independent pin on HEAD for as long as the archived task is restorable.
      // Other branches may later be deleted or reset, even when they contain HEAD today.
      if (snapshot.commit !== snapshot.head && snapshot.ref.startsWith(SNAPSHOT_REF_PREFIX)) {
        const headRef = `${snapshot.ref}-head`;
        try {
          await gitExec(['update-ref', headRef, snapshot.head, '0'.repeat(40)], record.meta.baseRepo);
        } catch (error) {
          // A crash after creating the pin but before journaling removal is safe to retry.
          const existing = await gitExec(['rev-parse', '--verify', headRef], record.meta.baseRepo).catch(() => null);
          if (existing?.stdout.trim() !== snapshot.head) throw error;
        }
        record.discardedSnapshot = { ref: snapshot.ref, commit: snapshot.commit };
        record.snapshot = { ...snapshot, commit: snapshot.head, ref: headRef };
      }
      await cleanupCleanManagedBranch(record, snapshot);
    }
  }
  delete record.discardRecovery;
  delete record.discardUnmerged;
  record.phase = 'removed';
  record.reason = undefined;
  await writeRecycleRecord(record);
  if (record.discardedSnapshot) await releaseSnapshotRef(record.meta.baseRepo, record.discardedSnapshot);
}

async function unregisterResource(meta: WorktreeMeta): Promise<void> {
  const physicalPath = await physicalWorktreeKey(meta.path);
  for (const entry of store.getAll()) {
    if (await physicalWorktreeKey(entry.path) === physicalPath) await store.del(entry.sessionId);
  }
}

async function hasOtherGeneration(meta: WorktreeMeta): Promise<boolean> {
  const physicalPath = await physicalWorktreeKey(meta.path);
  for (const entry of store.getAll()) {
    if (worktreeGeneration(entry) !== worktreeGeneration(meta)
      && await physicalWorktreeKey(entry.path) === physicalPath) return true;
  }
  return false;
}
