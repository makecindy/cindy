import { createSnapshotDetailed } from '../git-snapshot/gitSnapshotService.js';
import { isTeammateProjectIgnoreReady } from './botProjectGitignore.js';
import { createGlobalMemoryTidyCoordinator, type GlobalMemoryTidyCoordinatorDeps } from './globalMemoryTidy.js';
import { countHumanMessagesSince, hasConcurrentTeammateActivity, hasRunningTeammateTask } from './memoryTidyQueriesCore.js';
import { executeGlobalTidyPrompt, type TidyTurnResources } from './memoryTidyTurnCore.js';

interface TidyRuntimePorts {
  readOwnerRoot(): string;
  assertCurrent(root: string): void;
  assertWritable?(): void;
  listLocalTeammates: GlobalMemoryTidyCoordinatorDeps['listLocalTeammates'];
  getRunningSessionChecker?(): ((sessionId: string) => boolean) | null;
  globalSkillsDir: string;
  scheduled?: GlobalMemoryTidyCoordinatorDeps['scheduled'];
  tidyCindyMemory: NonNullable<GlobalMemoryTidyCoordinatorDeps['tidyCindyMemory']>;
  turn: Omit<TidyTurnResources, 'assertCurrent' | 'assertCleanupCurrent'>;
  log: NonNullable<GlobalMemoryTidyCoordinatorDeps['log']>;
}

export function createGlobalMemoryTidyRuntime(ports: TidyRuntimePorts) {
  return createGlobalMemoryTidyCoordinator({
    readOwnerRoot: ports.readOwnerRoot,
    assertCurrent(root) {
      ports.assertCurrent(root);
      ports.assertWritable?.();
    },
    listLocalTeammates: ports.listLocalTeammates,
    countHumanMessages: countHumanMessagesSince,
    hasConcurrentActivity: hasConcurrentTeammateActivity,
    hasRunningActivity(botId, workspace, excludeSessionId) {
      const checker = ports.getRunningSessionChecker?.();
      if (!checker) return Promise.resolve(true);
      return hasRunningTeammateTask(botId, workspace, checker, excludeSessionId);
    },
    globalSkillsDir: ports.globalSkillsDir,
    scheduled: ports.scheduled,
    tidyCindyMemory: ports.tidyCindyMemory,
    log: ports.log,
    executeTidyPrompt(input) {
      const root = ports.readOwnerRoot();
      return executeGlobalTidyPrompt({
        ...ports.turn,
        assertCurrent: ports.assertWritable,
        assertCleanupCurrent: () => ports.assertCurrent(root),
      }, input);
    },
    async snapshotTeammate(botId, workspace, label) {
      if (!await isTeammateProjectIgnoreReady(workspace)) return;
      ports.assertWritable?.();
      await createSnapshotDetailed(workspace, {
        label, meta: { sessionId: `bot-tidy-${botId}`, kind: 'manual' },
        ...(ports.assertWritable && { assertCurrent: ports.assertWritable }),
      });
    },
  });
}
