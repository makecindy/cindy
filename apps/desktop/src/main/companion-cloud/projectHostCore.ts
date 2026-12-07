/**
 * Local side of a V2 teammate's project for cloud companions (project.ts): where its memories are,
 * its rules file, its automations in the scheduler, and the upgrade on arrival.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';

import type { Schedule } from '@cindy/maker-scheduler';

import { ownerScopedUserDataPath } from '../appSessionState.js';
import { createSnapshotDetailed } from '../git-snapshot/gitSnapshotService.js';
import { isBundledMemoryReviewCheckScript, MEMORY_REVIEW_CHECK_FILENAME } from '../maker-ipc/botProjectMemoryReview.js';
import { botProfileMemoryDir } from '../maker-ipc/botProfileFolder.js';
import {
  hasTeammateMemoryMoved,
  legacyTeammateProjectMemoryDir,
  teammateProjectMemoryDir,
  unlinkedTeammateProjectMemoryDir,
  teammateWorkspaceDir as teammateWorkspace,
} from '../maker-ipc/botProjectMemory.js';
import { isTeammateProjectIgnoreReady } from '../maker-ipc/botProjectGitignore.js';
import { BOT_V2_CARRYOVER_FILE } from '../maker-ipc/botV2Carryover.js';
import { readTeammateProjectMode } from '../maker-ipc/botWorkspaceRuntime.js';
import type { ProjectScheduleConfig } from '../scheduler-host/project-automation-loader.js';
import { PROJECT_AUTOMATION_REL_SEGMENTS } from '../../shared/projectAutomationPaths.js';
import type { CompanionProjectIo } from './project.js';

const RULES_FILE = 'AGENTS.md';

const missing = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';

/**
 * What the memory service holds for the teammate, first folder winning: the folder it writes to
 * now (a V2 teammate's project memory) and, until the one-time move into the project finished, the
 * place the store still copies records from on first use.
 */
export async function teammateStoreMemoryDirs(ownerRoot: string, botId: string): Promise<string[]> {
  if (!await readTeammateProjectMode(botId)) return [botProfileMemoryDir(ownerRoot, botId)];
  const workspace = teammateWorkspace(ownerRoot, botId);
  return await hasTeammateMemoryMoved(ownerRoot, botId)
    ? [unlinkedTeammateProjectMemoryDir(workspace)]
    : [unlinkedTeammateProjectMemoryDir(workspace), await legacyTeammateProjectMemoryDir(ownerRoot, workspace)];
}

/** Before a take-over replaces it: the project's memories, skills and rules (its other files stay as they are). */
export async function backupTeammateProject(ownerRoot: string, botId: string, target: string): Promise<void> {
  if (!await readTeammateProjectMode(botId)) return;
  const workspace = teammateWorkspace(ownerRoot, botId);
  const copies: Array<[string, string]> = [
    [teammateProjectMemoryDir(workspace), 'project-memories'],
    [path.join(workspace, '.agents', 'skills'), 'project-skills'],
    [path.join(workspace, RULES_FILE), `project-${RULES_FILE}`],
  ];
  for (const [source, name] of copies) {
    await fs.cp(source, path.join(target, name), { recursive: true }).catch((error: unknown) => {
      if (!missing(error)) throw error;
    });
  }
}

function sameDir(a: string | undefined, b: string): boolean {
  if (!a) return false;
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

type ProjectScheduler = Pick<import('@cindy/maker-scheduler').Scheduler, 'list' | 'pause' | 'resume'>;
type AutomationLoader = Pick<import('../scheduler-host/project-automation-loader.js').ProjectAutomationLoader,
  'loadProjectSchedules' | 'upsertSchedule' | 'removeSchedule'>;

async function projectSchedules(workingDir: string, scheduler: ProjectScheduler): Promise<Schedule[]> {
  return (await scheduler.list())
    .filter(schedule => schedule.source === 'project' && sameDir(schedule.workingDir, workingDir));
}

async function writeAtomic(file: string, content: string): Promise<void> {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, content, 'utf8');
  await fs.rename(tmp, file);
}

export function createCompanionProjectIo(ports: {
  prepareProject(botId: string, assertCurrent: () => void): Promise<string>;
  loader(): AutomationLoader | Promise<AutomationLoader>;
  scheduler(): ProjectScheduler | Promise<ProjectScheduler>;
}): CompanionProjectIo {
  return {
    projectDir: async (botId) => (await readTeammateProjectMode(botId)) ? teammateWorkspace(ownerScopedUserDataPath(), botId) : null,
    prepareProject: ports.prepareProject,
    hasRetiredReviewCheck: async (workingDir) => {
      const file = path.join(workingDir, '..', MEMORY_REVIEW_CHECK_FILENAME);
      try {
        if (!(await fs.lstat(file)).isFile()) return false;
        return isBundledMemoryReviewCheckScript(await fs.readFile(file, 'utf8'));
      } catch (error) {
        if (missing(error)) return true;
        throw error;
      }
    },
    readRules: (workingDir) => fs.readFile(path.join(workingDir, RULES_FILE), 'utf8')
      .catch((error: unknown) => { if (missing(error)) return null; throw error; }),
    writeRules: (workingDir, content) => writeAtomic(path.join(workingDir, RULES_FILE), content),
    readCarryover: (workingDir) => fs.readFile(path.join(workingDir, BOT_V2_CARRYOVER_FILE), 'utf8')
      .catch((error: unknown) => { if (missing(error)) return null; throw error; }),
    writeCarryover: (workingDir, content) => writeAtomic(path.join(workingDir, BOT_V2_CARRYOVER_FILE), content),
    snapshot: async (workingDir, label) => {
      // Not before the project's .gitignore keeps credentials out; the rules go into a later version.
      if (!await isTeammateProjectIgnoreReady(workingDir)) return;
      await createSnapshotDetailed(workingDir, { label, meta: { sessionId: 'bot-project', kind: 'manual' } });
    },
    automations: async (workingDir) => {
      // No file is no automations; a file that cannot be read must not look like none.
      try { await fs.stat(path.join(workingDir, ...PROJECT_AUTOMATION_REL_SEGMENTS)); } catch (error) {
        if (missing(error)) return [];
        throw error;
      }
      const configs = await (await ports.loader()).loadProjectSchedules(workingDir);
      if (!configs) throw new Error('AUTOMATIONS_UNREADABLE');
      const schedules = await projectSchedules(workingDir, await ports.scheduler());
      return configs.map(config => ({ config: config as unknown as { id: string } & Record<string, unknown>,
        paused: schedules.find(schedule => schedule.projectConfigId === config.id)?.status === 'paused' }));
    },
    upsertAutomation: async (workingDir, config) => {
      await (await ports.loader()).upsertSchedule(workingDir, config as unknown as ProjectScheduleConfig, { keepUnreadable: true });
    },
    removeAutomation: async (workingDir, configId) => {
      await (await ports.loader()).removeSchedule(workingDir, configId);
    },
    setAutomationPaused: async (workingDir, configId, paused) => {
      const scheduler = await ports.scheduler();
      const target = (await projectSchedules(workingDir, scheduler)).find(schedule => schedule.projectConfigId === configId);
      if (!target) return;
      if (paused && target.status === 'active') await scheduler.pause(target.id);
      else if (!paused && target.status === 'paused') await scheduler.resume(target.id);
    },
  };
}
