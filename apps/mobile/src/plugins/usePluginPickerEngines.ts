import { useMemo } from "react";
import { useDeviceLink } from "@/device-link/DeviceLinkContext";
import { useControlledRemotePluginEngines, usePluginEngines } from "@/session/pluginEngines";
import type { RemoteAgentCatalog } from "@/session/remoteAgentCatalogs";

export const ALL_PLUGIN_PICKER_AGENTS = ["claude-code", "codex", "pi"] as const;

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
  const local = usePluginEngines(maker, deviceId, pickerOpen || activePlugin, pushRefreshActive, connectionEpoch);
  const remote = useControlledRemotePluginEngines({
    controlledDeviceId: deviceId,
    enabled: allowRemote && (pickerOpen || !!activeDeviceId),
    discoverAll: pickerOpen,
    refreshOnDiscoveryOpen: true,
    keepDeviceIds: activeDeviceId ? [activeDeviceId] : [],
    remoteCatalogs,
    pushRefreshActive,
    invoke,
    connectionEpoch,
  });
  const engines = useMemo(
    () => (allowRemote ? [...local.engines, ...remote.engines] : local.engines),
    [allowRemote, local.engines, remote.engines],
  );
  return { engines, refresh: local.refresh };
}
