import { useCallback, useEffect, useState } from 'react';

const STORAGE_KEY = 'home.usageDashboard.enabled';
const CHANGE_EVENT = 'home-usage-dashboard-enabled-changed';
const DEFAULT_ENABLED = true;

export function getHomeUsageDashboardEnabled(): boolean {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw == null) return DEFAULT_ENABLED;
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'boolean' ? parsed : DEFAULT_ENABLED;
  } catch {
    return DEFAULT_ENABLED;
  }
}

export function useHomeUsageDashboardPreference(): {
  enabled: boolean;
  setEnabled: (next: boolean) => void;
} {
  const [enabled, setEnabledState] = useState<boolean>(getHomeUsageDashboardEnabled);

  const setEnabled = useCallback((next: boolean) => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
    }
    setEnabledState(next);
    window.dispatchEvent(new Event(CHANGE_EVENT));
  }, []);

  useEffect(() => {
    const sync = () => setEnabledState(getHomeUsageDashboardEnabled());
    const storageHandler = (e: StorageEvent) => {
      if (e.key !== STORAGE_KEY) return;
      sync();
    };
    window.addEventListener('storage', storageHandler);
    window.addEventListener(CHANGE_EVENT, sync);
    return () => {
      window.removeEventListener('storage', storageHandler);
      window.removeEventListener(CHANGE_EVENT, sync);
    };
  }, []);

  return { enabled, setEnabled };
}
