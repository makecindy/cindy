import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

import { projectCreationFolderName } from '@cindy/maker-shared/project-alias-sync';
import { isTeammateProjectPath } from '@cindy/maker-shared/teammate-project';
import { isManagedWorktreeDirectoryName } from '@cindy/maker-shared/worktree-paths';

import type { BotLifecycleActionRequest, BotWorktreeDisposition } from '../../shared/botLifecycle.js';
import { PROJECT_AUTOMATION_REL_SEGMENTS } from '../../shared/projectAutomationPaths.js';
import { normalizeWorkingDirForStorage, workingDirEquals } from '../../shared/workingDir.js';
import { atomicWriteFileSync } from '../utils/atomicWriteFile.js';
import { upsertRecentWorkdir, removeRecentWorkdir } from '../localDb/ipc/recentWorkdirsCore.js';
import { upsertProjectAlias } from '../localDb/ipc/projectAliasesCore.js';
import { restoreLocalProjectVisibility } from '../sidebarSettingsStoreCore.js';
import { projectCreationRoot } from '../projectCreation.js';
import { getActiveDataOwnerPushStamp } from '../appSessionState.js';
import { getDbClient } from '../localDb/client/current.js';
import { teammateWorkspaceDir } from './botProjectMemory.js';
import { assertBotHome } from '../workspace-migration/service.js';
import { entry } from '../workspace-migration/tree.js';
import { isRealPathWithinRoot, readBoundedFileNoFollow } from '../utils/readBoundedFile.js';
import {
  normalizeOldRelocationPrefixes,
  rewriteRelocatedPath,
} from '../worktree/worktreeStoreCore.js';
import {
  assertNoRelocationConflicts as assertNoWorktreeRegistryConflicts,
  getAllForRead as getAllWorktreeMetaForRead,
  relocatePaths as relocateWorktreePaths,
} from '../worktree/worktreeStore.js';
import {
  assertRecycleRecordsRelocatable,
  collectRelocatableRecycleLockPaths,
  relocateRecycleRecords,
} from '../worktree/recycleJournal.js';
import { physicalWorktreeKey, withWorktreeResourceLocks } from '../worktree/resourceLock.js';
import { hasLiveWorktreeRuntimeLeaseUnderRoot } from '../worktree/runtimeLeases.js';
import { repairMovedRepoWorktreeLinks } from './botDeleteWorktreeRepairCore.js';

export interface ResolvedBotDeletionOptions {
  keepLocalProject: boolean;
  keepTaskHistory: boolean;
  worktreeDisposition: BotWorktreeDisposition;
}

export function resolveBotDeletionOptions(
  request: Pick<BotLifecycleActionRequest, 'keepLocalProject' | 'keepTaskHistory' | 'worktreeDisposition'>,
): ResolvedBotDeletionOptions {
  const keepLocalProject = request.keepLocalProject === true;
  if (request.keepLocalProject !== undefined) {
    return {
      keepLocalProject,
      keepTaskHistory: keepLocalProject,
      worktreeDisposition: keepLocalProject ? 'retain' : 'recycle',
    };
  }
  const keepTaskHistory = request.keepTaskHistory === true;
  const worktreeDisposition: BotWorktreeDisposition = request.worktreeDisposition
    ?? (keepTaskHistory ? 'retain' : 'recycle');
  return {
    keepLocalProject: false,
    keepTaskHistory,
    worktreeDisposition,
  };
}

function numberedFolder(name: string, suffix: number): string {
  return suffix === 1 ? name : `${name}-${suffix}`;
}

async function allocateRetainedProjectDir(
  rootDir: string,
  displayName: string,
  assertCurrent: () => void,
): Promise<string> {
  assertCurrent();
  await fs.mkdir(rootDir, { recursive: true });
  const baseName = projectCreationFolderName(displayName || 'Project');
  for (let suffix = 1; suffix <= 1000; suffix += 1) {
    assertCurrent();
    const candidate = path.join(rootDir, numberedFolder(baseName, suffix));
    const stat = await fs.lstat(candidate).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!stat) return candidate;
  }
  throw new Error('RETAINED_PROJECT_DIR_UNAVAILABLE');
}

