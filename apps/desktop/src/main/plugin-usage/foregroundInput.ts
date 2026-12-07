import { powerMonitor, type BrowserWindow } from 'electron';
import { isTrustedAppRendererWindow } from '../security/trustedAppRenderer.js';

/** Electron 42 sends these native events to the window's own WebContents. */
export function installPluginUsageForegroundInput(
  win: BrowserWindow,
  observe: () => void,
  shouldSample: () => boolean,
): void {
  const interact = () => {
    try {
      if (shouldSample() && !win.isDestroyed() && win.isVisible() && win.isFocused() && !win.isMinimized() &&
          isTrustedAppRendererWindow(win) && powerMonitor.getSystemIdleState(1) !== 'locked') observe();
    } catch { /* Input and window behavior must be unaffected by reporting. */ }
  };
  win.webContents.on('before-input-event', (_event, input) => {
    if (input.type === 'keyDown' && !input.isAutoRepeat) interact();
  });
  win.webContents.on('before-mouse-event', (_event, input) => {
    if (input.type === 'mouseDown') interact();
  });
}
