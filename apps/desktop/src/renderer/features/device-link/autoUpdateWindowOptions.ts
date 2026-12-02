import {
  DEFAULT_AUTO_UPDATE_WINDOW_DURATION_HOURS,
  formatAutoUpdateWindow,
  type AutoUpdateWindow,
} from '@cindy/device-link';
import type { TFunction } from 'i18next';
import type { SelectOption } from '@/components/ui/select';

export const AUTO_UPDATE_WINDOW_ANYTIME = 'anytime';

export function serializeAutoUpdateWindow(window: AutoUpdateWindow | null | undefined): string {
  if (!window) return AUTO_UPDATE_WINDOW_ANYTIME;
  if (window.durationHours === DEFAULT_AUTO_UPDATE_WINDOW_DURATION_HOURS) {
    return `hour:${window.startHour}`;
  }
  return `custom:${window.startHour}:${window.durationHours}`;
}

export function deserializeAutoUpdateWindow(value: string): AutoUpdateWindow | null {
  if (value === AUTO_UPDATE_WINDOW_ANYTIME) return null;
  const hourMatch = /^hour:(\d+)$/.exec(value);
  if (hourMatch) {
    const startHour = Number(hourMatch[1]);
    if (Number.isInteger(startHour) && startHour >= 0 && startHour <= 23) {
      return { startHour, durationHours: DEFAULT_AUTO_UPDATE_WINDOW_DURATION_HOURS };
    }
  }
  const customMatch = /^custom:(\d+):(\d+)$/.exec(value);
  if (customMatch) {
    const startHour = Number(customMatch[1]);
    const durationHours = Number(customMatch[2]);
    if (
      Number.isInteger(startHour)
      && startHour >= 0
      && startHour <= 23
      && Number.isInteger(durationHours)
      && durationHours >= 1
      && durationHours <= 24
    ) {
      return { startHour, durationHours };
    }
  }
  return null;
}

/** Shared update-window picker options for Settings → About and the remote Device Update dialog. */
export function buildAutoUpdateWindowOptions(
  t: TFunction,
  currentWindow: AutoUpdateWindow | null | undefined,
): SelectOption[] {
  const options: SelectOption[] = [
    {
      value: AUTO_UPDATE_WINDOW_ANYTIME,
      label: t('settings.about.autoUpdateWindowAnytime'),
    },
  ];

  if (
    currentWindow
    && currentWindow.durationHours !== DEFAULT_AUTO_UPDATE_WINDOW_DURATION_HOURS
  ) {
    options.push({
      value: serializeAutoUpdateWindow(currentWindow),
      label: t('settings.about.autoUpdateWindowDailyRange', {
        range: formatAutoUpdateWindow(currentWindow),
      }),
    });
  }

  for (let startHour = 0; startHour < 24; startHour += 1) {
    const window: AutoUpdateWindow = {
      startHour,
      durationHours: DEFAULT_AUTO_UPDATE_WINDOW_DURATION_HOURS,
    };
    options.push({
      value: `hour:${startHour}`,
      label: t('settings.about.autoUpdateWindowDailyRange', {
        range: formatAutoUpdateWindow(window),
      }),
    });
  }

  return options;
}
