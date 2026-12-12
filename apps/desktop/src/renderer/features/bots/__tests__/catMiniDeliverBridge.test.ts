import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { REMOTE_RESOURCE_GET_CHANNEL } from '@cindy/device-link';
import { deliverFromDesktopCat } from '../catMiniDeliverBridge';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  send: vi.fn(async () => true),
  get: vi.fn(),
  merge: vi.fn(),
  route: undefined as string | undefined,
  local: false,
  fresh: true,
  mark: vi.fn((device: string) => {
    h.route = device;
  }),
}));
vi.mock('@/lib/makerChatStore', () => ({ makerChatStore: { sendMessage: h.send } }));
vi.mock('@/features/device-link/stickySessionOrigin', () => ({
  getStickySessionDeviceId: () => h.route,
}));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  isRemoteDeviceMarkedDisconnected: () => false,
  remoteProjectsStore: {
    hasLocalCompanionSessionOrigin: () => h.local,
    captureSessionRead: () =>
      Object.assign(() => h.fresh, { mergeActivity: (value: unknown) => value }),
    markCompanionSessionOrigin: h.mark,
    mergeDeviceSessions: h.merge,
  },
}));
vi.mock('../companionCloudStore', () => ({
  getCompanionCloudSnapshot: () => ({ enabled: false }),
}));
vi.mock('../useRemoteBots', () => ({
  readRemoteBots: () => [
    { id: 'cat', deviceId: 'home', deviceName: 'Home', sessionId: 'chat', online: true },
  ],
}));
const request = { owner: 7, sessionId: 'chat', deviceId: 'home', text: 'hello' };
const resource = {
  ref: { collectionId: 'teammates', kind: 'bot', id: 'cat' },
  display: { title: 'Cat' },
  links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'chat' } }],
};
const session = { id: 'chat', source: 'bot', status: 'active', workingDir: '/work' };
beforeEach(() => {
  setDataOwnerGeneration('a', 7);
  h.route = undefined;
  h.local = false;
  h.fresh = true;
  h.invoke
    .mockReset()
    .mockImplementation((_device, channel) =>
      channel === REMOTE_RESOURCE_GET_CHANNEL ? resource : session,
    );
  h.get.mockResolvedValue(session);
  vi.stubGlobal('window', {
    electronAPI: { deviceLink: { invoke: h.invoke }, localDb: { sessions: { get: h.get } } },
  });
});
afterEach(() => {
  setDataOwnerGeneration(null, 0);
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it('verifies an unopened companion and registers the remote origin before dispatch', async () => {
  await expect(deliverFromDesktopCat(request, [])).resolves.toEqual({ ok: true });
  expect(h.invoke).toHaveBeenNthCalledWith(1, 'home', REMOTE_RESOURCE_GET_CHANNEL, [
    expect.objectContaining({ ref: resource.ref }),
  ]);
  expect(h.invoke).toHaveBeenNthCalledWith(2, 'home', 'local-db:sessions:get', ['chat']);
  expect(h.mark).toHaveBeenCalledWith('home', 'chat');
  expect(h.merge).toHaveBeenCalledWith('home', 'Home', [session]);
  expect(h.mark.mock.invocationCallOrder[0]).toBeLessThan(h.send.mock.invocationCallOrder[0]);
  expect(h.get).not.toHaveBeenCalled();
});

it.each([
  { ...resource, ref: { ...resource.ref, id: 'wrong' } },
  {
    ...resource,
    links: [{ rel: 'conversation', target: { kind: 'session', sessionId: 'other' } }],
  },
])('refuses an identity mismatch before reading the conversation', async (value) => {
  h.invoke.mockResolvedValueOnce(value);
  expect((await deliverFromDesktopCat(request, [])).ok).toBe(false);
  expect(h.invoke).toHaveBeenCalledTimes(1);
  expect(h.mark).not.toHaveBeenCalled();
  expect(h.send).not.toHaveBeenCalled();
});

it.each(['local', 'moved', 'account', 'stale', 'archived', 'non-bot'])(
  'rejects %s during lookup without pinning',
  async (change) => {
    h.invoke.mockResolvedValueOnce(resource).mockImplementationOnce(() => {
      if (change === 'local') h.local = true;
      if (change === 'moved') h.route = 'away';
      if (change === 'account') setDataOwnerGeneration('b', 8);
      if (change === 'stale') h.fresh = false;
      if (change === 'archived') return { ...session, status: 'archived' };
      if (change === 'non-bot') return { ...session, source: 'routine' };
      return session;
    });
    expect((await deliverFromDesktopCat(request, [])).ok).toBe(false);
    expect(h.mark).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
  },
);

it('routes an explicitly local Host companion through the composer and rejects a remote collision', async () => {
  const local = { ...request, local: true, deviceId: null };
  await expect(deliverFromDesktopCat(local, [])).resolves.toEqual({ ok: true });
  expect(h.get).toHaveBeenCalledWith('chat');
  expect(h.invoke).not.toHaveBeenCalled();
  h.route = 'away';
  expect((await deliverFromDesktopCat(local, [])).ok).toBe(false);
  expect(h.send).toHaveBeenCalledTimes(1);
});
