import type { TFunction } from 'i18next';

const WAKE_TIMEOUT_MS = 90_000;

export type WakeOutcome = 'online' | 'timeout' | 'cancelled' | { errorCode?: string };

export async function readWakeableComputers(
  devices: readonly Pick<DeviceLinkDeviceView, 'online'>[],
): Promise<ReadonlySet<string>> {
  const getWolStatus = window.electronAPI.deviceLink.getWolStatus;
  if (!getWolStatus || devices.every((device) => device.online)) return new Set();
  const status = await getWolStatus().catch(() => null);
  return new Set(
    Object.values(status?.offlineTargets ?? {})
      .filter((target) => target.canWake)
      .map((target) => target.deviceId),
  );
}

export async function wakeComputer(deviceId: string, signal: AbortSignal): Promise<WakeOutcome> {
  const { onPresenceChanged, wakeDevice } = window.electronAPI.deviceLink;
  if (!wakeDevice) return {};
  const stops: Array<() => void> = [];
  const settled = new Promise<WakeOutcome>((resolve) => {
    const cancel = () => resolve('cancelled');
    signal.addEventListener('abort', cancel);
    const timer = window.setTimeout(() => resolve('timeout'), WAKE_TIMEOUT_MS);
    stops.push(
      () => signal.removeEventListener('abort', cancel),
      () => window.clearTimeout(timer),
      onPresenceChanged((presence) => {
        if (presence.deviceId === deviceId && presence.online) resolve('online');
      }),
    );
    wakeDevice(deviceId).then(
      (sent) => {
        if (!sent.ok) resolve({ errorCode: sent.errorCode });
        else if (sent.alreadyOnline) resolve('online');
      },
      () => resolve({}),
    );
  });
  try {
    return await settled;
  } finally {
    for (const stop of stops) stop();
  }
}

export function wakeFailureText(
  t: TFunction,
  outcome: Exclude<WakeOutcome, 'online' | 'cancelled'>,
  name: string,
): string {
  if (outcome === 'timeout') return t('settings.devices.wol.timeout', { name });
  switch (outcome.errorCode) {
    case 'WOL_PROXY_UPDATE_REQUIRED':
      return t('settings.devices.wol.proxyUpdateRequired');
    case 'WOL_RATE_LIMITED':
      return t('settings.devices.wol.rateLimited');
    case 'WOL_LAN_MISMATCH':
      return t('settings.devices.wol.noLanProxy');
    default:
      return t('settings.devices.wol.failed', { name });
  }
}
