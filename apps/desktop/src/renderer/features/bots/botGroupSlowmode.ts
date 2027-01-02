import { useEffect, useState, useSyncExternalStore } from 'react';
import type { TFunction } from 'i18next';
import { getDataOwnerGeneration, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  BOT_GROUP_SLOWMODE_PRESET_SECONDS,
  computeBotGroupSlowmodeCooldownMs,
  normalizeBotGroupSlowmodeSeconds,
  type BotGroupSlowmodeScope,
} from '../../../shared/botGroupChat';

interface SlowmodeBucket {
  lastSentAt?: number;
  serverRetryAt?: number;
  serverRetryIntervalSeconds?: number;
  shortenedCapAt?: number;
  knownIntervalSeconds?: number;
}

const buckets = new Map<string, SlowmodeBucket>();
const listeners = new Set<() => void>();
let snapshotVersion = 0;

function effectiveServerRetryAt(
  bucket: SlowmodeBucket | undefined,
  interval: number,
): number | undefined {
  if (interval <= 0 || bucket?.serverRetryAt === undefined) return undefined;
  const baseInterval = bucket.serverRetryIntervalSeconds;
  if (baseInterval === undefined || interval >= baseInterval) return bucket.serverRetryAt;
  const shifted = bucket.serverRetryAt - (baseInterval - interval) * 1_000;
  return bucket.shortenedCapAt !== undefined ? Math.min(shifted, bucket.shortenedCapAt) : shifted;
}

function keyOf(groupId: string, scope: BotGroupSlowmodeScope): string {
  const { dataOwnerId, generation } = getDataOwnerGeneration();
  return JSON.stringify([dataOwnerId ?? generation, groupId, scope]);
}

