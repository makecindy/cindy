// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { sharedTaskGuestPeer, sharedTaskHostPeer, type SharedTaskOwnedItem } from '@cindy/device-link';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(), error: vi.fn(), get: vi.fn(), list: vi.fn(), invoke: vi.fn(), account: vi.fn(), newWindow: vi.fn(),
  worker: vi.fn(), auth: { isAuthenticated: true, dataOwnerId: 'owner' },
}));
vi.mock('@/lib/messageService', async (original) => ({ ...await original<object>(), aroundClientId: async () => [] }));
vi.mock('@/lib/sessionService', async (original) => ({ ...await original<object>(), get: mocks.get, list: mocks.list }));
vi.mock('@/lib/makerTransport', async (original) => ({
  ...await original<object>(), orcaWorkflowsFor: () => ({ getByWorkerSession: mocks.worker }),
}));
vi.mock('@/lib/toast', () => ({ toast: { error: mocks.error, success: vi.fn() } }));
vi.mock('@/contexts/AuthContext', async (original) => ({ ...await original<object>(), useAuth: () => mocks.auth }));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({ useDeviceLinkDeviceList: () => null }));
vi.mock('react-router-dom', async (original) => ({ ...await original<object>(), useNavigate: () => mocks.navigate }));
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { SessionLinkChip } from '../components/chat/SessionLinkChip';
import { setDataOwnerGeneration, __testing as ownerTesting } from '../contexts/dataOwnerGeneration';
import { OwnedSharedTasksProvider } from '../features/device-link/OwnedSharedTasksProvider';
import { remoteProjectsStore } from '../features/device-link/remoteProjectsStore';
import { recordOwnedShareClosures } from '../features/device-link/sharedTaskVisibility';
import { __resetStickySessionOriginForTest } from '../features/device-link/stickySessionOrigin';
import { setCurrentAuthDeviceId } from '../lib/authDeviceIdStore';
import type { Session } from '../lib/ccAgent.types';
import { buildSessionDeepLink, buildSessionMessageDeepLink } from '../lib/deepLink';
import { sessionsStore } from '../lib/sessionsStore';

