/**
 * useAutomationNotificationSettings — Global Cindy completion alert toggle for automations.
 *
 * Persisted in the main process (`<userData>/automation-notification-settings.json`) so
 * cold-start automations (before renderer mount) and Headless Host share one source of truth.
 * Caches the latest value in module scope to avoid flicker when opening settings or dialogs,
 * and subscribes to main-process broadcasts for cross-component / cindy_helper updates.
 */

import { useCallback, useEffect, useState } from 'react';

const DEFAULT_ENABLED = true;

let cachedEnabled = DEFAULT_ENABLED;
let hasHydrated = false;
let inflightRead: Promise<boolean> | null = null;
const listeners = new Set<(enabled: boolean) => void>();

function notifyListeners(next: boolean): void {
  cachedEnabled = next;
  hasHydrated = true;
  for (const listener of listeners) {
    listener(next);
  }
}

function hydrateFromMain(): Promise<boolean> {
  if (inflightRead) return inflightRead;
  const getter = window.electronAPI?.notificationGetAutomationCompletionEnabled;
  if (!getter) {
    hasHydrated = true;
    return Promise.resolve(cachedEnabled);
  }
  inflightRead = getter()
    .then((res) => {
      const enabled = typeof res?.enabled === 'boolean' ? res.enabled : DEFAULT_ENABLED;
      notifyListeners(enabled);
      return enabled;
    })
    .catch(() => cachedEnabled)
    .finally(() => {
      inflightRead = null;
    });
  return inflightRead;
}

export function getCachedAutomationCompletionNotificationsEnabled(): boolean {
  return cachedEnabled;
}

export function useAutomationNotificationSettings(): {
  enabled: boolean;
  setEnabled: (next: boolean) => void;
} {
  const [enabled, setEnabledState] = useState<boolean>(() => cachedEnabled);

  useEffect(() => {
    const listener = (next: boolean) => setEnabledState(next);
    listeners.add(listener);
    if (!hasHydrated) {
      void hydrateFromMain();
    } else {
      setEnabledState(cachedEnabled);
    }
    const off = window.electronAPI?.onNotificationAutomationCompletionEnabledChanged?.((payload) => {
      if (typeof payload?.enabled === 'boolean') {
        notifyListeners(payload.enabled);
      }
    });
    return () => {
      listeners.delete(listener);
      off?.();
    };
  }, []);

  const setEnabled = useCallback((next: boolean) => {
    const previous = cachedEnabled;
    notifyListeners(next);
    const setter = window.electronAPI?.notificationSetAutomationCompletionEnabled;
    if (!setter) return;
    void setter(next).catch(() => {
      notifyListeners(previous);
    });
  }, []);

  return { enabled, setEnabled };
}

export function __resetAutomationNotificationSettingsCacheForTest(): void {
  cachedEnabled = DEFAULT_ENABLED;
  hasHydrated = false;
  inflightRead = null;
  listeners.clear();
}
