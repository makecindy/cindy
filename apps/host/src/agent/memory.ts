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

export function refreshHostMakerMemorySettings(manager: ReturnType<typeof createHostMemoryManager>, profileDir: string, ownerId: string) {
  if (getActiveAppSession().dataOwnerId !== ownerId || isAppSessionBoundaryPending()) return;
  const settings = readHostMemorySettings(ownerScopedPath(profileDir, ownerId), ownerId);
  if ((settings?.maker === true) === manager.isEnabled()) return;
  if (settings?.maker) void manager.enable({ skipAgentSync: true });
  else void manager.disable();
}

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