async function moveDirectory(source: string, target: string): Promise<boolean> {
  try {
    await fs.rename(source, target);
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EXDEV') throw error;
    const stagedTarget = path.join(
      path.dirname(target),
      `.${path.basename(target)}.cindy-promote-${randomUUID()}.tmp`,
    );
    let movedToTarget = false;
    try {
      await fs.cp(source, stagedTarget, { recursive: true, verbatimSymlinks: true });
      if (await entry(target)) throw new Error('RETAINED_PROJECT_DIR_UNAVAILABLE');
      await fs.rename(stagedTarget, target);
      movedToTarget = true;
    } finally {
      if (!movedToTarget) {
        await fs.rm(stagedTarget, { recursive: true, force: true }).catch(() => {});
      }
    }
    await fs.rm(source, { recursive: true, force: true });
    return true;
  }
}

function allManagedWorktreeBaseRepos(normalizedPath: string): string[] {
  const segments = normalizedPath.split('/');
  const bases: string[] = [];
  for (let i = segments.length - 2; i >= 1; i -= 1) {
    if (!isManagedWorktreeDirectoryName(segments[i]!)) continue;
    if (!segments[i + 1]) continue;
    const base = segments.slice(0, i).join('/');
    if (!base) {
      if (normalizedPath.startsWith('/')) bases.push('/');
    } else if (/^[A-Za-z]:$/.test(base)) {
      bases.push(`${base}/`);
    } else {
      bases.push(base);
    }
  }
  return bases;
}

async function isLockableWorktreePath(candidatePath: string): Promise<boolean> {
  try {
    await physicalWorktreeKey(candidatePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOTDIR') return false;
    throw error;
  }
}

export async function detachTeammateModelFromProjectAutomations(projectDir: string): Promise<boolean> {
  const filePath = path.join(projectDir, ...PROJECT_AUTOMATION_REL_SEGMENTS);
  let raw: string;
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const record = parsed as Record<string, unknown>;
  if (!Array.isArray(record.schedules)) return false;
  let changed = false;
  const nextSchedules = record.schedules.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
    const item = entry as Record<string, unknown>;
    if (!('followTeammateModel' in item)) return entry;
    changed = true;
    const { followTeammateModel: _removed, ...rest } = item;
    return rest;
  });
  if (!changed) return false;
  atomicWriteFileSync(filePath, `${JSON.stringify({ ...record, schedules: nextSchedules }, null, 2)}\n`);
  return true;
}

export interface PromoteBotWorkspaceDeps {
  ownerRoot: string;
  botId: string;
  displayName: string;
  assertCurrent: () => void;
  projectCreationRoot?: () => Promise<string>;
  sessionWorktreePaths?: readonly string[];
  moveDirectory?: (source: string, target: string) => Promise<boolean>;
}

export interface PromotedBotWorkspace {
  oldProjectDir: string;
  retainedProjectDir: string | null;
}

