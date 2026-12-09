import type { BrowserWindow, IpcMainInvokeEvent, WebContents } from 'electron';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { createBotReadStateStorage } from './botReadStateStorage.js';

export function createBotWindowAccess(deps: {
  mainWindow: () => BrowserWindow | null;
  isSecondary: (window: BrowserWindow) => boolean;
  isTrustedWindow: (window: BrowserWindow) => boolean;
  assertTrustedSender: (event: IpcMainInvokeEvent) => void;
  windowFromSender: (sender: WebContents) => BrowserWindow | null;
}) {
  const accepts = (window: BrowserWindow | null): window is BrowserWindow => Boolean(window
    && (window === deps.mainWindow() || deps.isSecondary(window)) && deps.isTrustedWindow(window));
  return {
    accepts,
    assertSender(event: IpcMainInvokeEvent): void {
      deps.assertTrustedSender(event);
      if (!accepts(deps.windowFromSender(event.sender))) throwIpcError('PERMISSION_DENIED', '此操作仅限 Cindy 完整应用窗口');
    },
  };
}

export function createBotReadStateIpc(
  assertTrustedSender: (event: IpcMainInvokeEvent) => void,
  storage: ReturnType<typeof createBotReadStateStorage>,
) {
  return (event: IpcMainInvokeEvent, input: unknown) => {
    assertTrustedSender(event);
    return storage.access(input);
  };
}
