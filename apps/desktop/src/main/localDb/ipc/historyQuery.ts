import { ipcMain } from 'electron';
import { DL_HISTORY_QUERY_CHANNEL } from '@cindy/device-link';
import { getDeviceLinkInvokeContext } from '../../device-link/invoke-context.js';
import { throwIpcError } from '../../utils/ipcValidate.js';
import { createDefaultHistoryQueryHandler, createHistoryQueryHandler } from './historyQueryCore.js';

export { createDefaultHistoryQueryHandler, createHistoryQueryHandler };

export function registerHistoryQueryIpc(): void {
  const execute = createDefaultHistoryQueryHandler();
  ipcMain.handle(DL_HISTORY_QUERY_CHANNEL, async (_event, value: unknown) => {
    const context = getDeviceLinkInvokeContext();
    // Not exposed through preload. Only the authenticated same-account tunnel may dispatch it.
    if (!context || context.sharedTask || context.channel !== DL_HISTORY_QUERY_CHANNEL) {
      throwIpcError('PERMISSION_DENIED', 'An authorized device link is required');
    }
    return execute(value);
  });
}
