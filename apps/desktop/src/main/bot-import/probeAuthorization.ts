import { getMakerIfReady, reviewAutoPermissionAction } from '../maker-host/index.js';
import { desktopSessionStorage } from '../maker-host/session-storage.js';
import { createImportProbeAuthorization, type ConfirmImportProbe } from './probeAuthorizationCore.js';

export type { ImportProbeAction } from './probeAuthorizationCore.js';

let confirmProbe: ConfirmImportProbe | undefined;

export function setImportProbeConfirmation(confirm: ConfirmImportProbe): void { confirmProbe = confirm; }

export const withAuthorizedImportProbe = createImportProbeAuthorization({
  maker: getMakerIfReady,
  readStatus: sessionId => desktopSessionStorage.getStatus(sessionId),
  review: (...args) => reviewAutoPermissionAction(...args),
  confirm: () => confirmProbe,
});
