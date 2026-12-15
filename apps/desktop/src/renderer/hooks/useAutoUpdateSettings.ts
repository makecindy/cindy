import { useCallback, useEffect, useState } from 'react';
import { parseAutoUpdateWindow, type AutoUpdateWindow } from '@cindy/device-link';
import { parseScheduledRelaunch, type ScheduledRelaunchSetting } from '../../shared/scheduledRelaunch';

export interface AutoUpdateSettingsState {
  autoRelaunchOnIdle: boolean;
  autoUpdateWindow: AutoUpdateWindow | null;
  isCustomized: boolean;
  defaultAutoRelaunchOnIdle: boolean;
  defaultAutoUpdateWindow: AutoUpdateWindow | null;
  scheduledRelaunch: ScheduledRelaunchSetting | null;
  unattendedInstallSupported: boolean | null;
  timeZone: string | null;
  loading: boolean;
}

const INITIAL: AutoUpdateSettingsState = {
  autoRelaunchOnIdle: false,
  autoUpdateWindow: null,
  isCustomized: false,
  defaultAutoRelaunchOnIdle: false,
  defaultAutoUpdateWindow: null,
  scheduledRelaunch: null,
  unattendedInstallSupported: null,
  timeZone: null,
  loading: true,
};

function normalize(payload: AutoUpdateSettingsPayload): AutoUpdateSettingsState {
  return {
    autoRelaunchOnIdle: payload.autoRelaunchOnIdle === true,
    autoUpdateWindow:
      payload.autoUpdateWindow === null || payload.autoUpdateWindow === undefined
        ? null
        : parseAutoUpdateWindow(payload.autoUpdateWindow),
    isCustomized: payload.isCustomized === true,
    defaultAutoRelaunchOnIdle: payload.defaultAutoRelaunchOnIdle === true,
    defaultAutoUpdateWindow:
      payload.defaultAutoUpdateWindow === null || payload.defaultAutoUpdateWindow === undefined
        ? null
        : parseAutoUpdateWindow(payload.defaultAutoUpdateWindow),
    scheduledRelaunch: parseScheduledRelaunch(payload.scheduledRelaunch),
    unattendedInstallSupported: payload.unattendedInstallSupported !== false,
    timeZone: typeof payload.timeZone === 'string' && payload.timeZone.trim() ? payload.timeZone.trim() : null,
    loading: false,
  };
}

export function useAutoUpdateSettings(): {
  state: AutoUpdateSettingsState;
  setAutoRelaunchOnIdle: (enabled: boolean) => Promise<void>;
  setAutoUpdateWindow: (window: AutoUpdateWindow | null) => Promise<void>;
  setScheduledRelaunch: (setting: ScheduledRelaunchSetting | null) => Promise<void>;
  reset: () => Promise<void>;
} {
  const [state, setState] = useState<AutoUpdateSettingsState>(INITIAL);

  useEffect(() => {
    let cancelled = false;
    void window.electronAPI.getAutoUpdateSettings()
      .then((payload) => {
        if (!cancelled) setState(normalize(payload));
      })
      .catch(() => {
        if (!cancelled) setState((current) => ({ ...current, loading: false }));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const setAutoRelaunchOnIdle = useCallback(async (enabled: boolean) => {
    const payload = await window.electronAPI.setAutoUpdateSettings({
      autoRelaunchOnIdle: enabled,
    });
    setState(normalize(payload));
  }, []);

  const setAutoUpdateWindow = useCallback(async (autoUpdateWindow: AutoUpdateWindow | null) => {
    const payload = await window.electronAPI.setAutoUpdateSettings({
      autoUpdateWindow,
    });
    setState(normalize(payload));
  }, []);

  const setScheduledRelaunch = useCallback(async (scheduledRelaunch: ScheduledRelaunchSetting | null) => {
    const payload = await window.electronAPI.setAutoUpdateSettings({
      scheduledRelaunch,
    });
    setState(normalize(payload));
  }, []);

  const reset = useCallback(async () => {
    const payload = await window.electronAPI.resetAutoUpdateSettings();
    setState(normalize(payload));
  }, []);

  return { state, setAutoRelaunchOnIdle, setAutoUpdateWindow, setScheduledRelaunch, reset };
}
