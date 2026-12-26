import { assertDesktopImWritable } from '../clientImControl.js';
import { ipcMain } from 'electron';

import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../appSessionState.js';
import { assertTrustedAppRendererEvent } from '../../security/trustedAppRenderer';
import { ownerScopedImSecrets } from '../ownerScopedStorage';
import {
  SECRET_KEYS_BY_CHANNEL,
  addBotImConnection,
  assertBotImConnectionAddable,
  findBotImConnectionByIdentity,
  removeBotImConnection,
} from './botImConnectionRuntime';
import { clearPersonalChannelChoice } from './personalChannelStore';
import { createPersonalAdoption } from './botImPersonalAdoptionCore.js';
export type { BotImPersonalAdoptionDeps, PersonalBotTransport } from './botImPersonalAdoptionCore.js';

const adoption = createPersonalAdoption({
  secrets: ownerScopedImSecrets, keys: SECRET_KEYS_BY_CHANNEL, assertWritable: assertDesktopImWritable,
  activeOwnerScopeKey, isAppSessionBoundaryPending, findBotImConnectionByIdentity,
  assertBotImConnectionAddable, addBotImConnection, removeBotImConnection, clearPersonalChannelChoice,
});
export const { configureBotImPersonalAdoption, listAdoptablePersonalBots, switchPersonalBotReplyTarget, adoptPersonalBot } = adoption;
let ipcRegistered = false;

export function registerBotImPersonalAdoptionIpc(): void {
  if (ipcRegistered) return;
  ipcRegistered = true;
  ipcMain.handle('botImConnection:list-adoptable', (e) => {
    assertTrustedAppRendererEvent(e);
    return listAdoptablePersonalBots();
  });
  ipcMain.handle('botImConnection:adopt', (e, payload) => {
    assertTrustedAppRendererEvent(e);
    return adoptPersonalBot(adoption.readAdoptInput(payload));
  });
}

export const __testing = { reset: adoption.reset };
