import { BrowserWindow, ipcMain } from 'electron';
import {
  parseAiVirtualDisplayRequest,
  type AiVirtualDisplayResponse,
  type AiVirtualDisplayStatus,
} from '@cindy/device-link';
import { AI_VIRTUAL_DISPLAY_LOCAL } from '../../shared/aiVirtualDisplay';
import {
  deviceAccessGeneration,
  isControllerAccessAllowed,
  noteControllerAccessDenied,
  remoteControlAccessGeneration,
} from '../device-link/remoteControlAccess.js';
import { readDeviceLinkSettings } from '../device-link/settings-store.desktop';
import { onQuit } from '../lifecycle';
import { createLogger } from '../logger';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer';
import { throwIpcError } from '../utils/ipcValidate';
import {
  resolveDefaultManagedBrowserIdentity,
  routeManagedBrowserToVirtualDisplay,
  type ManagedBrowserIdentity,
} from './browserRouting';
import { LinuxAiVirtualDisplayBackend } from './linuxBackend';
import { MacOsAiVirtualDisplayBackend } from './macosBackend';
import { AiVirtualDisplayService } from './service';
import { AiVirtualDisplayError, type AiVirtualDisplayBackend } from './types';
import { WindowsAiVirtualDisplayBackend } from './windowsBackend';

export {
  AiVirtualDisplayService,
  DEFAULT_AI_VIRTUAL_DISPLAY_LABEL,
  type AiVirtualDisplayBrowserPlacement,
  type AiVirtualDisplayRequestContext,
  type AiVirtualDisplayServiceHooks,
} from './service';
export {
  AiVirtualDisplayError,
  type AiVirtualDisplayBackend,
  type AiVirtualDisplayLaunchEnv,
  type AiVirtualDisplayProbe,
} from './types';
export {
  parseProcEnviron,
  resolveDefaultManagedBrowserIdentity,
  resolveManagedBrowserPid,
  routeManagedBrowserToVirtualDisplay,
  type BrowserRoutingDeps,
  type ManagedBrowserIdentity,
} from './browserRouting';
export {
  encodeXauthorityRecords,
  hasViewableX11WindowForPid,
  isConnectedUnixSocketPeerOwnedByPid,
  isX11SocketOwnedByPid,
  parseListeningUnixSocketInodes,
  parseXauthorityCookie,
  type X11WindowProbeParams,
} from './x11WindowProbe';
export { HelperRpcClient, type HelperRpcProcess } from './helperRpc';
export { MacOsAiVirtualDisplayBackend, type MacOsHelperProcess } from './macosBackend';
export {
  LinuxAiVirtualDisplayBackend,
  LINUX_DEPENDENCY_MISSING_REASON,
  type LinuxHelperProcess,
} from './linuxBackend';
export {
  WindowsAiVirtualDisplayBackend,
  WINDOWS_VIRTUAL_DISPLAY_UNSUPPORTED_REASON,
} from './windowsBackend';

const log = createLogger('ai-virtual-display');

function createPlatformBackend(): AiVirtualDisplayBackend {
  if (process.platform === 'darwin') return new MacOsAiVirtualDisplayBackend();
  if (process.platform === 'linux') return new LinuxAiVirtualDisplayBackend();
  if (process.platform === 'win32') return new WindowsAiVirtualDisplayBackend();
  return {
    platform: 'other',
    async probe() {
      return {
        supported: false,
        platform: 'other',
        backend: 'unsupported',
        unsupportedCode: 'VIRTUAL_DISPLAY_UNSUPPORTED_PLATFORM',
        unsupportedReason: `AI virtual display is not supported on platform '${process.platform}'.`,
        capabilities: {
          create: false,
          routeWindow: false,
          routeBrowser: false,
          remoteDesktopView: false,
          nonFocusStealing: false,
        },
      };
    },
    async create() {
      throw new AiVirtualDisplayError(
        'VIRTUAL_DISPLAY_UNSUPPORTED_PLATFORM',
        `AI virtual display is not supported on platform '${process.platform}'.`,
      );
    },
    getActiveDisplay() {
      return null;
    },
    async destroy() {},
  };
}

