import { useControlledRemotePluginEngines } from '@/session/pluginEngines';

export function useNewSessionRemotePluginEngines({
  eligible,
  pickerOpen,
  ...input
}: Omit<Parameters<typeof useControlledRemotePluginEngines>[0], 'enabled' | 'discoverAll' | 'refreshOnDiscoveryOpen'> & {
  eligible: boolean;
  pickerOpen: boolean;
}) {
  return useControlledRemotePluginEngines({
    ...input,
    enabled: eligible && (pickerOpen || !!input.keepDeviceIds?.length),
    discoverAll: eligible && pickerOpen,
    refreshOnDiscoveryOpen: true,
  });
}
