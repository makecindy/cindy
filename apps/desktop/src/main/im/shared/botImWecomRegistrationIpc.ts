import { BrowserWindow, ipcMain } from 'electron';
import { pollWecomAppRegistration, requestWecomAppRegistration } from '@cindy/im';

import { createLogger } from '../../logger';
import { assertTrustedAppRendererEvent } from '../../security/trustedAppRenderer';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../appSessionState';
import type { BotImWecomRegistrationStatus } from '../../../shared/botImConnection';
import { getJson } from '../host';
import { assertDesktopImWritable } from '../clientImControl.js';
import {
  addBotImConnection,
  readBotProfileStatus,
  removeBotImConnection,
} from './botImConnectionRuntime';
import { createWecomRegistration } from './botImWecomRegistrationCore';

const log = createLogger('im:bot-connections');

let registered = false;

export function registerBotImWecomRegistrationIpc(): void {
  if (registered) return;
  registered = true;
  const registration = createWecomRegistration({
    readBotStatus: readBotProfileStatus,
    ownerKey: activeOwnerScopeKey,
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
    assertWritable: () => assertDesktopImWritable('wecom'),
    request: () => requestWecomAppRegistration(getJson),
    poll: (scode) => pollWecomAppRegistration(getJson, scode),
    addConnection: (input, options) => addBotImConnection(input, options),
    removeConnection: removeBotImConnection,
    onStatus: (owner, status) => {
      if (activeOwnerScopeKey() === owner) broadcastStatus(status);
    },
    log,
  });
  ipcMain.handle('botImConnection:wecom-registration-begin', async (event, payload) => {
    assertTrustedAppRendererEvent(event);
    return registration.begin(payload);
  });
  ipcMain.handle('botImConnection:wecom-registration-cancel', (event, payload) => {
    assertTrustedAppRendererEvent(event);
    return registration.cancel(payload);
  });
}

function broadcastStatus(status: BotImWecomRegistrationStatus): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) {
      window.webContents.send('botImConnection:wecom-registration-status', status);
    }
  }
}
