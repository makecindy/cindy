/**
 * Maker Memory in the host process.
 *
 * The memory store is the same owner-scoped state Desktop uses
 * (`<userData>/owners/<key>/...`); the host only supplies the host-neutral ports
 * the shared factory asks for, so both processes read one truth.
 */

import { attachAgentsToMakerMemory, createMakerMemoryManagerForHost } from '@cindy/maker-core';
import { createLiziMcpProviders } from '../../../../packages/lizi-mcps/src/index.ts';

import { getActiveAppSession, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.ts';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { hostMemoryManagerPorts, type HostMemoryManagerPortInput } from './memory-manager-ports.js';
import { hostMemoryMcpPorts, type HostMemoryMcpPortInput } from './memory-mcp-ports.js';
import { readHostMemorySettings } from './memory-settings.js';
import { holdError, type ProfileHold } from './profile-hold.js';

export function createHostMemoryManager({ userDataDir, ownerId, review, profileHold, profileHoldGeneration }:
  Pick<HostMemoryManagerPortInput, 'userDataDir' | 'ownerId' | 'review'> &
  { profileHold?: () => ProfileHold | null; profileHoldGeneration?: () => number }) {
  const scope = getActiveAppSession();
  if (scope.dataOwnerId !== ownerId || isAppSessionBoundaryPending()) throw new Error('Memory owner is not ready');
  const manager = createMakerMemoryManagerForHost(hostMemoryManagerPorts({
    userDataDir,
    ownerId,
    generation: scope.generation,
    review,
    readEnabled: (ownerRoot) => ownerRoot !== null && readHostMemorySettings(ownerRoot, ownerId)?.maker === true,
  }));
  // Engine prompt injection can initialize a store and Pi compaction calls
  // manager.write(), which also opens its store here without going through MCP.
  if (profileHold) {
    const getStore = manager.getStore.bind(manager);
    manager.getStore = async (...args) => {
      const held = profileHold();
      if (held) throw holdError(held);
      const generation = profileHoldGeneration?.();
      const store = await getStore(...args);
      await manager.withWriteAdmission(() => {
        const hold = profileHold();
        if (hold) throw holdError(hold);
        if (generation !== profileHoldGeneration?.()) throw holdError('Profile ownership changed while repairing memory');
      }, () => store.repairDeferredIndexes());
      return store;
    };
  }
  return manager;
}

/** Refresh the manager projection without dispatching native memory updates. */
export function refreshHostMakerMemorySettings(manager: ReturnType<typeof createHostMemoryManager>, profileDir: string, ownerId: string) {
  if (getActiveAppSession().dataOwnerId !== ownerId || isAppSessionBoundaryPending()) return;
  const settings = readHostMemorySettings(ownerScopedPath(profileDir, ownerId), ownerId);
  if ((settings?.maker === true) === manager.isEnabled()) return;
  if (settings?.maker) void manager.enable({ skipAgentSync: true });
  else void manager.disable();
}

/**
 * The cindy_memory MCP server; Codex reaches it through the Host MCP bridge (mcp-runtime codexDeps), checked by codex-runtime.e2e.mjs.
 * The port bag is written out in memory-mcp-ports.ts, where `explicitPorts` is type-checked.
 */
export function createHostMemoryMcpProviders(
  manager: ReturnType<typeof createHostMemoryManager>,
  ports: HostMemoryMcpPortInput,
) {
  return createLiziMcpProviders({
    enabled: ['cindy_memory'],
    memory: hostMemoryMcpPorts(manager, ports),
  });
}

export { attachAgentsToMakerMemory };
