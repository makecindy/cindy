import { useSyncExternalStore } from 'react';

import { isSelectableVendor } from '@/lib/agentVendors';

import type { ModelEngine } from './modelEnginePrefs';

const STORAGE_KEY = 'xdt:favoriteAnchorMemory:v1';

const SESSION_SLOT_LIMIT = 100;

export interface DraftFavoriteAnchor {
  uid: string;
  wireModelId: string;
  providerId: string;
}

export interface SessionFavoriteAnchor extends DraftFavoriteAnchor {
  engine: ModelEngine;
}

interface SessionSlot extends SessionFavoriteAnchor {
  sessionId: string;
}

interface AnchorState {
  drafts: Partial<Record<ModelEngine, DraftFavoriteAnchor>>;
  sessions: SessionSlot[];
}

let activeDataOwnerId: string | null = null;

function storageKey(): string {
  return activeDataOwnerId ? `${STORAGE_KEY}:${encodeURIComponent(activeDataOwnerId)}` : STORAGE_KEY;
}

function emptyState(): AnchorState {
  return { drafts: {}, sessions: [] };
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function normalizeAnchor(raw: unknown): DraftFavoriteAnchor | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const item = raw as { uid?: unknown; wireModelId?: unknown; providerId?: unknown };
  if (!nonEmptyString(item.uid) || !nonEmptyString(item.wireModelId)) return null;
  if (!nonEmptyString(item.providerId)) return null;
  return { uid: item.uid, wireModelId: item.wireModelId, providerId: item.providerId };
}

function sanitize(raw: unknown): AnchorState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyState();
  const r = raw as { drafts?: unknown; sessions?: unknown };
  const state = emptyState();

  if (r.drafts && typeof r.drafts === 'object' && !Array.isArray(r.drafts)) {
    for (const [engine, value] of Object.entries(r.drafts as Record<string, unknown>)) {
      if (!isSelectableVendor(engine)) continue;
      const anchor = normalizeAnchor(value);
      if (anchor) state.drafts[engine] = anchor;
    }
  }

  if (Array.isArray(r.sessions)) {
    const seen = new Set<string>();
    for (const value of r.sessions) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      const item = value as { sessionId?: unknown; engine?: unknown };
      const anchor = normalizeAnchor(value);
      if (!anchor) continue;
      if (!nonEmptyString(item.sessionId) || seen.has(item.sessionId)) continue;
      if (!isSelectableVendor(item.engine)) continue;
      seen.add(item.sessionId);
      state.sessions.push({
        sessionId: item.sessionId,
        engine: item.engine,
        ...anchor,
      });
      if (state.sessions.length >= SESSION_SLOT_LIMIT) break;
    }
  }

  return state;
}

let cache: AnchorState | null = null;

function loadFromStorage(): AnchorState {
  if (typeof window === 'undefined') return emptyState();
  try {
    const raw = window.localStorage.getItem(storageKey());
    return raw ? sanitize(JSON.parse(raw)) : emptyState();
  } catch {
    return emptyState();
  }
}

function load(): AnchorState {
  if (!cache) cache = loadFromStorage();
  return cache;
}

const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function persist(next: AnchorState): void {
  cache = next;
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(storageKey(), JSON.stringify(next));
    } catch {
    }
  }
  emit();
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

export function getDraftFavoriteAnchor(engine: ModelEngine): DraftFavoriteAnchor | null {
  return load().drafts[engine] ?? null;
}

export function setDraftFavoriteAnchor(
  engine: ModelEngine,
  anchor: DraftFavoriteAnchor | null,
): void {
  const state = load();
  const current = state.drafts[engine] ?? null;
  const same =
    current === null
      ? anchor === null
      : anchor !== null &&
        current.uid === anchor.uid &&
        current.wireModelId === anchor.wireModelId &&
        current.providerId === anchor.providerId;
  if (same) return;
  const drafts = { ...state.drafts };
  if (anchor) {
    drafts[engine] = {
      uid: anchor.uid,
      wireModelId: anchor.wireModelId,
      providerId: anchor.providerId,
    };
  } else {
    delete drafts[engine];
  }
  persist({ ...state, drafts });
}

export function getSessionFavoriteAnchor(sessionId: string): SessionFavoriteAnchor | null {
  if (!sessionId) return null;
  return load().sessions.find((slot) => slot.sessionId === sessionId) ?? null;
}

export function setSessionFavoriteAnchor(
  sessionId: string,
  anchor: SessionFavoriteAnchor | null,
): void {
  if (!sessionId) return;
  const state = load();
  const current = state.sessions.find((slot) => slot.sessionId === sessionId) ?? null;
  if (!anchor) {
    if (!current) return;
    persist({ ...state, sessions: state.sessions.filter((slot) => slot.sessionId !== sessionId) });
    return;
  }
  const same =
    current !== null &&
    current.uid === anchor.uid &&
    current.wireModelId === anchor.wireModelId &&
    current.engine === anchor.engine &&
    current.providerId === anchor.providerId;
  if (same && state.sessions[0]?.sessionId === sessionId) return;
  const sessions = [
    {
      sessionId,
      uid: anchor.uid,
      wireModelId: anchor.wireModelId,
      engine: anchor.engine,
      providerId: anchor.providerId,
    },
    ...state.sessions.filter((slot) => slot.sessionId !== sessionId),
  ].slice(0, SESSION_SLOT_LIMIT);
  persist({ ...state, sessions });
}

export function subscribeFavoriteAnchorMemory(listener: () => void): () => void {
  return subscribe(listener);
}

export function useSessionFavoriteAnchor(sessionId: string | null): SessionFavoriteAnchor | null {
  return useSyncExternalStore(
    subscribe,
    () => (sessionId ? getSessionFavoriteAnchor(sessionId) : null),
    () => null,
  );
}

export function useDraftFavoriteAnchor(engine: ModelEngine): DraftFavoriteAnchor | null {
  return useSyncExternalStore(
    subscribe,
    () => getDraftFavoriteAnchor(engine),
    () => null,
  );
}

export function setFavoriteAnchorMemoryOwner(ownerId: string | null): void {
  const normalized = typeof ownerId === 'string' && ownerId.trim().length > 0 ? ownerId : null;
  if (activeDataOwnerId === normalized) return;
  activeDataOwnerId = normalized;
  cache = null;
  emit();
}

const removeStorageListener = (() => {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return null;
  const onStorage = (event: StorageEvent): void => {
    if (event.key !== null && event.key !== storageKey()) return;
    if (event.storageArea && event.storageArea !== window.localStorage) return;
    cache = loadFromStorage();
    emit();
  };
  window.addEventListener('storage', onStorage);
  return () => window.removeEventListener('storage', onStorage);
})();

if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    removeStorageListener?.();
  });
}

export const __STORAGE_KEY = STORAGE_KEY;
