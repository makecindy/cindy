import { memo, useLayoutEffect, useMemo } from 'react';
import type { MyDevicesCloudSlot } from '@/components/settings/MyDevicesPanel';
import { CloudComputerSlotProvider, mergeCloudSlots } from '@/features/cloud-computers/CloudComputerSlotProvider';
import { CloudDeviceDirectory } from '@/features/cloud-settings/CloudDeviceDirectory';
import type { CloudComputerEntry } from '@/features/device-link/cloudComputerEntry';
import type { SshDeviceHostView } from '../../../../shared/sshAccess';

export interface CloudSlotStore {
  read(): MyDevicesCloudSlot | null;
  publish(slot: MyDevicesCloudSlot | null): void;
  subscribe(listener: () => void): () => void;
}

export function createCloudSlotStore(): CloudSlotStore {
  let slot: MyDevicesCloudSlot | null = null;
  const listeners = new Set<() => void>();
  return {
    read: () => slot,
    publish: (next) => {
      if (next === slot) return;
      slot = next;
      for (const listener of [...listeners]) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

function PublishCloudSlot({ store, slot }: { store: CloudSlotStore; slot: MyDevicesCloudSlot | undefined }) {
  useLayoutEffect(() => {
    store.publish(slot ?? null);
  }, [slot, store]);
  useLayoutEffect(() => () => store.publish(null), [store]);
  return null;
}

export const CloudSlotSource = memo(function CloudSlotSource({
  store,
  enabled,
  devices,
  listFailed,
  entry,
  sshHosts,
}: {
  store: CloudSlotStore;
  enabled: boolean;
  devices: readonly DeviceLinkDeviceView[] | null;
  listFailed: boolean;
  entry: CloudComputerEntry | null;
  sshHosts: ReadonlyMap<string, SshDeviceHostView>;
}) {
  const { directory, names, offline, online } = useMemo(() => {
    const ids = (wanted?: boolean) =>
      (devices ?? []).filter((device) => wanted === undefined || device.online === wanted).map(({ deviceId }) => deviceId);
    return {
      directory: listFailed ? [] : devices && ids(),
      names: new Map((devices ?? []).map(({ deviceId, name }) => [deviceId, name])),
      offline: ids(false),
      online: new Set(ids(true)),
    };
  }, [devices, listFailed]);
  return (
    <CloudDeviceDirectory enabled={enabled} directory={directory} names={names} offline={offline} devicesOpen>
      {(managed) => (
        <CloudComputerSlotProvider
          enabled={enabled}
          entry={entry}
          directory={directory}
          onlineDeviceIds={online}
          sshHosts={sshHosts}
        >
          {({ slot }) => <PublishCloudSlot store={store} slot={mergeCloudSlots(slot, managed)} />}
        </CloudComputerSlotProvider>
      )}
    </CloudDeviceDirectory>
  );
});
