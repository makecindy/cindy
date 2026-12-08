import { useEffect } from 'react';
import { Alert } from 'react-native';

import { PROVIDER_GROUP_REMOTE_CHANNEL } from '@cindy/device-link';

import { i18n } from '@/i18n';

import { formatLocalizedSeconds } from './sessionDurationFormat';
import {
  applyMobileSessionRebalancePreferencePatch,
  prefetchedRebalances as prefetched,
  inFlightRebalances as inFlight,
  rebalanceCacheKey as cacheKey,
  type MobileRebalanceSuggestion,
} from './sessionRebalanceCache';
export { applyMobileSessionRebalancePreferencePatch, type MobileRebalanceSuggestion } from './sessionRebalanceCache';

export const SESSION_REBALANCE_QUERY_TIMEOUT_MS = 5_000;
export const SESSION_REBALANCE_CACHE_MS = 10 * 60_000;
export const SESSION_REBALANCE_REFRESH_MS = 5 * 60_000;
const MAX_PREFETCHED = 100;

const MEMBER_KEY = /^[A-Za-z0-9_.:-]{1,300}$/;
// eslint-disable-next-line no-control-regex -- 控制字符是显式拒绝目标
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const MAX_WINDOW_MS = 31 * 86_400_000;
const MAX_REBALANCE_LABEL_LENGTH = 128 * 2 + 3;

export type MobileRebalanceChoice = 'switch' | 'remember' | 'disable' | 'cancel';

type Invoke = (deviceId: string, channel: string, args?: unknown[]) => Promise<unknown>;

export function parseMobileRebalanceSuggestion(raw: unknown): MobileRebalanceSuggestion | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (value.kind !== 'ask' && value.kind !== 'auto') return null;
  if (typeof value.memberKey !== 'string' || !MEMBER_KEY.test(value.memberKey)) return null;
  const label = typeof value.label === 'string' ? value.label.trim() : '';
  const quota = value.quota as Record<string, unknown> | null | undefined;
  if (!label || label.length > MAX_REBALANCE_LABEL_LENGTH || CONTROL_CHARS.test(label) || !quota || typeof quota !== 'object') return null;
  const { usedPercent, resetAtMs, windowMs } = quota;
  if (typeof usedPercent !== 'number' || !Number.isFinite(usedPercent)) return null;
  if (typeof windowMs !== 'number' || !Number.isFinite(windowMs) || windowMs <= 0 || windowMs > MAX_WINDOW_MS) return null;
  if (resetAtMs !== null && (typeof resetAtMs !== 'number' || !Number.isFinite(resetAtMs) || resetAtMs <= 0)) return null;
  return {
    kind: value.kind,
    memberKey: value.memberKey,
    label,
    quota: { usedPercent: Math.min(100, Math.max(0, usedPercent)), resetAtMs, windowMs },
  };
}

export function describeMobileRebalance(suggestion: MobileRebalanceSuggestion, nowMs = Date.now()): string {
  const left = Math.max(0, Math.round(100 - suggestion.quota.usedPercent));
  const remainingMs = suggestion.quota.resetAtMs === null ? null : suggestion.quota.resetAtMs - nowMs;
  const quota = remainingMs !== null && remainingMs > 0
    ? i18n.t('session.providerGroupRebalance.quotaReset', {
        left,
        reset: formatLocalizedSeconds(Math.ceil(remainingMs / 60_000) * 60),
      })
    : i18n.t('session.providerGroupRebalance.quota', { left });
  return i18n.t('session.providerGroupRebalance.body', { label: suggestion.label, quota });
}

export function askMobileSessionRebalance(suggestion: MobileRebalanceSuggestion): Promise<MobileRebalanceChoice> {
  return new Promise((resolve) => {
    Alert.alert(
      i18n.t('session.providerGroupRebalance.title', { label: suggestion.label }),
      describeMobileRebalance(suggestion),
      [
        { text: i18n.t('session.providerGroupRebalance.cancel'), style: 'cancel', onPress: () => resolve('cancel') },
        { text: i18n.t('session.providerGroupRebalance.moreOptions'), onPress: () => {
          Alert.alert(
            i18n.t('session.providerGroupRebalance.title', { label: suggestion.label }),
            describeMobileRebalance(suggestion),
            [
              { text: i18n.t('session.providerGroupRebalance.cancel'), style: 'cancel', onPress: () => resolve('cancel') },
              { text: i18n.t('session.providerGroupRebalance.disable'), onPress: () => resolve('disable') },
              { text: i18n.t('session.providerGroupRebalance.remember'), onPress: () => resolve('remember') },
            ],
            { cancelable: false },
          );
        } },
        { text: i18n.t('session.providerGroupRebalance.confirm'), onPress: () => resolve('switch') },
      ],
      { cancelable: false },
    );
  });
}

