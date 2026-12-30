// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import * as groupChatContract from '@cindy/maker-shared/botGroupChat';
import { reconcileForegroundStateFromNative, resetAppForegroundStateForTests } from '@/platform/appForegroundState';
import type { ChatMaskState } from '@cindy/maker-shared/botGroupChat';

const h = vi.hoisted(() => ({ appState: 'active', client: { mask: vi.fn(), maskMentions: vi.fn() }, online: true, focused: true,
  network: null as ((state: { isConnected: boolean }) => void) | null }));
vi.mock('expo-network', () => ({ addNetworkStateListener(listener: typeof h.network) {
  h.network = listener;
  return { remove() { h.network = null; } };
} }));
vi.mock('expo-modules-core', () => ({ requireOptionalNativeModule: (name: string) => name === 'CindyBackgroundWork'
  ? { getForegroundState: async () => ({ appState: 'active', windowSceneState: 'foregroundActive' }) } : null }));
vi.mock('react-native', () => ({ AppState: { get currentState() { return h.appState; }, addEventListener: () => ({ remove() {} }) } }));
vi.mock('expo-router', () => ({ useIsFocused: () => h.focused }));
vi.mock('expo-crypto', () => ({ randomUUID: () => crypto.randomUUID() }));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => ({ getPresenceAvailability: () => h.online }) }));
vi.mock('@/chat/useChatServer', () => {
  const api = { owner: 'owner', current: () => true, client: h.client,
    writeMaskMentionRead: (room: string, batch: { readIds: string[]; operationId: string }) =>
      h.client.maskMentions(room, undefined, batch.readIds, batch.operationId, false) };
  return { useChatClient: () => api };
});
import { resetMobileMentionReadStoreForTests, useGroupPersonalMask } from '@/session/useGroupPersonalMask';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined, result: ReturnType<typeof useGroupPersonalMask>, server: ChatMaskState;
const remote = async () => undefined;
function Probe({ enabled, change = 0 }: { enabled: boolean; change?: number }) { result = useGroupPersonalMask('room', '', enabled, remote, change); return null; }
async function render(enabled = true, change = 0) {
  root ??= createRoot(document.createElement('div'));
  await act(async () => { root!.render(createElement(Probe, { enabled, change })); });
}
beforeEach(() => {
  const enabled = vi.spyOn(groupChatContract, 'BOT_GROUP_PERSONAL_REPLIES_ENABLED', 'get').mockReturnValue(true);
  onTestFinished(() => enabled.mockRestore());
  vi.clearAllMocks(); h.online = true; h.focused = true;
  resetMobileMentionReadStoreForTests();
  server = { revision: 1, status: 'enabled', manualRunning: false, homeDeviceId: 'mac', self: { id: 'human', name: 'Alex', avatarUrl: null }, companions: [],
    settings: { companionId: 'bot', enabled: true, access: 'chat', trigger: 'always', start: '09:00', end: '18:00', timeZone: 'UTC', resumeMinutes: 15, collectTodos: true, digest: 'manual' } };
  h.client.mask.mockImplementation(async () => server);
  h.client.maskMentions.mockResolvedValue({ mentions: [{ messageId: 'question', sequence: '1', authorName: 'Jamie', text: '@Alex please confirm' }], hasMore: false });
});
afterEach(() => {
  act(() => root?.unmount()); root = undefined; resetMobileMentionReadStoreForTests();
  h.appState = 'active'; resetAppForegroundStateForTests();
});

it('loads personal mentions when iOS confirms foreground with the room open', async () => {
  h.appState = 'background';
  await render();
  expect(h.client.maskMentions).not.toHaveBeenCalled();
  await act(async () => {
    expect(await reconcileForegroundStateFromNative('device-link-init', { force: true })).toBe(true);
  });
  expect(h.client.maskMentions).toHaveBeenCalledTimes(1);
  expect(result.mentions.map(item => item.messageId)).toEqual(['question']);
});

it('reads the mask once on opening and again only when the group changes', async () => {
  await render();
  expect(h.client.mask).toHaveBeenCalledTimes(1);
  expect(h.client.maskMentions).toHaveBeenCalledTimes(1);
  await render(true, 0);
  expect(h.client.mask).toHaveBeenCalledTimes(1);
  await render(true, 1);
  expect(h.client.mask).toHaveBeenCalledTimes(2);
  expect(h.client.maskMentions).toHaveBeenCalledTimes(2);
});

