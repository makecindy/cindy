/**
 * Local side of a V2 teammate's project for cloud companions (project.ts): where its memories are,
 * its rules file, its automations in the scheduler, and the upgrade on arrival.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';

import type { Schedule } from '@cindy/maker-scheduler';

import { ownerScopedUserDataPath } from '../appSessionState.js';
import { createSnapshotDetailed } from '../git-snapshot/gitSnapshotService.js';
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
import { listProjectSchedulesIn, type ProjectScheduleConfig } from '../scheduler-host/project-automation-loader.js';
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
export async function backupTeammateProject(ownerRoot: string, botId: string, target: string, assertCurrent?: () => void): Promise<void> {
  assertCurrent?.();
  if (!await readTeammateProjectMode(botId)) return;
  assertCurrent?.();
  const workspace = teammateWorkspace(ownerRoot, botId);
  const copies: Array<[string, string]> = [
    [teammateProjectMemoryDir(workspace), 'project-memories'],
    [path.join(workspace, '.agents', 'skills'), 'project-skills'],
    [path.join(workspace, RULES_FILE), `project-${RULES_FILE}`],
  ];
  for (const [source, name] of copies) {
    assertCurrent?.();
    await fs.cp(source, path.join(target, name), { recursive: true }).catch((error: unknown) => {
      if (!missing(error)) throw error;
    });
  }
}

type ProjectScheduler = Pick<import('@cindy/maker-scheduler').Scheduler, 'list' | 'pause' | 'resume'>;
type AutomationLoader = Pick<import('../scheduler-host/project-automation-loader.js').ProjectAutomationLoader,
  'loadProjectSchedules' | 'upsertSchedule' | 'blockSchedule' | 'removeSchedule' | 'listGuardedConfigIds'>;

async function projectSchedules(workingDir: string, scheduler: ProjectScheduler): Promise<Schedule[]> {
  return listProjectSchedulesIn(workingDir, await scheduler.list());
}

async function writeAtomic(file: string, content: string, assertCurrent?: () => void): Promise<void> {
  assertCurrent?.();
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, content, 'utf8');
  try {
    assertCurrent?.();
    await fs.rename(tmp, file);
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw error;
  }
}

export function createCompanionProjectIo(ports: {
  prepareProject(botId: string, assertCurrent: () => void): Promise<string>;
  loader(): AutomationLoader | Promise<AutomationLoader>;
  scheduler(): ProjectScheduler | Promise<ProjectScheduler>;
}): CompanionProjectIo {
  return {
    projectDir: async (botId) => (await readTeammateProjectMode(botId)) ? teammateWorkspace(ownerScopedUserDataPath(), botId) : null,
    prepareProject: ports.prepareProject,
    readRules: (workingDir) => fs.readFile(path.join(workingDir, RULES_FILE), 'utf8')
      .catch((error: unknown) => { if (missing(error)) return null; throw error; }),
    writeRules: (workingDir, content, assertCurrent) => writeAtomic(path.join(workingDir, RULES_FILE), content, assertCurrent),
    readCarryover: (workingDir) => fs.readFile(path.join(workingDir, BOT_V2_CARRYOVER_FILE), 'utf8')
      .catch((error: unknown) => { if (missing(error)) return null; throw error; }),
    writeCarryover: (workingDir, content, assertCurrent) => writeAtomic(path.join(workingDir, BOT_V2_CARRYOVER_FILE), content, assertCurrent),
    snapshot: async (workingDir, label, assertCurrent) => {
      assertCurrent?.();
      // Not before the project's .gitignore keeps credentials out; the rules go into a later version.
      if (!await isTeammateProjectIgnoreReady(workingDir)) return;
      assertCurrent?.();
      await createSnapshotDetailed(workingDir, { label, meta: { sessionId: 'bot-project', kind: 'manual' } });
    },
    automations: async (workingDir) => {
      // No file is no automations; a file that cannot be read must not look like none.
      try { await fs.stat(path.join(workingDir, ...PROJECT_AUTOMATION_REL_SEGMENTS)); } catch (error) {
        if (missing(error)) return [];
        throw error;
      }
      const loader = await ports.loader();
      const configs = await loader.loadProjectSchedules(workingDir);
      if (!configs) throw new Error('AUTOMATIONS_UNREADABLE');
      const [schedules, guarded] = await Promise.all([
        projectSchedules(workingDir, await ports.scheduler()),
        loader.listGuardedConfigIds(workingDir),
      ]);
      return configs.map(config => {
        const matched = schedules.find(schedule => schedule.projectConfigId === config.id);
        return {
          config: config as unknown as { id: string } & Record<string, unknown>,
          paused: matched?.status === 'paused',
          scheduled: matched !== undefined,
          blocked: guarded.has(config.id),
        };
      });
    },
    upsertAutomation: async (workingDir, config, assertCurrent, options) => {
      assertCurrent?.();
      const loader = await ports.loader();
      assertCurrent?.();
      await loader.upsertSchedule(workingDir, config as unknown as ProjectScheduleConfig, {
        keepUnreadable: true,
        ...(assertCurrent ? { assertCurrent } : {}),
        ...(options?.paused !== undefined ? { paused: options.paused } : {}),
      });
    },
    blockAutomation: async (workingDir, configId, assertCurrent) => {
      assertCurrent?.();
      const loader = await ports.loader();
      assertCurrent?.();
      await loader.blockSchedule(workingDir, configId, assertCurrent ? { assertCurrent } : undefined);
    },
    removeAutomation: async (workingDir, configId, assertCurrent) => {
      assertCurrent?.();
      const loader = await ports.loader();
      assertCurrent?.();
      await loader.removeSchedule(workingDir, configId, assertCurrent ? { assertCurrent } : undefined);
    },
    setAutomationPaused: async (workingDir, configId, paused, assertCurrent) => {
      assertCurrent?.();
      const scheduler = await ports.scheduler();
      assertCurrent?.();
      const target = (await projectSchedules(workingDir, scheduler)).find(schedule => schedule.projectConfigId === configId);
      assertCurrent?.();
      if (!target) throw new Error(`AUTOMATION_NOT_FOUND:${configId}`);
      const canPause = target.status === 'active'
        || (target.status === 'expired' && (target.recurring || target.lastFiredAt === undefined));
      if (paused && canPause) await scheduler.pause(target.id);
      else if (!paused && target.status === 'paused') await scheduler.resume(target.id);
    },
  };
}
