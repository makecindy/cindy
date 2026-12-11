import { ORCA_SAVED_TEAMS_CHANGED } from '@cindy/maker-shared/host-ipc-registry';
import type { OrcaSavedTeamsMutation, OrcaSavedTeamsOwner } from '@cindy/maker-shared/orca-saved-teams';
import type { IpcMain, IpcMainInvokeEvent } from 'electron';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../appSessionState.js';
import { createOrcaSavedTeamsIpc } from './orcaSavedTeamsIpcCore.js';
import { createOrcaSavedTeamsJsonService } from './orcaSavedTeamsJsonCore.js';

export function registerOrcaSavedTeamsIpc(ipcMain: IpcMain, options: {
  profileDir: string;
  canImport: boolean;
  assertTrustedMainWindow(event: IpcMainInvokeEvent): void;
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
  const ipc = createOrcaSavedTeamsIpc({ owner, service, allowImport: options.canImport });
  ipcMain.handle('maker:orca-saved-teams:get', (event, stamp) => {
    options.assertTrustedMainWindow(event);
    return ipc.get(stamp as OrcaSavedTeamsOwner);
  });
  ipcMain.handle('maker:orca-saved-teams:apply', (event, stamp, operation) => {
    const assertTrusted = () => options.assertTrustedMainWindow(event);
    assertTrusted();
    return ipc.apply(stamp as OrcaSavedTeamsOwner, operation as OrcaSavedTeamsMutation, assertTrusted);
  });
}
