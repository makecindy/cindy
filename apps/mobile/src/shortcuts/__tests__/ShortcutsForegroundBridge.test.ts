// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setMobileAuthOwner, __testing as authOwner } from '@/auth/authOwnerGeneration';
import { ShortcutsForegroundBridge } from '../ShortcutsBridge';
import { peekShortcutAutoVoice, receiveShortcutDeepLink, resetShortcutIntentStateForTests } from '../shortcutIntent';

const h = vi.hoisted(() => ({
  router: { navigate: vi.fn(), push: vi.fn(), replace: vi.fn(), setParams: vi.fn() },
  link: { readDeviceList: vi.fn(), openLink: vi.fn(), invoke: vi.fn() },
  where: ['devices'],
  startCall: vi.fn(),
  cancelRestore: vi.fn(),
}));
vi.mock('react-native', () => ({ Platform: { OS: 'android' } }));
vi.mock('expo-linking', () => ({ addEventListener: () => ({ remove() {} }) }));
vi.mock('expo-router', () => ({ useRouter: () => h.router, useSegments: () => h.where }));
vi.mock('@/auth/AuthContext', () => ({
  useAuth: () => ({ initialized: true, isAuthenticated: true, accountGeneration: 1, user: { id: 'me' } }),
}));
vi.mock('@/chat/useChatServer', () => ({
  useChatClient: () => ({ enabled: true, client: {
    actors: async () => [{ id: 'actor', kind: 'bot', externalId: 'helper', homeDeviceId: 'mac', name: 'Helper' }],
  } }),
}));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => h.link }));
vi.mock('@/device-link/mobileMakerTransport', () => ({}));
vi.mock('@/device-link/selfHostedRelay', () => ({}));
vi.mock('@/notifications/backgroundWork', () => ({}));
vi.mock('@/notifications/taskBadgeSync', () => ({}));
vi.mock('@/session/mobileAttachmentUpload', () => ({}));
vi.mock('@/session/newSessionCreation', () => ({}));
vi.mock('@/session/mobileSessionResume', () => ({ cancelColdStartRestore: h.cancelRestore }));
vi.mock('@/session/remoteSessionStore', () => ({ remoteSessionStore: {} }));
vi.mock('@/voice-call/mobileVoiceCallStore', () => ({ mobileVoiceCallStore: { startCall: h.startCall } }));
vi.mock('@/widgets/usageWidgetSync', () => ({ readUsageWidgetStore: () => null }));
vi.mock('expo-modules-core', () => ({ requireOptionalNativeModule: () => null }));
vi.mock('@/config/env', () => ({}));

let root: Root;
const devices = { devices: [{ deviceId: 'mac', name: 'Office', online: true, platform: 'darwin', remoteControlEnabled: true }] };
const profile = { status: 'active', canonicalSessionId: 'current' };
const usage = 'cindy://shortcut/open?destination=usage&nonce=usage';
const voice = 'cindy://shortcut/voice-call?companionId=actor&nonce=call';
const request = 'cindy://shortcut/voice-new-task?deviceId=mac&nonce=task';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((finish) => { resolve = finish; });
  return { promise, resolve };
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.resetAllMocks();
  h.where = ['devices'];
  resetShortcutIntentStateForTests();
  setMobileAuthOwner('me');
  h.link.readDeviceList.mockResolvedValue(devices);
  h.link.openLink.mockResolvedValue(undefined);
  h.link.invoke.mockResolvedValue(profile);
  root = createRoot(document.createElement('div'));
  act(() => root.render(createElement(ShortcutsForegroundBridge)));
});

afterEach(() => {
  act(() => root.unmount());
  authOwner.reset();
  resetShortcutIntentStateForTests();
  vi.unstubAllGlobals();
});

