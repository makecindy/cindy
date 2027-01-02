// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { sharedTaskHostPeer } from '@cindy/device-link';
import { useSharedTaskAccess } from '../device-link/useSharedTaskAccess';

const state = vi.hoisted(() => ({
  api: { get: vi.fn(async () => ({ status: 'active' })), retryHost: vi.fn(async () => true) },
  closeLink: vi.fn(), status: 'connecting', revoked: new Set<string>(),
}));
vi.mock('expo-router', async () => {
  const { useEffect } = await import('react');
  return { useFocusEffect: (effect: () => void) => useEffect(effect, [effect]) };
});
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ accountGeneration: 1 }) }));
vi.mock('@/auth/authOwnerGeneration', () => ({ getMobileAuthOwner: () => ({}), isMobileAuthOwnerCurrent: () => true }));
vi.mock('@/device-link/accessRevoked', () => ({ markDeviceAccessRevoked: vi.fn() }));
vi.mock('@/device-link/revokedDevicesStore', () => ({ revokedDevicesStore: state.revoked }));
vi.mock('@/device-link/deviceLinkStateStore', () => ({ useDeviceLinkSharedTaskState: () => ({ status: state.status, sharedTaskAvailable: true }) }));
vi.mock('@/device-link/useDeviceLinkActions', () => ({ useDeviceLinkActions: () => ({ closeLink: state.closeLink }) }));
vi.mock('@/device-link/useSharedTaskApi', () => ({ useSharedTaskApi: () => state.api }));
vi.mock('@/device-link/sharedTaskAccessWatch', () => ({ watchSharedTaskAccess: () => () => {} }));

let root: Root;
const peer = sharedTaskHostPeer('task', 'host');
function Probe({ deviceId, active }: { deviceId: string; active: boolean }) { useSharedTaskAccess(deviceId, 'session', active); return null; }
const render = (deviceId: string, active = true) => act(async () => root.render(createElement(Probe, { deviceId, active })));
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.clearAllMocks(); state.status = 'connecting'; state.revoked.clear();
  root = createRoot(document.createElement('div'));
});
afterEach(async () => { await act(async () => root.unmount()); });

it('retries an offline host when the task page opens or the phone returns to it, not when the connection changes', async () => {
  await render(peer);
  expect(state.api.retryHost).toHaveBeenCalledExactlyOnceWith('task');
  state.status = 'online'; await render(peer);
  state.status = 'connecting'; await render(peer);
  expect(state.api.retryHost).toHaveBeenCalledTimes(1);
  await render(peer, false);
  expect(state.api.retryHost).toHaveBeenCalledTimes(1);
  await render(peer);
  expect(state.api.retryHost).toHaveBeenCalledTimes(2);
});

it('does not retry for the user\'s own computers or a share that was taken away', async () => {
  await render('own-computer');
  state.revoked.add(peer);
  await render(peer);
  expect(state.api.retryHost).not.toHaveBeenCalled();
});
