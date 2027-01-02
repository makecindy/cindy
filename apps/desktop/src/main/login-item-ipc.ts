import { app, ipcMain } from 'electron';

import { LOGIN_ITEM_GET_CHANNEL, LOGIN_ITEM_SET_CHANNEL } from '../shared/loginItem.js';
import { resolveBusinessUserDataDir } from './attachedClientDataCore.js';
import { isCindyPersonalRuntime } from './cindy-make/versionRuntimeIdentity.js';
import { isManagedCloudInstance } from './host-settings/personalization.js';
import { createLoginItemSettings } from './login-item-settings.js';
import { listDisabledCustomVersionExecutables } from './profileHandoverCustomVersion.js';
import { assertTrustedAppRendererEvent } from './security/trustedAppRenderer.js';

export function registerLoginItemIpc(): void {
  const settings = createLoginItemSettings({
    app,
    platform: process.platform,
    execPath: process.execPath,
    managedCloudInstance: isManagedCloudInstance,
  });
  if (
    process.platform === 'win32' &&
    app.isPackaged &&
    !isCindyPersonalRuntime() &&
    'reclaimDisabledCustomVersion' in settings
  ) {
    try {
      const profile = resolveBusinessUserDataDir(app.getPath('userData'));
      settings.reclaimDisabledCustomVersion(listDisabledCustomVersionExecutables(profile, 'win32'));
    } catch {}
  }
  ipcMain.handle(LOGIN_ITEM_GET_CHANNEL, (event) => {
    assertTrustedAppRendererEvent(event);
    return settings.read();
  });
  ipcMain.handle(LOGIN_ITEM_SET_CHANNEL, (event, enabled: unknown) => {
    assertTrustedAppRendererEvent(event);
    return settings.set(enabled);
  });
}
