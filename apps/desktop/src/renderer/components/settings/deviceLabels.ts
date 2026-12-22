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
