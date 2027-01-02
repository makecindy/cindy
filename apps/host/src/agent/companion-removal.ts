import path from 'node:path';
import { lstat } from 'node:fs/promises';
import { eq } from 'drizzle-orm';
import type { CompanionDeletionDisposition } from '../../../desktop/src/shared/companionCloud.js';
import { readBotDeletionSessions } from '../../../desktop/src/main/localDb/botDeletionSessions.js';
import { commitBotProfileDeletion } from '../../../desktop/src/main/localDb/botProfileDeletionStore.js';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import type { BotProfileDeletionSessionState } from '../../../desktop/src/main/localDb/client/tx/types.js';
import { removeRecentWorkdir } from '../../../desktop/src/main/localDb/ipc/recentWorkdirsCore.js';
import { botProfiles } from '../../../desktop/src/main/localDb/schema.js';
import { withSessionRouteLocks } from '../../../desktop/src/main/localDb/sessionRouteLock.js';
import { cleanupSessionRuntimeForTerminalStatus } from '../../../desktop/src/main/localDb/sessionRuntimeCleanup.js';
import { botProfileDir, removeBotProfileFolder } from '../../../desktop/src/main/maker-ipc/botProfileFolder.js';
import {
  promoteBotWorkspaceToProject,
  registerRetainedBotProject,
} from '../../../desktop/src/main/maker-ipc/botDeleteProjectCore.js';
import { withBotProfileLocks } from '../../../desktop/src/main/maker-ipc/botProfileLock.js';
import { teammateWorkspaceDir } from '../../../desktop/src/main/maker-ipc/botProjectMemory.js';
import type { ProjectAutomationLoader } from '../../../desktop/src/main/scheduler-host/project-automation-loader.js';

type Owner = { client: DbClient; userDataDir: string; assertCurrent(): void };

export function publishRemovedTasks(publish: (event: {
  type: 'session_changed'; action: 'update'; sessionId: string; patch: object;
} & Pick<BotProfileDeletionSessionState, 'status'>) => unknown) {
  return (states: ReadonlyArray<BotProfileDeletionSessionState>) => {
    for (const { id, status, source } of states) publish({ type: 'session_changed', action: 'update', sessionId: id, status, patch: { status, source } });
  };
}

export function createHostCompanionRemoval(ports: {
  captureOwner(): Owner;
  deleteProjectSchedules: ProjectAutomationLoader['deleteProjectSchedules'];
  migrateProjectSchedules?: ProjectAutomationLoader['migrateProjectSchedules'];
  stopTask(id: string, assertCurrent: () => void): Promise<unknown>;
  closeTask(id: string): Promise<unknown>;
  withTaskInputSuspended<T>(ids: string[], work: () => Promise<T>): Promise<T>;
  tasksChanged(states: ReadonlyArray<BotProfileDeletionSessionState>): void;
  onProjectChanged(): void;
  closeMemory(directory: string): void;
  cleanupIm?(botId: string, assertCurrent: () => void): Promise<void>;
  imports: {
    prepare(botId: string): Promise<void>;
    finish(ownerRoot: string, botId: string, assertCurrent: () => void): Promise<void>;
  };
}) {
  return (botId: string, disposition: CompanionDeletionDisposition, assertRetired: () => void) => withBotProfileLocks([botId], async () => {
    const owner = ports.captureOwner();
    const assertCurrent = () => {
      owner.assertCurrent();
      assertRetired();
    };
    assertCurrent();
    const [profile] = await owner.client.drizzle.select({ status: botProfiles.status, displayName: botProfiles.displayName })
      .from(botProfiles).where(eq(botProfiles.id, botId)).limit(1);
    assertCurrent();
    if (!profile) {
      await ports.cleanupIm?.(botId, assertCurrent);
      return;
    }
    if (profile.status === 'deleting') return;

    const keepLocalProject = disposition === 'keep_project';
    const at = Date.now();
    if (profile.status !== 'archived') await owner.client.tx('bots.retireCloudCopy', { botId, at });
    assertCurrent();
    await ports.cleanupIm?.(botId, assertCurrent);
    assertCurrent();
    await ports.imports.prepare(botId);
    assertCurrent();
    const projectDir = teammateWorkspaceDir(owner.userDataDir, botId);
    const removeFolder = async () => {
      ports.closeMemory(botProfileDir(owner.userDataDir, botId));
      await removeBotProfileFolder(owner.userDataDir, botId);
    };

    const finalize = async () => {
      assertCurrent();
      const { sessionIds, ownedSessionIds, projectSessionIds, sessionWorktreePaths } = await readBotDeletionSessions(owner.client.drizzle, owner.userDataDir, botId);
      const taskIds = [...new Set([...sessionIds, ...projectSessionIds])];
      let retainedProjectDir: string | null = null;
      await ports.withTaskInputSuspended(taskIds, async () => {
        for (const id of taskIds) await ports.stopTask(id, assertCurrent);
        await withSessionRouteLocks(taskIds, async () => {
          for (const id of taskIds) {
            assertCurrent();
            await ports.closeTask(id);
          }
          assertCurrent();
          if (keepLocalProject) {
            ports.closeMemory(botProfileDir(owner.userDataDir, botId));
            const promoted = await promoteBotWorkspaceToProject({
              ownerRoot: owner.userDataDir,
              botId,
              displayName: profile.displayName,
              assertCurrent,
              sessionWorktreePaths,
            });
            retainedProjectDir = promoted.retainedProjectDir;
          } else {
            await removeRecentWorkdir(projectDir);
          }
          const parent = await lstat(path.dirname(botProfileDir(owner.userDataDir, botId))).catch(error => {
            if (error.code !== 'ENOENT') throw error;
            return null;
          });
          if (parent && !parent.isDirectory()) throw new Error('INVALID_TEAMMATE_HOME');
          assertCurrent();
          if (!keepLocalProject) await removeFolder();
          if (keepLocalProject && retainedProjectDir) {
            await registerRetainedBotProject({
              oldProjectDir: projectDir,
              retainedProjectDir,
              displayName: profile.displayName,
              assertCurrent,
            });
            if (ports.migrateProjectSchedules) {
              await ports.migrateProjectSchedules(projectDir, retainedProjectDir, assertCurrent);
            }
          }
          const result = await commitBotProfileDeletion({
            botId,
            sessionIds: ownedSessionIds,
            projectSessionIds,
            keepTaskHistory: keepLocalProject,
            ...(keepLocalProject ? {
              preserveProjectSessions: true,
              oldProjectDir: projectDir,
              retainedProjectDir: retainedProjectDir ?? undefined,
            } : {}),
            assertCurrent,
          });
          owner.assertCurrent();
          for (const state of result.sessionStates) {
            cleanupSessionRuntimeForTerminalStatus(state.id, state.status);
          }
          ports.tasksChanged(result.sessionStates);
          if (keepLocalProject) {
            owner.assertCurrent();
            await removeFolder();
          }
        });
      });
      ports.onProjectChanged();
      await ports.imports.finish(owner.userDataDir, botId, owner.assertCurrent).catch(() => owner.assertCurrent());
    };

    if (keepLocalProject) {
      await finalize();
    } else {
      await ports.deleteProjectSchedules(projectDir, {
        assertCurrent,
        finish: finalize,
      });
    }
  });
}
