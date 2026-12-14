import { createFileCallerCapture } from './localFileActionsCore.js';
import { ipcMain } from 'electron';
import { activeOwnerScopeKey, isAppSessionBoundaryPending, onAppSessionInvalidated } from '../appSessionState';
import { claimSelection } from '../cindy-brain/openFileInstall';
import { createLogger } from '../logger';
import { getLocalThemesDir } from '../local-themes/loader';
import { installThemePackage } from '../local-themes/packages';
import { broadcastLocalThemes } from '../local-themes/register';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { openCindyFile, type CindyFileOpenPorts } from './cindyFilesCore';

const log = createLogger('cindy-files');

const ports: CindyFileOpenPorts = {
  claimPendingInstall: (senderId, id) => claimSelection(senderId, id),
  readOwnerScope: () => isAppSessionBoundaryPending() ? null : activeOwnerScopeKey(),
  installTheme: (inspected, assertCurrent) => installThemePackage(inspected, getLocalThemesDir(), assertCurrent),
  broadcastThemes: check => broadcastLocalThemes(check),
  reportFailure: () => log.warn('Cindy file import did not complete.'),
};

export function registerCindyFileIpc(): void {
  const capture = createFileCallerCapture(ports.readOwnerScope, onAppSessionInvalidated);
  ipcMain.handle('cindy-files:open', async (event, request: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (!event.senderFrame || event.senderFrame !== event.sender.mainFrame) return { type: 'cancelled' };
    const scope = capture(event.sender);
    return openCindyFile(request, event.sender.id, ports, scope.assertDelivery, scope.assertCurrent);
  });
}
