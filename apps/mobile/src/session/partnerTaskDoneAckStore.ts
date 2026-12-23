import { partnerTaskDoneAckKey } from '@cindy/maker-shared/teammate-status';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useCallback, useEffect, useSyncExternalStore } from 'react';

const STORAGE_PREFIX = 'cindy.partnerTaskDoneAck.v2.';
const ANON_USER = '__anon__';
const MAX_ACK_ENTRIES = 500;
const CONVERSATION_SEEN_PREFIX = '["conversation-seen",';
const EMPTY_ACK_MAP: Readonly<Record<string, number>> = Object.freeze(Object.create(null));

const memoryByUser = new Map<string, Readonly<Record<string, number>>>();
const loadedUsers = new Set<string>();
const loadingUsers = new Set<string>();
const listeners = new Set<() => void>();
let epoch = 0;

function emit(): void {
  for (const listener of listeners) listener();
}

function userBucketKey(userId: string): string {
  return userId || ANON_USER;
}

function storageKey(userId: string): string {
  return `${STORAGE_PREFIX}${userId}`;
}

function conversationSeenKey(deviceId: string, botId: string): string {
  return JSON.stringify(['conversation-seen', deviceId, botId]);
}

function normalizeAckMap(value: unknown): Record<string, number> {
  const normalized: Record<string, number> = Object.create(null);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return normalized;
  const entries: Array<[string, number]> = [];
  for (const [key, timestamp] of Object.entries(value)) {
    if (key && typeof timestamp === 'number' && Number.isFinite(timestamp) && timestamp > 0) {
      entries.push([key, Math.floor(timestamp)]);
    }
  }
  entries.sort((left, right) => right[1] - left[1]);
  for (const [key, timestamp] of entries.slice(0, MAX_ACK_ENTRIES)) {
    normalized[key] = timestamp;
  }
  return normalized;
}

function mergeAckMaps(
  left: Readonly<Record<string, number>>,
  right: Readonly<Record<string, number>>,
): Record<string, number> {
  const merged: Record<string, number> = Object.create(null);
  for (const [key, at] of Object.entries(left)) merged[key] = at;
  for (const [key, at] of Object.entries(right)) {
    if (at > (merged[key] ?? 0)) merged[key] = at;
  }
  return normalizeAckMap(merged);
}

function sameAckMaps(
  left: Readonly<Record<string, number>>,
  right: Readonly<Record<string, number>>,
): boolean {
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key) => left[key] === right[key]);
}

function hydrateUserAckMap(userId: string): void {
  if (!userId) return;
  const bucket = userBucketKey(userId);
  if (loadedUsers.has(bucket) || loadingUsers.has(bucket)) return;
  loadingUsers.add(bucket);
  const expectedEpoch = epoch;
  void AsyncStorage.getItem(storageKey(userId))
    .then((raw) => {
      if (epoch !== expectedEpoch) return;
      loadedUsers.add(bucket);
      let parsed: unknown = null;
      if (raw) {
        try {
          parsed = JSON.parse(raw);
        } catch {
          parsed = null;
        }
      }
      const persisted = normalizeAckMap(parsed);
      const current = memoryByUser.get(bucket) ?? EMPTY_ACK_MAP;
      const merged = mergeAckMaps(current, persisted);
      if (!sameAckMaps(current, merged)) {
        memoryByUser.set(bucket, Object.keys(merged).length > 0 ? merged : EMPTY_ACK_MAP);
        emit();
      }
      if (!sameAckMaps(persisted, merged) && Object.keys(merged).length > 0) {
        void AsyncStorage.setItem(storageKey(userId), JSON.stringify(merged)).catch(() => undefined);
      }
    })
    .catch(() => undefined)
    .finally(() => {
      loadingUsers.delete(bucket);
    });
}

export function getMobilePartnerTaskDoneAckMap(userId: string): Readonly<Record<string, number>> {
  return memoryByUser.get(userBucketKey(userId)) ?? EMPTY_ACK_MAP;
}

export function acknowledgeMobilePartnerTaskDone(
  userId: string,
  partnerKey: string,
  completionKeys: readonly string[],
): boolean {
  if (!partnerKey || completionKeys.length === 0) return false;
  const bucket = userBucketKey(userId);
  const current = memoryByUser.get(bucket) ?? EMPTY_ACK_MAP;
  const additions: Record<string, number> = Object.create(null);
  const acknowledgedAt = Math.max(1, Date.now());
  for (const completion of completionKeys) {
    const key = partnerTaskDoneAckKey(partnerKey, completion);
    if (completion && !current[key]) additions[key] = acknowledgedAt;
  }
  if (Object.keys(additions).length === 0) return false;
  commitUserAckMap(userId, bucket, normalizeAckMap({ ...current, ...additions }));
  return true;
}

function commitUserAckMap(userId: string, bucket: string, nextMap: Readonly<Record<string, number>>): void {
  memoryByUser.set(bucket, nextMap);
  emit();
  if (!userId) return;
  if (loadedUsers.has(bucket)) {
    void AsyncStorage.setItem(storageKey(userId), JSON.stringify(nextMap)).catch(() => undefined);
  } else {
    hydrateUserAckMap(userId);
  }
}

export function recordMobilePartnerConversationSeen(
  userId: string,
  deviceId: string,
  botId: string,
  seenAtMs: number,
): void {
  if (!userId || !deviceId || !botId || !Number.isFinite(seenAtMs) || seenAtMs <= 0) return;
  const bucket = userBucketKey(userId);
  const current = memoryByUser.get(bucket) ?? EMPTY_ACK_MAP;
  const key = conversationSeenKey(deviceId, botId);
  const seenAt = Math.floor(seenAtMs);
  if ((current[key] ?? 0) >= seenAt) return;
  commitUserAckMap(userId, bucket, normalizeAckMap({ ...current, [key]: seenAt }));
}

export function getMobilePartnerConversationSeenAt(userId: string, deviceId: string, botId: string): number {
  return getMobilePartnerTaskDoneAckMap(userId)[conversationSeenKey(deviceId, botId)] ?? 0;
}

function conversationSeenSignature(userId: string): string {
  const map = getMobilePartnerTaskDoneAckMap(userId);
  return Object.keys(map)
    .filter((key) => key.startsWith(CONVERSATION_SEEN_PREFIX))
    .sort()
    .map((key) => `${key}=${map[key]}`)
    .join('\n');
}

export function useMobilePartnerConversationSeenSignature(userId: string): string {
  useEffect(() => {
    hydrateUserAckMap(userId);
  }, [userId]);

  const getSnapshot = useCallback(() => conversationSeenSignature(userId), [userId]);
  return useSyncExternalStore(subscribeMobilePartnerTaskDoneAck, getSnapshot, getSnapshot);
}

export function subscribeMobilePartnerTaskDoneAck(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useMobilePartnerTaskDoneAckMap(userId: string): Readonly<Record<string, number>> {
  useEffect(() => {
    hydrateUserAckMap(userId);
  }, [userId]);

  const getSnapshot = useCallback(() => getMobilePartnerTaskDoneAckMap(userId), [userId]);
  return useSyncExternalStore(subscribeMobilePartnerTaskDoneAck, getSnapshot, getSnapshot);
}

export function resetMobilePartnerTaskDoneAckForTests(): void {
  epoch += 1;
  memoryByUser.clear();
  loadedUsers.clear();
  loadingUsers.clear();
  emit();
}
