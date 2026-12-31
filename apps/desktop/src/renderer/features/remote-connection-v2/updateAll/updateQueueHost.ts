import {
  MACHINE_STATUS_CHANNEL,
  REMOTE_DESKTOP_CHANNEL,
  parseMachineStatus,
  parseRemoteDesktopSessionsReply,
} from '@cindy/device-link';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { isWindowShown, subscribeWindowShown } from '@/hooks/useWindowVisible';
import {
  readDeviceLinkDeviceList,
  readRegisteredDeviceIds,
  subscribeDeviceLinkDeviceListChanges,
} from '../../device-link/useDeviceLinkDeviceList';
import { revokedDevicesStore } from '../../device-link/revokedDevicesStore';
import { isUnsupportedControlError } from '../../remote-device/remoteControlErrors';
import { askPeerUpdateStatus, startPeerUpdate } from '../peerAppUpdate';
import { readCloudHostUpdate, requestCloudHostUpdate } from './cloudHostUpdates';
import { createUpdateQueueRunner, type UpdateQueueDevice, type UpdateQueuePorts } from './updateQueueRunner';
import { queueNews, type UpdateQueueNews } from './updateQueueState';
import { changeUpdateQueue, readUpdateQueue, subscribeUpdateQueue } from './updateQueueStore';

const RUN_LOCK = 'cindy.deviceUpdateQueue.run';
const NEWS_SETTLE_MS = 3_000;

export interface UpdateQueueHostEvents {
  isDialogOpen(): boolean;
  subscribeDialog(listener: () => void): () => void;
  updated(deviceId: string, version: string | null): void;
  news(news: Exclude<UpdateQueueNews, 'none' | 'busy'>): void;
}

function queueDevice(device: DeviceLinkDeviceView): UpdateQueueDevice {
  return {
    id: device.deviceId,
    online: device.online,
    version: device.appVersion,
    controllable: device.remoteControlEnabled && device.controlEnabled && !revokedDevicesStore.has(device.deviceId),
    busy: device.busy,
  };
}

export async function readIdleSeconds(deviceId: string): Promise<number | null> {
  try {
    const raw = await window.electronAPI.deviceLink.invoke(deviceId, MACHINE_STATUS_CHANNEL, [], { background: true });
    return parseMachineStatus(raw)?.idleSeconds ?? null;
  } catch {
    return null;
  }
}

export async function readIsViewed(deviceId: string): Promise<boolean | null> {
  const device = readDeviceLinkDeviceList()?.find((candidate) => candidate.deviceId === deviceId);
  if (device?.remoteDesktopEnabled === false) return false;
  try {
    const raw = await window.electronAPI.deviceLink.invoke(
      deviceId,
      REMOTE_DESKTOP_CHANNEL,
      [{ op: 'sessions' }],
      { background: true },
    );
    const reply = parseRemoteDesktopSessionsReply(raw);
    return reply ? reply.sessions.length > 0 : null;
  } catch (error) {
    return isUnsupportedControlError(error) ? false : null;
  }
}

function runQueue(events: UpdateQueueHostEvents): () => void {
  const owner = getDataOwnerGeneration();
  const isCurrent = () => isDataOwnerGenerationCurrent(owner);
  const ports: UpdateQueuePorts = {
    read: () => (isCurrent() ? readUpdateQueue() : null),
    change: (update) => {
      if (isCurrent()) changeUpdateQueue((state) => (state ? update(state) : state));
    },
    devices: () => readDeviceLinkDeviceList()?.filter((device) => !device.isSelf).map(queueDevice) ?? null,
    isRegistered: (id) => readRegisteredDeviceIds()?.has(id) ?? null,
    selfVersion: () => readDeviceLinkDeviceList()?.find((device) => device.isSelf)?.appVersion ?? null,
    status: (id) => askPeerUpdateStatus(id, { action: 'status' }),
    install: async (id, version, currentVersion) => {
      const result = await startPeerUpdate(id, version, currentVersion, undefined, { watch: false });
      return result.ok ? { ok: true, phase: result.state, targetVersion: result.targetVersion } : result;
    },
    installWhenIdle: (id, version) =>
      askPeerUpdateStatus(id, { action: 'install', expectedVersion: version, whenIdle: true }),
    cancelIdleInstall: (id) => askPeerUpdateStatus(id, { action: 'cancel-idle-install' }),
    idleSeconds: readIdleSeconds,
    isViewed: readIsViewed,
    cloudStatus: (computerId) => readCloudHostUpdate(computerId),
    cloudInstall: requestCloudHostUpdate,
    newOperationId: () => crypto.randomUUID(),
    updated: (id, version) => {
      if (isCurrent() && !events.isDialogOpen() && !readUpdateQueue()?.on) events.updated(id, version);
    },
    watched: () => isWindowShown() && events.isDialogOpen(),
    now: () => Date.now(),
    later: (run, ms) => {
      const timer = setTimeout(run, ms);
      return () => clearTimeout(timer);
    },
  };

  const runner = createUpdateQueueRunner(ports);
  const readNews = () => {
    const devices = new Map(ports.devices()?.map((device) => [device.id, device]));
    return queueNews(ports.read(), (id) => {
      const device = devices.get(id);
      return Boolean(device?.online && device.controllable);
    });
  };
  let told = readNews();
  let newsTimer: ReturnType<typeof setTimeout> | null = null;
  const tellNews = () => {
    newsTimer = null;
    const news = readNews();
    const wasBusy = told === 'busy';
    told = news;
    if (wasBusy && news !== 'busy' && news !== 'none' && !events.isDialogOpen()) events.news(news);
  };
  const noticeNews = () => {
    if (readNews() === told || newsTimer !== null) return;
    newsTimer = setTimeout(tellNews, NEWS_SETTLE_MS);
  };

  const sync = () => {
    runner.sync();
    noticeNews();
  };
  const refresh = () => {
    if (ports.watched()) runner.refresh();
  };
  const unsubscribe = [
    subscribeUpdateQueue(sync),
    subscribeDeviceLinkDeviceListChanges(sync),
    revokedDevicesStore.subscribe(sync),
    subscribeWindowShown(refresh),
    events.subscribeDialog(refresh),
  ];
  sync();
  return () => {
    for (const stop of unsubscribe) stop();
    if (newsTimer !== null) clearTimeout(newsTimer);
    runner.dispose();
  };
}

export function startUpdateQueueHost(events: UpdateQueueHostEvents): () => void {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  if (!locks) return runQueue(events);
  const abort = new AbortController();
  let stop: (() => void) | null = null;
  let release: (() => void) | null = null;
  void locks
    .request(RUN_LOCK, { signal: abort.signal }, () => {
      if (abort.signal.aborted) return undefined;
      stop = runQueue(events);
      return new Promise<void>((resolve) => {
        release = resolve;
      });
    })
    .catch(() => undefined);
  return () => {
    abort.abort();
    stop?.();
    release?.();
  };
}
