import { ipcMain } from 'electron';
import { DL_HISTORY_QUERY_CHANNEL } from '@cindy/device-link';
import { getDeviceLinkInvokeContext } from '../../device-link/invoke-context.js';
import { throwIpcError } from '../../utils/ipcValidate.js';
import { createHistoryExecutors, createHistoryQueryHandler, historyReaders } from './sessionHistoryExecutionCore.js';

export { createHistoryQueryHandler };

export function createAccountHistoryExecutors() {
  return createHistoryExecutors(false);
}

export function registerHistoryQueryIpc(): void {
  const execute = createHistoryQueryHandler(historyReaders());
  ipcMain.handle(DL_HISTORY_QUERY_CHANNEL, async (_event, value: unknown) => {
    const context = getDeviceLinkInvokeContext();
    if (!context || context.sharedTask || context.channel !== DL_HISTORY_QUERY_CHANNEL) {
      throwIpcError('PERMISSION_DENIED', 'An authorized device link is required');
    }
    return execute(value);
  });
}
