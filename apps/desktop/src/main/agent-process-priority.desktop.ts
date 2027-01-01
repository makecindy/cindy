import { app } from 'electron';

import { engineRoot } from './agent-binaries/managed-root.js';
import {
  startAgentProcessPriorityWatcher,
  type AgentProcessPriorityWatcher,
  type AgentProcessSources,
} from './agent-process-priority.js';
import { createLogger } from './logger.js';
import { registerEngineRootMarkers, registerUserDataMarkers } from './process-monitor/agent-scan.js';

export function startDesktopAgentProcessPriorityWatcher(
  sources: AgentProcessSources = {},
): AgentProcessPriorityWatcher {
  try {
    registerUserDataMarkers(app.getPath('userData'));
    try {
      registerEngineRootMarkers(engineRoot());
    } catch {
      registerEngineRootMarkers('');
    }
  } catch (err) {
    createLogger('agent-process-priority').warn('userData marker registration failed; static brand markers only', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  return startAgentProcessPriorityWatcher(sources);
}
