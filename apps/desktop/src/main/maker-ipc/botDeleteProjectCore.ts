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
import { withWin32TransientRetry } from '../utils/renameWithTransientRetry.js';
import { upsertRecentWorkdir, removeRecentWorkdir } from '../localDb/ipc/recentWorkdirsCore.js';
import { upsertProjectAlias } from '../localDb/ipc/projectAliasesCore.js';
import { restoreLocalProjectVisibility } from '../sidebarSettingsStoreCore.js';
import { projectCreationRoot } from '../projectCreation.js';
import { getActiveDataOwnerPushStamp } from '../appSessionState.js';
import { getDbClient } from '../localDb/client/current.js';
import { teammateWorkspaceDir } from './botProjectMemory.js';
import { assertBotHome, syncDirectory } from '../workspace-migration/service.js';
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

const claimedTargets = new Set<string>();

function claimTarget(target: string): (() => void) | null {
  const key = target.normalize('NFC').toLowerCase();
  if (claimedTargets.has(key)) return null;
  claimedTargets.add(key);
  return () => { claimedTargets.delete(key); };
}

async function allocateRetainedProjectDir(
  rootDir: string,
  displayName: string,
  assertCurrent: () => void,
): Promise<{ target: string; release: () => void }> {
  assertCurrent();
  await fs.mkdir(rootDir, { recursive: true });
  const baseName = projectCreationFolderName(displayName || 'Project');
  for (let suffix = 1; suffix <= 1000; suffix += 1) {
    assertCurrent();
    const target = path.join(rootDir, numberedFolder(baseName, suffix));
    const release = claimTarget(target);
    if (!release) continue;
    try {
      if (!await entry(target)) return { target, release };
    } catch (error) {
      release();
      throw error;
    }
    release();
  }
  throw new Error('RETAINED_PROJECT_DIR_UNAVAILABLE');
}

interface RetainedProject {
  target: string;
  copyId?: string;
  verifiedCopyIdentities?: Record<string, string>;
}

const MAX_RETAINED_PROJECT_RECEIPT_BYTES = 1024 * 1024;

function serializeRetainedProject(project: RetainedProject): string {
  const payload = JSON.stringify(project);
  if (Buffer.byteLength(payload, 'utf8') > MAX_RETAINED_PROJECT_RECEIPT_BYTES) {
    throw new Error('RETAINED_PROJECT_RECEIPT_TOO_LARGE');
  }
  return payload;
}

function parseRetainedProject(text: string): RetainedProject {
  let project: RetainedProject = { target: text };
  if (text.startsWith('{')) {
    try {
      project = JSON.parse(text) as RetainedProject;
    } catch {
      throw new Error('INVALID_RETAINED_PROJECT_DIR');
    }
    if (typeof project.copyId !== 'string' || !/^[a-f0-9-]{36}$/.test(project.copyId)) {
      throw new Error('INVALID_RETAINED_PROJECT_DIR');
    }
    if (project.verifiedCopyIdentities !== undefined) {
      if (
        !project.verifiedCopyIdentities ||
        typeof project.verifiedCopyIdentities !== 'object' ||
        Array.isArray(project.verifiedCopyIdentities)
      ) {
        throw new Error('INVALID_RETAINED_PROJECT_DIR');
      }
      for (const [key, value] of Object.entries(project.verifiedCopyIdentities)) {
        if (!/^[a-f0-9]{64}$/.test(key) || typeof value !== 'string' || !value) {
          throw new Error('INVALID_RETAINED_PROJECT_DIR');
        }
      }
    }
  }
  if (typeof project.target !== 'string' || !path.isAbsolute(project.target) || isTeammateProjectPath(project.target)) {
    throw new Error('INVALID_RETAINED_PROJECT_DIR');
  }
  return project;
}

const originalDir = (source: string) => `${source}.cindy-moved`;
const copyDir = ({ target, copyId }: RetainedProject) => path.join(path.dirname(target), `.cindy-moving-${copyId}`);
const copyMark = (dir: string, { copyId }: RetainedProject) => path.join(dir, `.cindy-moved-${copyId}`);

