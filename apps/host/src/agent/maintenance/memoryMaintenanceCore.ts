import type { Maker } from '@cindy/maker-core';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createGlobalMemoryTidyCoordinator, type GlobalMemoryTidyCoordinatorDeps } from '../../../../desktop/src/main/maker-ipc/globalMemoryTidy.js';
import { listLocalTeammatesForTidy, countHumanMessagesSince, hasConcurrentTeammateActivity, type TidyProfileResources } from '../../../../desktop/src/main/maker-ipc/memoryTidyQueriesCore.js';
import { executeGlobalTidyPrompt, type TidyTurnResources } from '../../../../desktop/src/main/maker-ipc/memoryTidyTurnCore.js';
import { createMemoryTaskCore } from '../../../../desktop/src/main/maker-ipc/memoryTaskCore.js';
import { admittedOperation, type AdmissionLease, type DomainAdmission } from './admissionCore.js';

export interface MemoryMaintenanceResources {
  getMaker(): Pick<Maker, 'resetAgentMemory'>;
  profiles: TidyProfileResources;
  turn: Omit<TidyTurnResources, 'assertCurrent' | 'assertCleanupCurrent'>;
  tidy: Pick<GlobalMemoryTidyCoordinatorDeps, 'readOwnerRoot' | 'assertCurrent' | 'globalSkillsDir' | 'snapshotTeammate' | 'log'>;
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
    'maker:memory:reset': admittedOperation(admission, 'maker:memory:reset', (lease, kind: unknown) => active.run(lease, () => memory.reset(kind))),
    'maker:memory:tidy-status': admittedOperation(admission, 'maker:memory:tidy-status', (lease) => active.run(lease, memory.status)),
    'maker:memory:tidy-run': admittedOperation(admission, 'maker:memory:tidy-run', (lease) => active.run(lease, memory.run)),
    'maker:memory:tidy-set-cadence': admittedOperation(admission, 'maker:memory:tidy-set-cadence', (lease, cadence: unknown) =>
      active.run(lease, () => memory.setCadence(cadence))),
  };
}
