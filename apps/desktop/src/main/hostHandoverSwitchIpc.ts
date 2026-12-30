import { app, ipcMain } from 'electron';

import { installedHandoverSwitch, type HandoverSwitch } from './hostHandoverSwitchCore.js';
import { createLogger } from './logger.js';
import { assertTrustedAppRendererEvent } from './security/trustedAppRenderer.js';
import { throwIpcError } from './utils/ipcValidate.js';

const log = createLogger('host-handover-switch');

export function registerHandoverSwitchIpc(embedded: boolean): boolean {
  const current = embedded && app.isPackaged ? installedHandoverSwitch() : undefined;
  if (!current?.offered) return false;
  const handle = (channel: string, action: (choice: HandoverSwitch, value: unknown) => boolean) =>
    ipcMain.handle(channel, (event, value: unknown) => {
      assertTrustedAppRendererEvent(event);
      return action(current, value);
    });
  handle('update-host-switch-get', choice => choice.open());
  handle('update-host-switch-set', (choice, enabled) => {
    if (typeof enabled !== 'boolean') throwIpcError('INVALID_PARAMS', 'enabled required (boolean)');
    try {
      choice.choose(enabled);
    } catch (error) {
      log.error('the switch could not be saved', error);
      throwIpcError('INTERNAL', 'failed to save the switch');
    }
    log.info('switch changed', { enabled });
    return choice.open();
  });
  handle('update-host-switch-relaunch', () => {
    app.relaunch({ args: process.argv.slice(1) });
    app.quit();
    return true;
  });
  return true;
}
