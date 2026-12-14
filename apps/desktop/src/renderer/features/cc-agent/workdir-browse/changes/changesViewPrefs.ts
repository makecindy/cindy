import { useSyncExternalStore } from 'react';

export type ChangesDiffViewMode = 'split' | 'unified';

export interface ChangesViewPrefs {
  viewMode: ChangesDiffViewMode;
  wordWrap: boolean;
}

const STORAGE_KEY = 'cc-agent.workdirBrowse.changesView.v1';

const DEFAULT_PREFS: ChangesViewPrefs = { viewMode: 'split', wordWrap: true };

let memory: ChangesViewPrefs | null = null;
const listeners = new Set<() => void>();

function parseStored(raw: string | null): ChangesViewPrefs {
  if (!raw) return DEFAULT_PREFS;
  try {
    const parsed = JSON.parse(raw) as Partial<ChangesViewPrefs> | null;
    if (!parsed || typeof parsed !== 'object') return DEFAULT_PREFS;
    return {
      viewMode: parsed.viewMode === 'unified' ? 'unified' : 'split',
      wordWrap: typeof parsed.wordWrap === 'boolean' ? parsed.wordWrap : true,
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

function readPrefs(): ChangesViewPrefs {
  if (memory) return memory;
  let stored = DEFAULT_PREFS;
  try {
    stored = parseStored(localStorage.getItem(STORAGE_KEY));
  } catch {
  }
  memory = stored;
  return stored;
}

function commit(next: ChangesViewPrefs): void {
  memory = next;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getChangesViewPrefs(): ChangesViewPrefs {
  return readPrefs();
}

export function setChangesDiffViewMode(viewMode: ChangesDiffViewMode): void {
  commit({ ...readPrefs(), viewMode });
}

export function setChangesWordWrap(wordWrap: boolean): void {
  commit({ ...readPrefs(), wordWrap });
}

export function useChangesViewPrefs(): ChangesViewPrefs {
  return useSyncExternalStore(subscribe, getChangesViewPrefs, getChangesViewPrefs);
}

export function _resetChangesViewPrefsForTests(): void {
  memory = null;
  listeners.clear();
}
