import { BrowserWindow, ipcMain } from 'electron';
import { requireString } from '../../utils/ipcValidate.js';
import { createLogger } from '../../logger.js';
import { listRecentWorkdirs, removeRecentWorkdir } from './recentWorkdirsCore.js';
import { emitProjectCatalogChanged } from '../../projectCatalogEvents.js';
export * from './recentWorkdirsCore.js';
const log = createLogger('recentWorkdirs');

export function registerRecentWorkdirsIpc(): void {
  ipcMain.handle('local-db:recent-workdirs:list', async () => listRecentWorkdirs());
  ipcMain.handle('local-db:recent-workdirs:remove', async (_evt, input: unknown) => {
    const body = (input ?? {}) as { path?: unknown };
    const raw = requireString(body.path, 'path');
    const { deleted, normalizedPath: normalized } = await removeRecentWorkdir(raw);
    log.info('[localDb] recent workdir removed by user', { path: normalized, deleted });
    if (deleted) {
      emitProjectCatalogChanged();
      for (const w of BrowserWindow.getAllWindows()) {
        if (!w.isDestroyed()) {
          w.webContents.send('local-db:recent-workdirs:changed', { path: normalized });
        }
      }
    }
    return { deleted };
  });
}
