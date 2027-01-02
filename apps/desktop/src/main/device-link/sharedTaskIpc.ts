import { isHostClientMode } from '../host-client-mode.js';
import { ipcMain } from 'electron';
import { getCurrentUserId, getDeviceId } from '../authManager.js';
import { SHARED_TASK_ACCOUNT_CHANNEL, SHARED_TASK_HOST_CHANNEL } from '@cindy/device-link';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { getDeviceLinkInvokeContext } from './invoke-context.js';
import { requireSharedTaskHost } from './sharedTaskRuntime.js';
import { retryAgentNetSharedTask } from './agentNetSharing.js';
import { forgetSharedTaskList, sharedTaskApi } from './sharedTaskApi.js';
import { dispatchSharedTaskAccountCommand, executeSharedTaskAccountCommand, dispatchSharedTaskHostCommand } from './sharedTaskCommands.js';
import { inspectDeviceLinkSettings, readDeviceLinkSettings, writeDeviceLinkSetting } from './settings-store.desktop.js';

type CommandRunner = <T>(work: () => Promise<T>) => Promise<T>;
let run: CommandRunner = work => work();
let isStandby = () => false;
let hasWriter = () => true;
export function bindSharedTaskCommands(runner: CommandRunner, standby = () => false, writer = () => true) {
  run = runner;
  isStandby = standby;
  hasWriter = writer;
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
    retryGuest: retryAgentNetSharedTask,
  };
  const availableOnline = () => {
    if (!relayOnline()) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'SharedTask relay is not connected');
    return available();
  };
  ipcMain.handle(SHARED_TASK_HOST_CHANNEL, async (event, raw: unknown) => {
    const context = getDeviceLinkInvokeContext();
    if (context?.sharedTask) throwIpcError('PERMISSION_DENIED', 'Only the sharedTask owner can manage members');
    if (!context) assertTrustedAppRendererEvent(event);
    return dispatchSharedTaskHostCommand(raw, {
      local: !context, isStandby, run, waitForRelay,
      available: availableOnline, host: requireSharedTaskHost,
    });
  });
  ipcMain.handle(SHARED_TASK_ACCOUNT_CHANNEL, async (event, raw: unknown) => {
    if (getDeviceLinkInvokeContext()) throwIpcError('PERMISSION_DENIED', 'SharedTask account operations are local only');
    assertTrustedAppRendererEvent(event);
    const command = raw && typeof raw === 'object' ? raw as { fresh?: unknown; action?: unknown } : null;
    const view = command?.fresh === true && (command.action === 'owned' || command.action === 'list')
      ? command.action : undefined;
    const api = view
      ? { ...sharedTaskApi, list: () => sharedTaskApi.list(view) } : sharedTaskApi;
    return dispatchSharedTaskAccountCommand(raw, {
      isStandby, hasWriter, inspect: () => inspectDeviceLinkSettings(), run, settings, waitForRelay,
      available: availableOnline, forgetList: () => forgetSharedTaskList(view ? 'refresh' : undefined),
      execute: () => executeSharedTaskAccountCommand(raw, api, getCurrentUserId() ?? undefined, account),
    });
  });
}
