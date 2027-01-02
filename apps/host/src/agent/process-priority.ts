import { startAgentProcessPriorityWatcher } from '../../../desktop/src/main/agent-process-priority.js';
import { createEventLoopLagMonitor } from '../../../desktop/src/main/diagnostics/eventLoopLagMonitorCore.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { listDetachedCommandGroups, listRegisteredAgentProcessRoots } from '../../../desktop/src/main/process-monitor/codex-process-registry.js';
import { setLagSource } from '../../../desktop/src/main/resource-governor/index.js';

export function startHostProcessPriority() {
  const stalls = createEventLoopLagMonitor({ logger: createLogger('event-loop-lag') });
  setLagSource(() => stalls.snapshot().lastLagAt);
  const watcher = startAgentProcessPriorityWatcher({
    listTaskExecutorProcesses: listRegisteredAgentProcessRoots,
    listDetachedCommandGroups,
  });
  return {
    tickOnce: watcher.tickOnce,
    stop() {
      stalls.stop();
      watcher.stop();
    },
  };
}
