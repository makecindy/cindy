import { createDesktopAccountPreferences } from '../account-preferences/accountPreferences.desktop.js';
import { activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending } from '../appSessionState.js';
import { getDeviceId } from '../authManager.js';
import { getClientEndpoint } from '../clientEndpointsService.js';
import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import { ownerScopedPath } from '../ownerContext.js';
import { createProviderSync } from './providerSyncCore.js';
import { createProviderSyncFileStorage, providerSyncFileName } from './providerSyncStorage.js';

const log = desktopMakerLogger.child('provider-sync');

function chatEndpoint(): string | null {
  try {
    return getClientEndpoint('chatApiBaseUrl') || null;
  } catch {
    return null;
  }
}

function account(): string | null {
  if (isAppSessionBoundaryPending()) return null;
  const session = getActiveAppSession();
  if (session.mode !== 'cloud' || !session.dataOwnerId) return null;
  const endpoint = chatEndpoint();
  return endpoint ? JSON.stringify([activeOwnerScopeKey(), endpoint]) : null;
}

export const desktopProviderSync = createProviderSync({
  preferences: createDesktopAccountPreferences('providers'),
  storage: createProviderSyncFileStorage({
    account,
    filePath: () => ownerScopedPath('provider-sync', providerSyncFileName(chatEndpoint())),
    log,
  }),
  account,
  deviceId: () => getDeviceId() || null,
  now: () => Date.now(),
  log,
});
