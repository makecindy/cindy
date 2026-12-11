import { promises as fs } from 'node:fs';
import path from 'node:path';

import { projectCreationFolderName } from '@cindy/maker-shared/project-alias-sync';
import { isTeammateProjectPath } from '@cindy/maker-shared/teammate-project';

import type { BotLifecycleActionRequest, BotWorktreeDisposition } from '../../shared/botLifecycle.js';
import { PROJECT_AUTOMATION_REL_SEGMENTS } from '../../shared/projectAutomationPaths.js';
import { normalizeWorkingDirForStorage } from '../../shared/workingDir.js';
import { atomicWriteFileSync } from '../utils/atomicWriteFile.js';
import { upsertRecentWorkdir, removeRecentWorkdir } from '../localDb/ipc/recentWorkdirsCore.js';
import { upsertProjectAlias } from '../localDb/ipc/projectAliasesCore.js';
import { restoreLocalProjectVisibility } from '../sidebarSettingsStoreCore.js';
import { projectCreationRoot } from '../projectCreation.js';
import { getActiveDataOwnerPushStamp } from '../appSessionState.js';
import { getDbClient } from '../localDb/client/current.js';
import { teammateWorkspaceDir } from './botProjectMemory.js';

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

async function moveDirectory(source: string, target: string): Promise<void> {
  try {
    await fs.rename(source, target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EXDEV') throw error;
    await fs.cp(source, target, { recursive: true, verbatimSymlinks: true });
    await fs.rm(source, { recursive: true, force: true });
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
  const stat = await fs.lstat(oldProjectDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!stat) return { oldProjectDir, retainedProjectDir: null };

  let retainedProjectDir: string;
  if (stat.isSymbolicLink()) {
    const resolved = await fs.realpath(oldProjectDir).catch(() => null);
    if (resolved && !isTeammateProjectPath(resolved)) {
      const targetStat = await fs.stat(resolved).catch(() => null);
      if (targetStat?.isDirectory()) {
        retainedProjectDir = normalizeWorkingDirForStorage(resolved) ?? resolved;
        await detachTeammateModelFromProjectAutomations(retainedProjectDir).catch(() => false);
        return { oldProjectDir, retainedProjectDir };
      }
    }
    return { oldProjectDir, retainedProjectDir: null };
  }

  if (!stat.isDirectory()) return { oldProjectDir, retainedProjectDir: null };

  const rootDir = await (deps.projectCreationRoot ?? projectCreationRoot)();
  deps.assertCurrent();
  const targetDir = await allocateRetainedProjectDir(rootDir, deps.displayName, deps.assertCurrent);
  deps.assertCurrent();
  await moveDirectory(oldProjectDir, targetDir);
  retainedProjectDir = normalizeWorkingDirForStorage(targetDir) ?? targetDir;
  await detachTeammateModelFromProjectAutomations(retainedProjectDir).catch(() => false);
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
