import { powerMonitor } from 'electron';
import { RoutedDeviceLinkClient } from '@cindy/device-link';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getAuthState, receiveHostAuthState, setAuthRefreshOverride } from '../../authManager.js';
import * as clientEndpoints from '../../clientEndpointsService.js';
import { setHostClientMode } from '../../host-client-mode.js';
import { handleDeviceLinkSystemSuspend, initDeviceLinkService, installDeviceLinkUserActiveReconnect } from '../index.js';
import { isNetworkWakeDisabled } from '../networkWake.js';
import { DeviceLinkOwnershipArbiter } from '../ownership.js';

const signedOut = getAuthState();
const platform = process.platform;
const setPlatform = (value: NodeJS.Platform) => Object.defineProperty(process, 'platform', { value, configurable: true });

beforeEach(() => {
  vi.spyOn(clientEndpoints, 'getClientEndpoint').mockReturnValue('https://unused.invalid');
  vi.spyOn(DeviceLinkOwnershipArbiter.prototype, 'isOwner').mockReturnValue(true);
  setHostClientMode(true);
  setAuthRefreshOverride(async () => getAuthState());
  receiveHostAuthState({
    ...signedOut, mode: 'cloud', dataOwnerId: 'account-a', isAuthenticated: true,
    user: {
      id: 'account-a', name: 'account-a', avatar: null, email: null, defaultModel: 'test', defaultEffort: 'medium',
      membershipKind: 'personal', membershipRole: 'owner', orgId: null, orgName: null,
      orgSlug: null, orgLogoUrl: null, passportId: 'test',
    },
  });
  initDeviceLinkService();
});

afterEach(() => {
  setPlatform(platform);
  receiveHostAuthState(signedOut);
  setAuthRefreshOverride(null);
  setHostClientMode(false);
  vi.restoreAllMocks();
});

it.each([
  ['darwin', isNetworkWakeDisabled],
  ['win32', undefined],
  ['linux', undefined],
] as const)('reads the network wake setting only where it applies: %s', (name, expected) => {
  const suspend = vi.spyOn(RoutedDeviceLinkClient.prototype, 'suspendConnectionsForSystemSleep').mockImplementation(() => {});
  setPlatform(name);
  handleDeviceLinkSystemSuspend();
  expect(suspend).toHaveBeenCalledOnce();
  expect(suspend.mock.calls[0]![2]).toBe(expected);
});

it.each(['unlock-screen', 'user-did-become-active'] as const)('ends the sleep hold on %s until disposed', (event) => {
  const endHold = vi.spyOn(RoutedDeviceLinkClient.prototype, 'endSystemSleepHold').mockImplementation(() => {});
  const listeners = powerMonitor.listenerCount(event);
  const dispose = installDeviceLinkUserActiveReconnect();
  powerMonitor.emit(event);
  expect(endHold).toHaveBeenCalledExactlyOnceWith('user-active');
  dispose();
  powerMonitor.emit(event);
  expect(endHold).toHaveBeenCalledOnce();
  expect(powerMonitor.listenerCount(event)).toBe(listeners);
});