function notify(): void {
  snapshotVersion += 1;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function getVersion(): number {
  return snapshotVersion;
}

export function recordBotGroupSlowmodeSent(
  groupId: string,
  scope: BotGroupSlowmodeScope,
  sentAt = Date.now(),
): void {
  if (!groupId || !Number.isFinite(sentAt)) return;
  const key = keyOf(groupId, scope);
  const current = buckets.get(key) ?? {};
  buckets.set(key, {
    ...current,
    lastSentAt: Math.max(current.lastSentAt ?? 0, sentAt),
  });
  notify();
}

export function recordBotGroupSlowmodeLimit(
  groupId: string,
  scope: BotGroupSlowmodeScope,
  retryAt: number,
): void {
  if (!groupId || !Number.isFinite(retryAt)) return;
  const key = keyOf(groupId, scope);
  const current = buckets.get(key) ?? {};
  const currentEffective =
    current.knownIntervalSeconds !== undefined
      ? (effectiveServerRetryAt(current, current.knownIntervalSeconds) ?? 0)
      : (current.serverRetryAt ?? 0);
  if (retryAt > currentEffective) {
    const knownInterval =
      current.knownIntervalSeconds && current.knownIntervalSeconds > 0
        ? current.knownIntervalSeconds
        : undefined;
    buckets.set(key, {
      ...current,
      serverRetryAt: retryAt,
      serverRetryIntervalSeconds: knownInterval,
      shortenedCapAt: undefined,
    });
    notify();
  }
}

export function clearBotGroupSlowmodeCooldown(
  groupId?: string,
  scope?: BotGroupSlowmodeScope,
): void {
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

export function useBotGroupSlowmodeCooldown(input: {
  groupId: string;
  scope: BotGroupSlowmodeScope;
  intervalSeconds: number;
  selfLastSentAt?: number | null;
}): { remainingMs: number; remainingSeconds: number; active: boolean } {
  const version = useSyncExternalStore(subscribe, getVersion);
  const key = useSyncExternalStore(subscribeDataOwnerGeneration, () => keyOf(input.groupId, input.scope));
  const interval = normalizeBotGroupSlowmodeSeconds(input.intervalSeconds);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const current = buckets.get(key);
    if (!current) return;
    if (interval <= 0) {
      if (
        current.serverRetryAt !== undefined ||
        current.serverRetryIntervalSeconds !== undefined ||
        current.shortenedCapAt !== undefined
      ) {
        buckets.set(key, {
          ...current,
          serverRetryAt: undefined,
          serverRetryIntervalSeconds: undefined,
          shortenedCapAt: undefined,
          knownIntervalSeconds: 0,
        });
        notify();
      }
      return;
    }
    const nextRetryInterval =
      current.serverRetryAt !== undefined && current.serverRetryIntervalSeconds === undefined
        ? interval
        : current.serverRetryIntervalSeconds;
    const intervalChanged = current.knownIntervalSeconds !== interval;
    const nextShortenedCapAt =
      nextRetryInterval !== undefined && interval < nextRetryInterval
        ? current.shortenedCapAt === undefined
          ? Date.now() + interval * 1_000
          : intervalChanged
            ? Math.min(current.shortenedCapAt, Date.now() + interval * 1_000)
            : current.shortenedCapAt
        : undefined;
    if (
      intervalChanged ||
      nextRetryInterval !== current.serverRetryIntervalSeconds ||
      nextShortenedCapAt !== current.shortenedCapAt
    ) {
      const capChanged = nextShortenedCapAt !== current.shortenedCapAt;
      buckets.set(key, {
        ...current,
        serverRetryIntervalSeconds: nextRetryInterval,
        shortenedCapAt: nextShortenedCapAt,
        knownIntervalSeconds: interval,
      });
      if (capChanged) notify();
    }
  }, [key, interval, version]);

  const bucket = buckets.get(key);
  const lastSentAt = Math.max(
    bucket?.lastSentAt ?? 0,
    typeof input.selfLastSentAt === 'number' && Number.isFinite(input.selfLastSentAt) ? input.selfLastSentAt : 0,
  ) || undefined;
  const currentNow = Math.max(now, Date.now());
  const effectiveRetryAt = effectiveServerRetryAt(bucket, interval);
  const serverRetryAt =
    effectiveRetryAt !== undefined && effectiveRetryAt > currentNow ? effectiveRetryAt : undefined;
  const remainingMs = computeBotGroupSlowmodeCooldownMs({
    intervalSeconds: interval,
    lastSentAt,
    serverRetryAt,
    now: currentNow,
  });

  useEffect(() => {
    if (remainingMs <= 0) return;
    const delay = Math.min(1_000, Math.max(100, remainingMs % 1_000 || 1_000));
    const timer = window.setTimeout(() => setNow(Date.now()), delay);
    return () => window.clearTimeout(timer);
  }, [remainingMs, version, now]);

  return {
    remainingMs,
    remainingSeconds: Math.ceil(remainingMs / 1_000),
    active: remainingMs > 0,
  };
}

export function formatBotGroupSlowmodeDuration(seconds: number, t: TFunction): string {
  const normalized = normalizeBotGroupSlowmodeSeconds(seconds);
  if (normalized <= 0) return t('bots.groupChat.server.settings.slowmodeOff');
  if (normalized % 3600 === 0) {
    return t('bots.groupChat.server.settings.slowmodeHours', { count: normalized / 3600 });
  }
  if (normalized % 60 === 0) {
    return t('bots.groupChat.server.settings.slowmodeMinutes', { count: normalized / 60 });
  }
  return t('bots.groupChat.server.settings.slowmodeSeconds', { count: normalized });
}

export function buildBotGroupSlowmodeOptions(currentSeconds: number, t: TFunction): Array<{ value: string; label: string }> {
  const normalized = normalizeBotGroupSlowmodeSeconds(currentSeconds);
  const values = new Set<number>(BOT_GROUP_SLOWMODE_PRESET_SECONDS);
  if (normalized > 0) values.add(normalized);
  return [...values].sort((a, b) => a - b).map(seconds => ({
    value: String(seconds),
    label: formatBotGroupSlowmodeDuration(seconds, t),
  }));
}
