import AsyncStorage from '@react-native-async-storage/async-storage';

import { mobileDebugLog } from '@/debug/mobileDebugLog';
import type { FileBrowserSortMode, FileBrowserViewMode } from '@/session/fileBrowserGrid';

const STORAGE_KEY_PREFIX = 'xdt.fileBrowserPrefs.v1';

export interface FileBrowserPrefs {
  view: FileBrowserViewMode;
  sort: FileBrowserSortMode;
}

export const DEFAULT_FILE_BROWSER_PREFS: FileBrowserPrefs = { view: 'grid', sort: 'name' };

const memory = new Map<string, FileBrowserPrefs>();
const writeChains = new Map<string, Promise<void>>();

function storageKey(workdir: string): string {
  return `${STORAGE_KEY_PREFIX}.${encodeURIComponent(workdir)}`;
}

function normalizeFileBrowserPrefs(parsed: Partial<FileBrowserPrefs>): FileBrowserPrefs {
  return {
    view: parsed.view === 'list' ? 'list' : 'grid',
    sort: parsed.sort === 'mtime' || parsed.sort === 'size' ? parsed.sort : 'name',
  };
}

export function readFileBrowserPrefsSync(workdir: string): FileBrowserPrefs {
  return memory.get(workdir) ?? DEFAULT_FILE_BROWSER_PREFS;
}

export async function readFileBrowserPrefs(workdir: string): Promise<FileBrowserPrefs> {
  if (!workdir) return DEFAULT_FILE_BROWSER_PREFS;
  const cached = memory.get(workdir);
  if (cached) return cached;
  const raw = await AsyncStorage.getItem(storageKey(workdir)).catch((err) => {
    mobileDebugLog('warn', 'files', 'file browser prefs read failed', err);
    return null;
  });
  const newer = memory.get(workdir);
  if (newer) return newer;
  if (!raw) return DEFAULT_FILE_BROWSER_PREFS;
  try {
    const parsed = JSON.parse(raw) as Partial<FileBrowserPrefs>;
    const prefs = normalizeFileBrowserPrefs(parsed);
    memory.set(workdir, prefs);
    return prefs;
  } catch {
    return DEFAULT_FILE_BROWSER_PREFS;
  }
}

export function saveFileBrowserPrefs(workdir: string, prefs: FileBrowserPrefs): void {
  if (!workdir) return;
  const saved = normalizeFileBrowserPrefs(prefs);
  memory.set(workdir, saved);
  const key = storageKey(workdir);
  const previous = writeChains.get(key) ?? Promise.resolve();
  const next = previous
    .catch(() => undefined)
    .then(() => AsyncStorage.setItem(key, JSON.stringify(saved)))
    .catch((err) => {
      mobileDebugLog('warn', 'files', 'file browser prefs write failed', err);
    });
  writeChains.set(key, next);
  void next.finally(() => {
    if (writeChains.get(key) === next) writeChains.delete(key);
  });
}
