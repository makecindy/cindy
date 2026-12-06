import type { BrowserWindow } from 'electron';

export function sendToLiveWindow(win: BrowserWindow, channel: string, ...args: unknown[]): void {
  if (win.isDestroyed()) return;
  const contents = win.webContents;
  if (contents.isDestroyed() || contents.isCrashed()) return;
  // A BrowserWindow can outlive its renderer and its current main frame during teardown.
  const frame = contents.mainFrame;
  if (frame && !frame.isDestroyed() && !frame.detached) frame.send(channel, ...args);
}