async function collectPromotionWorktreePaths(
  oldPrefixes: readonly string[],
  targetDir: string,
  sessionWorktreePaths?: readonly string[],
): Promise<{ lockPaths: string[]; knownOldPaths: string[] }> {
  const retainedProjectDir = normalizeWorkingDirForStorage(targetDir) ?? targetDir;
  const normalizedOldPrefixes = normalizeOldRelocationPrefixes(oldPrefixes, retainedProjectDir);
  const lockPaths = new Set<string>();
  const knownOldPaths = new Set<string>();
  const candidatePairs: Array<{ rawPath: string; rewritten: string }> = [];
  const seenRawPaths = new Set<string>();
  const addCandidate = (rawPath: string | null | undefined) => {
    if (!rawPath || seenRawPaths.has(rawPath)) return;
    const rewritten = rewriteRelocatedPath(rawPath, normalizedOldPrefixes, retainedProjectDir);
    if (!rewritten) return;
    seenRawPaths.add(rawPath);
    candidatePairs.push({ rawPath, rewritten });
  };
  const registryEntries = getAllWorktreeMetaForRead();
  for (const meta of registryEntries) {
    addCandidate(meta.path);
    addCandidate(meta.quarantinePath);
  }
  for (const rawPath of sessionWorktreePaths ?? []) {
    addCandidate(rawPath);
  }
  for (const { rawPath, rewritten } of candidatePairs) {
    if (!(await isLockableWorktreePath(rawPath)) || !(await isLockableWorktreePath(rewritten))) {
      continue;
    }
    knownOldPaths.add(rawPath);
    lockPaths.add(rawPath);
    lockPaths.add(rewritten);
  }
  const recyclePaths = await collectRelocatableRecycleLockPaths(oldPrefixes, targetDir);
  for (const p of recyclePaths) {
    if (await isLockableWorktreePath(p)) lockPaths.add(p);
  }
  return {
    lockPaths: [...lockPaths],
    knownOldPaths: [...knownOldPaths],
  };
}

async function finalizePromotedWorkspace(
  oldPrefixes: readonly string[],
  targetDir: string,
  assertCurrent: () => void,
  sessionWorktreePaths?: readonly string[],
  knownOldWorktreePaths?: readonly string[],
  verifiedCopiedDirectoryIdentities?: ReadonlyMap<string, string>,
): Promise<string> {
  assertCurrent();
  const retainedProjectDir = normalizeWorkingDirForStorage(targetDir) ?? targetDir;
  await detachTeammateModelFromProjectAutomations(targetDir);
  await repairMovedRepoWorktreeLinks(targetDir, oldPrefixes, assertCurrent);

  assertCurrent();
  const relocated = await relocateWorktreePaths(oldPrefixes, targetDir, {
    assertWriteAllowed: assertCurrent,
  });
  assertCurrent();
  const relocatedRecycle = await relocateRecycleRecords(oldPrefixes, targetDir, {
    assertCurrent,
    knownWorktreePaths: knownOldWorktreePaths,
    verifiedCopiedDirectoryIdentities,
  });

  const sessionNestedRepos: Array<{ oldBaseRepo?: string; nextBaseRepo: string }> = [];
  if (sessionWorktreePaths?.length) {
    const normalizedOldPrefixes = normalizeOldRelocationPrefixes(oldPrefixes, retainedProjectDir);
    for (const rawPath of sessionWorktreePaths) {
      const normalizedRaw = normalizeWorkingDirForStorage(rawPath);
      if (!normalizedRaw) continue;
      const oldBases = allManagedWorktreeBaseRepos(normalizedRaw);
      const relocatedPath =
        rewriteRelocatedPath(normalizedRaw, normalizedOldPrefixes, retainedProjectDir) ??
        normalizedRaw;
      const nextBases = allManagedWorktreeBaseRepos(relocatedPath);
      for (let idx = 0; idx < nextBases.length; idx += 1) {
        sessionNestedRepos.push({
          oldBaseRepo: oldBases[idx],
          nextBaseRepo: nextBases[idx]!,
        });
      }
    }
  }

  const candidateNestedRepos = [
    ...relocated.relocatedRepos.map((item) => ({
      oldBaseRepo: item.oldBaseRepo as string | undefined,
      nextBaseRepo: item.nextBaseRepo,
    })),
    ...relocated.nestedReposUnderNextBase.map((nextBaseRepo) => ({
      oldBaseRepo: undefined,
      nextBaseRepo,
    })),
    ...relocatedRecycle.nestedReposUnderNextBase.map((nextBaseRepo) => ({
      oldBaseRepo: undefined,
      nextBaseRepo,
    })),
    ...sessionNestedRepos,
  ];

  if (candidateNestedRepos.length > 0) {
    const realTargetDir = await fs.realpath(targetDir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
      throw error;
    });
    if (realTargetDir) {
      const seenSubRepos = new Set<string>();
      for (const candidate of candidateNestedRepos) {
        const realSubRepo = await fs.realpath(candidate.nextBaseRepo).catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
          throw error;
        });
        if (!realSubRepo) continue;
        if (!isRealPathWithinRoot(realSubRepo, realTargetDir)) continue;
        if (workingDirEquals(realSubRepo, realTargetDir)) continue;
        const subKey = normalizeWorkingDirForStorage(realSubRepo) ?? realSubRepo;
        if (seenSubRepos.has(subKey)) continue;
        seenSubRepos.add(subKey);
        const relativeSubPath = path.relative(realTargetDir, realSubRepo);
        const nestedOldPrefixes = [
          ...(candidate.oldBaseRepo ? [candidate.oldBaseRepo] : []),
          ...oldPrefixes.map((prefix) => path.join(prefix, relativeSubPath)),
        ];
        await repairMovedRepoWorktreeLinks(realSubRepo, nestedOldPrefixes, assertCurrent, {
          containmentRoot: realTargetDir,
          oldContainmentPrefixes: oldPrefixes,
        });
      }
    }
  }

  return retainedProjectDir;
}

