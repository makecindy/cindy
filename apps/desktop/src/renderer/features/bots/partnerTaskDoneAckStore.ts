import { partnerTaskDoneAckKey } from '@cindy/maker-shared/teammate-status';
import { createContext, createElement, useCallback, useContext, useEffect, useRef, useSyncExternalStore, type ReactNode, type RefObject } from 'react';
import {
  readSidebarOwnerStorage,
  sidebarOwnerStorageKey,
  writeSidebarOwnerStorage,
} from '@/lib/sidebarOwnerStorage';

const PARTNER_TASK_DONE_ACK_KEY = 'sidebar.partnerTaskDoneAck.v2';
const ANON_OWNER = '__anon__';
const MAX_ACK_ENTRIES = 500;
const EMPTY_ACK_MAP: Readonly<Record<string, number>> = Object.freeze(Object.create(null));

const memoryByOwner = new Map<string, Readonly<Record<string, number>>>();
const hydratedOwners = new Set<string>();
const listeners = new Set<() => void>();

export type PartnerTaskDoneVisitState = { visit: string; consumed: boolean; sessionId: string | null };
const VisitContext = createContext<RefObject<PartnerTaskDoneVisitState | null> | null>(null);

export function PartnerTaskDoneVisitScope({ children }: { children: ReactNode }) {
  const initial = useRef<PartnerTaskDoneVisitState | null>(null);
  return createElement(VisitContext.Provider, { value: initial }, children);
}

export function usePartnerTaskDoneVisitState() {
  return useContext(VisitContext);
}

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
  entries.sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]));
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
  return parseAckMap(raw);
}

function parseAckMap(raw: string | null): Record<string, number> {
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
  completionKeys: readonly string[],
): boolean {
  if (!partnerKey || completionKeys.length === 0) return false;
  const current = ensureHydrated(ownerId);
  const persisted = ownerId ? readPersistedAckMap(ownerId) : EMPTY_ACK_MAP;
  const available = ownerId ? mergeAckMaps(current, persisted) : current;
  const additions: Record<string, number> = Object.create(null);
  const acknowledgedAt = Math.max(1, Date.now());
  for (const completion of completionKeys) {
    const key = partnerTaskDoneAckKey(partnerKey, completion);
    if (completion && !available[key]) additions[key] = acknowledgedAt;
  }
  const bucket = ownerBucketKey(ownerId);
  const nextMap = normalizeAckMap({ ...available, ...additions });
  const changed = !sameAckMaps(current, nextMap);
  const persist = ownerId && !sameAckMaps(persisted, nextMap);
  if (!changed && !persist) return false;
  if (changed) memoryByOwner.set(bucket, nextMap);
  if (persist) {
    writeSidebarOwnerStorage(PARTNER_TASK_DONE_ACK_KEY, ownerId, JSON.stringify(nextMap));
  }
  if (changed) emit();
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
      const received = event.key === expectedKey ? parseAckMap(event.newValue) : EMPTY_ACK_MAP;
      const merged = mergeAckMaps(current, mergeAckMaps(persisted, received));
      const changed = !sameAckMaps(current, merged);
      if (changed) {
        memoryByOwner.set(bucket, Object.keys(merged).length > 0 ? merged : EMPTY_ACK_MAP);
      }
      if (event.key === expectedKey && event.newValue !== null && !sameAckMaps(persisted, merged)) {
        writeSidebarOwnerStorage(PARTNER_TASK_DONE_ACK_KEY, ownerId, JSON.stringify(merged));
      }
      if (changed) emit();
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
