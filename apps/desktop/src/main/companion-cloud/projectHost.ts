/** Desktop ports for transferring a teammate's project. */
import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState.js';
import { createCompanionProjectIo } from './projectHostCore.js';
export { backupTeammateProject, teammateStoreMemoryDirs } from './projectHostCore.js';

const schedulerHost = () => import('../scheduler-host/index.desktop.js');

export function companionProjectIo() {
  return createCompanionProjectIo({
    prepareProject: async (botId, assertCurrent) => {
      const { prepareTeammateRoutineProject } = await import('../maker-ipc/botRoutineAutomations.js');
      return (await prepareTeammateRoutineProject(botId, ownerScopedUserDataPath(), assertCurrent)).workingDir;
    },
    loader: async () => (await schedulerHost()).getProjectAutomationLoader(),
    scheduler: async () => (await schedulerHost()).getScheduler(),
  });
}

/** The teammate arrived here: it becomes a V2 teammate now (idempotent through its receipt). */
export async function upgradeArrivedTeammate(botId: string): Promise<void> {
  const scope = activeOwnerScopeKey();
  const { migrateTeammateToV2 } = await import('../maker-ipc/botV2Migration.js');
  await migrateTeammateToV2(botId, ownerScopedUserDataPath(), () => {
    if (activeOwnerScopeKey() !== scope) throw new Error('OWNER_CHANGED');
  });
}
