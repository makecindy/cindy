import path from 'node:path';
import fs from 'node:fs/promises';
import { app, shell } from 'electron';
import { brandExecutableName } from '@cindy/maker-shared/brand-identity';
import { CURRENT_APP_ID, CURRENT_CINDY_REGION } from '../shared/brandRegion.js';
import { createLogger } from './logger';

const log = createLogger('shortcutSelfHeal');

const LEGACY_SHORTCUT_BASENAMES = ['xdt-maker', 'XDMaker'] as const;

const SHORTCUT_BASENAME = brandExecutableName(CURRENT_CINDY_REGION);

export interface ShortcutSelfHealDeps {
  platform: NodeJS.Platform;
  isPackaged: boolean;
  execPath: string;
  desktopDir: () => string | null;
  appDataDir: () => string | null;
  exists: (p: string) => Promise<boolean>;
  unlink: (p: string) => Promise<void>;
  readShortcut: (p: string) => Electron.ShortcutDetails;
  writeShortcut: (p: string, op: 'create' | 'update', details: Electron.ShortcutDetails) => boolean;
  logger?: Pick<ReturnType<typeof createLogger>, 'info' | 'warn'>;
}

function defaultDeps(): ShortcutSelfHealDeps {
  return {
    platform: process.platform,
    isPackaged: app.isPackaged,
    execPath: process.execPath,
    desktopDir: () => {
      try {
        return app.getPath('desktop');
      } catch {
        return null;
      }
    },
    appDataDir: () => {
      try {
        return app.getPath('appData');
      } catch {
        return null;
      }
    },
    exists: async (p) => {
      try {
        await fs.access(p);
        return true;
      } catch {
        return false;
      }
    },
    unlink: (p) => fs.unlink(p),
    readShortcut: (p) => shell.readShortcutLink(p),
    writeShortcut: (p, op, details) => shell.writeShortcutLink(p, op, details),
    logger: log,
  };
}

function isSameWindowsPath(a: string, b: string): boolean {
  const norm = (p: string) => path.normalize(p).toLowerCase();
  return norm(a) === norm(b);
}

function targetsThisExe(deps: ShortcutSelfHealDeps, lnkPath: string): boolean {
  try {
    const details = deps.readShortcut(lnkPath);
    return typeof details.target === 'string' && isSameWindowsPath(details.target, deps.execPath);
  } catch {
    return false;
  }
}

async function healRenameable(deps: ShortcutSelfHealDeps, dir: string): Promise<boolean> {
  let changed = false;
  const newPath = path.join(dir, `${SHORTCUT_BASENAME}.lnk`);
  for (const base of LEGACY_SHORTCUT_BASENAMES) {
    const oldPath = path.join(dir, `${base}.lnk`);
    if (!(await deps.exists(oldPath))) continue;
    if (!targetsThisExe(deps, oldPath)) continue;
    if (!(await deps.exists(newPath))) {
      const prev = deps.readShortcut(oldPath);
      const ok = deps.writeShortcut(newPath, 'create', {
        ...prev,
        target: deps.execPath,
        icon: deps.execPath,
        iconIndex: 0,
        appUserModelId: CURRENT_APP_ID,
      });
      if (!ok) continue;
    }
    await deps.unlink(oldPath);
    changed = true;
  }
  return changed;
}

async function healPinnedInPlace(deps: ShortcutSelfHealDeps, dir: string): Promise<boolean> {
  let changed = false;
  for (const base of LEGACY_SHORTCUT_BASENAMES) {
    const lnkPath = path.join(dir, `${base}.lnk`);
    if (!(await deps.exists(lnkPath))) continue;
    if (!targetsThisExe(deps, lnkPath)) continue;
    let prev: Electron.ShortcutDetails;
    try {
      prev = deps.readShortcut(lnkPath);
    } catch {
      continue;
    }
    const iconOk = typeof prev.icon === 'string' && isSameWindowsPath(prev.icon, deps.execPath);
    if (iconOk && prev.appUserModelId === CURRENT_APP_ID) continue;
    const ok = deps.writeShortcut(lnkPath, 'update', {
      ...prev,
      icon: deps.execPath,
      iconIndex: 0,
      appUserModelId: CURRENT_APP_ID,
    });
    if (ok) changed = true;
  }
  return changed;
}

export async function healWindowsShortcuts(
  overrides?: Partial<ShortcutSelfHealDeps>,
): Promise<void> {
  const deps: ShortcutSelfHealDeps = { ...defaultDeps(), ...overrides };
  if (deps.platform !== 'win32' || !deps.isPackaged) return;
  try {
    const appData = deps.appDataDir();
    const dirs: Array<{ dir: string; pinned: boolean }> = [];
    const desktop = deps.desktopDir();
    if (desktop) dirs.push({ dir: desktop, pinned: false });
    if (appData) {
      dirs.push({
        dir: path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
        pinned: false,
      });
      dirs.push({
        dir: path.join(appData, 'Microsoft', 'Internet Explorer', 'Quick Launch', 'User Pinned', 'TaskBar'),
        pinned: true,
      });
    }
    let changed = false;
    for (const { dir, pinned } of dirs) {
      const did = pinned ? await healPinnedInPlace(deps, dir) : await healRenameable(deps, dir);
      changed = changed || did;
    }
    if (changed) deps.logger?.info('brand shortcut self-heal applied');
  } catch (err) {
    deps.logger?.warn('brand shortcut self-heal failed', {
      err: err instanceof Error ? err.message : String(err),
    });
  }
}
