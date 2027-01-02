import { BrowserWindow, ipcMain } from 'electron';
import {
  COMPOSER_CLIPBOARD_LIST,
  COMPOSER_CLIPBOARD_REGISTER,
  COMPOSER_CLIPBOARD_REGISTERED,
  ComposerClipboardStore,
  parseComposerClipboardEntry,
} from '../shared/composerClipboard.js';
import {
  assertTrustedAppRendererEvent,
  guardTrustedAppRendererIpcOnEvent,
  isTrustedAppRendererWindow,
} from './security/trustedAppRenderer.js';

export function registerComposerClipboardIpc(): void {
  const store = new ComposerClipboardStore();
  ipcMain.on(COMPOSER_CLIPBOARD_REGISTER, (event, value: unknown) => {
    if (!guardTrustedAppRendererIpcOnEvent(event, COMPOSER_CLIPBOARD_REGISTER)) return;
    const parsed = parseComposerClipboardEntry(value);
    if (!parsed) return;
    const entry = { ...parsed, createdAt: Date.now() };
    if (!store.add(entry)) return;
    for (const win of BrowserWindow.getAllWindows()) {
      if (isTrustedAppRendererWindow(win) && win.webContents !== event.sender) {
        win.webContents.send(COMPOSER_CLIPBOARD_REGISTERED, entry);
      }
    }
  });
  ipcMain.handle(COMPOSER_CLIPBOARD_LIST, (event) => {
    assertTrustedAppRendererEvent(event);
    return store.list();
  });
}