const SESSION = 'ee59672a-5591-48a7-a44d-aa97e3808c64';
const MESSAGE = 'client-message-12345678';
const FAILED = 'chat.markdownRenderer.openLinkFailed';
const PEER = sharedTaskHostPeer('share-1', 'self');
const share: SharedTaskOwnedItem = {
  sharedTaskId: 'share-1', sessionId: SESSION, ownerAccountId: 'owner', hostDeviceId: 'self', title: 'Shared', revision: 1, local: true,
};
const row = { id: SESSION, title: 'Local', status: 'active', source: 'desktop', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' };
const link = (deviceId: string) => buildSessionMessageDeepLink(SESSION, MESSAGE, { deviceId });
const jump = {
  state: {
    searchJump: {
      kind: 'conversation-search', sessionId: SESSION, messageId: MESSAGE, messageIdKind: 'clientId', messageClientId: MESSAGE,
    },
  },
};
let generation = 0;

async function settle(): Promise<void> {
  for (let round = 0; round < 3; round++) await act(async () => { await vi.dynamicImportSettled(); });
}

async function show(href: string) {
  render(<OwnedSharedTasksProvider><SessionLinkChip href={href} label="Link" /></OwnedSharedTasksProvider>);
  await settle();
  mocks.get.mockClear();
  return screen.getByRole('button');
}

async function click(href: string, init?: MouseEventInit): Promise<void> {
  fireEvent.click(await show(href), init);
  await settle();
}

const claim = () => remoteProjectsStore.setDeviceSessions('other', 'other', [{ id: SESSION, title: 'Other' } as Session]);

beforeEach(async () => {
  setCurrentAuthDeviceId('self');
  setDataOwnerGeneration('owner', ++generation);
  for (const mock of [mocks.navigate, mocks.error, mocks.newWindow]) mock.mockReset();
  mocks.get.mockReset().mockResolvedValue(row);
  mocks.list.mockReset().mockResolvedValue([row]);
  mocks.worker.mockReset().mockResolvedValue(null);
  mocks.invoke.mockReset().mockRejectedValue(new Error('offline'));
  mocks.account.mockReset().mockResolvedValue([share]);
  vi.stubGlobal('electronAPI', {
    sharedTask: { account: mocks.account }, deviceLink: { invoke: mocks.invoke }, maker: { openSessionInNewWindow: mocks.newWindow },
    getDeviceId: async () => 'self',
  });
  await act(async () => { await sessionsStore.ensureByFilter('all', { fresh: true }); });
});

afterEach(() => {
  cleanup();
  sessionsStore.reset();
  remoteProjectsStore.clear();
  __resetStickySessionOriginForTest();
  setCurrentAuthDeviceId(null);
  ownerTesting.reset();
  vi.unstubAllGlobals();
});

it('opens the message in the local task on the computer that hosts the share', async () => {
  await click(link(PEER));
  expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith(`/cc-agent/${SESSION}`, jump);
  expect(mocks.get).toHaveBeenCalledExactlyOnceWith(SESSION);
  expect(mocks.invoke).not.toHaveBeenCalled();
  expect(mocks.error).not.toHaveBeenCalled();
  expect(remoteProjectsStore.getSessionDeviceId(SESSION)).toBeUndefined();
});

it('reports a deleted local task like any other local link', async () => {
  mocks.get.mockResolvedValue({ ...row, status: 'deleted' });
  await click(link(PEER));
  expect(mocks.error).toHaveBeenCalledExactlyOnceWith('ccAgent.jumpSession.notFound');
  expect(mocks.navigate).not.toHaveBeenCalled();
});

it.each<[string, string, SharedTaskOwnedItem[]]>([
  ['no share is owned', link(PEER), []],
  ['the link names another share of the same task', link(sharedTaskHostPeer('share-2', 'self')), [share]],
  ['the link names a guest', link(sharedTaskGuestPeer('share-1', 'member', 'self')), [share]],
  ['the link names another host', link(sharedTaskHostPeer('share-1', 'other')), [share]],
  ['the share was hosted under another device identity', link(sharedTaskHostPeer('share-1', 'old')), [{ ...share, hostDeviceId: 'old' }]],
  ['another account owns the share', link(PEER), [{ ...share, ownerAccountId: 'another-owner' }]],
  ['the link has no message', buildSessionDeepLink(SESSION, { deviceId: PEER }), [share]],
])('keeps reporting the conflict when %s', async (_name, href, items) => {
  mocks.account.mockResolvedValue(items);
  await click(href);
  expect(mocks.error).toHaveBeenCalledExactlyOnceWith(FAILED);
  expect(mocks.navigate).not.toHaveBeenCalled();
  expect(mocks.get).not.toHaveBeenCalled();
});

it('keeps reporting the conflict while a remote computer owns the same task id', async () => {
  claim();
  await click(link(PEER));
  expect(mocks.error).toHaveBeenCalledExactlyOnceWith(FAILED);
  expect(mocks.navigate).not.toHaveBeenCalled();
  expect(mocks.get).not.toHaveBeenCalled();
});

const changes: [string, () => void, number][] = [
  ['the share is closed', () => recordOwnedShareClosures([share]), 1],
  ['the device identity changes', () => setCurrentAuthDeviceId('another-device'), 1],
  ['a remote computer claims the task', claim, 1],
  ['the account changes', () => setDataOwnerGeneration('another-owner', ++generation), 0],
];

it.each(changes)('does not open once %s during the task read', async (_name, change, errors) => {
  const button = await show(link(PEER));
  const pending = Promise.withResolvers<object>();
  mocks.get.mockReturnValue(pending.promise);
  fireEvent.click(button);
  await settle();
  expect(mocks.get).toHaveBeenCalledTimes(1);
  act(change);
  pending.resolve(row);
  await settle();
  expect(mocks.navigate).not.toHaveBeenCalled();
  expect(mocks.error).toHaveBeenCalledTimes(errors);
});

it.each(changes)('does not open once %s during the route lookup', async (_name, change, errors) => {
  const button = await show(link(PEER));
  const pending = Promise.withResolvers<object>();
  mocks.get.mockResolvedValue({ ...row, orcaRole: 'worker' });
  mocks.worker.mockReturnValue(pending.promise);
  fireEvent.click(button);
  await settle();
  expect(mocks.worker).toHaveBeenCalledTimes(1);
  act(change);
  pending.resolve({ leadSessionId: 'lead' });
  await settle();
  expect(mocks.navigate).not.toHaveBeenCalled();
  expect(mocks.error).toHaveBeenCalledTimes(errors);
});

it('leaves opening in a new window unchanged', async () => {
  await click(link(PEER), { shiftKey: true });
  expect(mocks.newWindow).toHaveBeenCalledExactlyOnceWith(SESSION, PEER, MESSAGE);
  expect(mocks.navigate).not.toHaveBeenCalled();
});

it('leaves an ordinary link to this computer unchanged', async () => {
  mocks.account.mockResolvedValue([]);
  await click(link('self'));
  expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith(`/cc-agent/${SESSION}`, jump);
});
