import { isHostClientMode } from '../host-client-mode.js';
import { BrowserWindow, ipcMain } from 'electron';
import {
  SSH_ACCESS_CHANGED_CHANNEL,
  SSH_ACCESS_IPC_CHANNEL,
  SSH_DEVICE_HOSTS_CHANGED_CHANNEL,
  SSH_DEVICE_HOSTS_IPC_CHANNEL,
  type SshDeviceHostView,
} from '../../shared/sshAccess.js';
import { assertTrustedAppRendererEvent, isTrustedAppRendererWindow } from '../security/trustedAppRenderer.js';
import { handleLockedSshDeviceHostsRequest, handleSshAccessRequest, handleSshDeviceHostsRequest } from '../remote-ssh/sshDirectoryActionsCore.js';
import { captureLocalSshDocument, assertSshDocument } from '../remote-ssh/sshConnectedPathCore.js';

export { handleSshAccessRequest, handleSshDeviceHostsRequest };
import { currentSshAccessTarget } from './sshAccessTarget.desktop.js';
import type { SshAccessController } from './sshAccessController.js';

let deviceHostsController: Pick<SshAccessController, 'readState' | 'restoreHost'> | null = null;

export function bindSshDeviceHostsController(controller: Pick<SshAccessController, 'readState' | 'restoreHost'> | null): void {
  deviceHostsController = controller;
}

export async function readyDeviceSshAlias(deviceId: string): Promise<string | null> {
  if (!deviceHostsController) return null;
  let views: SshDeviceHostView[];
  try {
    views = await deviceHostsController.readState();
  } catch {
    return null;
  }
  const view = views.find((entry) => entry.deviceId === deviceId);
  return view?.state === 'ready' && view.hostId !== null && view.alias ? view.alias : null;
}

export async function hasReadyDeviceSshAlias(): Promise<boolean> {
  if (!deviceHostsController) return false;
  try {
    return (await deviceHostsController.readState()).some(
      (view) => view.state === 'ready' && view.hostId !== null && !!view.alias,
    );
  } catch {
    return false;
  }
}

export function registerSshAccessIpc(): void {
  if (isHostClientMode()) return;
  ipcMain.handle(SSH_ACCESS_IPC_CHANNEL, (event, raw: unknown) => {
    const document = captureLocalSshDocument(event, assertTrustedAppRendererEvent);
    return handleSshAccessRequest(currentSshAccessTarget(), raw, () => assertSshDocument(document));
  });
  ipcMain.handle(SSH_DEVICE_HOSTS_IPC_CHANNEL, (event, raw: unknown) => {
    const document = captureLocalSshDocument(event, assertTrustedAppRendererEvent);
    return handleLockedSshDeviceHostsRequest(deviceHostsController, raw, () => assertSshDocument(document));
  });
}

export function broadcastSshAccessChanged(): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed() && isTrustedAppRendererWindow(window)) window.webContents.send(SSH_ACCESS_CHANGED_CHANNEL);
  }
}

const deviceHostsListeners = new Set<() => void>();

export function onSshDeviceHostsChanged(listener: () => void): () => void {
  deviceHostsListeners.add(listener);
  return () => deviceHostsListeners.delete(listener);
}

export function broadcastSshDeviceHostsChanged(): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed() && isTrustedAppRendererWindow(window)) window.webContents.send(SSH_DEVICE_HOSTS_CHANGED_CHANNEL);
  }
  for (const listener of deviceHostsListeners) listener();
}
