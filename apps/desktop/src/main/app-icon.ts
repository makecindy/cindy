import { app, nativeTheme } from 'electron';
import { lstat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';

import { appIconArtwork } from '@cindy/maker-shared/app-icons';
import type { AppearanceSettings } from '../shared/appearanceSettings.js';
import { readAppearanceSettings } from './appearance-settings-store.js';
import { resolveAppThemeIsDark } from './resolved-app-theme.js';
import { readWindowThemeSnapshot } from './window-theme-mode-store.js';

const loadNative = createRequire(__filename);

export function macAppBundlePath(executable: string): string | null {
  if (!executable.startsWith('/') || executable.includes('\0') || path.posix.normalize(executable) !== executable) {
    return null;
  }
  const match = /^(.*\/[^/]+\.app)\/Contents\/MacOS\/[^/]+$/u.exec(executable);
  return match?.[1] ?? null;
}

function iconThemeIsDark(): boolean {
  const snapshot = readWindowThemeSnapshot();
  return resolveAppThemeIsDark(nativeTheme.shouldUseDarkColors, snapshot.mode, snapshot.resolvedIsDark);
}

export function createAppIconController() {
  let requestedBundleIcon: string | null | undefined;
  let pending = Promise.resolve();
  let appliedIconPath: string | null = null;

  function syncBundleIcon(iconPath: string | null): void {
    if (requestedBundleIcon === iconPath) return;
    const bundle = macAppBundlePath(process.execPath);
    if (!bundle) return;
    requestedBundleIcon = iconPath;
    pending = pending.then(async () => {
      if (requestedBundleIcon !== iconPath) return;
      if (!iconPath && !(await lstat(path.join(bundle, 'Icon\r'))).isFile()) return;
      const native = loadNative(path.join(process.resourcesPath, 'tools/app-icon/cindy-app-icon.node'));
      await native.setBundleIcon(bundle, iconPath);
    }).catch(() => {});
  }

  function applyDockIcon(
    settings?: AppearanceSettings,
    isDark?: boolean,
  ): Promise<void> {
    if (process.platform !== 'darwin' || !app.dock) return pending;
    const { appIcon } = settings ?? readAppearanceSettings();
    const artwork = appIcon === 'default' ? null : appIconArtwork(appIcon, isDark ?? iconThemeIsDark());
    const relativePath = artwork ? `app-icons/${artwork}.png` : 'icon-dock.png';
    const iconPath = app.isPackaged
      ? path.join(process.resourcesPath, relativePath)
      : path.join(__dirname, '../../resources', relativePath);
    if (app.isPackaged) {
      syncBundleIcon(artwork ? iconPath : null);
      if (!artwork && appliedIconPath === null) return pending;
    }
    if (iconPath === appliedIconPath) return pending;
    try {
      app.dock.setIcon(iconPath);
      appliedIconPath = iconPath;
    } catch {
    }
    return pending;
  }

  function restoreDockIconAfterShow(): void {
    appliedIconPath = null;
    void applyDockIcon();
  }

  return { applyDockIcon, restoreDockIconAfterShow };
}

export const { applyDockIcon, restoreDockIconAfterShow } = createAppIconController();
