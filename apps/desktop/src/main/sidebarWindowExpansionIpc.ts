import { app, BrowserWindow, ipcMain, screen } from 'electron';
import { assertTrustedAppRendererEvent, isTrustedAppRendererWindow } from './security/trustedAppRenderer';
import { throwIpcError } from './utils/ipcValidate';
import { sidebarWindowExpansion, type SidebarExpansionScope } from './sidebarWindowExpansion';

function isSidebarExpansionScope(value: unknown): value is SidebarExpansionScope {
  return value === 'default' || value === 'partner' || value === 'group';
}

export function registerSidebarWindowExpansionIpc(): void {
  const expansion = sidebarWindowExpansion;
  const watch = (win: BrowserWindow) => {
    let userResized = false;
    win.on('will-resize', (_event, next) => {
      if (next.width !== win.getBounds().width) userResized = true;
    });
    win.on('resized', () => {
      if (!userResized) return;
      userResized = false;
      if (win.isDestroyed() || win.isMaximized() || win.isFullScreen() || win.isSimpleFullScreen() ||
          !isTrustedAppRendererWindow(win)) return;
      expansion.recordUserResize(win);
      win.webContents.send('window-sidebar-user-resize');
    });
  };
  BrowserWindow.getAllWindows().forEach(watch);
  app.on('browser-window-created', (_event, win) => watch(win));
  ipcMain.handle('window-sidebar-settle', (event) => {
    assertTrustedAppRendererEvent(event);
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win && !win.isDestroyed()) expansion.settle(win);
  });
  ipcMain.handle('window-sidebar-expansion', (event, width: unknown, shrink: unknown, adopt: unknown, scope: unknown, scopeOnly: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof width !== 'number' || !Number.isFinite(width) || width < 0 || width > 16000) {
      throwIpcError('INVALID_PARAMS', 'Invalid sidebar expansion width');
    }
    if (shrink !== undefined && (typeof shrink !== 'number' || !Number.isFinite(shrink) || shrink < 0 || shrink > 16000)) {
      throwIpcError('INVALID_PARAMS', 'Invalid sidebar shrink width');
    }
    if (adopt !== undefined && typeof adopt !== 'boolean') {
      throwIpcError('INVALID_PARAMS', 'Invalid sidebar geometry mode');
    }
    if (scope !== undefined && !isSidebarExpansionScope(scope)) {
      throwIpcError('INVALID_PARAMS', 'Invalid sidebar expansion scope');
    }
    if (scopeOnly !== undefined && typeof scopeOnly !== 'boolean') {
      throwIpcError('INVALID_PARAMS', 'Invalid sidebar scope sync flag');
    }
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) return 0;
    if (scopeOnly === true) {
      expansion.setScope(win, scope ?? 'default');
      return 0;
    }
    const zoom = win.webContents.getZoomFactor();
    const scale = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
    const nativeShrink = typeof shrink === 'number' ? shrink * scale : undefined;
    const requested = adopt === true ? (nativeShrink ?? 0) : width * scale;
    const workArea = screen.getDisplayMatching(win.getBounds()).workArea;
    const delta = scope === undefined
      ? expansion.update(win, requested, workArea, screen)
      : expansion.update(win, requested, workArea, screen, scope);
    return delta / scale;
  });
}
