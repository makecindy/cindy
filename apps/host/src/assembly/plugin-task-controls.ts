import {
  hostTaskArchive,
  type HostPluginTaskControlPorts,
  type HostPluginTaskRuntimeControl,
} from '../plugins/pluginTaskControlsCore.js';

export function createHostPluginTaskControls(input: {
  sessionControl(): Pick<HostPluginTaskRuntimeControl, 'getSessionRuntime' | 'setSessionRuntime'>;
  pendingSwitch: HostPluginTaskRuntimeControl['readPendingSwitch'];
  updateSession(): Parameters<typeof hostTaskArchive>[0];
}): HostPluginTaskControlPorts {
  return {
    archive: hostTaskArchive((...args) => input.updateSession()(...args)),
    runtime: {
      getSessionRuntime: params => input.sessionControl().getSessionRuntime(params),
      setSessionRuntime: params => input.sessionControl().setSessionRuntime(params),
      readPendingSwitch: id => input.pendingSwitch(id),
    },
  };
}
