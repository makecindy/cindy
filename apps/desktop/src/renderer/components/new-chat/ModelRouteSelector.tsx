import {
  ModelSelector,
  ModelSelectorContent,
  type ModelMemoryAccessors,
  type ModelSelectorBaseProps,
  type ModelSelectorContentBaseProps,
} from './ModelSelector';
import { useModelRouteDevices } from '@/hooks/useModelRouteDevices';
import { agentDeviceModelMemoryAccessors } from '@/state/agentDeviceModelMemory';
import { modelCatalogKey } from '../../../shared/controlledModelCatalog';

interface ModelRouteContext {
  deviceId?: string;
  agentDeviceId?: string | null;
  sshRemote?: boolean;
  hostOnly?: boolean;
}

function useModelRouteOptions(
  { deviceId, agentDeviceId, sshRemote, hostOnly }: ModelRouteContext,
  modelMemory?: ModelMemoryAccessors,
) {
  const locations = useModelRouteDevices({
    controlledDeviceId: hostOnly ? undefined : deviceId ?? null,
    leadAgentDeviceId: agentDeviceId,
    sshRemote,
  });
  const remoteAgent = locations.devices ? {
    devices: locations.devices,
    selectedDeviceId: locations.leadAgentDeviceId,
    homeDeviceId: deviceId,
    catalogHostDeviceId: locations.catalogHostDeviceId,
    deviceModelMemory: agentDeviceModelMemoryAccessors,
  } : undefined;
  return {
    deviceId: modelCatalogKey(locations.devices ? locations.leadAgentDeviceId ?? deviceId : deviceId, locations.catalogHostDeviceId),
    remoteAgent,
    modelMemory: modelMemory ?? (remoteAgent?.selectedDeviceId
      ? agentDeviceModelMemoryAccessors(remoteAgent.selectedDeviceId)
      : undefined),
  };
}

export function ModelRouteSelector({ agentDeviceId, sshRemote, deviceId, hostOnly, ...props }:
  Omit<ModelSelectorBaseProps, 'deviceId'> & ModelRouteContext) {
  const options = useModelRouteOptions({ deviceId, agentDeviceId, sshRemote, hostOnly }, props.modelMemory);
  return <ModelSelector {...props} {...options} />;
}

export function ModelRouteSelectorContent({ agentDeviceId, sshRemote, deviceId, hostOnly, ...props }:
  Omit<ModelSelectorContentBaseProps, 'deviceId'> & ModelRouteContext) {
  const options = useModelRouteOptions({ deviceId, agentDeviceId, sshRemote, hostOnly }, props.modelMemory);
  return <ModelSelectorContent {...props} {...options} />;
}
