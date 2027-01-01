import { startAgentProcessPriorityWatcher } from '../../../desktop/src/main/agent-process-priority.js';
import { listDetachedCommandGroups, listRegisteredAgentProcessRoots } from '../../../desktop/src/main/process-monitor/codex-process-registry.js';

export function startHostProcessPriority() {
  return startAgentProcessPriorityWatcher({
    listTaskExecutorProcesses: listRegisteredAgentProcessRoots,
    listDetachedCommandGroups,
  });
}
