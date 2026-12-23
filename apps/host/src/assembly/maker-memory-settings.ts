import type { createHostAgentGraph } from '../agent/runtime.js';
import type { createHostMemoryManager } from '../agent/memory.js';
import type { MakerMemorySettingsDeps } from '../ipc-bindings/maker-memory-settings.js';
import type { HostTaskWriteAdmissionDeps } from '../agent/provisional-session-commit.js';

export function assembleMakerMemorySettings(ports: {
  taskWriteAdmission: HostTaskWriteAdmissionDeps;
  profileDir: string;
  onChanged: () => void;
  getGraph: () => ReturnType<typeof createHostAgentGraph> | null;
  getManager: () => ReturnType<typeof createHostMemoryManager> | null;
}): MakerMemorySettingsDeps {
  return {
    memorySettings: {
      ...ports.taskWriteAdmission,
      profileDir: ports.profileDir,
      onChanged: ports.onChanged,
      getRuntime: () => {
        const graph = ports.getGraph();
        const makerMemory = graph && ports.getManager();
        if (!graph || !makerMemory) return null;
        const restart = graph.deferredCodexRestart;
        return { maker: graph.maker, manager: makerMemory, codex: {
          setMemory: (enabled, options) => graph.codex?.setMemory(enabled, options)
            ?? Promise.resolve({ effective: 'next-session' }),
          schedule: (reason, apply) => restart.schedule(reason, apply),
          isPending: () => restart.isPending(),
          flushBeforeLocalCodexSessionStart: () => restart.flushBeforeLocalCodexSessionStart(),
        } };
      },
    },
  };
}

export { createMemoryMaintenanceCore as assembleMemoryMaintenance } from '../agent/maintenance/memoryMaintenanceCore.js';
