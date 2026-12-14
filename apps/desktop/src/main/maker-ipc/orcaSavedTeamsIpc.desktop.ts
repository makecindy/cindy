import { ORCA_SAVED_TEAMS_CHANGED } from '@cindy/maker-shared/host-ipc-registry';
import type { OrcaSavedTeamsMutation, OrcaSavedTeamsOwner } from '@cindy/maker-shared/orca-saved-teams';
import type { BrowserWindow, IpcMain, IpcMainInvokeEvent } from 'electron';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../appSessionState.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { createOrcaSavedTeamsIpc } from './orcaSavedTeamsIpcCore.js';
import { createOrcaSavedTeamsJsonService } from './orcaSavedTeamsJsonCore.js';

let embeddedToolsService: ReturnType<typeof createOrcaSavedTeamsJsonService> | undefined;

export const getDesktopOrcaSavedTeamsService = () => embeddedToolsService?.();
export const supportsDesktopOrcaSavedTeamsTools = () => embeddedToolsService !== undefined;

export function registerOrcaSavedTeamsIpc(ipcMain: IpcMain, options: {
  profileDir: string;
  canImport: boolean;
  enableTools?: boolean;
  getMainWindow(): BrowserWindow | null;
  notify(channel: string, revision: number, owner: ReturnType<typeof getActiveDataOwnerPushStamp>): void;
}): void {
  const owner = () => {
    const stamp = getActiveDataOwnerPushStamp();
    return isAppSessionBoundaryPending() ? { ...stamp, dataOwnerId: null } : stamp;
  };
  const service = createOrcaSavedTeamsJsonService({
    profileDir: options.profileDir, owner, canImport: options.canImport,
    onChange: (revision, stamp) => options.notify(ORCA_SAVED_TEAMS_CHANGED, revision, stamp),
  });
  embeddedToolsService = options.enableTools ? service : undefined;
  const ipc = createOrcaSavedTeamsIpc({ owner, service, allowImport: options.canImport });
  const isMainWindow = (event: IpcMainInvokeEvent) => {
    const main = options.getMainWindow();
    return !!main && !main.isDestroyed() && event.sender === main.webContents;
  };
  ipcMain.handle('maker:orca-saved-teams:get', async (event, stamp) => {
    assertTrustedAppRendererEvent(event);
    const result = await ipc.get(stamp as OrcaSavedTeamsOwner);
    return result.ok ? { ...result, canImport: result.canImport && isMainWindow(event) } : result;
  });
  ipcMain.handle('maker:orca-saved-teams:apply', (event, stamp, raw) => {
    const operation = raw as OrcaSavedTeamsMutation;
    const assertTrusted = () => {
      assertTrustedAppRendererEvent(event);
      if (operation?.kind === 'import' && !isMainWindow(event)) {
        throwIpcError('PERMISSION_DENIED', 'Saved teams import requires the main window');
      }
    };
    assertTrusted();
    return ipc.apply(stamp as OrcaSavedTeamsOwner, operation, assertTrusted);
  });
}
