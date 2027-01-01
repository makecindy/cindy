import type { Maker } from '@cindy/maker-core';
import { isMemoryTidyCadence, type GlobalMemoryTidyCoordinator } from './globalMemoryTidy.js';
import { isValidTidyRunId } from './memoryTidyChangesCore.js';
import { noteUserTokenRequest } from '../maker-host/tokenRefreshBackoff.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export function createMemoryTaskCore(deps: {
  getMaker(): Pick<Maker, 'resetAgentMemory'>;
  getCoordinator(): GlobalMemoryTidyCoordinator | Promise<GlobalMemoryTidyCoordinator>;
  onReset?(kind: 'claude-code' | 'codex'): void;
  assertCurrent?(): void;
}) {
  return {
    async reset(agentKind: unknown) {
      if (agentKind !== 'claude-code' && agentKind !== 'codex') {
        throwIpcError('INVALID_PARAMS', `agentKind required (claude-code | codex), got ${String(agentKind)}`);
      }
      deps.onReset?.(agentKind);
      deps.assertCurrent?.();
      return deps.getMaker().resetAgentMemory(agentKind, deps.assertCurrent);
    },
    async status() {
      const coordinator = await deps.getCoordinator();
      deps.assertCurrent?.();
      const result = await coordinator.getStatus();
      deps.assertCurrent?.();
      return result;
    },
    async setCadence(cadence: unknown) {
      if (cadence !== null && !isMemoryTidyCadence(cadence)) throwIpcError('INVALID_ARGUMENT', 'invalid memory tidy cadence');
      const coordinator = await deps.getCoordinator();
      deps.assertCurrent?.();
      return coordinator.setCadence(cadence);
    },
    async run() {
      const coordinator = await deps.getCoordinator();
      deps.assertCurrent?.();
      noteUserTokenRequest();
      return coordinator.run({ manual: true });
    },
    async runDetail(runId: unknown) {
      if (!isValidTidyRunId(runId)) throwIpcError('INVALID_ARGUMENT', 'invalid memory tidy run id');
      const coordinator = await deps.getCoordinator();
      deps.assertCurrent?.();
      const result = await coordinator.getRunChangeDetail(runId);
      deps.assertCurrent?.();
      return result;
    },
    async undoRun(runId: unknown) {
      if (!isValidTidyRunId(runId)) throwIpcError('INVALID_ARGUMENT', 'invalid memory tidy run id');
      const coordinator = await deps.getCoordinator();
      deps.assertCurrent?.();
      const result = await coordinator.undoRun(runId);
      deps.assertCurrent?.();
      return result;
    },
  };
}
