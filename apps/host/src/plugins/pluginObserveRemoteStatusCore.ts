import type { createHostDeviceLink } from '../device-link.js';
import { readPluginSessionStatuses } from '../../../desktop/src/main/maker-ipc/pluginSessionNavigation.js';
import type { PluginSessionStatus } from '../../../desktop/src/shared/pluginObserve.js';

export type HostPluginObserveDeviceLink = Pick<ReturnType<typeof createHostDeviceLink>,
  'getSelfDeviceId' | 'listAccountDevices' | 'invokeRemoteWorker' | 'getRemoteLinkCloseEpoch'>;

export interface HostPluginObserveDevicePorts {
  link(): HostPluginObserveDeviceLink | null;
  canUseDeviceLink(): boolean;
  now?(): number;
}

export const OBSERVE_DEVICE_LIST_COALESCE_MS = 300;

const fail = (code: string): never => { throw Object.assign(new Error(code), { code }); };

export function createHostPluginObserveRemoteStatus(ports: HostPluginObserveDevicePorts) {
  const now = ports.now ?? Date.now;
  let listing: { link: HostPluginObserveDeviceLink; startedAt: number; devices: ReturnType<HostPluginObserveDeviceLink['listAccountDevices']> } | null = null;
  const listDevices = (link: HostPluginObserveDeviceLink) => {
    const startedAt = now();
    if (listing?.link === link && startedAt - listing.startedAt < OBSERVE_DEVICE_LIST_COALESCE_MS) return listing.devices;
    const entry = { link, startedAt, devices: link.listAccountDevices() };
    listing = entry;
    const settled = () => { if (listing === entry) listing = null; };
    entry.devices.then(settled, settled);
    return entry.devices;
  };
  return {
    selfDeviceId: () => ports.link()?.getSelfDeviceId() ?? null,
    read(ids: string[], deviceId: string, guard: () => void): Promise<PluginSessionStatus[]> {
      const link = ports.link();
      return readPluginSessionStatuses({
        selfDeviceId: () => link?.getSelfDeviceId() ?? null,
        closeEpoch: id => (link && ports.link() === link ? link.getRemoteLinkCloseEpoch(id) : 'closed'),
        readLocal: async () => fail('UNSUPPORTED_CAPABILITY'),
        async listDevices() {
          if (!ports.canUseDeviceLink()) throw new Error('[PERMISSION_DENIED] Device Link unavailable');
          if (!link) throw new Error('[DEVICE_LINK_NOT_CONNECTED] Device Link is not connected');
          return (await listDevices(link)).devices;
        },
        invoke: (device, channel, args, options) => link!.invokeRemoteWorker(device, channel, args, options.preSend, options.noResultCache),
      }, ids, deviceId, guard);
    },
  };
}
