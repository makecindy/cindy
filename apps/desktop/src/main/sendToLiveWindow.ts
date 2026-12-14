import type { BrowserWindow, WebContents } from 'electron';

function getLiveWebContents(win: BrowserWindow): WebContents | null {
  if (win.isDestroyed()) return null;
  let contents: WebContents | null | undefined;
  try {
    contents = win.webContents;
    if (!contents || contents.isDestroyed() || contents.isCrashed()) return null;
  } catch {
    return null;
  }
  return contents;
}

export function sendToLiveWindow(win: BrowserWindow, channel: string, ...args: unknown[]): void {
  const contents = getLiveWebContents(win);
  if (!contents) return;
  let frame: WebContents['mainFrame'] | null | undefined;
  try {
    frame = contents.mainFrame;
    if (!frame || frame.isDestroyed() || frame.detached) return;
  } catch {
    return;
  }
  frame.send(channel, ...args);
}
