import { useCallback, useEffect, useState } from 'react';

import { createSidebarModePreference } from './sidebarModePreference';
import { sidebarModeKey } from './sidebarModeKey';
import type { TaskListMode } from './useTaskListMode';
import { getSidebarInstallVintage } from '@/features/cc-agent/lib/sidebarInstallVintage';

export type SidebarViewMode = 'text' | 'card' | 'list';
export type SidebarMainViewMode = 'text' | 'list';

const STORAGE_KEY = 'sidebar.cardMode';
const MAIN_STORAGE_KEY = 'sidebar.mainListMode';
const DEFAULT_MODE: SidebarViewMode = 'text';
const DEFAULT_MAIN_MODE: SidebarMainViewMode = 'list';

function parseMode(raw: string | null): SidebarViewMode | null {
  if (raw === 'text' || raw === 'card' || raw === 'list') return raw;
  if (raw === 'true') return 'card';
  if (raw === 'false') return 'text';
  return null;
}

function parseMainMode(raw: string | null): SidebarMainViewMode | null {
  if (raw === 'text' || raw === 'list') return raw;
  return null;
}

let memoryValue: SidebarViewMode | null = null;

export function getSidebarViewMode(): SidebarViewMode {
  if (memoryValue !== null) return memoryValue;
  try {
    const parsed = parseMode(localStorage.getItem(STORAGE_KEY));
    if (parsed) return (memoryValue = parsed);
  } catch {
  }
  return DEFAULT_MODE;
}

export function loadSidebarMainViewMode(mode: TaskListMode = 'tasks'): SidebarMainViewMode {
  try {
    const parsed = parseMainMode(localStorage.getItem(sidebarModeKey(MAIN_STORAGE_KEY, mode)));
    if (parsed) return parsed;
    if (mode === 'inbox') return DEFAULT_MAIN_MODE;
    const legacy = parseMode(localStorage.getItem(STORAGE_KEY));
    if (legacy) return legacy === 'text' ? 'text' : 'list';
    if (getSidebarInstallVintage() === 'legacy') return 'text';
  } catch {
  }
  return DEFAULT_MAIN_MODE;
}

function notifyPinnedCardSummaries(mode: SidebarViewMode): void {
  try {
    const setEnabled = window.electronAPI?.localDb?.sessions?.setPinnedCardSummaries;
    if (typeof setEnabled !== 'function') return;
    void Promise.resolve(setEnabled(mode === 'card')).catch(() => undefined);
  } catch {
  }
}

const listeners = new Set<() => void>();

let mainNotified = false;
let storageListenerBound = false;

export function shouldNotifyMainOnPinnedModeMount(mainAlreadyNotified: boolean): boolean {
  return !mainAlreadyNotified;
}

function applyPinnedModeFromStorage(raw: string | null): void {
  memoryValue = parseMode(raw) ?? DEFAULT_MODE;
  mainNotified = true;
  notifyPinnedCardSummaries(memoryValue);
  listeners.forEach((fn) => fn());
}

function ensurePinnedModeStorageListener(): void {
  if (storageListenerBound || typeof window === 'undefined') return;
  storageListenerBound = true;
  window.addEventListener('storage', (e: StorageEvent) => {
    if (e.key !== STORAGE_KEY && e.key !== null) return;
    applyPinnedModeFromStorage(e.newValue);
  });
}

export function useSidebarCardMode(): {
  mode: SidebarViewMode;
  setMode: (next: SidebarViewMode) => void;
} {
  const [mode, setModeState] = useState<SidebarViewMode>(getSidebarViewMode);

  const setMode = useCallback((next: SidebarViewMode) => {
    memoryValue = next;
    setModeState(next);
    try {
      localStorage.setItem(STORAGE_KEY, next);
    } catch {
    }
    mainNotified = true;
    notifyPinnedCardSummaries(next);
    listeners.forEach((fn) => fn());
  }, []);

  useEffect(() => {
    ensurePinnedModeStorageListener();
    if (shouldNotifyMainOnPinnedModeMount(mainNotified)) {
      mainNotified = true;
      notifyPinnedCardSummaries(getSidebarViewMode());
    }
    const sync = () => setModeState(getSidebarViewMode());
    listeners.add(sync);
    return () => {
      listeners.delete(sync);
    };
  }, []);

  return { mode, setMode };
}

const useMainViewPreference = createSidebarModePreference(
  MAIN_STORAGE_KEY,
  loadSidebarMainViewMode,
  (value, mode) => {
    try {
      localStorage.setItem(sidebarModeKey(MAIN_STORAGE_KEY, mode), value);
    } catch {
    }
  },
);

export function useSidebarMainViewMode(forMode?: TaskListMode) {
  const { value: mode, store } = useMainViewPreference(forMode);
  return { mode, setMode: store.set };
}