const platformBackend = createPlatformBackend();

let managedBrowserIdentityProvider: () => ManagedBrowserIdentity =
  resolveDefaultManagedBrowserIdentity;

/**
 * Registers the desktop browser runtime's live managed-browser identity reader
 * so window routing always follows the active profile and relocated CDP port.
 */
export function setManagedBrowserIdentityProvider(
  provider: () => ManagedBrowserIdentity,
): void {
  managedBrowserIdentityProvider = provider;
}

export const aiVirtualDisplay = new AiVirtualDisplayService(platformBackend, {
  routeBrowserToDisplay: (display, launchEnv, assertAuthorized) =>
    routeManagedBrowserToVirtualDisplay(
      display,
      launchEnv,
      platformBackend,
      {
        getManagedBrowserIdentity: () => managedBrowserIdentityProvider(),
      },
      assertAuthorized,
    ),
});

function broadcastStatusChanged(status: AiVirtualDisplayStatus): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      win.webContents.send(AI_VIRTUAL_DISPLAY_LOCAL.CHANGED, status);
    } catch {
      // Ignore torn-down webContents.
    }
  }
}

function rethrowAsIpcError(error: unknown): never {
  if (error instanceof AiVirtualDisplayError) {
    const code =
      error.errorCode === 'VIRTUAL_DISPLAY_INVALID_PARAMS'
        ? 'INVALID_PARAMS'
        : error.errorCode === 'VIRTUAL_DISPLAY_PERMISSION_REQUIRED'
          ? 'PERMISSION_DENIED'
          : 'INTERNAL';
    throwIpcError(code, `[${error.errorCode}] ${error.message}`);
  }
  const msg = error instanceof Error ? error.message : String(error);
  if (msg === 'VIRTUAL_DISPLAY_INVALID_PARAMS') {
    throwIpcError('INVALID_PARAMS', '[VIRTUAL_DISPLAY_INVALID_PARAMS] Invalid AI virtual display request');
  }
  throwIpcError('INTERNAL', msg || 'AI virtual display request failed');
}

let registered = false;

export function registerAiVirtualDisplayIpc(): void {
  if (registered) return;
  registered = true;

  aiVirtualDisplay.onChanged((status) => {
    broadcastStatusChanged(status);
  });

  onQuit('ai-virtual-display-destroy', () => aiVirtualDisplay.dispose(), 'async');

  ipcMain.handle(AI_VIRTUAL_DISPLAY_LOCAL.STATUS, async (event) => {
    assertTrustedAppRendererEvent(event);
    try {
      return await aiVirtualDisplay.getStatus();
    } catch (error) {
      rethrowAsIpcError(error);
    }
  });

  ipcMain.handle(AI_VIRTUAL_DISPLAY_LOCAL.CREATE, async (event, rawOptions: unknown) => {
    assertTrustedAppRendererEvent(event);
    try {
      const parsed = parseAiVirtualDisplayRequest({
        op: 'create',
        ...(rawOptions && typeof rawOptions === 'object' && !Array.isArray(rawOptions)
          ? (rawOptions as Record<string, unknown>)
          : {}),
      });
      if (parsed.op !== 'create') {
        throwIpcError('INVALID_PARAMS', '[VIRTUAL_DISPLAY_INVALID_PARAMS] Invalid create options');
      }
      return await aiVirtualDisplay.create({
        width: parsed.width,
        height: parsed.height,
        label: parsed.label,
      });
    } catch (error) {
      rethrowAsIpcError(error);
    }
  });

  ipcMain.handle(AI_VIRTUAL_DISPLAY_LOCAL.DESTROY, async (event) => {
    assertTrustedAppRendererEvent(event);
    try {
      return await aiVirtualDisplay.destroy();
    } catch (error) {
      rethrowAsIpcError(error);
    }
  });

  ipcMain.handle(AI_VIRTUAL_DISPLAY_LOCAL.ROUTE_WINDOW, async (event, rawRequest: unknown) => {
    assertTrustedAppRendererEvent(event);
    try {
      const parsed = parseAiVirtualDisplayRequest({
        op: 'route-window',
        ...(rawRequest && typeof rawRequest === 'object' && !Array.isArray(rawRequest)
          ? (rawRequest as Record<string, unknown>)
          : {}),
      });
      if (parsed.op !== 'route-window') {
        throwIpcError('INVALID_PARAMS', '[VIRTUAL_DISPLAY_INVALID_PARAMS] Invalid route-window request');
      }
      return await aiVirtualDisplay.routeWindow(
        parsed.target === 'browser'
          ? { target: 'browser' }
          : {
              target: 'window',
              pid: parsed.pid,
              windowId: parsed.windowId,
              title: parsed.title,
            },
      );
    } catch (error) {
      rethrowAsIpcError(error);
    }
  });

  log.info('AI virtual display IPC handlers registered');
}

