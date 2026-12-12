import { ipcMain } from 'electron';
import { getCurrentUserId, getDeviceId } from '../authManager.js';
import { SHARED_TASK_ACCOUNT_CHANNEL, SHARED_TASK_HOST_CHANNEL } from '@cindy/device-link';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { getDeviceLinkInvokeContext } from './invoke-context.js';
import { requireSharedTaskHost } from './sharedTaskRuntime.js';
import { forgetSharedTaskList, sharedTaskApi } from './sharedTaskApi.js';
import { executeSharedTaskAccountCommand, executeSharedTaskHostCommand, executeSharedTaskSettingsCommand, isSharedTaskSettingsCommand } from './sharedTaskCommands.js';
import { readDeviceLinkSettings, writeDeviceLinkSetting } from './settings-store.desktop.js';

export function registerSharedTaskIpc(available: () => boolean, relayOnline: () => boolean, waitForRelay: () => Promise<void>): void {
  const availableOnline = () => {
    if (!relayOnline()) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'SharedTask relay is not connected');
    return available();
  };
  ipcMain.handle(SHARED_TASK_HOST_CHANNEL, async (event, raw: unknown) => {
    const context = getDeviceLinkInvokeContext();
    if (context?.sharedTask) throwIpcError('PERMISSION_DENIED', 'Only the sharedTask owner can manage members');
    if (!context) assertTrustedAppRendererEvent(event);
    await waitForRelay();
    return executeSharedTaskHostCommand(raw, { available: availableOnline, host: requireSharedTaskHost });
  });
  ipcMain.handle(SHARED_TASK_ACCOUNT_CHANNEL, async (event, raw: unknown) => {
    if (getDeviceLinkInvokeContext()) throwIpcError('PERMISSION_DENIED', 'SharedTask account operations are local only');
    assertTrustedAppRendererEvent(event);
    if (isSharedTaskSettingsCommand(raw)) {
      return executeSharedTaskSettingsCommand(raw, {
        readGuestDelegation: () => readDeviceLinkSettings().sharedTaskGuestDelegation === true,
        writeGuestDelegation: (enabled) => writeDeviceLinkSetting('sharedTaskGuestDelegation', enabled),
      });
    }
    await waitForRelay();
    if (!availableOnline()) throwIpcError('UNSUPPORTED_CAPABILITY', 'SharedTask mode requires updated clients and server');
    if (raw && typeof raw === 'object' && (raw as { fresh?: unknown }).fresh === true) forgetSharedTaskList();
    return executeSharedTaskAccountCommand(raw, sharedTaskApi, getCurrentUserId() ?? undefined, {
      hostedIds: () => { try { return requireSharedTaskHost().activeSharedTaskIds(); } catch { return []; } },
      currentDeviceId: () => getDeviceId() || undefined,
      closeHosted: (sharedTaskId) => requireSharedTaskHost().close(sharedTaskId),
    });
  });
}
