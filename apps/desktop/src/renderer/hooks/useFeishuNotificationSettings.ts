import { useCallback, useEffect, useState } from 'react';

const STORAGE_KEY = 'notifications.feishuEnabled';
const DEFAULT_ENABLED = false;

const subscribers = new Set<() => void>();

function notifySubscribers(): void {
  for (const cb of subscribers) cb();
}

export function getFeishuNotificationsEnabled(): boolean {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === 'true') return true;
    if (raw === 'false') return false;
  } catch {
  }
  return DEFAULT_ENABLED;
}

export function setFeishuNotificationsEnabled(next: boolean): void {
  try {
    localStorage.setItem(STORAGE_KEY, String(next));
  } catch {
  }
  notifySubscribers();
}

export function useFeishuNotificationSettings(): {
  enabled: boolean;
  setEnabled: (next: boolean) => void;
} {
  const [enabled, setEnabledState] = useState<boolean>(getFeishuNotificationsEnabled);

  const setEnabled = useCallback((next: boolean) => {
    setFeishuNotificationsEnabled(next);
  }, []);

  useEffect(() => {
    const onChange = () => setEnabledState(getFeishuNotificationsEnabled());
    subscribers.add(onChange);
    window.addEventListener('storage', onChange);
    return () => {
      subscribers.delete(onChange);
      window.removeEventListener('storage', onChange);
    };
  }, []);

  return { enabled, setEnabled };
}
