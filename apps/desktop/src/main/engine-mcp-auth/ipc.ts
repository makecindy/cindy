import { BrowserWindow, ipcMain, shell } from 'electron';
import { ENGINE_MCP_AUTH_CHANGED_CHANNEL, isScopedPeer } from '@cindy/device-link';
import {
  ENGINE_MCP_AUTH_DISMISS_CHANNEL,
  ENGINE_MCP_AUTH_LIST_CHANNEL,
  ENGINE_MCP_AUTH_LOGIN_CHANNEL,
} from '@cindy/maker-shared/engine-mcp-auth';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../appSessionState.js';
import { tapWindowBroadcast } from '../device-link/broadcast-tap.js';
import { getDeviceLinkInvokeContext } from '../device-link/invoke-context.js';
import {
  deviceAccessGeneration,
  isControllerAccessAllowed,
  remoteControlAccessGeneration,
} from '../device-link/remoteControlAccess.js';
import { readDeviceLinkSettings } from '../device-link/settings-store.desktop.js';
import { getSshHostDisplayName } from '../remote-ssh/ssh-host-prefs-store.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { createEngineMcpAuthService, type EngineMcpAuthService } from './engineMcpAuthService.js';

let service: EngineMcpAuthService | null = null;

function publishChanged(): void {
  if (isAppSessionBoundaryPending()) return;
  const ownerStamp = getActiveDataOwnerPushStamp();
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(ENGINE_MCP_AUTH_CHANGED_CHANNEL, {}, ownerStamp);
  }
  tapWindowBroadcast(ENGINE_MCP_AUTH_CHANGED_CHANNEL, {}, ownerStamp);
}

export function getEngineMcpAuth(): EngineMcpAuthService {
  return service ??= createEngineMcpAuthService({
    canOpenBrowser: () => process.platform !== 'linux' || !!(process.env.DISPLAY || process.env.WAYLAND_DISPLAY),
    openExternal: url => shell.openExternal(url),
    sshHostName: getSshHostDisplayName,
    publish: publishChanged,
  });
}

function captureCallerAccess(): (() => void) | undefined {
  const peer = getDeviceLinkInvokeContext()?.controllerDeviceId;
  if (!peer) return undefined;
  const control = remoteControlAccessGeneration();
  const device = deviceAccessGeneration(peer);
  return () => {
    if (!readDeviceLinkSettings().remoteControlEnabled || !isControllerAccessAllowed(peer)
      || control !== remoteControlAccessGeneration() || device !== deviceAccessGeneration(peer)) {
      throwIpcError('PERMISSION_DENIED', 'Remote control authorization changed');
    }
  };
}

export function registerEngineMcpAuthIpc(): void {
  const handle = (channel: string, run: (...args: unknown[]) => unknown) => {
    ipcMain.handle(channel, (event, ...args: unknown[]) => {
      const remote = getDeviceLinkInvokeContext();
      if (!remote) assertTrustedAppRendererEvent(event);
      else if (remote.sharedTask || isScopedPeer(remote.controllerDeviceId)) {
        throwIpcError('PERMISSION_DENIED', 'Same-account device required');
      }
      return run(...args);
    });
  };
  handle(ENGINE_MCP_AUTH_LIST_CHANNEL, () => getEngineMcpAuth().handleList());
  handle(ENGINE_MCP_AUTH_LOGIN_CHANNEL, input => getEngineMcpAuth().handleLogin(input, captureCallerAccess()));
  handle(ENGINE_MCP_AUTH_DISMISS_CHANNEL, input => getEngineMcpAuth().handleDismiss(input));
}
