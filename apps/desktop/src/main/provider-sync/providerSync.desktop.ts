import { app } from 'electron';
import { createDesktopAccountPreferences } from '../account-preferences/accountPreferences.desktop.js';
import { activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending } from '../appSessionState.js';
import { getDeviceId } from '../authManager.js';
import { getClientEndpoint } from '../clientEndpointsService.js';
import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import { ownerScopedPath } from '../ownerContext.js';
import { createProviderSync } from './providerSyncCore.js';
import { createProviderSyncFileStorage, providerSyncFileName } from './providerSyncStorage.js';

const log = desktopMakerLogger.child('provider-sync');

export function desktopProviderSyncEndpoint(): string | null {
  try {
    return getClientEndpoint('chatApiBaseUrl') || null;
  } catch {
    return null;
  }
}

export function desktopProviderSyncAccount(): string | null {
  if (isAppSessionBoundaryPending()) return null;
  const session = getActiveAppSession();
  if (session.mode !== 'cloud' || !session.dataOwnerId) return null;
  const endpoint = desktopProviderSyncEndpoint();
  return endpoint ? JSON.stringify([activeOwnerScopeKey(), endpoint]) : null;
}

export const desktopProviderSync = createProviderSync({
  preferences: createDesktopAccountPreferences('providers'),
  storage: createProviderSyncFileStorage({
    account: desktopProviderSyncAccount,
    filePath: () => ownerScopedPath('provider-sync', providerSyncFileName(desktopProviderSyncEndpoint())),
    log,
  }),
  account: desktopProviderSyncAccount,
  deviceId: () => getDeviceId() || null,
  appVersion: () => app.getVersion(),
  now: () => Date.now(),
  log,
});
