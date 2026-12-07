import path from 'node:path';

import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';
import { ownerScopedUserDataPath } from '../appSessionState.js';
import { assertGhostPrefsWritable, updateGhostPrefsForRelocation } from './ghostPreferenceRelocation.js';

const log = desktopMakerLogger.child('ghost-workdir-prefs');

export interface GhostWorkdirPrefs {
  disabledByWorkdir: Record<string, string[]>;
}

const DEFAULTS: GhostWorkdirPrefs = { disabledByWorkdir: {} };

export function normalizeWorkdirKey(dir: string): string {
  if (dir.trim().length === 0) return '';
  const looksWindows = /^[A-Za-z]:[\\/]/.test(dir) || dir.includes('\\');
  if (looksWindows) {
    let n = path.win32.normalize(dir);
    if (n.length > 3 && (n.endsWith('\\') || n.endsWith('/'))) n = n.slice(0, -1);
    return n.toLowerCase();
  }
  let n = path.posix.normalize(dir);
  if (n.length > 1 && n.endsWith('/')) n = n.slice(0, -1);
  return n;
}

function normalize(raw: unknown): GhostWorkdirPrefs {
  if (!raw || typeof raw !== 'object') return { disabledByWorkdir: {} };
  const mapRaw = (raw as { disabledByWorkdir?: unknown }).disabledByWorkdir;
  const disabledByWorkdir: Record<string, string[]> = {};
  if (mapRaw && typeof mapRaw === 'object' && !Array.isArray(mapRaw)) {
    for (const [dirKey, idsRaw] of Object.entries(mapRaw as Record<string, unknown>)) {
      if (!Array.isArray(idsRaw)) continue;
      const key = normalizeWorkdirKey(dirKey);
      if (key.length === 0) continue;
      const ids = [...new Set(idsRaw.filter((v): v is string => typeof v === 'string' && v.trim().length > 0))].sort();
      if (ids.length === 0) continue;
      const merged = disabledByWorkdir[key] ? [...new Set([...disabledByWorkdir[key], ...ids])].sort() : ids;
      disabledByWorkdir[key] = merged;
    }
  }
  return { disabledByWorkdir };
}

function createStore() {
  return createOverrideSettingsFile<GhostWorkdirPrefs>({
    filePath: () => ownerScopedUserDataPath('ghost-workdir-prefs.json'),
    defaults: DEFAULTS,
    normalize,
    log,
    label: 'ghost-workdir-prefs',
    preserveUnreadableFile: true,
  });
}

let store = createStore();
let epochSequence = 0;
let resultEpoch = 0;
const preferenceEpochs = new Map<string, number>();
export function workdirPluginEpoch(workdir: string | null | undefined, ghostId: string) {
  return preferenceEpochs.get(JSON.stringify([normalizeWorkdirKey(workdir ?? ''), ghostId])) ?? resultEpoch;
}

function readPrefs(): GhostWorkdirPrefs {
  store.invalidateIfChanged();
  return store.read();
}

export function listDisabledGhostIdsForWorkdir(workdir: string | null | undefined): string[] {
  if (!workdir || workdir.trim().length === 0) return [];
  return readPrefs().disabledByWorkdir[normalizeWorkdirKey(workdir)] ?? [];
}

export function readAllDisabledGhostIdsByWorkdir(): Record<string, string[]> {
  const map = readPrefs().disabledByWorkdir;
  const copy: Record<string, string[]> = {};
  for (const [key, ids] of Object.entries(map)) {
    copy[key] = [...ids];
  }
  return copy;
}

export function isGhostDisabledForWorkdir(ghostId: string, workdir: string | null | undefined): boolean {
  return listDisabledGhostIdsForWorkdir(workdir).includes(ghostId);
}

export function setGhostDisabledForWorkdir(workdir: string, ghostId: string, disabled: boolean): string[] {
  assertGhostPrefsWritable('ghost-workdir-prefs.json');
  const key = normalizeWorkdirKey(workdir);
  if (key.length === 0) throw new Error('workdir must be a non-empty path');
  const current = readPrefs().disabledByWorkdir;
  const ids = new Set(current[key] ?? []);
  if (ids.has(ghostId) === disabled) return [...ids];
  if (disabled) ids.add(ghostId);
  else ids.delete(ghostId);
  const next = { ...current };
  if (ids.size === 0) delete next[key];
  else next[key] = [...ids].sort();
  store.writePatch({ disabledByWorkdir: next });
  preferenceEpochs.set(JSON.stringify([key, ghostId]), ++epochSequence);
  log.info('ghost workdir pref updated', { workdirKey: key, ghostId, disabled });
  return next[key] ?? [];
}

export async function relocateGhostWorkdirPrefs(fromPart: string, toPart: string): Promise<void> {
  if (fromPart === toPart) return;
  await updateGhostPrefsForRelocation('ghost-workdir-prefs.json', (raw) => {
    const map = raw.disabledByWorkdir;
    if (map === undefined) return {};
    if (map === null || typeof map !== 'object' || Array.isArray(map)) {
      throw new Error('ghost workdir preferences are unreadable');
    }
    const entries = Object.entries(map);
    if (entries.some(([, ids]) => !Array.isArray(ids) || ids.some((id) => typeof id !== 'string'))) {
      throw new Error('ghost workdir preferences are unreadable');
    }
    const disabled = map as Record<string, string[]>;
    if (!Object.values(disabled).some((ids) => ids.includes(fromPart))) return {};
    if (Object.values(disabled).some((ids) => ids.includes(toPart))) {
      throw new Error('ghost workdir preferences relocation destination collision');
    }
    return {
      disabledByWorkdir: Object.fromEntries(
        Object.entries(disabled).map(([workdir, ids]) => [
          workdir, ids.map((id) => id === fromPart ? toPart : id),
        ]),
      ),
    };
  }, () => {
    resultEpoch = ++epochSequence;
    preferenceEpochs.clear();
    store = createStore();
  });
}

export const __testing = { normalize, normalizeWorkdirKey };
