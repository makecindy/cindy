import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

import { projectCreationFolderName } from '@cindy/maker-shared/project-alias-sync';
import { isTeammateProjectPath } from '@cindy/maker-shared/teammate-project';

import type { BotLifecycleActionRequest, BotWorktreeDisposition } from '../../shared/botLifecycle.js';
import { PROJECT_AUTOMATION_REL_SEGMENTS } from '../../shared/projectAutomationPaths.js';
import { normalizeWorkingDirForStorage } from '../../shared/workingDir.js';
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
import { readBoundedFileNoFollow } from '../utils/readBoundedFile.js';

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
): Promise<void> {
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
  if (moved) return;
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
}

export interface PromotedBotWorkspace {
  oldProjectDir: string;
  retainedProjectDir: string | null;
}

export async function promoteBotWorkspaceToProject(
  deps: PromoteBotWorkspaceDeps,
): Promise<PromotedBotWorkspace> {
  const oldProjectDir = teammateWorkspaceDir(deps.ownerRoot, deps.botId);
  const home = path.dirname(oldProjectDir);
  if (!await entry(home)) return { oldProjectDir, retainedProjectDir: null };
  await assertBotHome(deps.ownerRoot, deps.botId);
  const receiptPath = path.join(home, '.cindy-retained-project');
  const receipt = await readBoundedFileNoFollow(receiptPath, 16_384, {
    containWithin: await fs.realpath(home), rejectHardLinks: true, nonBlocking: true,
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
    deps.assertCurrent();
    await detachTeammateModelFromProjectAutomations(previous.target);
    return { oldProjectDir, retainedProjectDir: normalizeWorkingDirForStorage(previous.target) ?? previous.target };
  }

  let retainedProjectDir: string;
  if (stat.isSymbolicLink()) {
    const resolved = await fs.realpath(oldProjectDir).catch(() => null);
    if (resolved && !isTeammateProjectPath(resolved)) {
      const targetStat = await fs.stat(resolved).catch(() => null);
      if (targetStat?.isDirectory()) {
        retainedProjectDir = normalizeWorkingDirForStorage(resolved) ?? resolved;
        deps.assertCurrent();
        await detachTeammateModelFromProjectAutomations(retainedProjectDir);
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
  try {
    if (await entry(claimed.target)) throw new Error('RETAINED_PROJECT_DIR_UNAVAILABLE');
    deps.assertCurrent();
    if (!previous) atomicWriteFileSync(receiptPath, claimed.target, { durable: true });
    await moveDirectory(oldProjectDir, claimed.target, deps.assertCurrent, project => {
      atomicWriteFileSync(receiptPath, JSON.stringify(project), { durable: true });
    });
  } finally {
    claimed.release();
  }
  deps.assertCurrent();
  retainedProjectDir = normalizeWorkingDirForStorage(claimed.target) ?? claimed.target;
  await detachTeammateModelFromProjectAutomations(retainedProjectDir);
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
