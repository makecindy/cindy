import { useCallback } from "react";
import { useDeviceLink } from "@/device-link/DeviceLinkContext";
import { useControlledRemotePluginEngines, usePluginEngines } from "@/session/pluginEngines";
import type { RemoteAgentCatalog } from "@/session/remoteAgentCatalogs";

export function usePluginPickerEngines(options: {
  maker: Parameters<typeof usePluginEngines>[0];
  deviceId: string;
  pickerOpen: boolean;
  activePlugin: boolean;
  activeDeviceId: string | null;
  allowRemote: boolean;
  pushRefreshActive: boolean;
  remoteCatalogs: readonly RemoteAgentCatalog[];
}) {
  const { maker, deviceId, pickerOpen, activePlugin, activeDeviceId, allowRemote, pushRefreshActive, remoteCatalogs } = options;
  const { invoke, connectionEpoch } = useDeviceLink();
  const local = usePluginEngines(maker, deviceId, pickerOpen || activePlugin, pushRefreshActive);
  const remote = useControlledRemotePluginEngines({
    controlledDeviceId: deviceId,
    enabled: allowRemote && (pickerOpen || !!activeDeviceId),
    discoverAll: pickerOpen,
    keepDeviceIds: activeDeviceId ? [activeDeviceId] : [],
    remoteCatalogs,
    pushRefreshActive,
    invoke,
    connectionEpoch,
  });
  const refresh = useCallback(() => {
    local.refresh();
    if (allowRemote) remote.refresh();
  }, [local.refresh, remote.refresh, allowRemote]);
  return { engines: allowRemote ? [...local.engines, ...remote.engines] : local.engines, refresh };
}
