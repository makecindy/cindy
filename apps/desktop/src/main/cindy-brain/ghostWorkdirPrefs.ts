import { collapseWorktreeDirForGrouping, groupingWorktreeRoot } from '@cindy/maker-shared/worktree-paths';
import path from 'node:path';

import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';
import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState.js';
import { assertGhostPrefsWritable, updateGhostPrefsForRelocation } from './ghostPreferenceRelocation.js';

const log = desktopMakerLogger.child('ghost-workdir-prefs');

export interface GhostWorkdirPrefs {
  disabledByWorkdir: Record<string, string[]>;
}

const DEFAULTS: GhostWorkdirPrefs = { disabledByWorkdir: {} };

export function normalizeWorkdirKey(dir: string): string {
  if (dir.trim().length === 0) return '';
  const looksWindows = /^[A-Za-z]:[\\/]/.test(dir) || dir.includes('\\') || dir.startsWith('//');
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

function readPrefs(): GhostWorkdirPrefs {
  store.invalidateIfChanged();
  return store.read();
}

export type GhostWorkdir = string | { projectRoot: string; workingDir: string; worktreeRoot?: string; check?(): void };

type VerifiedCheckout = { projectRoot: string; workingDir: string; worktreeRoot: string; check(): void };
const verified = new Map<string, { owner: string; checkout: VerifiedCheckout }>();

export function rememberVerifiedCheckout(checkout: VerifiedCheckout) {
  checkout.check();
  const key = normalizeWorkdirKey(checkout.workingDir);
  verified.delete(key);
  if (checkout.projectRoot === checkout.workingDir) return;
  verified.set(key, { owner: activeOwnerScopeKey(), checkout });
  if (verified.size > 256) verified.delete(verified.keys().next().value!);
}

export function verifiedCheckoutFor(directory: string) {
  const key = normalizeWorkdirKey(directory);
  const current = verified.get(key);
  if (!current || current.owner !== activeOwnerScopeKey()) return undefined;
  current.checkout.check();
  return current.checkout;
}

function policyKeys(target: GhostWorkdir): string[] {
  if (typeof target === 'string') target = verifiedCheckoutFor(target) ?? target;
  const dir = normalizeWorkdirKey(typeof target === 'string' ? target : target.workingDir);
  if (!dir) return [];
  const root = typeof target === 'string' ? collapseWorktreeDirForGrouping(dir) : target.projectRoot;
  const checkout = typeof target === 'string' ? groupingWorktreeRoot(dir) : target.worktreeRoot ?? groupingWorktreeRoot(dir);
  return [...new Set([root, checkout ?? dir, dir].map(normalizeWorkdirKey))];
}

export function effectiveGhostIds(map: Record<string, string[]>, target: GhostWorkdir): string[] {
  return [...new Set(policyKeys(target).flatMap(key => Object.hasOwn(map, key) ? map[key] : []))].sort();
}

export function listDisabledGhostIdsForWorkdir(workdir: GhostWorkdir | null | undefined): string[] {
  return workdir ? effectiveGhostIds(readPrefs().disabledByWorkdir, workdir) : [];
}

export function readAllDisabledGhostIdsByWorkdir(): Record<string, string[]> {
  const map = readPrefs().disabledByWorkdir;
  const copy: Record<string, string[]> = {};
  for (const [key, ids] of Object.entries(map)) {
    copy[key] = [...ids];
  }
  return copy;
}

export function isGhostDisabledForWorkdir(ghostId: string, workdir: GhostWorkdir | null | undefined): boolean {
  return listDisabledGhostIdsForWorkdir(workdir).includes(ghostId);
}

export function updateGhostWorkdirPolicy(workdir: GhostWorkdir, ghostId: string, disabled: boolean) {
  assertGhostPrefsWritable('ghost-workdir-prefs.json');
  const keys = policyKeys(workdir);
  if (!keys[0]) throw new Error('workdir must be a non-empty path');
  store.invalidateIfChanged();
  const next = { ...store.readStrict().disabledByWorkdir };
  const changes: { workdirKey: string; disabled: string[] }[] = [];
  for (const key of disabled ? keys.slice(0, 1) : keys) {
    const ids = new Set(Object.hasOwn(next, key) ? next[key] : []);
    if (ids.has(ghostId) === disabled) continue;
    if (disabled) ids.add(ghostId);
    else ids.delete(ghostId);
    const values = [...ids].sort();
    if (!values.length) delete next[key];
    else next[key] = values;
    changes.push({ workdirKey: key, disabled: values });
  }
  if (changes.length) store.writePatch({ disabledByWorkdir: next }, {}, () => {
    assertGhostPrefsWritable('ghost-workdir-prefs.json');
    if (typeof workdir !== 'string') workdir.check?.();
  });
  return { disabled: effectiveGhostIds(next, workdir), changes };
}

export function setGhostDisabledForWorkdir(workdir: string, ghostId: string, disabled: boolean): string[] {
  return updateGhostWorkdirPolicy(workdir, ghostId, disabled).disabled;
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
    store = createStore();
  });
}

export const __testing = { normalize, normalizeWorkdirKey };
