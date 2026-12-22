import { ipcMain } from 'electron';
import { isDeviceLinkInvoke } from '../device-link/invoke-context.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { MAKER_INVOKE } from './channels.js';

export function registerRetiredBotDelegationIpc(): void {
  ipcMain.handle(MAKER_INVOKE.BOT_DELEGATION_CANCEL, async (event) => {
    if (!isDeviceLinkInvoke()) assertTrustedAppRendererEvent(event);
    return { ok: false as const, errorCode: 'UNSUPPORTED_CAPABILITY', message: 'Buddy background tasks were retired' };
  });
}