function withTimeout<T>(promise: Promise<T>, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), SESSION_REBALANCE_QUERY_TIMEOUT_MS);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}

export async function prefetchMobileSessionRebalance(invoke: Invoke, hostDeviceId: string, sessionId: string): Promise<void> {
  const key = cacheKey(hostDeviceId, sessionId);
  if (inFlight.has(key)) return;
  const request = { invalidated: false };
  inFlight.set(key, request);
  try {
    const raw = await withTimeout(
      invoke(hostDeviceId, PROVIDER_GROUP_REMOTE_CHANNEL, [{ action: 'rebalance-suggestion', sessionId }]),
      null,
    );
    if (request.invalidated) return;
    prefetched.delete(key);
    prefetched.set(key, { at: Date.now(), suggestion: parseMobileRebalanceSuggestion(raw) });
    if (prefetched.size > MAX_PREFETCHED) prefetched.delete(prefetched.keys().next().value!);
  } finally {
    inFlight.delete(key);
  }
}

export function useMobileSessionRebalancePrefetch(input: {
  invoke: Invoke;
  hostDeviceId: string;
  sessionId: string;
  idle: boolean;
}): void {
  const { invoke, hostDeviceId, sessionId, idle } = input;
  useEffect(() => {
    if (!hostDeviceId || !sessionId || !idle) return;
    void prefetchMobileSessionRebalance(invoke, hostDeviceId, sessionId);
    const timer = setInterval(
      () => void prefetchMobileSessionRebalance(invoke, hostDeviceId, sessionId),
      SESSION_REBALANCE_REFRESH_MS,
    );
    return () => clearInterval(timer);
  }, [invoke, hostDeviceId, sessionId, idle]);
}

function takePrefetched(hostDeviceId: string, sessionId: string): MobileRebalanceSuggestion | null {
  const key = cacheKey(hostDeviceId, sessionId);
  const entry = prefetched.get(key);
  prefetched.delete(key);
  return entry && Date.now() - entry.at <= SESSION_REBALANCE_CACHE_MS ? entry.suggestion : null;
}

export async function offerMobileSessionRebalance(input: {
  invoke: Invoke;
  hostDeviceId: string;
  sessionId: string;
  clientId: string;
  ask(suggestion: MobileRebalanceSuggestion): Promise<MobileRebalanceChoice>;
  beforeWait?: () => boolean;
}): Promise<void> {
  const { invoke, hostDeviceId, sessionId } = input;
  const suggestion = takePrefetched(hostDeviceId, sessionId);
  if (!suggestion) return;
  if (input.beforeWait?.() === false) return;
  const choice = suggestion.kind === 'auto' ? 'switch' : await input.ask(suggestion);
  if (choice === 'cancel') return;
  if (choice === 'disable') {
    const completion = invoke(hostDeviceId, PROVIDER_GROUP_REMOTE_CHANNEL, [{
      action: 'rebalance-preference', sessionId, enabled: false,
    }]).then((result) => {
      if (!result || typeof result !== 'object' || (result as { ok?: unknown }).ok !== true) {
        Alert.alert(i18n.t('session.providerGroupRebalance.disable'), i18n.t('session.providerGroupRebalance.disableFailed'));
      } else {
        applyMobileSessionRebalancePreferencePatch(hostDeviceId, sessionId, { providerGroupRebalanceEnabled: false });
      }
    }, () => {
      Alert.alert(i18n.t('session.providerGroupRebalance.disable'), i18n.t('session.providerGroupRebalance.disableFailed'));
    });
    await withTimeout(completion, undefined);
    return;
  }
  try {
    await invoke(hostDeviceId, PROVIDER_GROUP_REMOTE_CHANNEL, [{
      action: 'rebalance-decision',
      sessionId,
      clientId: input.clientId,
      memberKey: suggestion.memberKey,
      remember: choice === 'remember',
    }]);
  } catch {
  }
}
