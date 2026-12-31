import { useSyncExternalStore } from 'react';
import { createLogger } from '@/lib/logger';
import { SESSION_LIST_COLLAPSE_MIN_VISIBLE_COUNT } from './sessionListCollapse';

const log = createLogger('SidebarCollapseConfig');
const PROJECT_LIMIT_WARN_INTERVAL_MS = 60_000;
const PROJECT_SESSION_LIMIT_KEY = 'sidebar.collapse.projectSessionLimit';
const DIALOGUE_LIMIT_KEY = 'sidebar.collapse.dialogueLimit';
const PROJECT_LIMIT_KEY = 'sidebar.collapse.projectLimit';

export const DEFAULT_PROJECT_SESSION_COLLAPSE_LIMIT = SESSION_LIST_COLLAPSE_MIN_VISIBLE_COUNT;
export const DEFAULT_DIALOGUE_COLLAPSE_LIMIT = 10;
export const DEFAULT_PROJECT_COLLAPSE_LIMIT = 20;

function readLimit(key: string, fallback: number): number {
  try {
    const raw = localStorage.getItem(key);
    if (raw == null) return fallback;
    const n = Number.parseInt(raw, 10);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  } catch {
    return fallback;
  }
}

const projectLimitListeners = new Set<() => void>();
let projectLimitSnapshot: number | undefined;
let nextProjectLimitWarningAt = 0;

function storageFailureReason(error: unknown): string {
  if (error instanceof DOMException) {
    if (error.name === 'QuotaExceededError') return 'storage-quota';
    if (error.name === 'SecurityError') return 'storage-denied';
  }
  return 'storage-unavailable';
}

function readProjectLimit(): number {
  return readLimit(PROJECT_SESSION_LIMIT_KEY, DEFAULT_PROJECT_SESSION_COLLAPSE_LIMIT);
}

function getProjectLimitSnapshot(): number {
  return projectLimitSnapshot ?? readProjectLimit();
}

export function setProjectSessionCollapseLimit(limit: number): void {
  if (limit === getProjectLimitSnapshot()) return;
  projectLimitSnapshot = limit;
  const reset = limit === DEFAULT_PROJECT_SESSION_COLLAPSE_LIMIT;
  try {
    if (reset) {
      localStorage.removeItem(PROJECT_SESSION_LIMIT_KEY);
    } else {
      localStorage.setItem(PROJECT_SESSION_LIMIT_KEY, String(limit));
    }
  } catch (error) {
    const now = performance.now();
    if (now >= nextProjectLimitWarningAt) {
      nextProjectLimitWarningAt = now + PROJECT_LIMIT_WARN_INTERVAL_MS;
      log.warn('Failed to persist sidebar project session limit', {
        operation: reset ? 'remove' : 'set',
        reason: storageFailureReason(error),
      });
    }
  }
  projectLimitListeners.forEach((notify) => notify());
}

function onProjectLimitStorage(event: StorageEvent): void {
  if (event.key !== PROJECT_SESSION_LIMIT_KEY && event.key !== null) return;
  if (event.storageArea !== window.localStorage) return;
  projectLimitSnapshot = readProjectLimit();
  projectLimitListeners.forEach((notify) => notify());
}

function subscribeToProjectLimit(notify: () => void): () => void {
  if (projectLimitListeners.size === 0) {
    projectLimitSnapshot = readProjectLimit();
    window.addEventListener('storage', onProjectLimitStorage);
  }
  projectLimitListeners.add(notify);
  return () => {
    projectLimitListeners.delete(notify);
    if (projectLimitListeners.size === 0) {
      window.removeEventListener('storage', onProjectLimitStorage);
      projectLimitSnapshot = undefined;
    }
  };
}

export function useProjectSessionCollapseLimit(): number {
  return useSyncExternalStore(subscribeToProjectLimit, getProjectLimitSnapshot);
}

export function getDialogueCollapseLimit(): number {
  return readLimit(DIALOGUE_LIMIT_KEY, DEFAULT_DIALOGUE_COLLAPSE_LIMIT);
}

export function getProjectCollapseLimit(): number {
  return readLimit(PROJECT_LIMIT_KEY, DEFAULT_PROJECT_COLLAPSE_LIMIT);
}