it.each(['always', 'scheduled', 'manual'] as const)('preserves the %s participation policy and explicit disable', async trigger => {
  server.settings.trigger = trigger;
  h.client.mask.mockImplementation(async (_room, action) => {
    if (action?.type === 'participate') server = { ...server, status: 'paused' };
    if (action?.type === 'save') server = { ...server, settings: action.settings, status: action.settings.enabled ? 'enabled' : 'off' };
    return server;
  });
  await render();
  await act(async () => result.participate());
  expect(h.client.mask.mock.calls.filter(call => call[1]?.type === 'participate')).toHaveLength(trigger === 'always' ? 0 : 1);
  expect(result.state?.status).toBe(trigger === 'always' ? 'enabled' : 'paused');
  await act(async () => result.update({ enabled: false }));
  expect(result.state?.settings.enabled).toBe(false);
  expect(result.state?.status).toBe('off');
});

it.each(['queued', 'failed'] as const)('drops %s participation after switching to permanent and retains another retry', async mode => {
  server.settings.trigger = 'scheduled';
  let failRead = true;
  h.client.maskMentions.mockImplementation(async (_room, _before, readIds) => {
    if (readIds && failRead) throw new Error('SERVER_ERROR');
    return { mentions: [{ messageId: 'question', sequence: '1' }], hasMore: false };
  });
  h.client.mask.mockImplementation(async (_room, action) => {
    if (action?.type === 'participate') throw new Error('NETWORK_ERROR');
    if (action?.type === 'save') server = { ...server, revision: 2, settings: action.settings };
    return server;
  });
  await render();
  await act(async () => result.markRead(['question']));
  if (mode === 'failed') await act(async () => result.participate());
  await act(async () => {
    result.update({ trigger: 'always' });
    if (mode === 'queued') result.participate();
  });
  await act(async () => result.retry());
  expect(result.state?.settings.trigger).toBe('always');
  expect(h.client.mask.mock.calls.filter(call => call[1]?.type === 'participate')).toHaveLength(mode === 'queued' ? 0 : 1);
  expect(result.error).toBe(true);
  failRead = false;
  await act(async () => result.retry());
  expect(result.error).toBe(false);
  expect(h.client.maskMentions.mock.calls.filter(call => call[2])).toHaveLength(3);
});

it('reads without acknowledging, acknowledges the selected original, and reflects offline home presence', async () => {
  await render();
  expect(result.mentions).toHaveLength(1);
  expect(h.client.maskMentions.mock.calls.every(call => call[2] === undefined)).toBe(true);
  await act(async () => { await result.loadHistory('12'); });
  expect(h.client.maskMentions).toHaveBeenCalledWith('room', '12', undefined, undefined, true);
  await act(async () => { result.markRead(['question']); });
  expect(h.client.maskMentions.mock.calls.filter(call => call[2] !== undefined)).toEqual([
    ['room', undefined, ['question'], expect.any(String), false],
  ]);
  h.online = false; await render();
  expect(result.state?.status).toBe('offline');
});

it('discards late receipts and queued grants after access disappears, even when the same room returns', async () => {
  await render();
  let finish!: (state: ChatMaskState) => void;
  h.client.mask.mockImplementation((_room, action) => action ? new Promise(resolve => { finish = resolve; }) : Promise.resolve(server));
  await act(async () => { result.update({ access: 'tools' }); result.update({ enabled: false }); });
  await render(false);
  expect(result.state).toBeNull();
  await render(true);
  await act(async () => { finish({ ...server, revision: 2, settings: { ...server.settings, access: 'tools' } }); });
  expect(result.state?.settings.access).toBe('chat');
  expect(h.client.mask.mock.calls.filter(call => call[1])).toHaveLength(1);
  await act(async () => { result.retry(); });
  expect(h.client.mask.mock.calls.filter(call => call[1])).toHaveLength(1);
});

