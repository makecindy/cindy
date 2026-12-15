import { useCallback, useEffect, useSyncExternalStore } from 'react';
import {
  readSidebarOwnerStorage,
  sidebarOwnerStorageKey,
  writeSidebarOwnerStorage,
} from '@/lib/sidebarOwnerStorage';

const PARTNER_TASK_DONE_ACK_KEY = 'sidebar.partnerTaskDoneAck.v1';
const ANON_OWNER = '__anon__';
const MAX_ACK_ENTRIES = 500;
const EMPTY_ACK_MAP: Readonly<Record<string, number>> = Object.freeze(Object.create(null));

const memoryByOwner = new Map<string, Readonly<Record<string, number>>>();
const hydratedOwners = new Set<string>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function ownerBucketKey(ownerId: string | null): string {
  return ownerId || ANON_OWNER;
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

function readPersistedAckMap(ownerId: string): Record<string, number> {
  const raw = readSidebarOwnerStorage(PARTNER_TASK_DONE_ACK_KEY, ownerId);
  if (!raw) return normalizeAckMap(null);
  try {
    return normalizeAckMap(JSON.parse(raw));
  } catch {
    return normalizeAckMap(null);
  }
}

function ensureHydrated(ownerId: string | null): Readonly<Record<string, number>> {
  const bucket = ownerBucketKey(ownerId);
  if (!ownerId) return memoryByOwner.get(bucket) ?? EMPTY_ACK_MAP;
  if (!hydratedOwners.has(bucket)) {
    hydratedOwners.add(bucket);
    const persisted = readPersistedAckMap(ownerId);
    const existing = memoryByOwner.get(bucket);
    const merged = existing ? mergeAckMaps(existing, persisted) : persisted;
    memoryByOwner.set(bucket, Object.keys(merged).length > 0 ? merged : EMPTY_ACK_MAP);
  }
  return memoryByOwner.get(bucket) ?? EMPTY_ACK_MAP;
}

export function getPartnerTaskDoneAckMap(ownerId: string | null): Readonly<Record<string, number>> {
  return ensureHydrated(ownerId);
}

export function acknowledgePartnerTaskDone(
  ownerId: string | null,
  partnerKey: string,
  ackAtMs: number,
): boolean {
  if (!partnerKey || !Number.isFinite(ackAtMs) || ackAtMs <= 0) return false;
  const current = ensureHydrated(ownerId);
  const previous = current[partnerKey] ?? 0;
  const nextAt = Math.max(previous, Math.floor(ackAtMs));
  if (nextAt <= 0 || nextAt === previous) return false;

  const bucket = ownerBucketKey(ownerId);
  const nextMap = normalizeAckMap({ ...current, [partnerKey]: nextAt });
  memoryByOwner.set(bucket, nextMap);

  if (ownerId) {
    writeSidebarOwnerStorage(PARTNER_TASK_DONE_ACK_KEY, ownerId, JSON.stringify(nextMap));
  }
  emit();
  return true;
}

export function subscribePartnerTaskDoneAck(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function usePartnerTaskDoneAckMap(ownerId: string | null): Readonly<Record<string, number>> {
  useEffect(() => {
    if (!ownerId || typeof window === 'undefined') return undefined;
    const expectedKey = sidebarOwnerStorageKey(PARTNER_TASK_DONE_ACK_KEY, ownerId);
    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== expectedKey) return;
      const bucket = ownerBucketKey(ownerId);
      const current = memoryByOwner.get(bucket) ?? EMPTY_ACK_MAP;
      const persisted = readPersistedAckMap(ownerId);
      const merged = mergeAckMaps(current, persisted);
      if (sameAckMaps(current, merged)) return;
      memoryByOwner.set(bucket, Object.keys(merged).length > 0 ? merged : EMPTY_ACK_MAP);
      emit();
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [ownerId]);

  const getSnapshot = useCallback(() => getPartnerTaskDoneAckMap(ownerId), [ownerId]);
  return useSyncExternalStore(subscribePartnerTaskDoneAck, getSnapshot, getSnapshot);
}

export function resetPartnerTaskDoneAckForTests(): void {
  memoryByOwner.clear();
  hydratedOwners.clear();
  emit();
}
