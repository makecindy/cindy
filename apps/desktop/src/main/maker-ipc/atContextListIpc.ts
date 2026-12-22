import { ipcMain } from 'electron';
import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import { createLogger } from '../logger.js';
import { getPluginRegistry } from '../maker-host/index.js';
import { listComputerWindowsForAtMention } from '../mcp-integrations/computer.desktop.js';
import { getRsbBrowserBridge } from '../rsb-browser-bridge/index.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { MAKER_INVOKE } from './channels.js';
import {
  listAtBrowserTabs,
  parseAtContextCatalogRequest,
  readAtDesktopWindows,
  resolveAtBrowserTabSessionId,
} from './atContextCatalog.js';

const log = createLogger('maker-ipc');

export function registerAtContextListIpc(readOwner: () => DataOwnerPushStamp | null): void {
  ipcMain.handle(MAKER_INVOKE.AT_CONTEXT_LIST, async (event, payload: unknown) => {
    assertTrustedAppRendererEvent(event);
    const owner = readOwner();
    const frame = event.sender.mainFrame;
    const rendererUrl = event.sender.getURL();
    if (!owner) throwIpcError('PRECONDITION_FAILED', 'Account is changing');
    const request = parseAtContextCatalogRequest(payload);
    if (!request) {
      throwIpcError('INVALID_PARAMS', 'Invalid @ context catalog request');
    }

    const unavailable: Array<'browser-tabs' | 'desktop-windows'> = [];
    let browserTabs: ReturnType<typeof listAtBrowserTabs> = [];
    let desktopWindows: ReturnType<typeof readAtDesktopWindows> = [];
    try {
      const browserTabSessionId = resolveAtBrowserTabSessionId(
        request.sessionId,
        rendererUrl,
      );
      browserTabs = listAtBrowserTabs(
        getRsbBrowserBridge(),
        browserTabSessionId,
        request.query,
        request.limit,
      );
    } catch (err) {
      unavailable.push('browser-tabs');
      log.warn('@ context browser-tab catalog failed', err);
    }

    if (request.query && getPluginRegistry().isEnabled('computer')) {
      try {
        desktopWindows = readAtDesktopWindows(
          await listComputerWindowsForAtMention(),
          request.query,
          request.limit,
        );
      } catch (err) {
        unavailable.push('desktop-windows');
        log.warn('@ context desktop-window catalog failed', err);
      }
    }

    assertTrustedAppRendererEvent(event);
    if (event.sender.mainFrame !== frame || event.sender.getURL() !== rendererUrl) throwIpcError('PRECONDITION_FAILED', 'Window navigated');
    const current = readOwner();
    if (!current || current.dataOwnerId !== owner.dataOwnerId || current.ownerGeneration !== owner.ownerGeneration) {
      throwIpcError('PRECONDITION_FAILED', 'Account changed');
    }
    return { success: true, browserTabs, desktopWindows, unavailable };
  });
}
