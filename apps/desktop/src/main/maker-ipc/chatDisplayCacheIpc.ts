import { ipcMain } from 'electron';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { MAKER_INVOKE } from './channels.js';
import { accessChatDisplayCache } from './chatDisplayCache.js';
import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush.js';

export function registerChatDisplayCacheIpc(readRequestOwner?: () => DataOwnerPushStamp): void {
  ipcMain.handle(MAKER_INVOKE.CHAT_DISPLAY_CACHE, (event, input: unknown) => {
    assertTrustedAppRendererEvent(event);
    return accessChatDisplayCache(input, readRequestOwner);
  });
}