it('opens usage without waiting for an earlier voice task and never arms that stale recording', async () => {
  const read = deferred<typeof devices>();
  h.link.readDeviceList.mockReturnValueOnce(read.promise);
  receiveShortcutDeepLink(request);
  expect(h.link.readDeviceList).toHaveBeenCalledOnce();
  await act(async () => { receiveShortcutDeepLink(usage); });
  const openedWhilePending = h.router.navigate.mock.calls.length;
  await act(async () => read.resolve(devices));
  expect(openedWhilePending).toBe(1);
  expect(h.router.navigate).toHaveBeenCalledWith(expect.objectContaining({ pathname: '/usage' }));
  expect(h.router.push).not.toHaveBeenCalled();
  expect(peekShortcutAutoVoice()).toBeNull();
});

it('does not open a conversation or start a superseded call on a late profile reply', async () => {
  const read = deferred<typeof profile>();
  h.link.invoke.mockReturnValueOnce(read.promise);
  await act(async () => { receiveShortcutDeepLink(voice); });
  expect(h.link.invoke).toHaveBeenCalledOnce();
  receiveShortcutDeepLink(usage);
  await act(async () => read.resolve(profile));
  expect(h.startCall).not.toHaveBeenCalled();
  expect(h.router.push).not.toHaveBeenCalled();
  expect(h.router.navigate).toHaveBeenCalledOnce();
});

it('does not start a profile read after a shortcut was superseded while connecting', async () => {
  const link = deferred<void>();
  h.link.openLink.mockReturnValueOnce(link.promise);
  await act(async () => { receiveShortcutDeepLink(voice); });
  expect(h.link.openLink).toHaveBeenCalledOnce();
  receiveShortcutDeepLink(usage);
  await act(async () => link.resolve());
  expect(h.link.invoke).not.toHaveBeenCalled();
  expect(h.startCall).not.toHaveBeenCalled();
});

it('keeps a single current call through duplicate delivery of the same shortcut', async () => {
  await act(async () => {
    receiveShortcutDeepLink(voice);
    receiveShortcutDeepLink(voice);
  });
  expect(h.cancelRestore).toHaveBeenCalledOnce();
  expect(h.router.push).toHaveBeenCalledOnce();
  expect(h.startCall).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: 'current', deviceId: 'mac' }));
});

it('opens only the latest task when both shortcuts share a device read', async () => {
  const read = deferred<typeof devices>();
  h.link.readDeviceList.mockReturnValue(read.promise);
  receiveShortcutDeepLink('cindy://shortcut/new-task?deviceId=mac&nonce=first');
  await act(async () => { receiveShortcutDeepLink(request); });
  await act(async () => read.resolve(devices));
  const ticket = peekShortcutAutoVoice();
  expect(ticket).toMatchObject({ id: 'url:voice-new-task:task', deviceId: 'mac' });
  expect(h.router.push).toHaveBeenCalledExactlyOnceWith({
    pathname: '/sessions/new',
    params: expect.objectContaining({ deviceId: 'mac', shortcutVoiceId: ticket?.id }),
  });
});

it('keeps the next shortcut usable when the new task route cannot accept voice params', async () => {
  h.where = ['sessions', 'new'];
  await act(async () => root.render(createElement(ShortcutsForegroundBridge)));
  h.router.setParams.mockImplementationOnce(() => { throw new Error('Navigator not mounted'); });
  await act(async () => { receiveShortcutDeepLink('cindy://shortcut/voice-new-task?nonce=next'); });
  expect(h.router.setParams).toHaveBeenCalledOnce();
  expect(peekShortcutAutoVoice()).toBeNull();
  await act(async () => { receiveShortcutDeepLink(usage); });
  expect(h.router.navigate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ pathname: '/usage' }));
});

it.each(['account change', 'unmount'])('drops a pending action after %s', async (reason) => {
  const read = deferred<typeof devices>();
  h.link.readDeviceList.mockReturnValueOnce(read.promise);
  receiveShortcutDeepLink(request);
  if (reason === 'unmount') act(() => root.render(null));
  else setMobileAuthOwner('other');
  await act(async () => read.resolve(devices));
  expect(h.router.push).not.toHaveBeenCalled();
  expect(peekShortcutAutoVoice()).toBeNull();
});
