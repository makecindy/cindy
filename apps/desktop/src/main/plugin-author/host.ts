import { app } from 'electron';

import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { getActiveAuthRealm, getAuthState } from '../authManager.js';
import { getClientEndpoint } from '../clientEndpointsService.js';
import { serverApiFetch } from '../serverApiClient.desktop.js';
import { PluginAuthorApi } from './api.js';

export function pluginAuthorOrganizationScope(): { id: string; lease: string } | null {
  if (isAppSessionBoundaryPending()) return null;
  const state = getAuthState();
  const user = state.isAuthenticated ? state.user : null;
  if (!user || user.membershipKind !== 'org' || !user.orgId) return null;
  return { id: user.orgId, lease: JSON.stringify([activeOwnerScopeKey(), getActiveAuthRealm(), user.id, user.orgId]) };
}

export function pluginAuthorOwnerKey(): string | null {
  return pluginAuthorOrganizationScope()?.lease ?? null;
}

export function createPluginAuthorApi(): PluginAuthorApi {
  return new PluginAuthorApi({
    fetch: serverApiFetch,
    pluginBaseUrl: () => getClientEndpoint('pluginApiBaseUrl'),
    authBaseUrl: () => getClientEndpoint('authApiBaseUrl'),
    clientVersion: () => app.getVersion(),
    ownerKey: pluginAuthorOwnerKey,
  });
}
