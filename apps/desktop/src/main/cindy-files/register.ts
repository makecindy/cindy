import { ipcMain } from 'electron';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState';
import { claimPendingCindyInstall } from '../cindy-brain/openFileInstall';
import { createLogger } from '../logger';
import { getLocalThemesDir } from '../local-themes/loader';
import { installThemePackage } from '../local-themes/packages';
import { broadcastLocalThemes } from '../local-themes/register';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { openCindyFile, type CindyFileOpenPorts } from './cindyFilesCore';

const log = createLogger('cindy-files');

const ports: CindyFileOpenPorts = {
  claimPendingInstall: (senderId, id) => claimPendingCindyInstall(senderId, id),
  readOwnerScope: () => isAppSessionBoundaryPending() ? null : activeOwnerScopeKey(),
  installTheme: (inspected, assertCurrent) => installThemePackage(inspected, getLocalThemesDir(), assertCurrent),
  broadcastThemes: () => broadcastLocalThemes(),
  reportFailure: () => log.warn('Cindy file import did not complete.'),
};

export function registerCindyFileIpc(): void {
  ipcMain.handle('cindy-files:open', async (event, request: unknown) => {
    assertTrustedAppRendererEvent(event);
    return openCindyFile(request, event.sender.id, ports);
  });
}
