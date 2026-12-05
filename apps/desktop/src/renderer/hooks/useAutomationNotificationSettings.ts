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
let stateVersion = 0;
let writeSeq = 0;
let pendingWrites = 0;
let sawDivergentBroadcastDuringWrite = false;
let inflightRead: Promise<boolean> | null = null;
let ipcUnsubscribe: (() => void) | null = null;
const listeners = new Set<(enabled: boolean) => void>();

function notifyListeners(next: boolean): void {
  cachedEnabled = next;
  hasHydrated = true;
  for (const listener of listeners) {
    listener(next);
  }
}

function ensureIpcSubscription(): void {
  if (ipcUnsubscribe) return;
  const subscribe = window.electronAPI?.onNotificationAutomationCompletionEnabledChanged;
  if (!subscribe) return;
  ipcUnsubscribe = subscribe((payload) => {
    if (typeof payload?.enabled !== 'boolean') return;
    if (pendingWrites > 0) {
      // Do not overwrite optimistic local state mid-write, but remember if any broadcast
      // diverged (e.g. another window or cindy_helper toggled concurrently) so we reconcile
      // with main-process truth as soon as in-flight writes settle.
      if (payload.enabled !== cachedEnabled) {
        sawDivergentBroadcastDuringWrite = true;
      }
      return;
    }
    stateVersion += 1;
    notifyListeners(payload.enabled);
  });
}

function releaseIpcSubscriptionIfIdle(): void {
  if (listeners.size === 0 && ipcUnsubscribe) {
    ipcUnsubscribe();
    ipcUnsubscribe = null;
  }
}

function hydrateFromMain(options?: { force?: boolean }): Promise<boolean> {
  if (inflightRead && !options?.force) return inflightRead;
  const getter = window.electronAPI?.notificationGetAutomationCompletionEnabled;
  if (!getter) {
    hasHydrated = true;
    return Promise.resolve(cachedEnabled);
  }
  const startVersion = stateVersion;
  const request = getter()
    .then((res) => {
      const enabled = typeof res?.enabled === 'boolean' ? res.enabled : DEFAULT_ENABLED;
      // Discard slow reads if a newer local write or IPC broadcast already advanced state.
      if (stateVersion === startVersion) {
        notifyListeners(enabled);
      }
      return cachedEnabled;
    })
    .catch(() => cachedEnabled)
    .finally(() => {
      if (inflightRead === request) {
        inflightRead = null;
      }
    });
  inflightRead = request;
  return request;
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
    ensureIpcSubscription();
    if (!hasHydrated) {
      void hydrateFromMain();
    } else {
      setEnabledState(cachedEnabled);
    }
    return () => {
      listeners.delete(listener);
      releaseIpcSubscriptionIfIdle();
    };
  }, []);

  const setEnabled = useCallback((next: boolean) => {
    const previous = cachedEnabled;
    stateVersion += 1;
    const seq = ++writeSeq;
    notifyListeners(next);
    const setter = window.electronAPI?.notificationSetAutomationCompletionEnabled;
    if (!setter) return;
    pendingWrites += 1;
    void setter(next)
      .then((res) => {
        pendingWrites = Math.max(0, pendingWrites - 1);
        const allWritesSettled = pendingWrites === 0;
        const shouldReconcile = allWritesSettled && sawDivergentBroadcastDuringWrite;
        if (allWritesSettled) {
          sawDivergentBroadcastDuringWrite = false;
        }
        if (shouldReconcile) {
          void hydrateFromMain({ force: true });
        } else if (
          seq === writeSeq &&
          typeof res?.enabled === 'boolean' &&
          res.enabled !== cachedEnabled
        ) {
          stateVersion += 1;
          notifyListeners(res.enabled);
        }
      })
      .catch(() => {
        pendingWrites = Math.max(0, pendingWrites - 1);
        const allWritesSettled = pendingWrites === 0;
        const shouldReconcile = allWritesSettled && sawDivergentBroadcastDuringWrite;
        if (allWritesSettled) {
          sawDivergentBroadcastDuringWrite = false;
        }
        if (seq === writeSeq) {
          stateVersion += 1;
          notifyListeners(previous);
          void hydrateFromMain({ force: true });
        } else if (shouldReconcile) {
          void hydrateFromMain({ force: true });
        }
      });
  }, []);

  return { enabled, setEnabled };
}

export function __resetAutomationNotificationSettingsCacheForTest(): void {
  ipcUnsubscribe?.();
  ipcUnsubscribe = null;
  cachedEnabled = DEFAULT_ENABLED;
  hasHydrated = false;
  stateVersion = 0;
  writeSeq = 0;
  pendingWrites = 0;
  sawDivergentBroadcastDuringWrite = false;
  inflightRead = null;
  listeners.clear();
}