const UNSUPPORTED_FLUSH = new Set(['EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS']);

async function flushFile(file: string): Promise<void> {
  const windows = process.platform === 'win32';
  const { mode } = await fs.stat(file);
  const readOnly = windows && !(mode & 0o200);
  if (readOnly) await fs.chmod(file, 0o600);
  try {
    const handle = await fs.open(file, windows ? 'r+' : 'r');
    try { await handle.sync(); } finally { await handle.close(); }
  } finally {
    if (readOnly) await fs.chmod(file, mode);
  }
}

async function whereSupported(flush: Promise<void>): Promise<void> {
  await flush.catch((error: NodeJS.ErrnoException) => {
    if (!UNSUPPORTED_FLUSH.has(error.code ?? '')) throw error;
  });
}

async function flushCopy(dir: string): Promise<void> {
  for (const item of await fs.readdir(dir, { withFileTypes: true })) {
    const file = path.join(dir, item.name);
    if (item.isDirectory()) await flushCopy(file);
    else if (item.isFile()) await whereSupported(flushFile(file));
  }
  await whereSupported(syncDirectory(dir));
}

async function settleMove(source: string, project: RetainedProject, assertCurrent: () => void): Promise<void> {
  const { target, copyId } = project;
  const original = originalDir(source);
  if (copyId && !await entry(target) && await entry(copyMark(copyDir(project), project))) {
    assertCurrent();
    await fs.rename(copyDir(project), target);
  }
  const verified = !!copyId && !!await entry(copyMark(target, project));
  if (!(await entry(target))?.isDirectory()
    || (!verified && (await entry(original) || (copyId && await entry(copyDir(project)))))) {
    throw new Error('RETAINED_PROJECT_DIR_UNAVAILABLE');
  }
  assertCurrent();
  if (!verified) return;
  await whereSupported(syncDirectory(path.dirname(target)));
  await whereSupported(syncDirectory(path.dirname(source)));
  await fs.rm(original, { recursive: true, force: true });
  await whereSupported(syncDirectory(path.dirname(source)));
  await fs.rm(copyMark(target, project), { force: true });
}

