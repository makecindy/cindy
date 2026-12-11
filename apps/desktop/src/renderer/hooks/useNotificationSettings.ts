import { useCallback, useEffect, useState } from 'react';

const STORAGE_KEY = 'notifications.enabled';
const DEFAULT_ENABLED = true;
const CHANGE_EVENT = 'notifications-enabled-changed';

export function getNotificationsEnabled(): boolean {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === 'true') return true;
    if (raw === 'false') return false;
  } catch {
  }
  return DEFAULT_ENABLED;
}

export function syncNotificationsEnabledToMain(enabled = getNotificationsEnabled()): void {
  void window.electronAPI?.notificationSetDesktopEnabled?.(enabled);
}

export function useNotificationSettings(): {
  enabled: boolean;
  setEnabled: (next: boolean) => void;
} {
  const [enabled, setEnabledState] = useState<boolean>(getNotificationsEnabled);

  const setEnabled = useCallback((next: boolean) => {
    setEnabledState(next);
    try {
      localStorage.setItem(STORAGE_KEY, String(next));
    } catch {
    }
    syncNotificationsEnabledToMain(next);
    window.dispatchEvent(new Event(CHANGE_EVENT));
  }, []);

  useEffect(() => {
    const handler = (e: StorageEvent) => {
      if (e.key !== STORAGE_KEY) return;
      setEnabledState(getNotificationsEnabled());
    };
    const sync = () => setEnabledState(getNotificationsEnabled());
    window.addEventListener('storage', handler);
    window.addEventListener(CHANGE_EVENT, sync);
    return () => { window.removeEventListener('storage', handler); window.removeEventListener(CHANGE_EVENT, sync); };
  }, []);

  return { enabled, setEnabled };
}
