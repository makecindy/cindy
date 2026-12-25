import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { revokedDevicesStore } from '@/device-link/revokedDevicesStore';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import { canSwitchSideChatInPlace, loadSideChatRows, pickLatestSideChat, resolveSideChatEntry } from '@/session/sideChatEntry';
import {
  captureSideChatsCacheScope,
  clearSideChatsCache,
  getCachedSideChats,
  putCachedSideChats,
  removeCachedSideChatRow,
} from '@/session/sideChatsCache';
import type { RemoteSession } from '@/session/types';

vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
  getItem: async () => null, setItem: async () => {}, removeItem: async () => {},
} }));

const deviceId = 'computer';
const parent: RemoteSession = {
  id: 'main', userId: 'user', title: 'Task', workingDir: '/project', workspaceKind: 'project',
  agentKind: 'cc', model: 'selected', effort: 'high', permissionMode: 'default', fastMode: false,
  status: 'active', userSendAt: null, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
};
const chat = (id: string, day: number, patch: Partial<RemoteSession> = {}): RemoteSession => ({
  ...parent, id, source: 'side-chat', parentSessionId: parent.id,
  createdAt: `2026-01-0${day}T00:00:00Z`, ...patch,
});
const host = (...rows: RemoteSession[]) => ({
  listSideChats: vi.fn(async () => rows.map(({ id }) => ({ id }))),
  getSession: vi.fn(async (id: string) => rows.find(row => row.id === id)!),
});
const cacheHostIds = (...ids: string[]) =>
  putCachedSideChats(captureSideChatsCacheScope(deviceId), deviceId, parent.id, { confirmedHostIds: ids, count: ids.length });
const resolve = (maker: ReturnType<typeof host>, patch: Partial<Parameters<typeof resolveSideChatEntry>[0]> = {}) =>
  resolveSideChatEntry({ parent, deviceId, maker, remoteAvailable: true, readPending: async () => [], ...patch });

beforeEach(() => {
  revokedDevicesStore.clearAll();
  setMobileAuthOwner(parent.userId);
  clearSideChatsCache();
  remoteSessionStore.clear();
});

describe('entering side chats from the main task', () => {
  it('creates one directly when the task has none', async () => {
    await expect(resolve(host())).resolves.toEqual({ kind: 'create' });
  });

  it('continues the most recently used side chat instead of asking', async () => {
    const maker = host(chat('old', 1, { lastActivityAt: '2026-01-09T00:00:00Z' }), chat('new', 3));
    await expect(resolve(maker)).resolves.toMatchObject({ kind: 'open', row: { id: 'old' } });
  });

  it('opens without another round trip once the rows are ready', async () => {
    const maker = host(chat('one', 1), chat('two', 2));
    cacheHostIds('one', 'two');
    await loadSideChatRows({ deviceId, parentId: parent.id, hostIds: ['one', 'two'], maker });
    maker.getSession.mockClear();
    await expect(resolve(maker)).resolves.toMatchObject({ kind: 'open', row: { id: 'two' } });
    expect(maker.getSession).not.toHaveBeenCalled();
    expect(maker.listSideChats).not.toHaveBeenCalled();
  });

  it('returns to an unfinished local draft when it is the latest', async () => {
    const draft = chat('draft', 5, { pendingLocalCreation: true });
    await expect(resolve(host(chat('one', 1)), { readPending: async () => [draft] }))
      .resolves.toEqual({ kind: 'open', row: draft });
  });

  it('continues a known side chat offline and lists only when nothing can be opened', async () => {
    const maker = host();
    await expect(resolve(maker, { remoteAvailable: false })).resolves.toEqual({ kind: 'list' });
    remoteSessionStore.upsertDeviceSession(deviceId, 'Mac', chat('known', 2));
    await expect(resolve(maker, { remoteAvailable: false })).resolves.toMatchObject({ kind: 'open', row: { id: 'known' } });
    expect(maker.listSideChats).not.toHaveBeenCalled();
  });

  it('never creates a duplicate when existing side chats could not be read', async () => {
    const maker = host(chat('one', 1));
    maker.getSession.mockRejectedValue(new Error('OFFLINE'));
    await expect(resolve(maker)).resolves.toEqual({ kind: 'list' });
  });

  it('does not reopen a side chat the computer no longer has', async () => {
    remoteSessionStore.upsertDeviceSession(deviceId, 'Mac', chat('gone', 4));
    cacheHostIds();
    await expect(resolve(host())).resolves.toEqual({ kind: 'create' });
  });

  it('lists instead of creating when the side chat list fails for an ordinary reason', async () => {
    const maker = host(chat('one', 1));
    maker.listSideChats.mockRejectedValue(new Error('TIMEOUT'));
    await expect(resolve(maker)).resolves.toEqual({ kind: 'list' });
  });

  it('treats a rejected list channel reported only through the error code as an older computer', async () => {
    const maker = host();
    maker.listSideChats.mockRejectedValue(Object.assign(new Error('Request rejected'), { code: 'CHANNEL_NOT_ALLOWED' }));
    await expect(resolve(maker)).resolves.toEqual({ kind: 'create' });
  });

  it('lists when only some side chats could be read, so the latest one is not skipped', async () => {
    const maker = host(chat('old', 1), chat('new', 3));
    maker.getSession.mockImplementation(async (id: string) => {
      if (id === 'new') throw new Error('OFFLINE');
      return chat(id, 1);
    });
    await expect(resolve(maker)).resolves.toEqual({ kind: 'list' });
  });

  it('lists under an archived task even when it has side chats', async () => {
    const maker = host(chat('one', 1));
    await expect(resolve(maker, { parent: { ...parent, status: 'archived' } })).resolves.toEqual({ kind: 'list' });
    expect(maker.getSession).not.toHaveBeenCalled();
  });

  it('still creates on a computer without list support, but not under an archived task', async () => {
    const maker = host();
    maker.listSideChats.mockRejectedValue(new Error('No handler'));
    await expect(resolve(maker)).resolves.toEqual({ kind: 'create' });
    await expect(resolve(maker, { parent: { ...parent, status: 'archived' } })).resolves.toEqual({ kind: 'list' });
  });
});

