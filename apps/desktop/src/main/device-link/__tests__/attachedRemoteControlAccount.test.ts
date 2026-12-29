import fs from 'node:fs';
import path from 'node:path';
import { app } from 'electron';
import { expect, it, vi } from 'vitest';
import { getAuthState, receiveHostAuthState, setAuthRefreshOverride, type AuthState } from '../../authManager.js';
import * as clientEndpoints from '../../clientEndpointsService.js';
import { setHostClientMode } from '../../host-client-mode.js';
import { initDeviceLinkService } from '../index.js';
import { readDeviceLinkSettings } from '../settings-store.desktop.js';
import { createDeviceLinkSettingsStore, getRemoteControlAccountForSession } from '../settings-store.js';

it('publishes account changes when Desktop leaves the link connection to Host', async () => {
  const profile = app.getPath('userData');
  const file = path.join(profile, 'device-link-settings.json');
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ remoteControlEnabled: true }));
  const signedOut = getAuthState();
  const account = (id: string): AuthState => ({
    ...signedOut, mode: 'cloud', dataOwnerId: id, isAuthenticated: true,
    user: {
      id, name: id, avatar: null, email: null, defaultModel: 'test', defaultEffort: 'medium',
      membershipKind: 'personal', membershipRole: 'owner', orgId: null, orgName: null,
      orgSlug: null, orgLogoUrl: null, passportId: 'test',
    },
  });
  const writer = createDeviceLinkSettingsStore({
    getUserDataDir: () => profile,
    getRemoteControlAccount: getRemoteControlAccountForSession,
    preserveUnreadable: false,
    withAvailabilityPolicyMutation: async (_id, work) => work(),
  });
  const endpoint = vi.spyOn(clientEndpoints, 'getClientEndpoint').mockReturnValue('https://unused.invalid');
  setHostClientMode(true);
  setAuthRefreshOverride(async () => getAuthState());
  try {
    receiveHostAuthState(account('account-a'));
    initDeviceLinkService();
    await vi.waitFor(() => expect(readDeviceLinkSettings().remoteControlEnabled).toBe(true));
    await writer.writeDeviceLinkSetting('remoteControlEnabled', false);
    const version = readDeviceLinkSettings().remoteControlRevocationVersion ?? 0;
    receiveHostAuthState(account('account-b'));
    await vi.waitFor(() => expect(readDeviceLinkSettings().remoteControlEnabled).toBe(true));
    receiveHostAuthState(account('account-a'));
    expect(readDeviceLinkSettings().remoteControlEnabled).toBe(false);
    await vi.waitFor(() => expect(readDeviceLinkSettings().remoteControlRevocationVersion).toBe(version + 1));
  } finally {
    receiveHostAuthState(signedOut);
    setAuthRefreshOverride(null);
    setHostClientMode(false);
    endpoint.mockRestore();
    fs.rmSync(file, { force: true });
  }
});
