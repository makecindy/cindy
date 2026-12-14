import type { BrowserWindow, IpcMain } from 'electron';
import { admitBillingMainWindowFrame } from '../billing/admission.js';

export function registerWindowImTaskDefaults(
  ipc: IpcMain,
  getMainWindow: () => BrowserWindow | null,
  receive: (prefs: unknown, owner: unknown) => void,
) {
  const admit = admitBillingMainWindowFrame(getMainWindow);
  ipc.on('desktop:cc-prefs-changed', (event, prefs: unknown, owner: unknown) => {
    try { admit(event); } catch { return; }
    receive(prefs, owner);
  });
}
