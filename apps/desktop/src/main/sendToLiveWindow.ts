import type { BrowserWindow, WebContents } from 'electron';

function getLiveWebContents(win: BrowserWindow): WebContents | null {
  if (win.isDestroyed()) return null;
  let contents: WebContents | null | undefined;
  try {
    contents = win.webContents;
    if (!contents || contents.isDestroyed() || contents.isCrashed()) return null;
  } catch {
    // During BrowserWindow teardown (e.g. win.destroy() on Windows), win.webContents
    // can be null or throw "Object has been destroyed" while win.isDestroyed() is still false.
    return null;
  }
  return contents;
}

export function sendToLiveWindow(win: BrowserWindow, channel: string, ...args: unknown[]): void {
  const contents = getLiveWebContents(win);
  if (!contents) return;
  // A BrowserWindow can outlive its renderer and its current main frame during teardown.
  let frame: WebContents['mainFrame'] | null | undefined;
  try {
    frame = contents.mainFrame;
    if (!frame || frame.isDestroyed() || frame.detached) return;
  } catch {
    return;
  }
  frame.send(channel, ...args);
}