it.each(['participate', 'read'] as const)('retains a failed save after %s succeeds', async operation => {
  server.settings.trigger = 'scheduled';
  let fail = true;
  h.client.mask.mockImplementation(async (_room, action) => {
    if (action?.type === 'save') {
      if (fail) throw new Error('NETWORK_ERROR');
      server = { ...server, revision: 2, settings: action.settings };
    }
    return server;
  });
  await render();
  await act(async () => result.update({ enabled: false }));
  expect(result.error).toBe(true);
  await act(async () => operation === 'read' ? result.markRead(['question']) : result.participate());
  expect(result.error).toBe(true);
  fail = false;
  await act(async () => result.retry());
  expect(result.error).toBe(false);
  expect(result.state?.settings.enabled).toBe(false);
  const saves = h.client.mask.mock.calls.filter(call => call[1]?.type === 'save');
  expect(saves).toHaveLength(2);
  expect(saves[1]![2]).toBe(saves[0]![2]);
});

it('replaces a failed setting with a newer explicit intent without replaying the obsolete value', async () => {
  h.client.mask.mockImplementation(async (_room, action) => {
    if (action?.type === 'save' && !action.settings.enabled) throw new Error('NETWORK_ERROR');
    if (action?.type === 'save') server = { ...server, revision: 2, settings: action.settings };
    return server;
  });
  await render();
  await act(async () => result.update({ enabled: false }));
  expect(result.error).toBe(true);
  await act(async () => result.update({ enabled: true }));
  expect(result.error).toBe(false);
  await act(async () => result.retry());
  expect(result.state?.settings.enabled).toBe(true);
  expect(h.client.mask.mock.calls.filter(call => call[1]?.type === 'save')).toHaveLength(2);
});

it('loads and acknowledges mentions without fetching personal settings while paused', async () => {
  vi.spyOn(groupChatContract, 'BOT_GROUP_PERSONAL_REPLIES_ENABLED', 'get').mockReturnValue(false);
  await render();
  expect(result.state).toBeNull();
  expect(result.mentions.map(m => m.messageId)).toEqual(['question']);
  await act(async () => result.markRead(['question']));
  expect(h.client.maskMentions.mock.calls.some(call => call[2]?.includes('question'))).toBe(true);
  expect(h.client.mask).not.toHaveBeenCalled();
});

it.each(['reload', 'network', 'iOS confirms foreground'])('replays the same mention receipt on recovery (%s)', async recovery => {
  let offline = true;
  let unread = true;
  h.client.maskMentions.mockImplementation(async (_room, _before, readIds) => {
    if (readIds) {
      if (offline) throw new Error('NETWORK_ERROR');
      unread = false;
    }
    return {
      mentions: unread ? [{ messageId: 'offline-q', sequence: '1', authorName: 'Jamie', text: '@Alex offline' }] : [],
      hasMore: false,
    };
  });
  await render();
  expect(result.mentions.map(m => m.messageId)).toEqual(['offline-q']);

  await act(async () => result.markRead(['offline-q']));
  expect(result.mentions).toEqual([]);
  expect(result.error).toBe(false);

  if (recovery !== 'reload') {
    await vi.waitFor(() => expect(h.network).not.toBeNull());
    await act(async () => root?.unmount());
    root = undefined;
  }
  offline = false;
  await act(async () => {
    if (recovery === 'network') h.network?.({ isConnected: true });
    else if (recovery === 'reload') await result.reload();
    else {
      h.appState = 'background';
      expect(await reconcileForegroundStateFromNative('device-link-init', { force: true })).toBe(true);
    }
  });
  const writes = h.client.maskMentions.mock.calls.filter(call => call[2]);
  expect(writes).toHaveLength(2);
  expect(writes[1]![2]).toEqual(['offline-q']);
  expect(writes[1]![3]).toBe(writes[0]![3]);
  expect(result.mentions).toEqual([]);
  expect(result.error).toBe(false);
});

it('drops extra mention pages and a queued refresh after blur, then starts over on focus', async () => {
  let resolve!: (page: unknown) => void;
  h.client.maskMentions.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  await render();
  await render(true, 1);
  h.focused = false;
  await render(true, 1);
  await act(async () => resolve({ mentions: [{ messageId: 'stale', sequence: '7' }], hasMore: true }));
  expect(h.client.maskMentions).toHaveBeenCalledTimes(1);
  h.focused = true;
  await render(true, 1);
  expect(h.client.maskMentions).toHaveBeenCalledTimes(2);
  expect(h.client.maskMentions.mock.calls[1]![1]).toBeUndefined();
});
