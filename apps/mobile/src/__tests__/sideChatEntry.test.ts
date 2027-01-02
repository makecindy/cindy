import { readFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import ts from 'typescript';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { revokedDevicesStore } from '@/device-link/revokedDevicesStore';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import { findStackedSessionRoute } from '@/session/collabSessionNavigation';
import { switchSideChatInPlace } from '@/session/sessionDrawerNavigation';
import { canSwitchSideChatInPlace, loadSideChatRows, pickLatestSideChat, resolveSideChatEntry } from '@/session/sideChatEntry';
import {
  captureSideChatsCacheScope,
  clearSideChatsCache,
  getCachedSideChats,
  putCachedSideChats,
  removeCachedSideChatRow,
  upsertCachedSideChatRow,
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

  it('re-checks the computer instead of trusting a cached empty list, so a side chat made elsewhere is not duplicated', async () => {
    cacheHostIds();
    const maker = host(chat('made-on-desktop', 2));
    await expect(resolve(maker)).resolves.toMatchObject({ kind: 'open', row: { id: 'made-on-desktop' } });
    expect(maker.listSideChats).toHaveBeenCalledTimes(1);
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

  it('only replaces the page for a different side-chat target', () => {
    expect(canSwitchSideChatInPlace({ ...switching, currentSessionId: switching.row.id })).toBe(false);
    expect(canSwitchSideChatInPlace({ ...switching, row: parent })).toBe(false);
  });
});

function loadOpenSideChat(deps: Record<string, unknown>) {
  const file = resolvePath(process.cwd(), 'app/sessions/[sessionId].tsx');
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let initializer: string | undefined;
  function visit(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'openSideChat') {
      initializer = node.initializer?.getText(source);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  if (!initializer) throw new Error('openSideChat was not found in the session screen');
  const code = ts.transpileModule(
    `const { ${Object.keys(deps).join(', ')} } = deps; return (${initializer});`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  return new Function('deps', code)(deps) as (row: RemoteSession) => void;
}

function openSideChatHarness(options: {
  insideSideChat?: boolean;
  attachments?: readonly unknown[];
  queueEditing?: unknown;
  messageEditing?: unknown;
  messageEditSubmitting?: boolean;
  hasAttachmentInput?: boolean;
  stackedTarget?: boolean;
  deferSwitch?: boolean;
} = {}) {
  const replaceParams = vi.fn();
  const openCollabSession = vi.fn();
  let deferredLeave: (() => void) | undefined;
  const deferSendNavigation = vi.fn((leave: () => void) => {
    if (!options.deferSwitch) return false;
    deferredLeave = leave;
    return true;
  });
  const navigation = {
    getState: () => ({
      index: 1,
      routes: [
        { key: 'current', name: 'sessions/[sessionId]', params: { sessionId: 'current', deviceId: 'computer' } },
        ...(options.stackedTarget ? [{ key: 'stacked', name: 'sessions/[sessionId]', params: { sessionId: 'next', deviceId: 'computer' } }] : []),
      ],
    }),
    replaceParams,
  };
  const refs = {
    messageScreenFocusedRef: { current: true },
    attachmentsRef: { current: [...(options.attachments ?? [])] },
    queueEditingRef: { current: options.queueEditing ?? null },
    messageEditingRef: { current: options.messageEditing ?? null },
    messageEditSubmittingRef: { current: options.messageEditSubmitting ?? false },
    discardSessionComposerAttachmentStateRef: { current: vi.fn() },
  };
  const open = loadOpenSideChat({
    useStableCallback: (callback: (row: RemoteSession) => void) => callback,
    messageScreenFocusedRef: refs.messageScreenFocusedRef,
    isMobileAuthOwnerCurrent: () => true,
    outboxOwner: 'owner',
    remoteSessionStore: { getSessions: () => [], upsertDeviceSession: vi.fn() },
    deviceId: 'computer',
    deviceName: 'Mac',
    Keyboard: { dismiss: vi.fn() },
    canSwitchSideChatInPlace,
    insideSideChat: options.insideSideChat ?? true,
    sessionId: 'current',
    hasAttachmentInput: () => options.hasAttachmentInput ?? false,
    attachmentsRef: refs.attachmentsRef,
    queueEditingRef: refs.queueEditingRef,
    messageEditingRef: refs.messageEditingRef,
    findStackedSessionRoute,
    navigation,
    openCollabSession,
    discardAllPendingUploadsForScopeChange: vi.fn(),
    discardSessionComposerAttachmentStateRef: refs.discardSessionComposerAttachmentStateRef,
    switchSideChatInPlace,
    params: { sessionId: 'current', deviceId: 'computer', deviceName: 'Mac', sessionEntry: 'taskList' },
    deferSendNavigation,
    messageEditSubmittingRef: refs.messageEditSubmittingRef,
  });
  return { open, replaceParams, openCollabSession, deferSendNavigation, deferredLeave: () => deferredLeave };
}

describe('opening a side chat from the session screen', () => {
  it('replaces the current page for an ordinary side-chat peer', () => {
    const h = openSideChatHarness();
    h.open(chat('next', 3));
    expect(h.openCollabSession).not.toHaveBeenCalled();
    expect(h.replaceParams).toHaveBeenCalledTimes(1);
    expect(h.replaceParams).toHaveBeenCalledWith({
      deviceId: 'computer', deviceName: 'Mac', sessionId: 'next', sessionEntry: 'taskList',
    });
  });

  it.each([
    ['editing a queued message', { queueEditing: { clientId: 'queued' } }],
    ['editing a sent message', { messageEditing: { clientId: 'sent' } }],
    ['submitting a sent message edit before its stash is restored', { messageEditSubmitting: true }],
    ['holding an unsent attachment', { attachments: [{ id: 'attachment' }] }],
    ['holding attachment input', { hasAttachmentInput: true }],
    ['targeting an already stacked side chat', { stackedTarget: true }],
  ] as const)('opens another page when %s', (_case, options) => {
    const h = openSideChatHarness(options);
    h.open(chat('next', 3));
    expect(h.openCollabSession).toHaveBeenCalledTimes(1);
    expect(h.openCollabSession).toHaveBeenCalledWith('next', undefined, undefined);
    expect(h.replaceParams).not.toHaveBeenCalled();
  });

  it('does not replace the page for the same session, a non-side-chat target, or from outside a side chat', () => {
    const h = openSideChatHarness();
    h.open(chat('current', 3));
    expect(h.openCollabSession).toHaveBeenLastCalledWith('current', undefined, undefined);
    h.open(parent);
    expect(h.openCollabSession).toHaveBeenLastCalledWith('main', undefined, undefined);
    expect(h.replaceParams).not.toHaveBeenCalled();
    const outside = openSideChatHarness({ insideSideChat: false });
    outside.open(chat('next', 3));
    expect(outside.openCollabSession).toHaveBeenCalledWith('next', undefined, undefined);
    expect(outside.replaceParams).not.toHaveBeenCalled();
  });

  it('waits for a pending send handoff before replacing the page', () => {
    const h = openSideChatHarness({ deferSwitch: true });
    h.open(chat('next', 3));
    expect(h.replaceParams).not.toHaveBeenCalled();
    expect(h.deferSendNavigation).toHaveBeenCalledTimes(1);
    h.deferredLeave()!();
    expect(h.replaceParams).toHaveBeenCalledTimes(1);
    expect(h.replaceParams).toHaveBeenCalledWith({
      deviceId: 'computer', deviceName: 'Mac', sessionId: 'next', sessionEntry: 'taskList',
    });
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

describe('loading side chat rows from the computer', () => {
  const holdingMaker = () => {
    const pending: Array<{ id: string; finish(): void }> = [];
    let running = 0;
    let peak = 0;
    const getSession = vi.fn((id: string) => new Promise<RemoteSession>(done => {
      running += 1;
      peak = Math.max(peak, running);
      pending.push({ id, finish: () => { running -= 1; done(chat(id, 1)); } });
    }));
    return { getSession, pending, peak: () => peak };
  };
  const flush = async () => {
    for (let i = 0; i < 4; i++) await Promise.resolve();
  };

  it('never has more than four rows being read from the computer at once', async () => {
    const ids = Array.from({ length: 10 }, (_, index) => `row-${index}`);
    cacheHostIds(...ids);
    const maker = holdingMaker();
    const loading = loadSideChatRows({ deviceId, parentId: parent.id, hostIds: ids, maker });
    await flush();
    expect(maker.getSession).toHaveBeenCalledTimes(4);
    while (maker.pending.length > 0) {
      maker.pending.shift()!.finish();
      await flush();
    }
    expect(await loading).toHaveLength(10);
    expect(maker.getSession).toHaveBeenCalledTimes(10);
    expect(maker.peak()).toBe(4);
  });

  it('shares one read between callers asking for the same row at the same time', async () => {
    cacheHostIds('one', 'two');
    const maker = holdingMaker();
    const first = loadSideChatRows({ deviceId, parentId: parent.id, hostIds: ['one', 'two'], maker });
    const second = loadSideChatRows({ deviceId, parentId: parent.id, hostIds: ['one', 'two'], maker });
    await flush();
    expect(maker.getSession).toHaveBeenCalledTimes(2);
    maker.pending.splice(0).forEach(item => item.finish());
    expect((await first).map(row => row.id)).toEqual(['one', 'two']);
    expect((await second).map(row => row.id)).toEqual(['one', 'two']);
    expect(maker.getSession).toHaveBeenCalledTimes(2);
  });

  it('does not share an in-flight read across different maker connections', async () => {
    cacheHostIds('one');
    let failFirst!: (error: Error) => void;
    const oldMaker = {
      getSession: vi.fn(() => new Promise<RemoteSession>((_done, reject) => { failFirst = reject; })),
    };
    const newMaker = {
      getSession: vi.fn(async (id: string) => chat(id, 2)),
    };
    const first = loadSideChatRows({ deviceId, parentId: parent.id, hostIds: ['one'], maker: oldMaker });
    const second = loadSideChatRows({ deviceId, parentId: parent.id, hostIds: ['one'], maker: newMaker });
    failFirst(new Error('disconnected'));
    expect(await first).toEqual([]);
    expect((await second).map(row => row.id)).toEqual(['one']);
    expect(newMaker.getSession).toHaveBeenCalledTimes(1);
  });

  it('does not overwrite newer confirmedHostIds when a stale listSideChats finishes late', async () => {
    cacheHostIds();
    let resolveList!: (rows: Array<{ id: string }>) => void;
    const maker = {
      listSideChats: vi.fn()
        .mockImplementationOnce(() => new Promise<Array<{ id: string }>>(done => { resolveList = done; }))
        .mockResolvedValueOnce([{ id: 'newer' }]),
      getSession: vi.fn(async (id: string) => chat(id, 5)),
    };
    const pending = resolveSideChatEntry({
      parent,
      deviceId,
      maker,
      remoteAvailable: true,
      readPending: async () => [],
    });
    cacheHostIds('newer');
    resolveList([]);
    const entry = await pending;
    expect(entry).toEqual({ kind: 'open', row: expect.objectContaining({ id: 'newer' }) });
    expect(getCachedSideChats(deviceId, parent.id)?.confirmedHostIds).toEqual(['newer']);
  });

  it('rechecks serially when a stale non-empty confirmation arrives while entry resolution receives a post-deletion empty list', async () => {
    cacheHostIds();
    let resolveList!: (rows: Array<{ id: string }>) => void;
    const maker = {
      listSideChats: vi.fn()
        .mockImplementationOnce(() => new Promise<Array<{ id: string }>>(done => { resolveList = done; }))
        .mockResolvedValueOnce([]),
      getSession: vi.fn(async (id: string) => chat(id, 6)),
    };
    const pending = resolveSideChatEntry({
      parent,
      deviceId,
      maker,
      remoteAvailable: true,
      readPending: async () => [],
    });
    cacheHostIds('deleted-chat');
    resolveList([]);
    const entry = await pending;
    expect(entry).toEqual({ kind: 'create' });
    expect(getCachedSideChats(deviceId, parent.id)?.confirmedHostIds).toEqual([]);
    expect(maker.listSideChats).toHaveBeenCalledTimes(2);
    expect(maker.getSession).not.toHaveBeenCalled();
  });

  it('shares one in-flight read across wrapper objects wrapping the same getSession transport', async () => {
    cacheHostIds('one');
    const maker = holdingMaker();
    const first = loadSideChatRows({ deviceId, parentId: parent.id, hostIds: ['one'], maker });
    const second = loadSideChatRows({
      deviceId,
      parentId: parent.id,
      hostIds: ['one'],
      maker: { getSession: maker.getSession },
    });
    await flush();
    expect(maker.getSession).toHaveBeenCalledTimes(1);
    maker.pending.splice(0).forEach(item => item.finish());
    expect((await first).map(row => row.id)).toEqual(['one']);
    expect((await second).map(row => row.id)).toEqual(['one']);
    expect(maker.getSession).toHaveBeenCalledTimes(1);
  });

  it('keeps a fresh non-empty host list even when unrelated cache writes advance revision during listSideChats', async () => {
    cacheHostIds();
    let resolveList!: (rows: Array<{ id: string }>) => void;
    const maker = {
      listSideChats: vi.fn(() => new Promise<Array<{ id: string }>>(done => { resolveList = done; })),
      getSession: vi.fn(async (id: string) => chat(id, 6)),
    };
    const pending = resolveSideChatEntry({
      parent,
      deviceId,
      maker,
      remoteAvailable: true,
      readPending: async () => [],
    });
    putCachedSideChats(captureSideChatsCacheScope(deviceId), deviceId, parent.id, { parent });
    upsertCachedSideChatRow(deviceId, parent.id, chat('local-draft', 1, { pendingLocalCreation: true }));
    resolveList([{ id: 'made-on-desktop' }]);
    const entry = await pending;
    expect(entry).toEqual({ kind: 'open', row: expect.objectContaining({ id: 'made-on-desktop' }) });
    expect(getCachedSideChats(deviceId, parent.id)?.confirmedHostIds).toEqual(['made-on-desktop']);
  });

  it('preserves a newer confirmed empty host list instead of resurrecting a stale non-empty listSideChats response', async () => {
    let resolveList!: (rows: Array<{ id: string }>) => void;
    const maker = {
      listSideChats: vi.fn()
        .mockImplementationOnce(() => new Promise<Array<{ id: string }>>(done => { resolveList = done; }))
        .mockResolvedValueOnce([]),
      getSession: vi.fn(async (id: string) => chat(id, 6)),
    };
    const pending = resolveSideChatEntry({
      parent,
      deviceId,
      maker,
      remoteAvailable: true,
      readPending: async () => [],
    });
    cacheHostIds();
    resolveList([{ id: 'deleted-chat' }]);
    const entry = await pending;
    expect(entry).toEqual({ kind: 'create' });
    expect(getCachedSideChats(deviceId, parent.id)?.confirmedHostIds).toEqual([]);
    expect(maker.listSideChats).toHaveBeenCalledTimes(2);
    expect(maker.getSession).not.toHaveBeenCalled();
  });

  it('preserves a reconfirmed empty host list when starting from a cached empty list', async () => {
    cacheHostIds();
    let resolveList!: (rows: Array<{ id: string }>) => void;
    const maker = {
      listSideChats: vi.fn()
        .mockImplementationOnce(() => new Promise<Array<{ id: string }>>(done => { resolveList = done; }))
        .mockResolvedValueOnce([]),
      getSession: vi.fn(async (id: string) => chat(id, 6)),
    };
    const pending = resolveSideChatEntry({
      parent,
      deviceId,
      maker,
      remoteAvailable: true,
      readPending: async () => [],
    });
    cacheHostIds();
    resolveList([{ id: 'deleted-chat' }]);
    const entry = await pending;
    expect(entry).toEqual({ kind: 'create' });
    expect(getCachedSideChats(deviceId, parent.id)?.confirmedHostIds).toEqual([]);
    expect(maker.listSideChats).toHaveBeenCalledTimes(2);
    expect(maker.getSession).not.toHaveBeenCalled();
  });

  it('skips queued row fetches and discards stale responses when scope is revoked or switched while waiting for a slot', async () => {
    const ids = ['s1', 's2', 's3', 's4', 's5'];
    cacheHostIds(...ids);
    const pendingResolvers: Array<(row: RemoteSession) => void> = [];
    const maker = {
      getSession: vi.fn((id: string) => new Promise<RemoteSession>(resolve => {
        pendingResolvers.push(resolve);
        void id;
      })),
    };
    const loadPromise = loadSideChatRows({ deviceId, parentId: parent.id, hostIds: ids, maker });
    await Promise.resolve();
    expect(maker.getSession).toHaveBeenCalledTimes(4);

    revokedDevicesStore.markRevoked(deviceId);
    for (let i = 0; i < 4; i++) {
      pendingResolvers[i]!(chat(ids[i]!, i + 1));
    }
    const rows = await loadPromise;
    expect(rows).toEqual([]);
    expect(maker.getSession).toHaveBeenCalledTimes(4);
    expect(maker.getSession).not.toHaveBeenCalledWith('s5');
  });
});
