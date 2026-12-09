import { useMemo } from 'react';
import { useControlledModelLocations } from './useControlledModelLocations';
import type { ControlledModelFavoriteSource } from '../../shared/controlledModelCatalog';

import { useCurrentAuthDeviceId } from '@/lib/authDeviceIdStore';
import { useSelectableDevices } from '@/hooks/useControllableDevices';
import {
  controlledTaskAgentLocationReadable,
  controlledTaskReadableShareIds,
  selectControlledTaskAgentDevices,
} from '@/lib/controlledTaskAgentLocation';
import { useProviderShareAgentDevices } from '@/features/provider-share/useProviderShareAgentDevices';

import { providerShareIdOfAgentDeviceId } from '../../shared/providerShare';
import { useReceivedShareNotes } from '@/features/provider-share/receivedShareNotes';

export interface ModelRouteDevices {
  catalogHostDeviceId?: string;
  leadAgentDeviceId: string | null;
  devices: readonly { deviceId: string; name: string; favoriteSource?: ControlledModelFavoriteSource }[] | undefined;
}

export function useModelRouteDevices(input: {
  controlledDeviceId: string | null | undefined;
  leadAgentDeviceId: string | null | undefined;
  pendingAgentDeviceId?: string | null;
  sshRemote?: boolean;
}): ModelRouteDevices {
  const { controlledDeviceId, sshRemote } = input;
  const lead = input.leadAgentDeviceId ?? null;
  const pending = input.pendingAgentDeviceId ?? null;
  const selfDeviceId = useCurrentAuthDeviceId();
  const { devices: selectableDevices } = useSelectableDevices();
  const { devices: shareDevices, isReceived } = useProviderShareAgentDevices([lead, pending], controlledDeviceId);
  const notes = useReceivedShareNotes();
  const hostLocations = useControlledModelLocations(sshRemote ? undefined : controlledDeviceId, selfDeviceId);
  return useMemo(() => {
    if (controlledDeviceId === undefined || sshRemote) return { leadAgentDeviceId: lead, devices: undefined };
    if (controlledDeviceId) {
      if (hostLocations !== undefined) {
        const devices = hostLocations.map(({ agentDeviceId, name, favoriteSource }) => {
          const shareId = providerShareIdOfAgentDeviceId(agentDeviceId);
          return { deviceId: agentDeviceId, name: shareId ? notes.get(shareId) ?? name : name,
            ...(favoriteSource ? { favoriteSource } : {}) };
        });
        for (const id of [lead, pending]) {
          if (id && !devices.some(device => device.deviceId === id)) {
            devices.push({ deviceId: id, name: shareDevices.find(device => device.deviceId === id)?.name ?? id });
          }
        }
        return { leadAgentDeviceId: lead, devices, catalogHostDeviceId: controlledDeviceId };
      }
      const readableShareIds = controlledTaskReadableShareIds({
        agentDeviceId: lead,
        pendingAgentDeviceId: null,
        isReceived,
      });
      const readable = controlledTaskAgentLocationReadable({
        agentDeviceId: lead,
        pendingAgentDeviceId: null,
        selfDeviceId: selfDeviceId ?? null,
        ...(readableShareIds ? { readableShareIds } : {}),
      });
      if (!readable) return { leadAgentDeviceId: null, devices: undefined };
      return {
        leadAgentDeviceId: lead,
        devices: selectControlledTaskAgentDevices({
          devices: selectableDevices,
          controlledDeviceId,
          keepDeviceIds: [lead],
          shareDevices,
        }),
      };
    }
    return {
      leadAgentDeviceId: lead,
      devices: [
        ...selectableDevices
          .filter((device) => device.online || device.deviceId === lead)
          .map(({ deviceId, name }) => ({ deviceId, name })),
        ...shareDevices,
      ],
    };
  }, [controlledDeviceId, hostLocations, notes, isReceived, lead, pending, selectableDevices, selfDeviceId, shareDevices, sshRemote]);
}
