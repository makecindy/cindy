import { useMemo } from 'react';
import { remoteProviderDisableKey } from '@cindy/model-providers';
import { useProviders } from '@/hooks/useProviders';

export function useRemoteProviderDisable() {
  const { disabledProviders, hiddenProviders, loading, refetch } = useProviders();
  return useMemo(() => ({
    available: !loading,
    isDisabled(deviceId: string, providerId: string): boolean {
      return disabledProviders?.[remoteProviderDisableKey(deviceId, providerId)] === true;
    },
    async setDisabled(deviceId: string, providerId: string, disabled: boolean): Promise<void> {
      await window.electronAPI.maker.setModelDisable({ kind: 'provider', providerId, remoteDeviceId: deviceId, disabled });
      await refetch();
    },
    isHidden(deviceId: string, providerId: string): boolean {
      return hiddenProviders?.[remoteProviderDisableKey(deviceId, providerId)] === true;
    },
    async setHidden(deviceId: string, providerId: string, hidden: boolean): Promise<void> {
      await window.electronAPI.maker.setModelDisable({ kind: 'provider-hidden', providerId, remoteDeviceId: deviceId, hidden });
      await refetch();
    },
  }), [disabledProviders, hiddenProviders, loading, refetch]);
}
