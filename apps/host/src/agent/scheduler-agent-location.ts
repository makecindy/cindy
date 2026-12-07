import type { AgentKind } from '@cindy/model-providers';
import { deviceAvailableModelCatalog } from '../../../desktop/src/main/maker-ipc/orcaProviderRoutingContext.js';
import {
  readDeviceProviderCatalog,
  readRemoteProviderRoute,
  resolveRemoteProviderRoute,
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
    const invoke = (peer: string, channel: string, args: unknown[], options?: {
      beforeDispatch?: () => void;
      cancelBeforeWrite?: AbortSignal;
      liveProviderMetadata?: true;
    }) => current.invokeRemoteAgent(peer, channel, args, {
      beforeDispatch: () => {
        assertAccess();
        options?.beforeDispatch?.();
      },
      noResultCache: options?.liveProviderMetadata,
      cancelBeforeWrite: options?.cancelBeforeWrite,
    });
    return { invoke, assertAccess };
  }

  async function readAvailableAgents(deviceId: string, device: Awaited<ReturnType<typeof readDevice>>, runtimeSelection = false) {
    const caps = await RemoteAgentRunClient.caps(remoteAgentInvoker(deviceId, device.invoke));
    device.assertAccess();
    if (caps.virtualWorkspace !== true) throwIpcError('UNSUPPORTED_CAPABILITY', 'Update Cindy on the Agent computer');
    if (runtimeSelection && caps.runtimeSelectionReceipt !== true)
      throwIpcError('UNSUPPORTED_CAPABILITY', 'Update Cindy on the Agent computer before changing this task’s runtime settings');
    return caps.agents.filter(agent => agent.available).map(agent => agent.kind);
  }

  return {
    captureAccess: (deviceId: string) => link().captureRemoteAgentAccess(deviceId),
    async readRuntimeCatalog(deviceId: string, agentKind: AgentKind, model: string, providerId: string | null, runtimeSelection = false) {
      const device = await readDevice(deviceId);
      const available = await readAvailableAgents(deviceId, device, runtimeSelection);
      if (!available.includes(agentKind)) throwIpcError('UNSUPPORTED_CAPABILITY', 'The Agent is unavailable on the execution computer');
      const { invoke, assertAccess } = device;
      const catalog = await readDeviceProviderCatalog(invoke, deviceId, { live: true });
      assertAccess();
      if (catalog.stale) throwIpcError('PRECONDITION_FAILED', 'Live model permissions are unavailable');
      try {
        resolveRemoteProviderRoute({ agentDeviceId: deviceId, agentKind, model, providerId }, catalog);
      } catch {
        throwIpcError('MODEL_SELECTION_UNAVAILABLE', 'The execution computer does not offer this model and provider');
      }
      return catalog;
    },
    async locations() {
      const { devices } = await link().listAccountDevices();
      return devices.filter(device => !device.isSelf && device.online && device.controlEnabled && device.remoteControlEnabled)
        .map(device => ({ agentDeviceId: device.deviceId, name: device.name }));
    },
    async listModels(deviceId: string, agent?: AgentKind) {
      const device = await readDevice(deviceId);
      const available = await readAvailableAgents(deviceId, device);
      const { invoke, assertAccess } = device;
      const { views } = await readDeviceProviderCatalog(invoke, deviceId, { visibleOnly: true });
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
