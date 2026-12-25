import { ipcMain, app } from 'electron';
import { getSqliteVecState } from '../../sqliteVecLoader';

export function registerDevSqliteVecIpc(): void {
  if (app.isPackaged) return;

  ipcMain.handle('dev:sqlite-vec:status', () => {
    const state = getSqliteVecState();
    return {
      available: state?.loaded ?? false,
      version: state?.version,
      expectedPath: state?.expectedPath,
      lastError: state?.error,
    };
  });
}