it('prefers active side chats over newer archived ones', () => {
  expect(pickLatestSideChat([chat('archived', 9, { status: 'archived' }), chat('active', 1)])?.id).toBe('active');
  expect(pickLatestSideChat([chat('archived', 9, { status: 'archived' })])?.id).toBe('archived');
  expect(pickLatestSideChat([])).toBeNull();
});

describe('switching between side chats in place', () => {
  const switching = {
    insideSideChat: true,
    row: chat('next', 3),
    currentSessionId: 'current',
    hasAttachmentInput: false,
    hasAttachments: false,
    hasQueueEdit: false,
    hasMessageEdit: false,
    hasStackedTarget: false,
  };

  it('replaces the current page when only a saved text draft is present', () => {
    expect(canSwitchSideChatInPlace(switching)).toBe(true);
  });

  it('keeps the current page while editing a queued message so its edit and lock stay on that page', () => {
    expect(canSwitchSideChatInPlace({ ...switching, hasQueueEdit: true })).toBe(false);
  });

  it('keeps the current page while editing a sent message so the edit is not discarded', () => {
    expect(canSwitchSideChatInPlace({ ...switching, hasMessageEdit: true })).toBe(false);
  });

  it('still keeps the existing guards for attachments and already stacked pages', () => {
    expect(canSwitchSideChatInPlace({ ...switching, hasAttachments: true })).toBe(false);
    expect(canSwitchSideChatInPlace({ ...switching, hasAttachmentInput: true })).toBe(false);
    expect(canSwitchSideChatInPlace({ ...switching, hasStackedTarget: true })).toBe(false);
    expect(canSwitchSideChatInPlace({ ...switching, insideSideChat: false })).toBe(false);
  });
});

it('does not bring back a side chat closed while its row was loading', async () => {
  cacheHostIds('one');
  let finish!: (row: RemoteSession) => void;
  const getSession = vi.fn(() => new Promise<RemoteSession>(done => { finish = done; }));
  const loading = loadSideChatRows({ deviceId, parentId: parent.id, hostIds: ['one'], maker: { getSession } });
  removeCachedSideChatRow(deviceId, parent.id, 'one');
  finish(chat('one', 1));
  const rows = await loading;
  expect(getCachedSideChats(deviceId, parent.id)?.rows).toEqual([]);
  expect(rows).toEqual([]);
});
