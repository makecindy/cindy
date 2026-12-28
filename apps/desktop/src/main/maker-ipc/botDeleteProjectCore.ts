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
import { assertBotHome } from '../workspace-migration/service.js';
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

const copyingDir = (target: string) => path.join(path.dirname(target), `.${path.basename(target)}.cindy-moving`);
const copiedSourceDir = (source: string) => `${source}.cindy-moved`;

async function finishCopiedMove(source: string, target: string): Promise<void> {
  if (await entry(target) || !await entry(copiedSourceDir(source)) || !await entry(copyingDir(target))) return;
  await fs.rename(copyingDir(target), target);
}

async function moveDirectory(source: string, target: string, assertCurrent: () => void): Promise<void> {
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
  if (!moved) {
    const copy = copyingDir(target), copied = copiedSourceDir(source);
    await fs.rm(copy, { recursive: true, force: true });
    await fs.cp(source, copy, { recursive: true, verbatimSymlinks: true });
    assertCurrent();
    if (await entry(target)) throw new Error('RETAINED_PROJECT_DIR_UNAVAILABLE');
    await fs.rm(copied, { recursive: true, force: true });
    await fs.rename(source, copied);
    await fs.rename(copy, target);
    await fs.rm(copied, { recursive: true, force: true });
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
  const previousTarget = receipt?.toString('utf8');
  if (receipt !== undefined && !previousTarget) throw new Error('INVALID_RETAINED_PROJECT_DIR');
  const stat = await entry(oldProjectDir);
  if (previousTarget && (!path.isAbsolute(previousTarget) || isTeammateProjectPath(previousTarget))) {
    throw new Error('INVALID_RETAINED_PROJECT_DIR');
  }
  if (previousTarget) {
    deps.assertCurrent();
    await finishCopiedMove(oldProjectDir, previousTarget);
  }
  if (!stat) {
    if (!previousTarget) return { oldProjectDir, retainedProjectDir: null };
    if (!(await entry(previousTarget))?.isDirectory()) throw new Error('RETAINED_PROJECT_DIR_UNAVAILABLE');
    deps.assertCurrent();
    await detachTeammateModelFromProjectAutomations(previousTarget);
    return { oldProjectDir, retainedProjectDir: normalizeWorkingDirForStorage(previousTarget) ?? previousTarget };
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

  const targetDir = previousTarget ?? await allocateRetainedProjectDir(
    await (deps.projectCreationRoot ?? projectCreationRoot)(), deps.displayName, deps.assertCurrent,
  );
  if (await entry(targetDir)) throw new Error('RETAINED_PROJECT_DIR_UNAVAILABLE');
  deps.assertCurrent();
  if (!previousTarget) atomicWriteFileSync(receiptPath, targetDir, { durable: true });
  await moveDirectory(oldProjectDir, targetDir, deps.assertCurrent);
  deps.assertCurrent();
  retainedProjectDir = normalizeWorkingDirForStorage(targetDir) ?? targetDir;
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
