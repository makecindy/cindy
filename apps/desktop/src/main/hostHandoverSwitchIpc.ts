import { app, ipcMain } from 'electron';

import type { HostSwitchState } from '../shared/windowSlashCommands.js';
import { HANDOVER_SWITCH_REQUIRES_BETA, installedHandoverSwitch, type HandoverSwitch } from './hostHandoverSwitchCore.js';
import { createLogger } from './logger.js';
import { hasManagedRetirement, managedSwitchPostponed } from './profileHandoverLauncher.js';
import { assertTrustedAppRendererEvent } from './security/trustedAppRenderer.js';
import { readUpdateChannelSettings } from './updateChannelStore.js';
import { throwIpcError } from './utils/ipcValidate.js';

const log = createLogger('host-handover-switch');

const state = (choice: HandoverSwitch): HostSwitchState => ({
  enabled: choice.open(), failed: choice.failed(), postponed: choice.open() && managedSwitchPostponed(),
});

export function reopenAfterFailedSwitch(): void {
  if (installedHandoverSwitch()?.abandon() !== 'off') return;
  log.warn('switching could not begin: the switch is off again and Cindy reopens');
  app.relaunch({ args: process.argv.slice(1) });
}

function betaUpdatesEnabled(): boolean {
  try {
    return readUpdateChannelSettings().enableBeta === true;
  } catch {
    return false;
  }
}

function betaGateOpen(choice: HandoverSwitch): boolean {
  if (!HANDOVER_SWITCH_REQUIRES_BETA) return true;
  return betaUpdatesEnabled() || choice.chosen() || choice.started() || choice.failed()
    || hasManagedRetirement() || managedSwitchPostponed();
}

export function registerHandoverSwitchIpc(embedded: boolean): boolean {
  const current = embedded && app.isPackaged ? installedHandoverSwitch() : undefined;
  if (!current?.offered || !betaGateOpen(current)) return false;
  const handle = (channel: string, action: (choice: HandoverSwitch, value: unknown) => HostSwitchState | true) =>
    ipcMain.handle(channel, (event, value: unknown) => {
      assertTrustedAppRendererEvent(event);
      return action(current, value);
    });
  handle('update-host-switch-get', state);
  handle('update-host-switch-set', (choice, enabled) => {
    if (typeof enabled !== 'boolean') throwIpcError('INVALID_PARAMS', 'enabled required (boolean)');
    try {
      choice.choose(enabled);
    } catch (error) {
      log.error('the switch could not be saved', error);
      throwIpcError('INTERNAL', 'failed to save the switch');
    }
    log.info('switch changed', { enabled });
    return state(choice);
  });
  handle('update-host-switch-relaunch', () => {
    app.relaunch({ args: process.argv.slice(1) });
    app.quit();
    return true;
  });
  return true;
}
