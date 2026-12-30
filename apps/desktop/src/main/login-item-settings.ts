import os from 'node:os';
import path from 'node:path';
import type { App } from 'electron';

import type { LoginItemState } from '../shared/loginItem.js';
import { createLinuxLoginItemSettings } from './linux-login-item.js';
import { createMacLoginItemSettings } from './macos-login-item.js';
import { requireBoolean, throwIpcError } from './utils/ipcValidate.js';

interface LoginItemDependencies {
  app: Pick<App, 'isPackaged' | 'getLoginItemSettings' | 'setLoginItemSettings'>;
  platform: NodeJS.Platform;
  execPath: string;
  darwinRelease?: string;
  performMacOperation?: Parameters<typeof createMacLoginItemSettings>[0];
  managedCloudInstance?: () => boolean;
}

export function createLoginItemSettings(deps: LoginItemDependencies) {
  const { app, platform, execPath } = deps;
  if (platform === 'darwin' && app.isPackaged && parseInt(deps.darwinRelease ?? os.release(), 10) >= 22) {
    return createMacLoginItemSettings(deps.performMacOperation);
  }
  if (platform === 'linux') {
    return createLinuxLoginItemSettings({
      execPath,
      isPackaged: app.isPackaged,
      managedCloudInstance: deps.managedCloudInstance,
    });
  }
  const windows = platform === 'win32';
  const name = path.win32.basename(execPath, '.exe');
  const target = windows ? { path: execPath, args: [] as string[] } : {};
  const query = windows ? { path: `"${execPath}"`, args: [] as string[] } : {};

  function read(): LoginItemState {
    const unavailableReason =
      platform !== 'win32' && platform !== 'darwin'
        ? 'platform'
        : !app.isPackaged
          ? 'development'
          : undefined;
    if (unavailableReason) {
      return { available: false, unavailableReason, enabled: false, requiresApproval: false };
    }
    try {
      const settings = app.getLoginItemSettings(query);
      const enabled = windows
        ? settings.launchItems.some(
            (item) =>
              item.name === name &&
              item.scope === 'user' &&
              item.args.length === 0 &&
              item.enabled,
          )
        : settings.openAtLogin;
      return {
        available: true,
        enabled,
        requiresApproval: !windows && settings.status === 'requires-approval',
      };
    } catch {
      throwIpcError('INTERNAL', 'Unable to read login startup settings');
    }
  }

  function set(rawEnabled: unknown): LoginItemState {
    const enabled = requireBoolean(rawEnabled, 'enabled');
    if (!read().available) {
      throwIpcError(
        'UNSUPPORTED_CAPABILITY',
        'Login startup requires an installed Windows or macOS app',
      );
    }
    try {
      app.setLoginItemSettings({
        ...target,
        openAtLogin: enabled,
        ...(windows ? { name, enabled } : {}),
      });
    } catch {
      throwIpcError('INTERNAL', 'Unable to update login startup settings');
    }
    const state = read();
    if (
      enabled ? !state.enabled && !state.requiresApproval : state.enabled || state.requiresApproval
    ) {
      throwIpcError('PRECONDITION_FAILED', 'The system did not apply the login startup setting');
    }
    return state;
  }

  function reclaimDisabledCustomVersion(disabledExecutables: readonly string[]): boolean {
    if (!windows || !app.isPackaged || disabledExecutables.length === 0) return false;
    try {
      if (read().enabled) return false;
      for (const candidate of disabledExecutables) {
        if (!candidate || candidate.toLowerCase() === execPath.toLowerCase()) continue;
        const settings = app.getLoginItemSettings({ path: `"${candidate}"`, args: [] });
        const enabled = settings.launchItems.some(
          (item) =>
            item.name === name &&
            item.scope === 'user' &&
            item.args.length === 0 &&
            item.enabled,
        );
        if (enabled) {
          set(true);
          return true;
        }
      }
    } catch {}
    return false;
  }

  return { read, set, reclaimDisabledCustomVersion };
}
