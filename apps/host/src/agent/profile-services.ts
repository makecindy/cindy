import { createHostMemoryManager, createHostMemoryMcpProviders } from './memory.ts';
import { createHostToolService } from './host-tools.js';
import { createHostProjectInfoUpdate } from '../project-info.js';
import { createHostRuntimePluginSettings } from './task-runtime-plugins.js';
import { requestHold, type ProfileHold } from './profile-hold.js';

export function bindHostProfileServices(queue: {
  profileHoldReason(): ProfileHold | null;
  profileHoldGeneration(): number;
}) {
  return {
    tools(options: Omit<Parameters<typeof createHostToolService>[0], 'profileHold' | 'profileHoldGeneration'>) {
      return createHostToolService({ ...options, profileHold: () => queue.profileHoldReason(),
        profileHoldGeneration: () => queue.profileHoldGeneration() });
    },
    memory(options: Omit<Parameters<typeof createHostMemoryManager>[0], 'profileHold'>) {
      const profileHold = () => requestHold(queue.profileHoldReason());
      const manager = createHostMemoryManager({ ...options, profileHold });
      return {
        manager, profileHold,
        providers(ports: Omit<Parameters<typeof createHostMemoryMcpProviders>[1], 'profileHold'>) {
          return createHostMemoryMcpProviders(manager, { ...ports, profileHold });
        },
      };
    },
    project(options: Omit<Parameters<typeof createHostProjectInfoUpdate>[0], 'profileHold'>) {
      return createHostProjectInfoUpdate({ ...options, profileHold: () => requestHold(queue.profileHoldReason()) });
    },
    plugins(options: Omit<Parameters<typeof createHostRuntimePluginSettings>[0], 'profileHold' | 'holdGeneration'>) {
      return createHostRuntimePluginSettings({ ...options, profileHold: () => queue.profileHoldReason(),
        holdGeneration: () => queue.profileHoldGeneration() });
    },
  };
}
