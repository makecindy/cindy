import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { TFunction } from 'i18next';
import {
  BOT_GROUP_SLOWMODE_PRESET_SECONDS,
  computeBotGroupSlowmodeCooldownMs,
  normalizeBotGroupSlowmodeSeconds,
  reconcileBotGroupSlowmodeInterval,
  type BotGroupSlowmodeBucket,
  type BotGroupSlowmodeScope,
} from '@cindy/maker-shared/botGroupChat';
import {
  getMobileAuthOwner,
  subscribeMobileAuthOwner,
} from '@/auth/authOwnerGeneration';

const buckets = new Map<string, BotGroupSlowmodeBucket>();
// Tie the previous interval to this exact deadline. A fresh rejection replaces the bucket.
const detachedIntervals = new WeakMap<BotGroupSlowmodeBucket, number>();
const enabledComposers = new Map<string, number>();
const listeners = new Set<() => void>();
let version = 0;

function keyOf(accountKey: string, groupId: string, scope: BotGroupSlowmodeScope): string {
  return `${accountKey}:${groupId}:${scope}`;
}

function notify(): void {
  version += 1;
  for (const listener of listeners) listener();
}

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
  const owner = getMobileAuthOwner();
  if (owner.switching) return;
  const key = keyOf(owner.accountKey, groupId, scope);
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
  const owner = getMobileAuthOwner();
  if (owner.switching) return;
  const key = keyOf(owner.accountKey, groupId, scope);
  const current = buckets.get(key) ?? {};
  if (current.serverRetryAt !== undefined && current.serverRetryAt >= retryAt) return;
  buckets.set(key, { lastSentAt: current.lastSentAt, serverRetryAt: retryAt, limitReceivedAt: Date.now() });
  notify();
}

export function clearMobileBotGroupSlowmodeCooldown(groupId?: string, scope?: BotGroupSlowmodeScope): void {
  if (!groupId) {
    if (buckets.size === 0) return;
    buckets.clear();
    notify();
    return;
  }
  const { accountKey } = getMobileAuthOwner();
  if (scope) {
    if (buckets.delete(keyOf(accountKey, groupId, scope))) notify();
    return;
  }
  let changed = false;
  for (const s of ['topic_post', 'message'] as const) {
    if (buckets.delete(keyOf(accountKey, groupId, s))) changed = true;
  }
  if (changed) notify();
}

export function useMobileBotGroupSlowmodeCooldown(input: {
  groupId: string;
  scope: BotGroupSlowmodeScope;
  intervalSeconds: number;
  selfLastSentAt?: number | null;
}): { remainingMs: number; remainingSeconds: number; active: boolean } {
  const storeVersion = useSyncExternalStore(subscribe, getVersion);
  const { accountKey } = useSyncExternalStore(
    subscribeMobileAuthOwner,
    getMobileAuthOwner,
    getMobileAuthOwner,
  );
  const interval = normalizeBotGroupSlowmodeSeconds(input.intervalSeconds);
  const [now, setNow] = useState(() => Date.now());

  const key = keyOf(accountKey, input.groupId, input.scope);
  const bucket = buckets.get(key);
  const previous = useRef<{ key: string; interval: number } | null>(null);
  useEffect(() => {
    const current = buckets.get(key);
    const previousInterval = previous.current?.key === key
      ? previous.current.interval
      : current && detachedIntervals.get(current);
    previous.current = { key, interval };
    if (current) {
      detachedIntervals.delete(current);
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
      // Only the last enabled composer can leave a deadline for a future mount.
      const count = enabledComposers.get(key) ?? 0;
      if (count > 1) {
        enabledComposers.set(key, count - 1);
        return;
      }
      enabledComposers.delete(key);
      const cached = buckets.get(key);
      if (cached?.serverRetryAt !== undefined) detachedIntervals.set(cached, interval);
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
    const timer = setTimeout(() => setNow(Date.now()), delay);
    return () => clearTimeout(timer);
  }, [remainingMs, storeVersion, accountKey, now]);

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
