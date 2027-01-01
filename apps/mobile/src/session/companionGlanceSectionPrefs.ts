import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useAuth } from '@/auth/AuthContext';

export type CompanionGlanceSectionId = 'active' | 'channels' | 'snoozed' | 'archived' | 'outputs';

const STORAGE_PREFIX = 'cindy.mobile.companion-glance.section.v1';

const cache = new Map<string, boolean>();
const loadedKeys = new Set<string>();
const inFlightLoads = new Map<string, Promise<void>>();
const revisions = new Map<string, number>();
const writeChains = new Map<string, Promise<void>>();
const listeners = new Set<() => void>();

function buildStorageKey(ownerId: string, sectionId: CompanionGlanceSectionId): string {
  return `${STORAGE_PREFIX}:${ownerId}:${sectionId}`;
}

function notify(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function readCachedCollapsed(key: string | null): boolean {
  if (!key) return true;
  return cache.get(key) ?? true;
}

function loadCollapsed(key: string): Promise<void> {
  if (loadedKeys.has(key)) return Promise.resolve();
  const existing = inFlightLoads.get(key);
  if (existing) return existing;
  const startRevision = revisions.get(key) ?? 0;
  const pending = AsyncStorage.getItem(key)
    .then(raw => {
      if ((revisions.get(key) ?? 0) !== startRevision) return;
      loadedKeys.add(key);
      if (raw === 'expanded') {
        if (cache.get(key) !== false) {
          cache.set(key, false);
          notify();
        }
      } else if (raw === 'collapsed') {
        if (cache.get(key) !== true) {
          cache.set(key, true);
          notify();
        }
      }
    })
    .catch(() => undefined)
    .finally(() => {
      if (inFlightLoads.get(key) === pending) inFlightLoads.delete(key);
    });
  inFlightLoads.set(key, pending);
  return pending;
}

export function saveCompanionGlanceSectionCollapsed(
  ownerId: string,
  sectionId: CompanionGlanceSectionId,
  collapsed: boolean,
): Promise<void> {
  const key = buildStorageKey(ownerId, sectionId);
  revisions.set(key, (revisions.get(key) ?? 0) + 1);
  loadedKeys.add(key);
  cache.set(key, collapsed);
  notify();
  const previous = writeChains.get(key) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(() => AsyncStorage.setItem(key, collapsed ? 'collapsed' : 'expanded'))
    .catch(() => undefined);
  writeChains.set(key, next);
  return next;
}

export function useCompanionGlanceSectionCollapsed(sectionId: CompanionGlanceSectionId): {
  collapsed: boolean;
  toggle: () => void;
} {
  const { user, accountGeneration } = useAuth();
  const ownerId = user?.id?.trim() || null;
  const storageKey = ownerId ? buildStorageKey(ownerId, sectionId) : null;
  const [temporary, setTemporary] = useState<{ generation: number; collapsed: boolean } | null>(null);
  const currentGenerationRef = useRef(accountGeneration);
  currentGenerationRef.current = accountGeneration;

  const saved = useSyncExternalStore(
    subscribe,
    () => readCachedCollapsed(storageKey),
    () => true,
  );

  useEffect(() => {
    if (!storageKey) return;
    void loadCollapsed(storageKey);
  }, [storageKey]);

  const collapsed = storageKey
    ? saved
    : temporary?.generation === accountGeneration
      ? temporary.collapsed
      : true;

  const toggle = useCallback(() => {
    if (currentGenerationRef.current !== accountGeneration) return;
    const next = !collapsed;
    if (ownerId) {
      setTemporary(null);
      void saveCompanionGlanceSectionCollapsed(ownerId, sectionId, next);
      return;
    }
    setTemporary({ generation: accountGeneration, collapsed: next });
  }, [accountGeneration, collapsed, ownerId, sectionId]);

  return { collapsed, toggle };
}

export function __resetCompanionGlanceSectionPrefsForTests(): void {
  cache.clear();
  loadedKeys.clear();
  inFlightLoads.clear();
  revisions.clear();
  writeChains.clear();
  listeners.clear();
}
