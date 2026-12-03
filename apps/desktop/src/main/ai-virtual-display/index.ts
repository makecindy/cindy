import { BrowserWindow, ipcMain } from 'electron';
import {
  parseAiVirtualDisplayRequest,
  type AiVirtualDisplayInfo,
  type AiVirtualDisplayResponse,
  type AiVirtualDisplayRouteResult,
  type AiVirtualDisplayStatus,
} from '@cindy/device-link';
import { AI_VIRTUAL_DISPLAY_LOCAL } from '../../shared/aiVirtualDisplay';
import { findPortOwnerPids } from '../cindy-brain/portReclaim';
import { readDeviceLinkSettings } from '../device-link/settings-store.desktop';
import { onQuit } from '../lifecycle';
import { createLogger } from '../logger';
import { MANAGED_CDP_PORT } from '../mcp-integrations/browser-managed-config';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer';
import { throwIpcError } from '../utils/ipcValidate';
import { LinuxAiVirtualDisplayBackend } from './linuxBackend';
import { MacOsAiVirtualDisplayBackend } from './macosBackend';
import { AiVirtualDisplayService } from './service';
import { AiVirtualDisplayError, type AiVirtualDisplayBackend } from './types';
import { WindowsAiVirtualDisplayBackend } from './windowsBackend';

export {
  AiVirtualDisplayService,
  DEFAULT_AI_VIRTUAL_DISPLAY_LABEL,
  type AiVirtualDisplayBrowserPlacement,
  type AiVirtualDisplayServiceHooks,
} from './service';
export { AiVirtualDisplayError, type AiVirtualDisplayBackend, type AiVirtualDisplayProbe } from './types';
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

async function routeManagedBrowserToDisplay(
  display: AiVirtualDisplayInfo,
): Promise<AiVirtualDisplayRouteResult> {
  if (display.x11Display) {
    return {
      moved: true,
      target: 'browser',
      displayId: display.displayId,
      focusPreserved: true,
      x11Display: display.x11Display,
      detail: `Launch Browser Use with DISPLAY=${display.x11Display} to run headlessly inside this AI virtual display.`,
    };
  }
  if (!platformBackend.routeWindow) {
    throw new AiVirtualDisplayError(
      'VIRTUAL_DISPLAY_ROUTE_FAILED',
      'Current AI virtual display backend does not support moving the browser window.',
    );
  }
  const pids = await findPortOwnerPids(MANAGED_CDP_PORT).catch(() => []);
  const pid = pids.find((candidate) => Number.isSafeInteger(candidate) && candidate > 0);
  if (!pid) {
    throw new AiVirtualDisplayError(
      'VIRTUAL_DISPLAY_WINDOW_NOT_FOUND',
      'No running Cindy managed browser window was found. Start Browser Use first, then move it to the AI virtual display.',
    );
  }
  const moved = await platformBackend.routeWindow({ pid });
  return {
    ...moved,
    target: 'browser',
  };
}

export const aiVirtualDisplay = new AiVirtualDisplayService(platformBackend, {
  routeBrowserToDisplay: routeManagedBrowserToDisplay,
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

  ipcMain.handle(AI_VIRTUAL_DISPLAY_LOCAL.FOCUS_REMOTE_VIEW, async (event) => {
    assertTrustedAppRendererEvent(event);
    try {
      return await aiVirtualDisplay.focusRemoteView();
    } catch (error) {
      rethrowAsIpcError(error);
    }
  });

  log.info('AI virtual display IPC handlers registered');
}

/**
 * Same-account device-link entry point (invoked by dispatch.ts after
 * `isSameAccountController(src)` gate). Enforces local remote-control opt-in
 * and per-controller revocation before mutating or inspecting display state.
 */
export async function requestAiVirtualDisplay(
  peer: string,
  raw: unknown,
): Promise<AiVirtualDisplayResponse> {
  const settings = readDeviceLinkSettings();
  if (!settings.remoteControlEnabled || settings.revokedControllers.includes(peer)) {
    return {
      ok: false,
      errorCode: 'VIRTUAL_DISPLAY_PERMISSION_REQUIRED',
      message: 'Remote control is disabled or this controller has been revoked on the target computer.',
    };
  }
  return aiVirtualDisplay.handleRequest(raw);
}
