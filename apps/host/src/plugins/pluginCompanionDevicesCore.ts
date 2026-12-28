import type { InvokeResultPayload } from '@cindy/device-link';
import {
  REMOTE_COMPANION_READ_TIMEOUT_MS, type PluginCompanionRemoteDeps,
} from '../../../desktop/src/main/maker-ipc/pluginCompanionRemoteCore.js';
import type { HostPluginObserveDevicePorts } from './pluginObserveRemoteStatusCore.js';

export const COMPANION_DEVICES_CACHE_MS = 15_000;
export const COMPANION_DEVICES_RETRY_MS = 30_000;

type Devices = Awaited<ReturnType<PluginCompanionRemoteDeps['devices']>>;

const coded = (code: string) => Object.assign(new Error(code), { code });
const unwrap = (reply: InvokeResultPayload) => {
  if (!reply.ok) throw coded(reply.error.code);
  return reply.result;
};
const retryAtOf = (error: unknown) => {
  const retryAt = (error as { retryAt?: unknown } | null)?.retryAt;
  return typeof retryAt === 'number' && Number.isFinite(retryAt) ? retryAt : 0;
};

export function createHostPluginCompanionDevices(ports: HostPluginObserveDevicePorts): PluginCompanionRemoteDeps {
  const now = ports.now ?? Date.now;
  let cached: { link: object; until: number; value: Promise<Devices> } | null = null;
  const currentLink = () => {
    const link = ports.link();
    if (!link) throw coded('HOST_NOT_READY');
    if (!ports.canUseDeviceLink()) throw coded('PERMISSION_DENIED');
    return link;
  };
  return {
    devices() {
      const link = ports.link();
      if (!link || !ports.canUseDeviceLink()) return Promise.resolve(null);
      const at = now();
      if (cached?.link === link && at < cached.until) return cached.value;
      const read = link.listAccountDevices().then(({ devices }) => devices.filter(device => !device.isSelf).map(device => ({
        deviceId: device.deviceId, name: device.name, online: device.online, reachable: device.remoteControlEnabled && device.controlEnabled,
      })));
      const entry = { link, until: at + COMPANION_DEVICES_RETRY_MS, value: Promise.resolve<Devices>(null) };
      entry.value = new Promise<Devices>(resolve => {
        const timer = setTimeout(() => resolve(null), REMOTE_COMPANION_READ_TIMEOUT_MS);
        const settle = (value: Devices, until: number) => {
          clearTimeout(timer);
          if (cached === entry) cached = { link, until, value: Promise.resolve(value) };
          resolve(value);
        };
        read.then(
          value => settle(value, now() + COMPANION_DEVICES_CACHE_MS),
          (error: unknown) => settle(null, Math.max(now() + COMPANION_DEVICES_RETRY_MS, retryAtOf(error))),
        );
      });
      cached = entry;
      return entry.value;
    },
    async invoke(deviceId, channel, args) {
      return unwrap(await currentLink().invokeRemoteWorker(deviceId, channel, args));
    },
    async write(deviceId, channel, args, guard) {
      const link = currentLink();
      const epoch = link.getRemoteLinkCloseEpoch(deviceId);
      const check = () => {
        guard();
        if (!ports.canUseDeviceLink()) throw coded('PERMISSION_DENIED');
        if (ports.link() !== link || link.getRemoteLinkCloseEpoch(deviceId) !== epoch) throw coded('TARGET_UNAVAILABLE');
      };
      check();
      const reply = await link.invokeRemoteWorker(deviceId, channel, args, check);
      check();
      return unwrap(reply);
    },
  };
}
