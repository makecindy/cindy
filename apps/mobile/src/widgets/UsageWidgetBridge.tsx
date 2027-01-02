import { useEffect, useRef } from 'react';
import { AppState, Platform } from 'react-native';
import { clearRecapCache } from '@/recap/library';
import { useAuth } from '@/auth/AuthContext';
import { useDeviceLinkStatus } from '@/device-link/deviceLinkStateStore';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import {
  clearUsageWidgetState,
  onUsageWidgetBackgroundRefresh,
  readUsageWidgetStore,
  refreshUsageWidgets,
  usageWidgetsSupported,
} from './usageWidgetSync';

const REFRESH_MS = 5 * 60_000;
const BACKGROUND_BUDGET_MS = 25_000;

export function UsageWidgetBridge() {
  const { invoke, readDeviceList, holdBackgroundConnection } = useDeviceLinkActions();
  const status = useDeviceLinkStatus();
  const { initialized, isAuthenticated, accountGeneration, user } = useAuth();
  const userId = user?.id ?? null;
  const refreshId = useRef(0);
  const latest = useRef({ invoke, readDeviceList, accountGeneration, userId, holdBackgroundConnection });
  latest.current = { invoke, readDeviceList, accountGeneration, userId, holdBackgroundConnection };

  useEffect(() => {
    if (!initialized) return;
    if (!isAuthenticated) {
      clearUsageWidgetState();
      clearRecapCache();
    } else if (userId) {
      const stored = readUsageWidgetStore();
      if (stored && stored.accountId !== userId) clearUsageWidgetState();
    }
  }, [initialized, isAuthenticated, userId]);

  useEffect(() => {
    if (Platform.OS === 'web' || !userId || !isAuthenticated || status !== 'online') return;
    const generation = accountGeneration;
    let active = true;
    let pending = false;
    let queuedResume = false;
    let timer: ReturnType<typeof setInterval> | undefined;
    const refresh = async () => {
      if (pending || AppState.currentState !== 'active') return;
      pending = true;
      const id = ++refreshId.current;
      try {
        await refreshUsageWidgets(latest, generation, () => active && id === refreshId.current);
      } catch {
      } finally {
        pending = false;
        if (queuedResume) {
          queuedResume = false;
          if (active && id === refreshId.current) void refresh();
        }
      }
    };
    const resume = () => {
      const returning = timer === undefined;
      clearInterval(timer);
      timer = undefined;
      if (AppState.currentState !== 'active') return;
      if (returning && pending) queuedResume = true;
      else void refresh();
      timer = setInterval(() => void refresh(), REFRESH_MS);
    };
    resume();
    const subscription = AppState.addEventListener('change', resume);
    return () => {
      active = false;
      clearInterval(timer);
      subscription.remove();
    };
  }, [isAuthenticated, accountGeneration, status, userId]);

  useEffect(() => {
    if (!usageWidgetsSupported || !isAuthenticated) return;
    const generation = accountGeneration;
    return onUsageWidgetBackgroundRefresh(async () => {
      const id = ++refreshId.current;
      let active = true;
      const release = latest.current.holdBackgroundConnection?.() ?? (() => {});
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          refreshUsageWidgets(latest, generation, () => active && id === refreshId.current),
          new Promise<boolean>((resolve) => { timer = setTimeout(() => { active = false; resolve(false); }, BACKGROUND_BUDGET_MS); }),
        ]);
      } finally {
        active = false;
        clearTimeout(timer);
        release();
      }
    });
  }, [isAuthenticated, accountGeneration]);

  return null;
}
