import type { AgentKind } from '@cindy/model-providers';
import { deviceAvailableModelCatalog } from '../../../desktop/src/main/maker-ipc/orcaProviderRoutingContext.js';
import {
  readDeviceProviderCatalog,
  readRemoteProviderRoute,
} from '../../../desktop/src/main/remote-agent/controller/deviceCatalog.js';
import { RemoteAgentRunClient, remoteAgentInvoker } from '../../../desktop/src/main/remote-agent/controller/runClient.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { createHostDeviceLink } from '../device-link.js';

type AgentDeviceLink = Pick<ReturnType<typeof createHostDeviceLink>,
  'listAccountDevices' | 'captureRemoteAgentAccess' | 'invokeRemoteAgent'>;

export function createHostScheduleAgentLocation(getLink: () => AgentDeviceLink | null) {
  const link = () => {
    const current = getLink();
    if (!current) throwIpcError('PRECONDITION_FAILED', 'The Host Device Link is unavailable');
    return current;
  };

  async function readDevice(deviceId: string) {
    const current = link();
    const assertAccess = current.captureRemoteAgentAccess(deviceId);
    const { devices } = await current.listAccountDevices();
    assertAccess();
    const device = devices.find(device => device.deviceId === deviceId && !device.isSelf);
    if (!device || !device.controlEnabled || !device.remoteControlEnabled)
      throwIpcError('PERMISSION_DENIED', 'The selected computer is unavailable for remote control');
    if (!device.online) throwIpcError('DEVICE_LINK_DEVICE_OFFLINE', 'The selected computer is offline');
    const invoke = (peer: string, channel: string, args: unknown[]) =>
      current.invokeRemoteAgent(peer, channel, args, { beforeDispatch: assertAccess });
    return { invoke, assertAccess };
  }

  return {
    async locations() {
      const { devices } = await link().listAccountDevices();
      return devices.filter(device => !device.isSelf && device.online && device.controlEnabled && device.remoteControlEnabled)
        .map(device => ({ agentDeviceId: device.deviceId, name: device.name }));
    },
    async listModels(deviceId: string, agent?: AgentKind) {
      const { invoke, assertAccess } = await readDevice(deviceId);
      const caps = await RemoteAgentRunClient.caps(remoteAgentInvoker(deviceId, invoke));
      assertAccess();
      if (caps.virtualWorkspace !== true) throwIpcError('UNSUPPORTED_CAPABILITY', 'Update Cindy on the Agent computer');
      const available = caps.agents.filter(agent => agent.available).map(agent => agent.kind);
      const { views } = await readDeviceProviderCatalog(invoke, deviceId);
      assertAccess();
      return deviceAvailableModelCatalog(views, available, agent);
    },
    async readProvider(route: Parameters<typeof readRemoteProviderRoute>[0]) {
      const { invoke, assertAccess } = await readDevice(route.agentDeviceId);
      const result = await readRemoteProviderRoute(route, invoke);
      assertAccess();
      return result.provider;
    },
  };
}
