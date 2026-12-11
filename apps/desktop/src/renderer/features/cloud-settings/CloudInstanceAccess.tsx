import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { isForeground, onForegroundChange } from './foreground';
import { cloudBusyRetryAfterMs } from '../../../shared/cloudSettingsErrors';
import { useAuth } from '@/contexts/AuthContext';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
} from '@/contexts/dataOwnerGeneration';

type Access = 'checking' | 'allowed' | 'hidden';
const CloudInstanceAccessContext = createContext<Access>('hidden');
const CloudInstanceAccessUnverifiedContext = createContext(false);
const READ_RETRY_DELAYS_MS = [250, 1_000, 3_000] as const;
const UNAVAILABLE_BACKOFF_BASE_MS = 60_000;
const UNAVAILABLE_BACKOFF_MAX_MS = 5 * 60_000;

export function CloudInstanceAccessProvider({ children }: { children: ReactNode }) {
  const { mode, isAuthenticated, isInitializing, canEnterApp, dataOwnerId, dataOwnerGeneration } =
    useAuth();
  const available = window.electronAPI?.cloudSettings !== undefined;
  const scope =
    available && mode === 'cloud' && isAuthenticated && !isInitializing && canEnterApp && dataOwnerId
      ? JSON.stringify([dataOwnerId, dataOwnerGeneration])
      : null;
  const [result, setResult] = useState<{ scope: string; access: Access; unverified?: boolean } | null>(null);

  useEffect(() => {
    const bridge = window.electronAPI?.cloudSettings;
    if (!scope || !bridge) {
      setResult(null);
      return;
    }
    const owner = getDataOwnerGeneration();
    let live = true;
    let stopListening = () => {};
    let inFlight = false;
    let lastDecisionAt = -Infinity;
    let retryIndex = 0;
    let retryTimer: number | undefined;
    let notBefore = 0;
    let unavailableFailures = 0;
    let unavailableNotBefore = 0;
    const current = () => live && isDataOwnerGenerationCurrent(owner);
    const refresh = async () => {
      const now = Date.now();
      if (
        inFlight ||
        !current() ||
        now - lastDecisionAt < 5_000 ||
        now < notBefore ||
        now < unavailableNotBefore
      ) {
        return;
      }
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
      retryTimer = undefined;
      inFlight = true;
      try {
        const decision = await bridge.instanceAccess({});
        if (current()) {
          retryIndex = 0;
          unavailableFailures = 0;
          unavailableNotBefore = 0;
          lastDecisionAt = Date.now();
          setResult({ scope, access: decision.allowed ? 'allowed' : 'hidden' });
        }
      } catch (error) {
        if (current()) {
          const message = String((error as Error | undefined)?.message);
          const throttled = message.includes('CLOUD_SETTINGS_BUSY');
          const unavailable = message.includes('CLOUD_SETTINGS_UNAVAILABLE');
          const unreachable = throttled || message.includes('[CLOUD_SETTINGS_UNAVAILABLE]');
          setResult((previous) => unreachable && previous?.scope === scope && previous.access === 'allowed'
            ? { scope, access: 'allowed', unverified: true }
            : { scope, access: 'hidden' });
          if (message.includes('[CLOUD_SETTINGS_UNSUPPORTED]')) {
            stopListening();
            return;
          }
          if (throttled) {
            unavailableFailures = 0;
            unavailableNotBefore = 0;
            notBefore = Date.now() + (cloudBusyRetryAfterMs(message) ?? 60_000);
            return;
          }
          if (unavailable) {
            unavailableFailures += 1;
            if (unavailableFailures >= 2) {
              const delay = Math.min(
                UNAVAILABLE_BACKOFF_MAX_MS,
                UNAVAILABLE_BACKOFF_BASE_MS * 2 ** (unavailableFailures - 2),
              );
              unavailableNotBefore = Date.now() + delay;
            }
            return;
          }
          unavailableFailures = 0;
          unavailableNotBefore = 0;
          if (!message.includes('CLOUD_SETTINGS_SCOPE_CHANGED')) return;
          const delay = READ_RETRY_DELAYS_MS[retryIndex++];
          if (delay !== undefined) retryTimer = window.setTimeout(() => void refresh(), delay);
        }
      } finally {
        inFlight = false;
      }
    };
    const visible = () => {
      if (isForeground()) void refresh();
    };
    const onOnline = () => {
      unavailableFailures = 0;
      unavailableNotBefore = 0;
      visible();
    };
    const timer = window.setInterval(visible, 60_000);
    window.addEventListener('focus', visible);
    window.addEventListener('online', onOnline);
    const stopFollowing = onForegroundChange(visible);
    stopListening = () => {
      window.clearInterval(timer);
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
      retryTimer = undefined;
      window.removeEventListener('focus', visible);
      window.removeEventListener('online', onOnline);
      stopFollowing();
    };
    void refresh();
    return () => {
      live = false;
      stopListening();
    };
  }, [scope]);

  const access = !scope ? 'hidden' : result?.scope === scope ? result.access : 'checking';
  const unverified = access === 'allowed' && result?.unverified === true;
  return (
    <CloudInstanceAccessContext.Provider value={access}>
      <CloudInstanceAccessUnverifiedContext.Provider value={unverified}>
        {children}
      </CloudInstanceAccessUnverifiedContext.Provider>
    </CloudInstanceAccessContext.Provider>
  );
}

export function useCloudInstanceAccessUnverified(): boolean {
  return useContext(CloudInstanceAccessUnverifiedContext);
}

export function useCloudInstanceAccess(): Access {
  return useContext(CloudInstanceAccessContext);
}
