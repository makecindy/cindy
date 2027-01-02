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
  knownIntervalSeconds?: number;
}

const buckets = new Map<string, SlowmodeBucket>();
const listeners = new Set<() => void>();
let snapshotVersion = 0;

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
  buckets.set(key, {
    ...current,
    serverRetryAt: Math.max(current.serverRetryAt ?? 0, retryAt),
  });
  notify();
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
      if (current.serverRetryAt !== undefined) {
        buckets.set(key, { ...current, serverRetryAt: undefined, knownIntervalSeconds: 0 });
        notify();
      }
      return;
    }
    if (current.knownIntervalSeconds !== undefined && interval < current.knownIntervalSeconds && current.serverRetryAt !== undefined) {
      const currentNow = Date.now();
      const shortened = Math.min(
        current.serverRetryAt - (current.knownIntervalSeconds - interval) * 1_000,
        currentNow + interval * 1_000,
      );
      buckets.set(key, {
        ...current,
        serverRetryAt: shortened > currentNow ? shortened : undefined,
        knownIntervalSeconds: interval,
      });
      notify();
    } else if (current.knownIntervalSeconds !== interval) {
      buckets.set(key, { ...current, knownIntervalSeconds: interval });
    }
  }, [key, interval, version]);

  const bucket = buckets.get(key);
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
