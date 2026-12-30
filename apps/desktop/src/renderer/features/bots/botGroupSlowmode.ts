import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { TFunction } from 'i18next';
import { getDataOwnerGeneration, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  BOT_GROUP_SLOWMODE_PRESET_SECONDS,
  computeBotGroupSlowmodeCooldownMs,
  normalizeBotGroupSlowmodeSeconds,
  reconcileBotGroupSlowmodeInterval,
  withBotGroupSlowmodeLimit,
  type BotGroupSlowmodeBucket,
  type BotGroupSlowmodeScope,
} from '../../../shared/botGroupChat';

const buckets = new Map<string, BotGroupSlowmodeBucket>();
const detachedIntervals = new Map<string, number>();
const enabledComposers = new Map<string, number>();
const listeners = new Set<() => void>();
let snapshotVersion = 0;

function keyOf(groupId: string, scope: BotGroupSlowmodeScope): string {
  const { dataOwnerId, generation } = getDataOwnerGeneration();
  return JSON.stringify([dataOwnerId ?? generation, groupId, scope]);
}

function deleteBucket(key: string): boolean {
  detachedIntervals.delete(key);
  return buckets.delete(key);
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
  const next = withBotGroupSlowmodeLimit(current, retryAt, Date.now());
  if (next === current) return;
  buckets.set(key, next);
  notify();
}

export function clearBotGroupSlowmodeCooldown(
  groupId?: string,
  scope?: BotGroupSlowmodeScope,
): void {
  if (!groupId) {
    if (buckets.size === 0) return;
    buckets.clear();
    detachedIntervals.clear();
    notify();
    return;
  }
  if (scope) {
    if (deleteBucket(keyOf(groupId, scope))) notify();
    return;
  }
  let changed = false;
  for (const s of ['topic_post', 'message'] as const) {
    if (deleteBucket(keyOf(groupId, s))) changed = true;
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
  const interval = normalizeBotGroupSlowmodeSeconds(input.intervalSeconds);
  const [now, setNow] = useState(() => Date.now());

  const key = useSyncExternalStore(subscribeDataOwnerGeneration, () => keyOf(input.groupId, input.scope));
  const bucket = buckets.get(key);
  const previous = useRef<{ key: string; interval: number } | null>(null);
  useEffect(() => {
    if (!interval && previous.current?.key !== key && enabledComposers.has(key)) {
      previous.current = null;
      return;
    }
    const current = buckets.get(key);
    const previousInterval = previous.current?.key === key
      ? previous.current.interval
      : detachedIntervals.get(key);
    previous.current = { key, interval };
    if (current) {
      detachedIntervals.delete(key);
      if (previousInterval !== undefined && interval < previousInterval) {
        const next = reconcileBotGroupSlowmodeInterval(current, interval);
        if (next !== current) {
          buckets.set(key, next);
          notify();
        }
      }
    }
    if (!interval) return;
    enabledComposers.set(key, (enabledComposers.get(key) ?? 0) + 1);
    return () => {
      if (buckets.get(key)?.serverRetryAt !== undefined) detachedIntervals.set(key, interval);
      const count = enabledComposers.get(key) ?? 0;
      if (count > 1) {
        enabledComposers.set(key, count - 1);
        return;
      }
      enabledComposers.delete(key);
    };
  }, [key, interval]);

  const lastSentAt = Math.max(
    bucket?.lastSentAt ?? 0,
    typeof input.selfLastSentAt === 'number' && Number.isFinite(input.selfLastSentAt) ? input.selfLastSentAt : 0,
  ) || undefined;
  const serverRetryAt = interval > 0 ? bucket?.serverRetryAt : undefined;
  const currentNow = Math.max(now, Date.now());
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
