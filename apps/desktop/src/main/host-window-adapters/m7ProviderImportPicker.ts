import path from 'node:path';
import { lstatSync, realpathSync } from 'node:fs';
import type { BrowserWindow } from 'electron';
import { throwIpcError } from '../utils/ipcValidate.js';

export interface ProviderFileSelection {
  document: string;
  file: string;
  dev: string;
  ino: string;
  ctime: string;
  size: string;
}

export async function pickProviderImportFile(
  document: string, window: BrowserWindow, assertDocument: () => void,
  dialog: { showOpenDialog(original: BrowserWindow, options: Electron.OpenDialogOptions): Promise<Electron.OpenDialogReturnValue> },
): Promise<ProviderFileSelection | null> {
  const current = () => {
    assertDocument();
    if (!document || window.isDestroyed() || window.webContents.isDestroyed())
      throwIpcError('PERMISSION_DENIED', 'Original import window unavailable');
  };
  current();
  const frame = window.webContents.mainFrame;
  const result = await dialog.showOpenDialog(window, { properties: ['openFile'], filters: [{ name: 'JSON', extensions: ['json'] }] });
  current();
  if (frame.detached || window.webContents.mainFrame !== frame)
    throwIpcError('PERMISSION_DENIED', 'Original import document changed');
  if (result.canceled || !result.filePaths.length) return null;
  const selected = result.filePaths[0];
  if (result.filePaths.length !== 1 || !path.isAbsolute(selected))
    throwIpcError('INVALID_PARAMS', 'Expected one provider file');
  const original = lstatSync(selected, { bigint: true });
  const file = realpathSync.native(selected);
  const stat = lstatSync(file, { bigint: true });
  if (!original.isFile() || !stat.isFile() || !stat.ino || original.dev !== stat.dev || original.ino !== stat.ino)
    throwIpcError('INVALID_PARAMS', 'Expected original regular provider file');
  return { document, file, dev: String(stat.dev), ino: String(stat.ino), ctime: String(stat.ctimeNs), size: String(stat.size) };
}
