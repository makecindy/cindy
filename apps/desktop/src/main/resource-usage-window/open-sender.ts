import type { BrowserWindow, WebContents } from 'electron';

export function isResourceUsageOpenSender(params: {
  sender: WebContents;
  mainWindow: BrowserWindow | null;
  senderWindow: BrowserWindow | null;
  isSecondaryAppWindow: (win: BrowserWindow | null | undefined) => boolean;
}): boolean {
  const { sender, mainWindow, senderWindow, isSecondaryAppWindow } = params;
  if (mainWindow && !mainWindow.isDestroyed() && sender === mainWindow.webContents) return true;
  return isSecondaryAppWindow(senderWindow);
}
