/** Owner-scoped runtime status. This binding never starts an agent to answer a read. */

import type { AgentKind, MemoryStatus } from '@cindy/maker-core';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcBinding, HostIpcResultFields, ResultFields } from './index.js';

export interface MakerMemoryDeps {
  readAgentMemoryStatus(agentKind: AgentKind): MemoryStatus | Promise<MemoryStatus> | null;
}

/** Use only status that can be read from the ready owner's runtime. */
export function createHostMemoryStatusReader(ports: {
  getRuntime(): {
    instances: Partial<Record<AgentKind, unknown>>;
    codex: { readAppliedMemoryStatus(): MemoryStatus | null } | null;
    maker: { getAgentMemoryStatus(kind: AgentKind): Promise<MemoryStatus> };
  } | null;
  hasMemoryManager(): boolean;
}): MakerMemoryDeps['readAgentMemoryStatus'] {
  return agentKind => {
    const runtime = ports.getRuntime();
    if (!runtime?.instances[agentKind] || !ports.hasMemoryManager()) return null;
    if (agentKind === 'codex') return runtime.codex?.readAppliedMemoryStatus() ?? null;
    return runtime.maker.getAgentMemoryStatus(agentKind);
  };
}

export function makerMemoryIpcBindings(deps: MakerMemoryDeps): Record<string, HostIpcBinding> {
  return {
    'maker:memory:get': async ([agentKind]) => {
      if (agentKind !== 'claude-code' && agentKind !== 'codex' && agentKind !== 'pi') {
        throwIpcError(
          'INVALID_PARAMS',
          `agentKind required (claude-code | codex | pi), got ${String(agentKind)}`,
        );
      }
      const status = await deps.readAgentMemoryStatus(agentKind);
      if (!status) throwIpcError('PRECONDITION_FAILED', 'Agent memory status is not available');
      return status;
    },
  };
}

const MEMORY_STATUS_FIELDS = {
  enabled: 'required',
  source: 'required',
  stats: 'optional',
} as const satisfies ResultFields<MemoryStatus>;

const MEMORY_STATS_FIELDS = {
  entryCount: 'optional',
  sizeBytes: 'optional',
  storagePath: 'optional',
} as const satisfies ResultFields<NonNullable<MemoryStatus['stats']>>;

export const MAKER_MEMORY_RESULT_FIELDS: HostIpcResultFields = {
  'maker:memory:get': {
    result: MEMORY_STATUS_FIELDS,
    'result.stats': MEMORY_STATS_FIELDS,
  },
};
