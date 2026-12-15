import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { TFunction } from 'i18next';
import { getMobileAuthOwner, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import {
  BOT_GROUP_SLOWMODE_PRESET_SECONDS,
  computeBotGroupSlowmodeCooldownMs,
  normalizeBotGroupSlowmodeSeconds,
  type BotGroupSlowmodeScope,
} from '@cindy/maker-shared/botGroupChat';

interface SlowmodeBucket {
  lastSentAt?: number;
  serverRetryAt?: number;
  limitEpoch?: number;
  knownIntervalSeconds?: number;
}

const buckets = new Map<string, SlowmodeBucket>();
const listeners = new Set<() => void>();
let version = 0;
let syncEpoch = 0;
let lastAuthOwnerKey = getMobileAuthOwner().accountKey;

function keyOf(groupId: string, scope: BotGroupSlowmodeScope): string {
  return `${getMobileAuthOwner().accountKey}\0${groupId}\0${scope}`;
}

export function nextMobileBotGroupSlowmodeSyncEpoch(): number {
  syncEpoch += 1;
  return syncEpoch;
}

function notify(): void {
  version += 1;
  for (const listener of listeners) listener();
}

subscribeMobileAuthOwner(() => {
  const nextOwnerKey = getMobileAuthOwner().accountKey;
  if (nextOwnerKey === lastAuthOwnerKey) return;
  lastAuthOwnerKey = nextOwnerKey;
  if (buckets.size === 0) return;
  buckets.clear();
  notify();
});

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function getVersion(): number {
  return version;
}

export function recordMobileBotGroupSlowmodeSent(
  groupId: string,
  scope: BotGroupSlowmodeScope,
  sentAt = Date.now(),
): void {
  if (!groupId || !Number.isFinite(sentAt)) return;
  const key = keyOf(groupId, scope);
  const current = buckets.get(key) ?? {};
  buckets.set(key, { ...current, lastSentAt: Math.max(current.lastSentAt ?? 0, sentAt) });
  notify();
}

export function recordMobileBotGroupSlowmodeLimit(
  groupId: string,
  scope: BotGroupSlowmodeScope,
  retryAt: number,
): void {
  if (!groupId || !Number.isFinite(retryAt)) return;
  const key = keyOf(groupId, scope);
  const current = buckets.get(key) ?? {};
  buckets.set(key, {
    ...current,
    serverRetryAt: Math.max(current.serverRetryAt ?? 0, retryAt),
    limitEpoch: nextMobileBotGroupSlowmodeSyncEpoch(),
    ...(current.knownIntervalSeconds === 0 ? { knownIntervalSeconds: undefined } : {}),
  });
  notify();
}

export function clearMobileBotGroupSlowmodeCooldown(groupId?: string, scope?: BotGroupSlowmodeScope): void {
  if (!groupId) {
    if (buckets.size === 0) return;
    buckets.clear();
    notify();
    return;
  }
  if (scope) {
    if (buckets.delete(keyOf(groupId, scope))) notify();
    return;
  }
  let changed = false;
  for (const s of ['topic_post', 'message'] as const) {
    if (buckets.delete(keyOf(groupId, s))) changed = true;
  }
  if (changed) notify();
}

export function useMobileBotGroupSlowmodeCooldown(input: {
  groupId: string;
  scope: BotGroupSlowmodeScope;
  intervalSeconds: number;
  selfLastSentAt?: number | null;
  verifiedEpoch?: number;
}): { remainingMs: number; remainingSeconds: number; active: boolean } {
  const storeVersion = useSyncExternalStore(subscribe, getVersion);
  const interval = normalizeBotGroupSlowmodeSeconds(input.intervalSeconds);
  const [now, setNow] = useState(() => Date.now());
  const prevIntervalRef = useRef<{ key: string; interval: number }>({
    key: keyOf(input.groupId, input.scope),
    interval,
  });

  useEffect(() => {
    const key = keyOf(input.groupId, input.scope);
    const previousInterval = prevIntervalRef.current.key === key ? prevIntervalRef.current.interval : undefined;
    prevIntervalRef.current = { key, interval };
    const current = buckets.get(key);
    if (!current) return;
    const hasEpochTracking = typeof input.verifiedEpoch === 'number' && current.limitEpoch !== undefined;
    const authoritativeAfterLimit = hasEpochTracking && input.verifiedEpoch! > current.limitEpoch!;
    const canReconcile = hasEpochTracking ? authoritativeAfterLimit : true;
    if (interval <= 0) {
      const transitionedOff = previousInterval !== undefined && previousInterval > 0;
      if (canReconcile && (transitionedOff || authoritativeAfterLimit) && (current.serverRetryAt !== undefined || current.limitEpoch !== undefined)) {
        buckets.set(key, { ...current, serverRetryAt: undefined, limitEpoch: undefined, knownIntervalSeconds: 0 });
        notify();
      }
      return;
    }
    const shortened = previousInterval !== undefined && previousInterval > interval;
    if (canReconcile && (shortened || authoritativeAfterLimit) && current.serverRetryAt !== undefined) {
      const capped = Math.min(current.serverRetryAt, Date.now() + interval * 1_000);
      if (capped < current.serverRetryAt || current.knownIntervalSeconds !== interval) {
        buckets.set(key, { ...current, serverRetryAt: capped, knownIntervalSeconds: interval });
        notify();
      }
    } else if (current.knownIntervalSeconds !== interval) {
      buckets.set(key, { ...current, knownIntervalSeconds: interval });
    }
  }, [input.groupId, input.scope, interval, input.verifiedEpoch]);

  const bucket = buckets.get(keyOf(input.groupId, input.scope));
  const lastSentAt = Math.max(
    bucket?.lastSentAt ?? 0,
    typeof input.selfLastSentAt === 'number' && Number.isFinite(input.selfLastSentAt) ? input.selfLastSentAt : 0,
  ) || undefined;
  const serverRetryAt = bucket?.serverRetryAt;
  const currentNow = Math.max(now, Date.now());
  const remainingMs = interval > 0
    ? computeBotGroupSlowmodeCooldownMs({
        intervalSeconds: interval,
        lastSentAt,
        serverRetryAt,
        now: currentNow,
      })
    : typeof serverRetryAt === 'number' && Number.isFinite(serverRetryAt) && serverRetryAt > currentNow
      ? serverRetryAt - currentNow
      : 0;

  useEffect(() => {
    if (remainingMs <= 0) return;
    const delay = Math.min(1_000, Math.max(100, remainingMs % 1_000 || 1_000));
    const timer = setTimeout(() => setNow(Date.now()), delay);
    return () => clearTimeout(timer);
  }, [remainingMs, storeVersion, now]);

  return {
    remainingMs,
    remainingSeconds: Math.ceil(remainingMs / 1_000),
    active: remainingMs > 0,
  };
}

export function formatMobileBotGroupSlowmodeDuration(seconds: number, t: TFunction): string {
  const normalized = normalizeBotGroupSlowmodeSeconds(seconds);
  if (normalized <= 0) return t('groupChat.settings.slowmodeOff');
  if (normalized % 3600 === 0) {
    return t('groupChat.settings.slowmodeHours', { count: normalized / 3600 });
  }
  if (normalized % 60 === 0) {
    return t('groupChat.settings.slowmodeMinutes', { count: normalized / 60 });
  }
  return t('groupChat.settings.slowmodeSeconds', { count: normalized });
}

export function buildMobileBotGroupSlowmodeChoices(currentSeconds: number, t: TFunction): Array<{ id: string; title: string }> {
  const normalized = normalizeBotGroupSlowmodeSeconds(currentSeconds);
  const values = new Set<number>(BOT_GROUP_SLOWMODE_PRESET_SECONDS);
  if (normalized > 0) values.add(normalized);
  return [...values].sort((a, b) => a - b).map(seconds => ({
    id: String(seconds),
    title: formatMobileBotGroupSlowmodeDuration(seconds, t),
  }));
}