export async function promoteBotWorkspaceToProject(
  deps: PromoteBotWorkspaceDeps,
): Promise<PromotedBotWorkspace> {
  const oldProjectDir = teammateWorkspaceDir(deps.ownerRoot, deps.botId);
  const home = path.dirname(oldProjectDir);
  if (!await entry(home)) return { oldProjectDir, retainedProjectDir: null };
  await assertBotHome(deps.ownerRoot, deps.botId);
  const realHome = await fs.realpath(home);
  const canonicalOldProjectDir = path.join(realHome, path.basename(oldProjectDir));
  const oldPrefixes =
    canonicalOldProjectDir === oldProjectDir
      ? [oldProjectDir]
      : [oldProjectDir, canonicalOldProjectDir];
  const receiptPath = path.join(home, '.cindy-retained-project');
  const receipt = await readBoundedFileNoFollow(receiptPath, 16_384, {
    containWithin: realHome, rejectHardLinks: true, nonBlocking: true,
  }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  const previousTarget = receipt?.toString('utf8');
  if (receipt !== undefined && !previousTarget) throw new Error('INVALID_RETAINED_PROJECT_DIR');
  const stat = await entry(oldProjectDir);
  if (previousTarget && (!path.isAbsolute(previousTarget) || isTeammateProjectPath(previousTarget))) {
    throw new Error('INVALID_RETAINED_PROJECT_DIR');
  }
  if (!stat) {
    if (!previousTarget) return { oldProjectDir, retainedProjectDir: null };
    if (!(await entry(previousTarget))?.isDirectory()) throw new Error('RETAINED_PROJECT_DIR_UNAVAILABLE');
    const { lockPaths, knownOldPaths } = await collectPromotionWorktreePaths(
      oldPrefixes,
      previousTarget,
      deps.sessionWorktreePaths,
    );
    const retainedProjectDir = await withWorktreeResourceLocks(lockPaths, () =>
      finalizePromotedWorkspace(
        oldPrefixes,
        previousTarget,
        deps.assertCurrent,
        deps.sessionWorktreePaths,
        knownOldPaths,
      ),
    );
    return { oldProjectDir, retainedProjectDir };
  }

  if (stat.isSymbolicLink()) {
    const resolved = await fs.realpath(oldProjectDir).catch(() => null);
    if (resolved && !isTeammateProjectPath(resolved)) {
      const targetStat = await fs.stat(resolved).catch(() => null);
      if (targetStat?.isDirectory()) {
        const { lockPaths, knownOldPaths } = await collectPromotionWorktreePaths(
          oldPrefixes,
          resolved,
          deps.sessionWorktreePaths,
        );
        const retainedProjectDir = await withWorktreeResourceLocks(lockPaths, async () => {
          await assertRecycleRecordsRelocatable(oldPrefixes, resolved, {
            assertCurrent: deps.assertCurrent,
            knownWorktreePaths: knownOldPaths,
          });
          return finalizePromotedWorkspace(
            oldPrefixes,
            resolved,
            deps.assertCurrent,
            deps.sessionWorktreePaths,
            knownOldPaths,
          );
        });
        return { oldProjectDir, retainedProjectDir };
      }
    }
    return { oldProjectDir, retainedProjectDir: null };
  }

  if (!stat.isDirectory()) return { oldProjectDir, retainedProjectDir: null };

  const targetDir = previousTarget ?? await allocateRetainedProjectDir(
    await (deps.projectCreationRoot ?? projectCreationRoot)(), deps.displayName, deps.assertCurrent,
  );
  if (await entry(targetDir)) throw new Error('RETAINED_PROJECT_DIR_UNAVAILABLE');
  deps.assertCurrent();
  const { lockPaths, knownOldPaths } = await collectPromotionWorktreePaths(
    oldPrefixes,
    targetDir,
    deps.sessionWorktreePaths,
  );
  const retainedProjectDir = await withWorktreeResourceLocks(lockPaths, async () => {
    deps.assertCurrent();
    if (await hasLiveWorktreeRuntimeLeaseUnderRoot(oldProjectDir)) {
      throw new Error('WORKTREE_BUSY');
    }
    assertNoWorktreeRegistryConflicts(oldPrefixes, targetDir);
    const { verifiedDirectoryIdentities } = await assertRecycleRecordsRelocatable(oldPrefixes, targetDir, {
      assertCurrent: deps.assertCurrent,
      knownWorktreePaths: knownOldPaths,
    });
    deps.assertCurrent();
    if (await entry(targetDir)) throw new Error('RETAINED_PROJECT_DIR_UNAVAILABLE');
    if (!previousTarget) atomicWriteFileSync(receiptPath, targetDir, { durable: true });
    const copiedAcrossDevices = await (deps.moveDirectory ?? moveDirectory)(oldProjectDir, targetDir);
    return finalizePromotedWorkspace(
      oldPrefixes,
      targetDir,
      deps.assertCurrent,
      deps.sessionWorktreePaths,
      knownOldPaths,
      copiedAcrossDevices ? verifiedDirectoryIdentities : undefined,
    );
  });
  return { oldProjectDir, retainedProjectDir };
}

export async function registerRetainedBotProject(input: {
  oldProjectDir: string;
  retainedProjectDir: string;
  displayName: string;
  assertCurrent: () => void;
}): Promise<string[]> {
  const changedDirs: string[] = [];
  const removed = await removeRecentWorkdir(input.oldProjectDir);
  if (removed.deleted) changedDirs.push(input.oldProjectDir);
  input.assertCurrent();
  const registered = await upsertRecentWorkdir(input.retainedProjectDir, Date.now(), process.platform, getDbClient());
  if (registered) changedDirs.push(input.retainedProjectDir);
  input.assertCurrent();
  const owner = getActiveDataOwnerPushStamp();
  if (owner.dataOwnerId) {
    await restoreLocalProjectVisibility(input.retainedProjectDir, owner, input.assertCurrent).catch(() => undefined);
  }
  const trimmedName = input.displayName.trim();
  if (trimmedName && path.basename(input.retainedProjectDir) !== trimmedName) {
    await upsertProjectAlias(`local:${input.retainedProjectDir}`, trimmedName, process.platform, {
      client: getDbClient(),
      assertCurrent: input.assertCurrent,
    }).catch(() => undefined);
  }
  return changedDirs;
}
