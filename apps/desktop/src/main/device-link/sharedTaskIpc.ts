import { isHostClientMode } from '../host-client-mode.js';
import { ipcMain } from 'electron';
import { getCurrentUserId, getDeviceId } from '../authManager.js';
import { SHARED_TASK_ACCOUNT_CHANNEL, SHARED_TASK_HOST_CHANNEL } from '@cindy/device-link';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { getDeviceLinkInvokeContext } from './invoke-context.js';
import { requireSharedTaskHost } from './sharedTaskRuntime.js';
import { forgetSharedTaskList, sharedTaskApi } from './sharedTaskApi.js';
import { executeSharedTaskAccountCommand, executeSharedTaskHostCommand, executeSharedTaskSettingsCommand, isSharedTaskSettingsCommand } from './sharedTaskCommands.js';
import { inspectDeviceLinkSettings, readDeviceLinkSettings, writeDeviceLinkSetting } from './settings-store.desktop.js';

type CommandRunner = <T>(work: () => Promise<T>) => Promise<T>;
let run: CommandRunner = work => work();
let isStandby = () => false;
export function bindSharedTaskCommands(runner: CommandRunner, standby = () => false) {
  run = runner;
  isStandby = standby;
}

export function registerSharedTaskIpc(available: () => boolean, relayOnline: () => boolean, waitForRelay: () => Promise<void>): void {
  if (isHostClientMode()) return;
  const settings = {
    readGuestDelegation: () => readDeviceLinkSettings().sharedTaskGuestDelegation === true,
    writeGuestDelegation: (enabled: boolean) => writeDeviceLinkSetting('sharedTaskGuestDelegation', enabled),
  };
  const account = {
    hostedIds: () => { try { return requireSharedTaskHost().activeSharedTaskIds(); } catch { return []; } },
    currentDeviceId: () => getDeviceId() || undefined,
    closeHosted: (id: string) => requireSharedTaskHost().close(id),
  };
  const availableOnline = () => {
    if (!relayOnline()) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'SharedTask relay is not connected');
    return available();
  };
  ipcMain.handle(SHARED_TASK_HOST_CHANNEL, async (event, raw: unknown) => {
    const context = getDeviceLinkInvokeContext();
    if (context?.sharedTask) throwIpcError('PERMISSION_DENIED', 'Only the sharedTask owner can manage members');
    if (!context) assertTrustedAppRendererEvent(event);
    return run(async () => {
      await waitForRelay();
      return executeSharedTaskHostCommand(raw, { available: availableOnline, host: requireSharedTaskHost });
    });
  });
  ipcMain.handle(SHARED_TASK_ACCOUNT_CHANNEL, async (event, raw: unknown) => {
    if (getDeviceLinkInvokeContext()) throwIpcError('PERMISSION_DENIED', 'SharedTask account operations are local only');
    assertTrustedAppRendererEvent(event);
    if (isStandby()) {
      if (isSharedTaskSettingsCommand(raw) && (raw as { guestDelegation?: unknown }).guestDelegation === undefined) {
        const saved = inspectDeviceLinkSettings();
        if (saved.status !== 'ready') throwIpcError('PRECONDITION_FAILED', 'SharedTask settings unavailable');
        return { guestDelegation: saved.value.sharedTaskGuestDelegation === true };
      }
      throwIpcError('DEVICE_LINK_STANDBY', 'Another instance owns the device link');
    }
    return run(async () => {
      if (isSharedTaskSettingsCommand(raw)) return executeSharedTaskSettingsCommand(raw, settings);
      await waitForRelay();
      if (!availableOnline()) throwIpcError('UNSUPPORTED_CAPABILITY', 'SharedTask mode requires updated clients and server');
      if (raw && typeof raw === 'object' && (raw as { fresh?: unknown }).fresh === true) forgetSharedTaskList();
      return executeSharedTaskAccountCommand(raw, sharedTaskApi, getCurrentUserId() ?? undefined, account);
    });
  });
}
