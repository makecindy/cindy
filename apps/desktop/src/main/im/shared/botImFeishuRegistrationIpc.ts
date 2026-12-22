import { assertDesktopImWritable } from '../clientImControl.js';
import { BrowserWindow, ipcMain } from 'electron';
import { pollFeishuAppRegistration, requestFeishuAppRegistration } from '@cindy/im';

import { createLogger } from '../../logger';
import { assertTrustedAppRendererEvent } from '../../security/trustedAppRenderer';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../appSessionState';
import type { BotImFeishuRegistrationStatus } from '../../../shared/botImConnection';
import { postForm } from '../host';
import {
  addBotImConnection,
  readBotProfileStatus,
  removeBotImConnection,
} from './botImConnectionRuntime';
import { beginFeishuRegistration, cancelFeishuRegistration, type FeishuRegistrationDeps } from './botImFeishuRegistrationCore';

const log = createLogger('im:bot-connections');

let registered = false;

const registrationDeps: FeishuRegistrationDeps = {
  readBotStatus: (botId) => readBotProfileStatus(botId),
  activeOwnerKey: () => activeOwnerScopeKey(),
  isOwnerBoundaryPending: () => isAppSessionBoundaryPending(),
  request: (brand) => requestFeishuAppRegistration(postForm, brand),
  poll: (brand, deviceCode, interval) => pollFeishuAppRegistration(postForm, brand, deviceCode, interval),
  addConnection: (input, options) => addBotImConnection(input, options),
  removeConnection: (id) => removeBotImConnection(id),
  onStatus: (status) => broadcastStatus(status),
  log,
};

export function registerBotImFeishuRegistrationIpc(): void {
  if (registered) return;
  registered = true;
  ipcMain.handle('botImConnection:feishu-registration-begin', (event, payload) => {
    assertTrustedAppRendererEvent(event);
    assertDesktopImWritable('feishu');
    return beginFeishuRegistration(registrationDeps, payload);
  });
  ipcMain.handle('botImConnection:feishu-registration-cancel', (event, payload) => {
    assertTrustedAppRendererEvent(event);
    assertDesktopImWritable('feishu');
    return cancelFeishuRegistration(payload);
  });
}

function broadcastStatus(status: BotImFeishuRegistrationStatus): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) {
      window.webContents.send('botImConnection:feishu-registration-status', status);
    }
  }
}
