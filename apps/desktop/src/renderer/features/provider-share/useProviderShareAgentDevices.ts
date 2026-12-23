import { useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { providerSharePickerState } from '@cindy/device-link';

import { pluginEngineKeyFromProviderId } from '../../../shared/pluginEngines';
import { isProviderShareAgentDeviceId } from '../../../shared/providerShare';
import { providerShareAgentDeviceId } from './providerShareFormat';
import { useProviderShareDisplayNames } from './providerShareNames';
import { useProviderShareReceived, type ReceivedSnapshot } from './providerShareStore';
import { useControlledShareIds } from './useControlledShareIds';

export interface ProviderShareAgentDevice {
  deviceId: string;
  name: string;
}

export interface ProviderShareAgentDevices {
  devices: readonly ProviderShareAgentDevice[];
  pluginEngineDevices: readonly ProviderShareAgentDevice[];
  loaded: boolean;
  nameFor: (deviceId: string | null | undefined) => string | null;
  isKnown: (deviceId: string | null | undefined) => boolean;
  isReceived: (deviceId: string | null | undefined) => boolean;
}

export function useProviderShareAgentDevices(
  keepDeviceIds: readonly (string | null | undefined)[] = [],
  controlledDeviceId?: string | null,
  shares?: ReceivedSnapshot,
): ProviderShareAgentDevices {
  const { t } = useTranslation();
  const own = useProviderShareReceived();
  const { received, loaded, unreachable: rawUnreachable } = shares ?? own;
  const unreachable = controlledDeviceId && !shares ? undefined : rawUnreachable;
  const keepKey = keepDeviceIds.filter(isProviderShareAgentDeviceId).join('\n');
  const controlledShareIds = useControlledShareIds(controlledDeviceId, received);

  const named = useMemo(() => (unreachable ? [...received, ...unreachable] : received), [received, unreachable]);
  const byShare = useProviderShareDisplayNames(named, t);
  const names = useMemo(() => {
    const map = new Map<string, string>();
    for (const share of received) {
      const name = byShare.get(share.shareId) ?? '';
      map.set(providerShareAgentDeviceId(share.shareId), providerSharePickerState(share) === 'offline'
        ? t('providerShare.picker.offline', { name }) : name);
    }
    return map;
  }, [byShare, received, t]);
  const missingName = useCallback((deviceId: string) => {
    const share = unreachable?.find((item) => providerShareAgentDeviceId(item.shareId) === deviceId);
    if (share) return t('providerShare.picker.unreachable', { name: byShare.get(share.shareId) ?? '' });
    return loaded ? t('providerShare.picker.unavailable') : null;
  }, [byShare, loaded, t, unreachable]);

  const { devices, pluginEngineDevices } = useMemo(() => {
    const keep = new Set(keepKey ? keepKey.split('\n') : []);
    const list: ProviderShareAgentDevice[] = [];
    const pluginList: ProviderShareAgentDevice[] = [];
    for (const share of received) {
      const deviceId = providerShareAgentDeviceId(share.shareId);
      const isPlugin = pluginEngineKeyFromProviderId(share.providerId) !== null;
      if (share.status !== 'active' && !keep.has(deviceId)) continue;
      if (controlledDeviceId && !controlledShareIds.has(deviceId) && !keep.has(deviceId)) continue;
      const entry = { deviceId, name: names.get(deviceId) ?? '' };
      if (isPlugin) pluginList.push(entry);
      else list.push(entry);
      keep.delete(deviceId);
    }
    for (const deviceId of keep) {
      const name = missingName(deviceId);
      if (name !== null) list.push({ deviceId, name });
    }
    return { devices: list, pluginEngineDevices: pluginList };
  }, [controlledDeviceId, controlledShareIds, keepKey, missingName, names, received]);

  const nameFor = useCallback(
    (deviceId: string | null | undefined) => {
      if (!deviceId || !isProviderShareAgentDeviceId(deviceId)) return null;
      return names.get(deviceId) ?? missingName(deviceId);
    },
    [missingName, names],
  );

  const isKnown = useCallback(
    (deviceId: string | null | undefined) => {
      if (!deviceId || !isProviderShareAgentDeviceId(deviceId)) return false;
      return !loaded || names.size === 0 || names.has(deviceId);
    },
    [loaded, names],
  );

  const isReceived = useCallback(
    (deviceId: string | null | undefined) => !!deviceId && names.has(deviceId),
    [names],
  );

  return { devices, pluginEngineDevices, loaded, nameFor, isKnown, isReceived };
}
