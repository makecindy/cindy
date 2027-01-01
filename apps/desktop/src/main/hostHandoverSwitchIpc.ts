import { app, ipcMain } from 'electron';

import type { HostSwitchState } from '../shared/windowSlashCommands.js';
import { HANDOVER_SWITCH_REQUIRES_BETA, installedHandoverSwitch, type HandoverSwitch } from './hostHandoverSwitchCore.js';
import { createPendingReportId, isOutcomeDiagnosticsEnabledNow } from './log-upload/outcomeDiagnosticsCore.js';
import { createLogger } from './logger.js';
import { hasManagedRetirement, managedSwitchPostponed, managedSwitchPostponedReason } from './profileHandoverLauncher.js';
import { assertTrustedAppRendererEvent } from './security/trustedAppRenderer.js';
import { throwIpcError } from './utils/ipcValidate.js';

const log = createLogger('host-handover-switch');

const state = (choice: HandoverSwitch): HostSwitchState => {
  const enabled = choice.open();
  const postponed = enabled && managedSwitchPostponed();
  const postponedReason = postponed ? managedSwitchPostponedReason() : undefined;
  return { enabled, failed: choice.failed(), postponed, ...(postponedReason ? { postponedReason } : {}) };
};

export function reopenAfterFailedSwitch(): void {
  if (installedHandoverSwitch()?.abandon() !== 'off') return;
  log.warn('switching could not begin: the switch is off again and Cindy reopens');
  app.relaunch({ args: process.argv.slice(1) });
}

function betaGateOpen(choice: HandoverSwitch): boolean {
  if (!HANDOVER_SWITCH_REQUIRES_BETA) return true;
  return choice.beta() || choice.chosen() || choice.started() || choice.failed()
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
      choice.choose(
        enabled,
        enabled && isOutcomeDiagnosticsEnabledNow()
          ? { recordPendingReportId: createPendingReportId() }
          : undefined,
      );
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
