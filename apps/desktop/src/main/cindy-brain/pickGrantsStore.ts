import { normalizeWorkingDirForStorage } from '../../shared/workingDir.js';
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';
import { ownerScopedUserDataPath } from '../appSessionState.js';
import { assertGhostPrefsWritable, relocateGhostPreferenceMaps } from './ghostPreferenceRelocation.js';

const log = desktopMakerLogger.child('pick-grants-store');

export async function relocateGhostPickedDirs(from: string, to: string): Promise<void> {
  await relocateGhostPreferenceMaps('ghost-pick-grants.json', ['grants', 'roots'], from, to, () => {
    store = createStore();
  });
}

export const GRANTS_PER_GHOST = 8;
const MAX_DIR_LEN = 1024;

interface GhostPickGrants {
  grants: Record<string, string[]>;
  roots?: Record<string, PickedDirectory[]>;
}

export interface PickedDirectory {
  ref: string;
  path: string;
  dev: string;
  ino: string;
  birthtimeNs?: string;
}

const DEFAULTS: GhostPickGrants = { grants: {} };

function normalize(raw: unknown): GhostPickGrants {
  if (!raw || typeof raw !== 'object') return { grants: {} };
  const grantsRaw = (raw as { grants?: unknown }).grants;
  const grants: GhostPickGrants['grants'] = {};
  if (grantsRaw && typeof grantsRaw === 'object') {
    for (const [ghostId, listRaw] of Object.entries(grantsRaw as Record<string, unknown>)) {
      if (!Array.isArray(listRaw)) continue;
      const list: string[] = [];
      for (const item of listRaw) {
        if (typeof item !== 'string' || item.length === 0 || item.length > MAX_DIR_LEN) continue;
        const dir = normalizeWorkingDirForStorage(item);
        if (dir && !list.includes(dir)) list.push(dir);
        if (list.length >= GRANTS_PER_GHOST) break;
      }
      if (list.length > 0) grants[ghostId] = list;
    }
  }
  const roots: Record<string, PickedDirectory[]> = {};
  const rawRoots = (raw as GhostPickGrants).roots;
  if (rawRoots && typeof rawRoots === 'object') for (const [id, entries] of Object.entries(rawRoots)) {
    if (!Array.isArray(entries)) continue;
    const valid = entries.filter(entry => entry && typeof entry.ref === 'string' && /^[a-f0-9-]{36}$/.test(entry.ref) &&
      typeof entry.path === 'string' && grants[id]?.includes(normalizeWorkingDirForStorage(entry.path) ?? '') &&
      typeof entry.dev === 'string' && /^-?\d+$/.test(entry.dev) && typeof entry.ino === 'string' && /^-?\d+$/.test(entry.ino) &&
      (entry.birthtimeNs === undefined || (typeof entry.birthtimeNs === 'string' && /^\d+$/.test(entry.birthtimeNs))));
    if (valid.length) roots[id] = valid.slice(0, GRANTS_PER_GHOST);
  }
  return { grants, ...(Object.keys(roots).length ? { roots } : {}) };
}

function createStore() {
  return createOverrideSettingsFile<GhostPickGrants>({
    filePath: () => ownerScopedUserDataPath('ghost-pick-grants.json'),
    defaults: DEFAULTS,
    normalize,
    log,
    label: 'ghost-pick-grants',
    preserveUnreadableFile: true,
  });
}

let store = createStore();

export function recordGhostPickedDir(ghostId: string, dirAbs: string): void {
  assertGhostPrefsWritable('ghost-pick-grants.json');
  const dir = normalizeWorkingDirForStorage(dirAbs);
  if (!dir || dir.length > MAX_DIR_LEN) return;
  store.invalidateIfChanged();
  const grants = { ...store.read().grants };
  const list = [dir, ...(grants[ghostId] ?? []).filter((d) => d !== dir)].slice(
    0,
    GRANTS_PER_GHOST,
  );
  grants[ghostId] = list;
  store.writePatch({ grants });
  log.info('ghost picked dir recorded', { ghostId, dirs: list.length });
}

export function isGhostPickedDir(ghostId: string, dirAbs: string): boolean {
  const dir = normalizeWorkingDirForStorage(dirAbs);
  if (!dir) return false;
  store.invalidateIfChanged();
  return (store.read().grants[ghostId] ?? []).includes(dir);
}

export async function issueGhostPickedDirectory(ghostId: string, dirAbs: string, assertCurrent: () => void): Promise<string> {
  const directory = await fs.realpath(dirAbs);
  const stat = await fs.lstat(directory, { bigint: true });
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('DIRECTORY_UNAVAILABLE');
  assertCurrent();
  recordGhostPickedDir(ghostId, directory);
  store.invalidateIfChanged();
  const current = store.read();
  const ref = randomUUID();
  const entries = [{
    ref,
    path: directory,
    dev: stat.dev.toString(),
    ino: stat.ino.toString(),
    birthtimeNs: stat.birthtimeNs > 0n ? stat.birthtimeNs.toString() : '0',
  },
    ...(current.roots?.[ghostId] ?? []).filter(entry => entry.path !== directory && current.grants[ghostId]?.includes(normalizeWorkingDirForStorage(entry.path) ?? ''))].slice(0, GRANTS_PER_GHOST);
  assertCurrent();
  store.writePatch({ roots: { ...current.roots, [ghostId]: entries } });
  return ref;
}

export function getGhostPickedDirectory(ghostId: string, ref: string): PickedDirectory | null {
  store.invalidateIfChanged();
  const current = store.read();
  return current.roots?.[ghostId]?.find(entry => entry.ref === ref && current.grants[ghostId]?.includes(normalizeWorkingDirForStorage(entry.path) ?? '')) ?? null;
}

export const __testing = { normalize };
