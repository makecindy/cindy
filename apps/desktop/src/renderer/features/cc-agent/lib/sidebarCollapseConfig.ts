import { useSyncExternalStore } from 'react';
import { SESSION_LIST_COLLAPSE_MIN_VISIBLE_COUNT } from './sessionListCollapse';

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

function readProjectLimit(): number {
  return readLimit(PROJECT_SESSION_LIMIT_KEY, DEFAULT_PROJECT_SESSION_COLLAPSE_LIMIT);
}

function getProjectLimitSnapshot(): number {
  return projectLimitSnapshot ?? readProjectLimit();
}

export function setProjectSessionCollapseLimit(limit: number): void {
  if (limit === getProjectLimitSnapshot()) return;
  projectLimitSnapshot = limit;
  try {
    if (limit === DEFAULT_PROJECT_SESSION_COLLAPSE_LIMIT) {
      localStorage.removeItem(PROJECT_SESSION_LIMIT_KEY);
    } else {
      localStorage.setItem(PROJECT_SESSION_LIMIT_KEY, String(limit));
    }
  } catch {}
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
