import {
  hostTaskArchive,
  hostTaskRestore,
  type HostPluginTaskControlPorts,
  type HostPluginTaskRuntimeControl,
} from '../plugins/pluginTaskControlsCore.js';

export function createHostPluginTaskControls(input: {
  sessionControl(): Pick<HostPluginTaskRuntimeControl, 'getSessionRuntime' | 'setSessionRuntime'>
    & { applyPendingAgentSwitch(taskId: string): Promise<unknown> };
  pendingSwitch: HostPluginTaskRuntimeControl['readPendingSwitch'];
  runtimeProfiles: HostPluginTaskRuntimeControl['readRuntimeProfiles'];
  updateSession(): Parameters<typeof hostTaskArchive>[0];
}): HostPluginTaskControlPorts {
  const update: Parameters<typeof hostTaskArchive>[0] = (...args) => input.updateSession()(...args);
  return {
    archive: hostTaskArchive(update),
    restore: hostTaskRestore(update),
    runtime: {
      getSessionRuntime: params => input.sessionControl().getSessionRuntime(params),
      setSessionRuntime: params => input.sessionControl().setSessionRuntime(params),
      readPendingSwitch: id => input.pendingSwitch(id),
      async applyPendingSwitch(id) { await input.sessionControl().applyPendingAgentSwitch(id); },
      readRuntimeProfiles: id => input.runtimeProfiles(id),
    },
  };
}