export interface AiVirtualDisplayRemoteHandlerDeps {
  service: Pick<AiVirtualDisplayService, 'handleRequest'>;
  readDeviceLinkSettings: () => Pick<
    ReturnType<typeof readDeviceLinkSettings>,
    'remoteControlEnabled'
  >;
  remoteControlAccessGeneration: () => number;
  deviceAccessGeneration: (deviceId: string) => number;
  isControllerAccessAllowed: (deviceId: string) => boolean;
  noteControllerAccessDenied?: (deviceId: string) => void;
}

/**
 * Builds the same-account device-link entry point (invoked by dispatch.ts after
 * `isSameAccountController(src)` gate). Captures the global remote-control
 * generation and the peer's device access generation on arrival, then re-checks
 * both generations alongside live settings on entry, on queue dequeue, and at
 * every existing async checkpoint so requests queued before an off/on toggle or
 * revoke/re-authorize cycle cannot run after access is restored.
 */
export function createAiVirtualDisplayRemoteHandler(
  deps: AiVirtualDisplayRemoteHandlerDeps,
): (peer: string, raw: unknown) => Promise<AiVirtualDisplayResponse> {
  return async function handleRemoteAiVirtualDisplayRequest(
    peer: string,
    raw: unknown,
  ): Promise<AiVirtualDisplayResponse> {
    const capturedControlGeneration = deps.remoteControlAccessGeneration();
    const capturedDeviceGeneration = deps.deviceAccessGeneration(peer);
    const assertAuthorized = () => {
      const settings = deps.readDeviceLinkSettings();
      const currentControlGeneration = deps.remoteControlAccessGeneration();
      const controllerAllowed = deps.isControllerAccessAllowed(peer);
      if (!controllerAllowed) {
        deps.noteControllerAccessDenied?.(peer);
      }
      if (
        !settings.remoteControlEnabled ||
        !controllerAllowed ||
        currentControlGeneration !== capturedControlGeneration ||
        deps.deviceAccessGeneration(peer) !== capturedDeviceGeneration
      ) {
        throw new AiVirtualDisplayError(
          'VIRTUAL_DISPLAY_PERMISSION_REQUIRED',
          'Remote control is disabled or this controller has been revoked on the target computer.',
        );
      }
    };
    return deps.service.handleRequest(raw, { assertAuthorized });
  };
}

const defaultRemoteAiVirtualDisplayHandler = createAiVirtualDisplayRemoteHandler({
  service: aiVirtualDisplay,
  readDeviceLinkSettings,
  remoteControlAccessGeneration,
  deviceAccessGeneration,
  isControllerAccessAllowed,
  noteControllerAccessDenied,
});

/**
 * Same-account device-link entry point (invoked by dispatch.ts after
 * `isSameAccountController(src)` gate). Enforces local remote-control opt-in,
 * per-controller revocation, and captured access generations on arrival, inside
 * the serialized service turn, and at every async checkpoint.
 */
export async function requestAiVirtualDisplay(
  peer: string,
  raw: unknown,
): Promise<AiVirtualDisplayResponse> {
  return defaultRemoteAiVirtualDisplayHandler(peer, raw);
}