async function moveDirectory(
  source: string,
  target: string,
  assertCurrent: () => void,
  record: (project: RetainedProject) => void,
): Promise<boolean> {
  const moved = await withWin32TransientRetry(async () => {
    assertCurrent();
    try {
      await fs.rename(source, target);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
      return false;
    }
  }, {
    sourcePath: source,
    anchorPaths: [path.dirname(source), path.dirname(target)],
    assertCurrent: async () => {
      assertCurrent();
      if (await entry(target)) throw new Error('RETAINED_PROJECT_DIR_UNAVAILABLE');
    },
  });
  if (moved) return false;
  const project = { target, copyId: randomUUID() }, copy = copyDir(project);
  record(project);
  await whereSupported(syncDirectory(path.dirname(source)));
  try {
    await fs.cp(source, copy, { recursive: true, verbatimSymlinks: true });
    await fs.writeFile(copyMark(copy, project), '', { flag: 'wx' });
    await flushCopy(copy);
    await whereSupported(syncDirectory(path.dirname(copy)));
    assertCurrent();
    if (await entry(target)) throw new Error('RETAINED_PROJECT_DIR_UNAVAILABLE');
    await fs.rename(source, originalDir(source));
  } catch (error) {
    await fs.rm(copy, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  await settleMove(source, project, assertCurrent);
  return true;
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
}

export interface PromotedBotWorkspace {
  oldProjectDir: string;
  retainedProjectDir: string | null;
}

async function collectPromotionWorktreePaths(
  oldPrefixes: readonly string[],
  targetDir: string,
  sessionWorktreePaths?: readonly string[],
): Promise<{ lockPaths: string[]; knownOldPaths: string[]; preResolvedKeys: Map<string, string> }> {
  const retainedProjectDir = normalizeWorkingDirForStorage(targetDir) ?? targetDir;
  const normalizedOldPrefixes = normalizeOldRelocationPrefixes(oldPrefixes, retainedProjectDir);
  const lockPaths = new Set<string>();
  const knownOldPaths = new Set<string>();
  const preResolvedKeys = new Map<string, string>();
  const candidatePairs: Array<{ rawPath: string; rewritten: string }> = [];
  const seenRawPaths = new Set<string>();
  const addCandidate = (rawPath: string | null | undefined) => {
    if (!rawPath || seenRawPaths.has(rawPath)) return;
    const rewritten = rewriteRelocatedPath(rawPath, normalizedOldPrefixes, retainedProjectDir);
    if (!rewritten) return;
    seenRawPaths.add(rawPath);
    candidatePairs.push({ rawPath, rewritten });
  };
  const resolveLockKey = async (candidatePath: string): Promise<string | null> => {
    const cached = preResolvedKeys.get(candidatePath);
    if (cached) return cached;
    try {
      const key = await physicalWorktreeKey(candidatePath);
      preResolvedKeys.set(candidatePath, key);
      return key;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOTDIR') return null;
      throw error;
    }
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
    const rawKey = await resolveLockKey(rawPath);
    const rewrittenKey = rawKey ? await resolveLockKey(rewritten) : null;
    if (!rawKey || !rewrittenKey) {
      continue;
    }
    knownOldPaths.add(rawPath);
    lockPaths.add(rawKey);
    lockPaths.add(rewrittenKey);
  }
  const recyclePaths = await collectRelocatableRecycleLockPaths(oldPrefixes, targetDir);
  for (const p of recyclePaths) {
    const key = await resolveLockKey(p);
    if (key) lockPaths.add(key);
  }
  return {
    lockPaths: [...lockPaths],
    knownOldPaths: [...knownOldPaths],
    preResolvedKeys,
  };
}

async function finalizePromotedWorkspace(
  oldPrefixes: readonly string[],
  targetDir: string,
  assertCurrent: () => void,
  sessionWorktreePaths?: readonly string[],
  knownOldWorktreePaths?: readonly string[],
  verifiedCopiedDirectoryIdentities?: ReadonlyMap<string, string>,
  isLockHeld?: (physicalKey: string) => boolean,
  preResolvedKeys?: ReadonlyMap<string, string>,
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
    isLockHeld,
    preResolvedKeys,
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
  const receipt = await readBoundedFileNoFollow(receiptPath, MAX_RETAINED_PROJECT_RECEIPT_BYTES, {
    containWithin: realHome, rejectHardLinks: true, nonBlocking: true,
  }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (receipt === null) throw new Error('INVALID_RETAINED_PROJECT_DIR');
  const previous = receipt && parseRetainedProject(receipt.toString('utf8'));
  const stat = await entry(oldProjectDir);
  if ((stat || !previous) && await entry(originalDir(oldProjectDir))) throw new Error('RETAINED_PROJECT_DIR_UNAVAILABLE');
  if (!stat) {
    if (!previous) return { oldProjectDir, retainedProjectDir: null };
    await settleMove(oldProjectDir, previous, deps.assertCurrent);
    const { lockPaths, knownOldPaths, preResolvedKeys } = await collectPromotionWorktreePaths(
      oldPrefixes,
      previous.target,
      deps.sessionWorktreePaths,
    );
    const verifiedCopiedDirectoryIdentities = previous.verifiedCopyIdentities
      ? new Map(Object.entries(previous.verifiedCopyIdentities))
      : undefined;
    const retainedProjectDir = await withWorktreeResourceLocks(lockPaths, (isLockHeld) =>
      finalizePromotedWorkspace(
        oldPrefixes,
        previous.target,
        deps.assertCurrent,
        deps.sessionWorktreePaths,
        knownOldPaths,
        verifiedCopiedDirectoryIdentities,
        isLockHeld,
        preResolvedKeys,
      ),
    );
    return { oldProjectDir, retainedProjectDir };
  }

  if (stat.isSymbolicLink()) {
    const resolved = await fs.realpath(oldProjectDir).catch(() => null);
    if (resolved && !isTeammateProjectPath(resolved)) {
      const targetStat = await fs.stat(resolved).catch(() => null);
      if (targetStat?.isDirectory()) {
        const { lockPaths, knownOldPaths, preResolvedKeys } = await collectPromotionWorktreePaths(
          oldPrefixes,
          resolved,
          deps.sessionWorktreePaths,
        );
        const retainedProjectDir = await withWorktreeResourceLocks(lockPaths, async (isLockHeld) => {
          deps.assertCurrent();
          if (await hasLiveWorktreeRuntimeLeaseUnderRoot(resolved)) {
            throw new Error('WORKTREE_BUSY');
          }
          assertNoWorktreeRegistryConflicts(oldPrefixes, resolved);
          await assertRecycleRecordsRelocatable(oldPrefixes, resolved, {
            assertCurrent: deps.assertCurrent,
            knownWorktreePaths: knownOldPaths,
            isLockHeld,
            preResolvedKeys,
          });
          return finalizePromotedWorkspace(
            oldPrefixes,
            resolved,
            deps.assertCurrent,
            deps.sessionWorktreePaths,
            knownOldPaths,
            undefined,
            isLockHeld,
            preResolvedKeys,
          );
        });
        return { oldProjectDir, retainedProjectDir };
      }
    }
    return { oldProjectDir, retainedProjectDir: null };
  }

  if (!stat.isDirectory()) return { oldProjectDir, retainedProjectDir: null };

  if (previous?.copyId) {
    deps.assertCurrent();
    await fs.rm(copyDir(previous), { recursive: true, force: true });
  }
  const claimed = previous
    ? { target: previous.target, release: claimTarget(previous.target) }
    : await allocateRetainedProjectDir(
      await (deps.projectCreationRoot ?? projectCreationRoot)(), deps.displayName, deps.assertCurrent,
    );
  if (!claimed.release) throw new Error('RETAINED_PROJECT_DIR_UNAVAILABLE');
  let retainedProjectDir: string;
  try {
    if (await entry(claimed.target)) throw new Error('RETAINED_PROJECT_DIR_UNAVAILABLE');
    deps.assertCurrent();
    const { lockPaths, knownOldPaths, preResolvedKeys } = await collectPromotionWorktreePaths(
      oldPrefixes,
      claimed.target,
      deps.sessionWorktreePaths,
    );
    retainedProjectDir = await withWorktreeResourceLocks(lockPaths, async (isLockHeld) => {
      deps.assertCurrent();
      if (await hasLiveWorktreeRuntimeLeaseUnderRoot(oldProjectDir)) {
        throw new Error('WORKTREE_BUSY');
      }
      assertNoWorktreeRegistryConflicts(oldPrefixes, claimed.target);
      const { verifiedDirectoryIdentities } = await assertRecycleRecordsRelocatable(oldPrefixes, claimed.target, {
        assertCurrent: deps.assertCurrent,
        knownWorktreePaths: knownOldPaths,
        isLockHeld,
        preResolvedKeys,
      });
      deps.assertCurrent();
      if (await entry(claimed.target)) throw new Error('RETAINED_PROJECT_DIR_UNAVAILABLE');
      if (!previous) atomicWriteFileSync(receiptPath, claimed.target, { durable: true });
      const verifiedCopyIdentities =
        verifiedDirectoryIdentities.size > 0
          ? Object.fromEntries(verifiedDirectoryIdentities)
          : undefined;
      const copiedAcrossDevices = await moveDirectory(oldProjectDir, claimed.target, deps.assertCurrent, project => {
        atomicWriteFileSync(
          receiptPath,
          serializeRetainedProject(
            verifiedCopyIdentities ? { ...project, verifiedCopyIdentities } : project,
          ),
          { durable: true },
        );
      });
      return finalizePromotedWorkspace(
        oldPrefixes,
        claimed.target,
        deps.assertCurrent,
        deps.sessionWorktreePaths,
        knownOldPaths,
        copiedAcrossDevices ? verifiedDirectoryIdentities : undefined,
        isLockHeld,
        preResolvedKeys,
      );
    });
  } finally {
    claimed.release();
  }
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
