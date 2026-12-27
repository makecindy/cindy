import { BrowserWindow, ipcMain } from 'electron';
import { pollWecomAppRegistration, requestWecomAppRegistration } from '@cindy/im';

import { createLogger } from '../../logger';
import { assertTrustedAppRendererEvent } from '../../security/trustedAppRenderer';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../appSessionState';
import type { BotImWecomRegistrationStatus } from '../../../shared/botImConnection';
import { getJson } from '../host';
import { assertDesktopImWritable } from '../clientImControl.js';
import { regionalClientGate } from '../regionalClientHandoff.js';
import {
  addBotImConnection,
  readBotProfileStatus,
  removeBotImConnection,
} from './botImConnectionRuntime';
import { createWecomRegistration } from './botImWecomRegistrationCore';

const log = createLogger('im:bot-connections');

let registered = false;
let activeRegistration: ReturnType<typeof createWecomRegistration> | undefined;

export function cancelLocalWecomTeammateRegistration(): void {
  activeRegistration?.cancel(undefined);
}

export function registerBotImWecomRegistrationIpc(): void {
  if (registered) return;
  registered = true;
  const registration = createWecomRegistration({
    readBotStatus: readBotProfileStatus,
    ownerKey: activeOwnerScopeKey,
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
    assertWritable: () => {
      assertDesktopImWritable('wecom');
      regionalClientGate.assert('wecom');
    },
    request: () => requestWecomAppRegistration(getJson),
    poll: (scode) => pollWecomAppRegistration(getJson, scode),
    addConnection: (input, options) => addBotImConnection(input, options),
    removeConnection: removeBotImConnection,
    onStatus: (owner, status) => {
      if (activeOwnerScopeKey() === owner && regionalClientGate.admits('wecom')) broadcastStatus(status);
    },
    log,
  });
  activeRegistration = registration;
  ipcMain.handle('botImConnection:wecom-registration-begin', async (event, payload) => {
    assertTrustedAppRendererEvent(event);
    return regionalClientGate.run('wecom', () => registration.begin(payload));
  });
  ipcMain.handle('botImConnection:wecom-registration-cancel', (event, payload) => {
    assertTrustedAppRendererEvent(event);
    return regionalClientGate.run('wecom', () => registration.cancel(payload));
  });
}

function broadcastStatus(status: BotImWecomRegistrationStatus): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) {
      window.webContents.send('botImConnection:wecom-registration-status', status);
    }
  }
}
