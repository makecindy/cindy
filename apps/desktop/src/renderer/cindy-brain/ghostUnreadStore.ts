import { useEffect, useState, useSyncExternalStore } from 'react';

import type { GhostBadgePush, GhostUnreadEntry } from '../../shared/ghost';

type UnreadEntry = Omit<GhostUnreadEntry, 'ghostId'>;

const unread = new Map<string, UnreadEntry>();
const listeners = new Set<() => void>();
let ready = false;
let version = 0;

interface GhostUnreadApi {
  onBadge?: (cb: (p: GhostBadgePush) => void) => () => void;
  onUnreadSnapshot?: (cb: (p: { entries: GhostUnreadEntry[] }) => void) => () => void;
  unreadSync?: () => { entries: GhostUnreadEntry[] };
  clearUnread?: (id: string, seenAt?: number) => Promise<{ ok: boolean }>;
}

function api(): GhostUnreadApi | undefined {
  return (window as unknown as { electronAPI?: { ghosts?: GhostUnreadApi } }).electronAPI?.ghosts;
}

function emit(): void {
  version += 1;
  for (const cb of [...listeners]) cb();
}

function toEntry(entry: GhostUnreadEntry): UnreadEntry | null {
  if (typeof entry?.ghostId !== 'string' || typeof entry.at !== 'number') return null;
  return {
    ...(entry.summary ? { summary: entry.summary } : {}),
    ...(entry.needsAction === true ? { needsAction: true } : {}),
    at: entry.at,
  };
}

function applySnapshot(entries: GhostUnreadEntry[] | undefined): void {
  unread.clear();
  for (const entry of entries ?? []) {
    const value = toEntry(entry);
    if (value) unread.set(entry.ghostId, value);
  }
}

function seedSnapshot(entries: GhostUnreadEntry[] | undefined): void {
  for (const entry of entries ?? []) {
    const value = toEntry(entry);
    if (value && !unread.has(entry.ghostId)) unread.set(entry.ghostId, value);
  }
}

function applyBadge(payload: GhostBadgePush): void {
  if (!payload || typeof payload.ghostId !== 'string') return;
  if (payload.unread) {
    const entry = toEntry({ ...payload, at: typeof payload.at === 'number' ? payload.at : 0 });
    if (entry) unread.set(payload.ghostId, entry);
  } else if (!unread.delete(payload.ghostId)) {
    return;
  }
  emit();
}

function ensureReady(): void {
  if (ready) return;
  ready = true;
  const ghosts = api();
  ghosts?.onUnreadSnapshot?.((payload) => {
    applySnapshot(payload?.entries);
    emit();
  });
  ghosts?.onBadge?.(applyBadge);
  try {
    seedSnapshot(ghosts?.unreadSync?.().entries);
  } catch {
  }
}

function subscribe(cb: () => void): () => void {
  ensureReady();
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function useGhostUnread(ghostId: string): boolean {
  return useSyncExternalStore(
    subscribe,
    () => {
      ensureReady();
      return unread.has(ghostId);
    },
    () => false,
  );
}

export function useGhostBadgeTone(ghostIds: readonly string[]): 'error' | 'done' | undefined {
  return useSyncExternalStore(
    subscribe,
    () => {
      ensureReady();
      let hasUnread = false;
      for (const id of ghostIds) {
        const entry = unread.get(id);
        if (entry?.needsAction) return 'error';
        if (entry) hasUnread = true;
      }
      return hasUnread ? 'done' : undefined;
    },
    () => undefined,
  );
}

export function useGhostUnreadSummary(ghostId: string): string | undefined {
  return useSyncExternalStore(
    subscribe,
    () => {
      ensureReady();
      return unread.get(ghostId)?.summary;
    },
    () => undefined,
  );
}

export interface GhostUnreadOrderEntry {
  ghostId: string;
  at: number;
}

const EMPTY_UNREAD_ENTRIES: readonly GhostUnreadOrderEntry[] = [];
let cachedEntries: { version: number; value: readonly GhostUnreadOrderEntry[] } | null = null;

function unreadEntriesSnapshot(): readonly GhostUnreadOrderEntry[] {
  if (unread.size === 0) return EMPTY_UNREAD_ENTRIES;
  if (!cachedEntries || cachedEntries.version !== version) {
    const value = [...unread.entries()]
      .map(([ghostId, entry]) => ({ ghostId, at: entry.at }))
      .sort((a, b) => b.at - a.at);
    cachedEntries = { version, value };
  }
  return cachedEntries.value;
}

export function useGhostUnreadEntries(): readonly GhostUnreadOrderEntry[] {
  return useSyncExternalStore(
    subscribe,
    () => {
      ensureReady();
      return unreadEntriesSnapshot();
    },
    () => EMPTY_UNREAD_ENTRIES,
  );
}

export function useAnyGhostUnread(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => {
      ensureReady();
      return unread.size > 0;
    },
    () => false,
  );
}

export function useHostWindowForeground(): boolean {
  return useSyncExternalStore(
    (cb) => {
      const events = ['visibilitychange', 'focus', 'blur'] as const;
      for (const name of events) {
        (name === 'visibilitychange' ? document : window).addEventListener(name, cb);
      }
      return () => {
        for (const name of events) {
          (name === 'visibilitychange' ? document : window).removeEventListener(name, cb);
        }
      };
    },
    () => document.visibilityState === 'visible' && document.hasFocus(),
    () => false,
  );
}

export function useElementVisible(): {
  ref: (el: Element | null) => void;
  visible: boolean;
} {
  const [el, setEl] = useState<Element | null>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!el) {
      setVisible(false);
      return;
    }
    if (typeof IntersectionObserver === 'undefined') {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (entry) setVisible(entry.isIntersecting && entry.intersectionRatio > 0);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [el]);
  return { ref: setEl, visible };
}

export function clearGhostUnread(ghostId: string): void {
  ensureReady();
  const seenAt = unread.get(ghostId)?.at;
  if (unread.delete(ghostId)) emit();
  void api()?.clearUnread?.(ghostId, seenAt)?.catch(() => undefined);
}

export function __ingestGhostBadgeForTest(
  ghostId: string,
  payload: Omit<GhostBadgePush, 'ghostId'>,
): void {
  ensureReady();
  applyBadge({ ...payload, ghostId });
}

export function __resetGhostUnreadForTest(): void {
  unread.clear();
  listeners.clear();
  version += 1;
  ready = false;
}
