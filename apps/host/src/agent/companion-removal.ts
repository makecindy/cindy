import path from 'node:path';
import { lstat } from 'node:fs/promises';
import { eq } from 'drizzle-orm';
import { readBotDeletionSessions } from '../../../desktop/src/main/localDb/botDeletionSessions.js';
import { commitBotProfileDeletion } from '../../../desktop/src/main/localDb/botProfileDeletionStore.js';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import type { BotProfileDeletionSessionState } from '../../../desktop/src/main/localDb/client/tx/types.js';
import { removeRecentWorkdir } from '../../../desktop/src/main/localDb/ipc/recentWorkdirsCore.js';
import { botProfiles } from '../../../desktop/src/main/localDb/schema.js';
import { withSessionRouteLocks } from '../../../desktop/src/main/localDb/sessionRouteLock.js';
import { cleanupSessionRuntimeForTerminalStatus } from '../../../desktop/src/main/localDb/sessionRuntimeCleanup.js';
import { botProfileDir, removeBotProfileFolder } from '../../../desktop/src/main/maker-ipc/botProfileFolder.js';
import { withBotProfileLocks } from '../../../desktop/src/main/maker-ipc/botProfileLock.js';
import { teammateWorkspaceDir } from '../../../desktop/src/main/maker-ipc/botProjectMemory.js';
import type { ProjectAutomationLoader } from '../../../desktop/src/main/scheduler-host/project-automation-loader.js';

type Owner = { client: DbClient; userDataDir: string; assertCurrent(): void };

export function createHostCompanionRemoval(ports: {
  captureOwner(): Owner;
  deleteProjectSchedules: ProjectAutomationLoader['deleteProjectSchedules'];
  stopTask(id: string, assertCurrent: () => void): Promise<unknown>;
  closeTask(id: string): Promise<unknown>;
  withTaskInputSuspended<T>(ids: string[], work: () => Promise<T>): Promise<T>;
  tasksChanged(states: ReadonlyArray<BotProfileDeletionSessionState>): void;
  onProjectChanged(): void;
}) {
  return (botId: string, assertRetired: () => void) => withBotProfileLocks([botId], async () => {
    const owner = ports.captureOwner();
    const assertCurrent = () => {
      owner.assertCurrent();
      assertRetired();
    };
    assertCurrent();
    const [profile] = await owner.client.drizzle.select({ status: botProfiles.status })
      .from(botProfiles).where(eq(botProfiles.id, botId)).limit(1);
    assertCurrent();
    if (!profile || profile.status === 'deleting') return;

    // Shut down admission before waiting for task or scheduler cleanup. Keep the
    // archived profile until cleanup commits so startup can retry partial work.
    const at = Date.now();
    if (profile.status !== 'archived') await owner.client.tx('bots.retireCloudCopy', { botId, at });
    assertCurrent();
    const projectDir = teammateWorkspaceDir(owner.userDataDir, botId);
    await ports.deleteProjectSchedules(projectDir, {
      assertCurrent,
      async finish() {
        assertCurrent();
        // Scheduler deletion has settled any in-flight run that could add a task to this project.
        const { sessionIds, projectSessionIds } = await readBotDeletionSessions(owner.client.drizzle, owner.userDataDir, botId);
        const taskIds = [...sessionIds, ...projectSessionIds];
        // Ordinary project tasks can still accept input after the companion has lost authority.
        // Hold their queues through the terminal write, and drain before waiting for route locks.
        await ports.withTaskInputSuspended(taskIds, async () => {
          for (const id of taskIds) await ports.stopTask(id, assertCurrent);
          await withSessionRouteLocks(taskIds, async () => {
            for (const id of taskIds) {
              assertCurrent();
              await ports.closeTask(id);
            }
            assertCurrent();
            await removeRecentWorkdir(projectDir);
            // Removing a workspace symlink unlinks it. Refuse a redirected parent before entering
            // the managed teammate tree, since rm would otherwise traverse that parent.
            const parent = await lstat(path.dirname(botProfileDir(owner.userDataDir, botId))).catch(error => {
              if (error.code !== 'ENOENT') throw error;
              return null;
            });
            if (parent && !parent.isDirectory()) throw new Error('INVALID_TEAMMATE_HOME');
            assertCurrent();
            await removeBotProfileFolder(owner.userDataDir, botId);
            const result = await commitBotProfileDeletion({ botId, sessionIds, projectSessionIds, keepTaskHistory: true, assertCurrent });
            owner.assertCurrent();
            // Each task commits its own terminal state (blank tasks and hidden
            // lanes are soft-deleted as source='bot', interacted tasks become
            // archived desktop history, and project tasks retain their source).
            for (const state of result.sessionStates) {
              cleanupSessionRuntimeForTerminalStatus(state.id, state.status);
            }
            ports.tasksChanged(result.sessionStates);
          });
        });
        ports.onProjectChanged();
      },
    });
  });
}
