import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { Maker } from '@cindy/maker-core';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createGlobalMemoryTidyCoordinator, type GlobalMemoryTidyCoordinatorDeps } from '../../../../desktop/src/main/maker-ipc/globalMemoryTidy.js';
import { listLocalTeammatesForTidy, countHumanMessagesSince, hasConcurrentTeammateActivity, hasRunningTeammateTask, type TidyProfileResources } from '../../../../desktop/src/main/maker-ipc/memoryTidyQueriesCore.js';
import { executeGlobalTidyPrompt, type TidyTurnResources } from '../../../../desktop/src/main/maker-ipc/memoryTidyTurnCore.js';
import { createMemoryTaskCore } from '../../../../desktop/src/main/maker-ipc/memoryTaskCore.js';
import { admittedOperation, type AdmissionLease, type DomainAdmission } from './admissionCore.js';

export interface MemoryMaintenanceResources {
  getMaker(): Pick<Maker, 'resetAgentMemory'>;
  profiles: TidyProfileResources;
  turn: Omit<TidyTurnResources, 'assertCurrent' | 'assertCleanupCurrent'>;
  tidy: Pick<GlobalMemoryTidyCoordinatorDeps, 'readOwnerRoot' | 'assertCurrent' | 'globalSkillsDir' | 'snapshotTeammate' | 'log'>;
}

export function createMemoryResetCore(admission: DomainAdmission | undefined, getMaker: MemoryMaintenanceResources['getMaker']) {
  return admittedOperation(admission, 'maker:memory:reset', async (lease, kind: unknown) => {
    if (kind !== 'claude-code' && kind !== 'codex') {
      throwIpcError('INVALID_PARAMS', `agentKind required (claude-code | codex), got ${String(kind)}`);
    }
    const maker = getMaker();
    lease.assertCurrent();
    return maker.resetAgentMemory(kind, () => lease.assertCurrent());
  });
}

export function createMemoryMaintenanceCore(admission: DomainAdmission | undefined, resources: MemoryMaintenanceResources) {
  const active = new AsyncLocalStorage<AdmissionLease>();
  const coordinator = createGlobalMemoryTidyCoordinator({
    ...resources.tidy,
    listLocalTeammates: () => {
      const root = resources.tidy.readOwnerRoot();
      if (!root) throw new Error('Account not ready');
      return listLocalTeammatesForTidy(root, resources.profiles);
    },
    countHumanMessages: countHumanMessagesSince,
    hasConcurrentActivity: hasConcurrentTeammateActivity,
    hasRunningActivity(botId, workspace, excludeSessionId) {
      const maker = resources.turn.getMaker() as {
        getSession?(sessionId: string): {
          isTurnRunning(): boolean;
          hasUnsettledTurn?: () => boolean;
          listBackgroundTasks?: () => readonly unknown[];
        } | undefined;
      } | null;
      if (!maker || typeof maker.getSession !== 'function') return Promise.resolve(true);
      return hasRunningTeammateTask(
        botId,
        workspace,
        (sessionId) => {
          const session = maker.getSession!(sessionId);
          return session?.isTurnRunning() === true
            || (typeof session?.hasUnsettledTurn === 'function' && session.hasUnsettledTurn())
            || (typeof session?.listBackgroundTasks === 'function' && session.listBackgroundTasks().length > 0);
        },
        excludeSessionId,
      );
    },
    executeTidyPrompt: input => {
      const root = resources.tidy.readOwnerRoot();
      if (!root) throw new Error('Account not ready');
      const lease = active.getStore();
      const assertCleanupCurrent = () => resources.tidy.assertCurrent(root);
      return executeGlobalTidyPrompt({
        ...resources.turn,
        assertCurrent: () => { lease?.assertCurrent(); assertCleanupCurrent(); },
        assertCleanupCurrent,
      }, input);
    },
    assertCurrent(root) {
      active.getStore()?.assertCurrent();
      resources.tidy.assertCurrent(root);
    },
  });
  const memory = createMemoryTaskCore({
    getMaker: resources.getMaker, getCoordinator: () => coordinator, assertCurrent: () => active.getStore()?.assertCurrent(),
  });
  return {
    'maker:memory:reset': createMemoryResetCore(admission, resources.getMaker),
    'maker:memory:tidy-status': admittedOperation(admission, 'maker:memory:tidy-status', (lease) => active.run(lease, memory.status)),
    'maker:memory:tidy-run': admittedOperation(admission, 'maker:memory:tidy-run', (lease) => active.run(lease, memory.run)),
    'maker:memory:tidy-run-detail': admittedOperation(admission, 'maker:memory:tidy-run-detail', (lease, runId: unknown) =>
      active.run(lease, () => memory.runDetail(runId))),
    'maker:memory:tidy-run-undo': admittedOperation(admission, 'maker:memory:tidy-run-undo', (lease, runId: unknown) =>
      active.run(lease, () => memory.undoRun(runId))),
    'maker:memory:tidy-set-cadence': admittedOperation(admission, 'maker:memory:tidy-set-cadence', (lease, cadence: unknown) =>
      active.run(lease, () => memory.setCadence(cadence))),
  };
}
