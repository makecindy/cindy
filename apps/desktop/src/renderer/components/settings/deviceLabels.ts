import appI18n from 'i18next';
import { deviceDisplayName, isCindyApp } from '@cindy/maker-shared/device-list';

type T = (key: string, options?: Record<string, unknown>) => string;

export function selfDeviceName(device: Pick<DeviceLinkDeviceView, 'deviceId' | 'name' | 'selfName'>): string {
  const hostname = device.selfName?.trim() || '';
  return deviceDisplayName(device.deviceId, device.name, hostname === device.deviceId ? '' : hostname);
}

export function appLabel(app: string | undefined, t: T): string {
  if (isCindyApp(app)) return t('settings.devices.apps.cindy');
  if (app === 'cindy-friend') return t('settings.devices.apps.cindyFriend');
  return app!;
}

export function deviceLabel(device: { name: string; app?: string }, t: T): string {
  return isCindyApp(device.app) ? device.name : `${appLabel(device.app, t)} · ${device.name}`;
}

export function platformLabel(platform: string | null): string {
  switch (platform) {
    case 'darwin':
      return 'macOS';
    case 'win32':
      return 'Windows';
    case 'linux':
      return 'Linux';
    case 'ios':
      return 'iOS';
    case 'android':
      return 'Android';
    default:
      return platform ?? '—';
  }
}

const VERSIONED_PLATFORMS: ReadonlySet<string | null> = new Set(['darwin', 'ios', 'android']);
const WINDOWS_11_BUILD = 22_000;

export function systemLabel(platform: string | null, osVersion: string | null | undefined): string {
  const name = platformLabel(platform);
  const version = osVersion?.trim() ?? '';
  if (platform === 'win32') {
    const build = Number(/^10\.0\.(\d+)/.exec(version)?.[1]);
    return Number.isFinite(build) ? `${name} ${build >= WINDOWS_11_BUILD ? 11 : 10}` : name;
  }
  return VERSIONED_PLATFORMS.has(platform) && /^\d+(\.\d+)*$/.test(version) ? `${name} ${version}` : name;
}

export function hardwareLabel(deviceInfo: DeviceLinkDeviceInfo | null | undefined): string | null {
  return deviceInfo?.modelLabel?.trim() || deviceInfo?.cpuLabel?.trim() || null;
}

export function memoryLabel(memoryGb: number | null | undefined): string | null {
  if (typeof memoryGb !== 'number' || !Number.isFinite(memoryGb) || memoryGb <= 0) return null;
  const formatted = new Intl.NumberFormat(appI18n.language, { maximumFractionDigits: 1 }).format(memoryGb);
  return `${formatted} GB`;
}

export function relativeTime(iso: string | null, t: T, now = Date.now()): string {
  if (!iso) return '—';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '—';
  const diffMin = Math.floor((now - ts) / 60_000);
  if (diffMin < 1) return t('settings.devices.justNow');
  if (diffMin < 60) return t('settings.devices.minutesAgo', { count: diffMin });
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return t('settings.devices.hoursAgo', { count: diffHour });
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 7) return t('settings.devices.daysAgo', { count: diffDay });
  return new Date(ts).toLocaleDateString(appI18n.language);
}
