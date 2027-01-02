import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { AsyncLocalStorage } from 'node:async_hooks';
import fs, { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BotGroupChatService, BotGroupChatServiceDeps } from '../botGroupChatService.js';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const userData = mkdtempSync(join(tmpdir(), 'h1a-desktop-'));
afterAll(() => rmSync(userData, { recursive: true, force: true, maxRetries: 3 }));
const sockets: Array<EventEmitter & { send: ReturnType<typeof vi.fn> }> = [];
type Handler = (event: Electron.IpcMainInvokeEvent, ...args: unknown[]) => Promise<unknown>;
const handlers = new Map<string, Handler>();
const session = new EventEmitter();
let realm = 'cn';
let owner = 'alice:1';
let win: Electron.BrowserWindow;
vi.mock('electron', () => ({
  app: Object.assign(new EventEmitter(), { getPath: () => userData, isPackaged: true, getVersion: () => '1.0.0' }),
  ipcMain: Object.assign(new EventEmitter(), { handle: (key: string, handler: Handler) => handlers.set(key, handler) }),
  BrowserWindow: { getAllWindows: () => [win] }, net: { fetch: vi.fn() },
}));
vi.mock('../../authManager.js', () => ({ isPassiveSharedUserDataInstance: vi.fn(() => false), getActiveAuthRealm: () => realm, getAccessToken: () => 'fixture', getAuthState: () => ({}) }));

vi.mock('../../device-link/agentNetSharing.js', () => ({}));
vi.mock('../../cindy-brain/index.js', () => ({
  executeGhostSetupInlineAction: vi.fn(), bindGhostSetupConnectionAction: vi.fn(), remotePluginSettings: {},
  ghostInstallMutationTargetFor: vi.fn(), isGhostAvailableForActiveSession: vi.fn(), setPluginPageActivityCleaner: vi.fn(),
  setGhostLibraryExtraDirSync: vi.fn(),
}));
vi.mock('../../device-link/providerShareApi.js', () => ({ setProviderShareForceLegacyPredicate: () => undefined }));
vi.mock('../../device-link/agentNetRuntime.js', () => ({}));
vi.mock('../../device-link/deviceLinkApi.desktop.js', () => ({}));
vi.mock('../../device-link/index.js', () => ({
  isDeviceLinkPeerOnline: vi.fn(), isPeerLocallyOffline: vi.fn(), isPeerRestarting: vi.fn(), getSelfDeviceId: vi.fn(),
  onPeerRestartRecovered: vi.fn(), onRemotePushChannel: vi.fn(), getPeerAccessRevision: vi.fn(), remoteInvoke: vi.fn(),
  remoteBackgroundInvoke: vi.fn(), getDeviceLinkStatus: vi.fn(), getHostSourceDevice: vi.fn(), getRemoteLinkCloseEpoch: vi.fn(),
  setRemoteInputPeerReadyListener: vi.fn(),
}));
vi.mock('../../agent-island/service.js', () => ({}));
vi.mock('../../companion-cloud/avatarCacheHost.js', () => ({}));
vi.mock('../../deepLink.js', () => ({ getDeepLinkMainWindow: () => win }));
vi.mock('../../input-handoff/askpass/githubRecoveryHost.js', () => ({ resolveGithubAuthRecovery: vi.fn() }));
vi.mock('../../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent: vi.fn(), guardTrustedAppRendererIpcOnEvent: () => true }));
vi.mock('../../clientEndpointsService.js', async original => ({
  ...await original<typeof import('../../clientEndpointsService.js')>(),
  getClientEndpoint: () => 'https://chat.example.test',
}));
vi.mock('../chatServerTransport.js', () => ({ performChatHttpRequest: vi.fn(), isTransientGetTransportReset: () => false }));
vi.mock('ws', async () => {
  const { EventEmitter } = await import('node:events');
  return { default: class extends EventEmitter {
    static OPEN = 1;
    readyState = 1;
    send = vi.fn();
    close = vi.fn();
    constructor() { super(); sockets.push(this); }
  } };
});

const { archiveDesktopGroupLanes, registerMakerDocuments, registerTaskWriteRecovery, registerCollaborationSettingsWrites } = await import('../register.js');
const { app, ipcMain, net } = await import('electron');
const { MAKER_SEND, MAKER_INVOKE } = await import('../channels.js');
const state = await import('../../appSessionState.js');
const db = await import('../../localDb/client/current.js');
const broadcastTap = await import('../../device-link/broadcast-tap.js');
const { withCrossProcessLock } = await import('../../device-link/crossProcessLock.js');
const { readCollaborationSettingsState } = await import('../../maker-host/collaboration-settings-store.js');
const { configureUserDataDir } = await import('../../userDataPath.js');
const { isPassiveSharedUserDataInstance } = await import('../../authManager.js');
const { PluginWriteAccessGate } = await import('../pluginWriteAccessGate.js');
const { withChatServer } = await import('../chatServer.js');
const { performChatHttpRequest } = await import('../chatServerTransport.js');
const { createCompanionAvatarCache } = await import('../../companion-cloud/avatarCache.js');
const { createCompanionHomeRegistry } = await import('../../companion-cloud/homes.js');
const { createCompanionCloudState } = await import('../../companion-cloud/state.js');
const roomId = '10000000-0000-4000-8000-000000000001';
const self = '30000000-0000-4000-8000-000000000001';
const request = vi.mocked(performChatHttpRequest);
let root: string;
let service: BotGroupChatService | undefined;
let receipt: { operation: string; pluginId: string; revision: number; payload: string };

function documentFixture() {
  const frame = { parent: null };
  const sender = Object.assign(new EventEmitter(), { mainFrame: frame, send: vi.fn(), isDestroyed: () => false, isLoadingMainFrame: () => false, isCrashed: () => false });
  win = { webContents: sender, isDestroyed: () => false } as unknown as Electron.BrowserWindow;
  const event = { sender, senderFrame: frame } as unknown as Electron.IpcMainInvokeEvent;
  const write = vi.fn(), notify = vi.fn();
  const documents = registerMakerDocuments(write, notify);
  const navigate = () => {
    sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    sender.emit('did-navigate');
  };
  return { event, documents, write, notify, navigate };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'h1a-'));
  owner = 'alice:1';
  realm = 'cn';
  receipt = { operation: 'create', pluginId: 'plugin', revision: 1, payload: '{}' };
  vi.spyOn(state, 'onAppSessionCommitted').mockImplementation(listener => {
    session.on('commit', listener);
    return () => { session.off('commit', listener); };
  });
  vi.spyOn(state, 'activeOwnerScopeKey').mockImplementation(() => owner);
  vi.spyOn(state, 'ownerScopedUserDataPath').mockImplementation((...parts) => join(root, ...parts));
  const client = { drizzle: { select: () => ({ from: () => ({ where: () =>
    Object.assign(Promise.resolve([]), { limit: async () => [receipt] }) }) }) } } as unknown as ReturnType<typeof db.getDbClient>;
  vi.spyOn(db, 'getCurrentDbClientSnapshot').mockReturnValue({ client, userId: 'alice', clientEpoch: 1 });
  vi.spyOn(db, 'getDbClient').mockReturnValue(client);
});
afterEach(() => {
  service?.dispose();
  service = undefined;
  sockets.length = 0;
  session.removeAllListeners();
  app.removeAllListeners('browser-window-created');
  ipcMain.removeAllListeners(MAKER_SEND.SYNC_PROVIDER_MODEL_MEMORY);
  vi.restoreAllMocks();
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
});

describe.each(Array.from({ length: process.env.H1A_STRESS === '1' ? 20 : 1 }, (_, i) => i + 1))('maker wiring round %i', () => {
  it('publishes the persisted archive for a completed group task without an open runtime', async () => {
    const tx = vi.fn().mockResolvedValue({ archivedSessionIds: ['completed-task'] });
    const where = vi.fn().mockResolvedValue([{ id: 'completed-task' }]);
    vi.mocked(db.getDbClient).mockReturnValue({
      tx, drizzle: { select: () => ({ from: () => ({ where }) }) },
    } as unknown as ReturnType<typeof db.getDbClient>);
    const ownerStamp = { dataOwnerId: 'alice', ownerGeneration: 1 };
    vi.spyOn(state, 'getActiveDataOwnerPushStamp').mockReturnValue(ownerStamp);
    const broadcast = vi.spyOn(broadcastTap, 'tapWindowBroadcast').mockReturnValue(true);
    const closeSession = vi.fn(async () => undefined);

    await archiveDesktopGroupLanes(roomId, () => true, closeSession);

    expect(tx).toHaveBeenCalledExactlyOnceWith('botGroups.archiveLanes', {
      routeKey: `group:${roomId}`,
      routeKeyPrefix: `group:${roomId}:`,
      botIds: null,
      now: expect.any(Number),
    });
    expect(broadcast).toHaveBeenCalledExactlyOnceWith('local-db:sessions:patched', {
      sessionId: 'completed-task', patch: { status: 'archived' },
    }, ownerStamp);
    expect(closeSession).toHaveBeenCalledExactlyOnceWith('completed-task');
  });

  it('publishes one memory update and rejects replay on the same frame after navigation', () => {
    const { event, documents, write, notify, navigate } = documentFixture();
    const sync = (e: unknown) => ipcMain.emit(MAKER_SEND.SYNC_PROVIDER_MODEL_MEMORY, e, {});
    sync(event);
    expect(write).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledTimes(1);
    write.mockClear();
    notify.mockClear();
    navigate();
    sync(event);
    realm = 'global';
    sync({ ...event });
    realm = 'cn';
    owner = 'alice:3';
    sync({ ...event });
    expect(write).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    navigate();
    sync({ ...event });
    expect(write).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledTimes(1);
    const pending = documents.capture({ ...event });
    event.sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    sync({ ...event });
    event.sender.emit('did-stop-loading');
    expect(pending.assertCurrent).toThrow();
    sync({ ...event });
    expect(write).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it('renews the same document on login and account commit without accepting old memory events', () => {
    owner = 'signed-out:none:0';
    const { event, documents, write, notify } = documentFixture();
    const sync = (e: unknown, model: string) => ipcMain.emit(MAKER_SEND.SYNC_PROVIDER_MODEL_MEMORY, e,
      { 'pi:fixture': { effortByModel: { [model]: 'high' }, fastByModel: {} } });
    sync(event, 'guest');
    const alice = { ...event };
    owner = 'cloud:alice:1';
    session.emit('commit');
    write.mockClear();
    notify.mockClear();
    sync(event, 'guest');
    expect(write).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    sync(alice, 'alice');
    expect(write).toHaveBeenCalledExactlyOnceWith({ 'pi:fixture': { effortByModel: { alice: 'high' }, fastByModel: {} } });
    expect(notify).toHaveBeenCalledTimes(1);
    const pending = documents.capture(alice);
    owner = 'cloud:bob:2';
    realm = 'global';
    session.emit('commit');
    expect(pending.assertCurrent).toThrow();
    write.mockClear();
    notify.mockClear();
    sync(alice, 'alice');
    expect(write).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    sync({ ...event }, 'bob');
    expect(write).toHaveBeenCalledExactlyOnceWith({ 'pi:fixture': { effortByModel: { bob: 'high' }, fastByModel: {} } });
    expect(notify).toHaveBeenCalledTimes(1);
    event.sender.emit('destroyed');
    expect(session.listenerCount('commit')).toBe(0);
  });

  it.each(['install', 'document', 'owner', 'receipt', 'window', 'db', 'stable'])('rechecks %s at task approval', async change => {
    const { event, navigate, documents } = documentFixture();
    let identity = 'installed';
    const gate = new PluginWriteAccessGate();
    const key = JSON.stringify(['plugin', 'task']);
    await gate.request(key, identity, 'auto', false, async () => ({ granted: false }));
    const grant = vi.fn();
    const get = vi.fn(async () => ({ revision: 1 } as never));
    const confirm = vi.fn(async () => {
      const response = join(root, 'h1a-confirm');
      writeFileSync(response, 'confirmed');
      if (change === 'document') navigate();
      if (change === 'owner') owner = 'alice:3';
      if (change === 'install') identity = 'reinstalled';
      if (change === 'receipt') receipt.revision++;
      if (change === 'window') win = Object.create(win) as Electron.BrowserWindow;
      if (change === 'db') vi.mocked(db.getCurrentDbClientSnapshot).mockReturnValue(null);
      return readFileSync(response, 'utf8') === 'confirmed';
    });
    registerTaskWriteRecovery(documents, gate, () => identity, () => ({ get }), async (id, input, explicit, check) => {
      expect(input).toMatchObject({ kind: 'requestWriteAccess', taskId: 'task', mode: 'auto' });
      expect(id).toBe('plugin');
      expect(explicit).toBe(true);
      return gate.request(key, identity, 'auto', explicit, async () => {
        if (!await confirm()) return { granted: false };
        await check.verifyReceipt!(1);
        check();
        grant();
        return { granted: true };
      });
    });
    await expect(handlers.get('maker:get-plugin-write-access-recovery')!(event, 'task')).resolves.toEqual({ granted: false, available: true });
    expect(confirm).not.toHaveBeenCalled();
    const retry = handlers.get('maker:retry-plugin-write-access')!({ ...event }, 'task');
    if (change === 'stable') await expect(retry).resolves.toMatchObject({ granted: true });
    else await expect(retry).rejects.toThrow();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(grant).toHaveBeenCalledTimes(change === 'stable' ? 1 : 0);
  });

  it.each(['unobserved', 'navigation', 'replacement', 'receipt', 'revision', 'install', 'retry'])(
    'binds the plugin retry to the original task observation: %s', async change => {
      const { event, navigate, documents } = documentFixture();
      const gate = new PluginWriteAccessGate();
      const key = JSON.stringify(['plugin', 'task']);
      let revision = 1, identity = 'installed';
      const decline = () => gate.request(key, identity, 'auto', false, async () => ({ granted: false }));
      await decline();
      const get = vi.fn(async () => ({ revision } as never));
      const confirm = vi.fn(async () => ({ granted: true }));
      registerTaskWriteRecovery(documents, gate, () => identity, () => ({ get }), async (_, request, explicit, check) => {
        expect(request).toMatchObject({ kind: 'requestWriteAccess', mode: 'auto' });
        check();
        return gate.request(key, identity, 'auto', explicit, confirm);
      });
      const observe = () => handlers.get('maker:get-plugin-write-access-recovery')!({ ...event }, 'task');
      const retry = () => handlers.get('maker:retry-plugin-write-access')!({ ...event }, 'task');
      if (change !== 'unobserved') await expect(observe()).resolves.toMatchObject({ available: true });
      if (change === 'navigation') navigate();
      if (change === 'receipt') receipt.payload = '{"different":true}';
      if (change === 'revision') revision++;
      if (change === 'install') identity = 'installed-again';
      if (change === 'replacement' || change === 'install') {
        await gate.request(key, 'other', 'auto', false, async () => ({ granted: false }));
        await decline();
      }
      if (change !== 'retry') {
        await expect(retry()).rejects.toThrow();
        expect(confirm).not.toHaveBeenCalled();
        await expect(observe()).resolves.toMatchObject({ available: true });
      }
      await expect(retry()).resolves.toMatchObject({ granted: true });
      await expect(retry()).resolves.toEqual({ granted: false, available: false });
      expect(confirm).toHaveBeenCalledOnce();
    },
  );

  it('stops the avatar cache write after document navigation', async () => {
    const { documents, event, navigate } = documentFixture();
    const put = vi.fn(async () => 'saved');
    const avatar = createCompanionAvatarCache({
      scope: (_, access) => ({ key: access!.key, assertCurrent: access!.assertCurrent, get: async () => null, put }),
      localBlob: vi.fn(), fetchFromDevice: vi.fn(), sniff: () => 'image/png',
      fetchPublic: async () => { navigate(); return { buffer: Buffer.from('image') }; },
    });
    await expect(avatar.resolve({ avatar: 'https://example.test/image', fetch: true }, documents.capture(event))).rejects.toThrow();
    expect(put).not.toHaveBeenCalled();
  });

  it.each(['left', 'removed', 'banned', 'document', 'owner', 'stable'])('checks %s before management PATCH', async change => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    const schedule = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, delay?: number) =>
      schedule(AsyncLocalStorage.bind(fn), delay)) as typeof setTimeout);
    const { event, documents, navigate } = documentFixture();
    const writes = vi.fn(), onChanged = vi.fn();
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    request.mockImplementation(async ({ url, method }) => {
      const route = url.pathname;
      if (method === 'PATCH') writes(route);
      if (route.endsWith('/snapshot')) { entered.resolve(); await release.promise; }
      const body = route.endsWith('/me') ? { actor: { id: self } } : route.endsWith('/snapshot') ? {
        room: { id: roomId, name: 'Room', kind: 'group', archived: false, revision: 1 },
        members: [{ id: self, kind: 'human', ownerActorId: self, role: 'owner', state: 'joined' }], messages: [], cursor: '1',
      } : [];
      return { status: 200, headers: new Headers(), body: Buffer.from(JSON.stringify(body)) };
    });
    const local = { dispose: vi.fn(), listGroups: async () => ({ ok: true, groups: [] }) } as unknown as BotGroupChatService;
    service = withChatServer(local, { onChanged, abortLane: vi.fn() } as unknown as BotGroupChatServiceDeps);
    await vi.advanceTimersByTimeAsync(2000);
    const socket = sockets[0]!;
    expect(socket).toBeDefined();
    const chat = service.chatServer!;
    const pending = documents.room(event, roomId, () => chat.manage!({ groupId: roomId,
      action: { type: 'update', name: 'new', topic: '', description: '', expectedRevision: 1 } }));
    await entered.promise;
    if (change === 'document') navigate();
    else if (change === 'owner') owner = 'bob:2';
    else if (change !== 'stable') {
      socket.emit('message', JSON.stringify({ type: 'changes', scope: 'actor:' + self, cursor: '2',
        changes: [{ type: 'membership.changed', entityId: roomId, data: { actorId: self, state: change } }] }));
      await vi.advanceTimersByTimeAsync(0);
      expect(socket.send).toHaveBeenCalledWith(expect.stringContaining('"ack"'));
      expect(onChanged).toHaveBeenCalledExactlyOnceWith({ groupId: roomId, change: 'messages' }, undefined);
    }
    release.resolve();
    if (change === 'stable') {
      await expect(pending).resolves.toMatchObject({ ok: true });
      expect(writes).toHaveBeenCalledExactlyOnceWith('/v1/conversations/' + roomId);
      navigate();
      await vi.advanceTimersByTimeAsync(150);
      expect(onChanged).toHaveBeenCalledWith({ groupId: roomId, change: 'messages' }, undefined);
      onChanged.mockClear();
      await expect(documents.room({ ...event }, roomId, async () => {
        navigate();
        socket.emit('message', JSON.stringify({ type: 'changes', scope: 'actor:' + self, cursor: '3',
          changes: [{ type: 'conversation.updated', entityId: roomId }] }));
      })).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(150);
      expect(onChanged).toHaveBeenCalledWith({ groupId: roomId, change: 'messages' }, undefined);
    } else {
      await expect(pending).rejects.toThrow(change === 'owner' || change === 'document' ? 'Document changed' : 'ROOM_ACCESS_REVOKED');
      expect(writes).not.toHaveBeenCalled();
    }
  });

  it.each([
    'leave-ws-during-post',
    'leave-ws-during-cleanup',
    'left-before-post',
    'removed-during-post',
    'banned-during-post',
    'document-during-post',
    'owner-during-post',
    'transfer-ws-during-transfer',
    'transfer-ws-during-leave',
    'atomic-transfer-ws-during-leave',
  ] as const)('handles self-leave membership change: %s', async scenario => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    const schedule = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, delay?: number) =>
      schedule(AsyncLocalStorage.bind(fn), delay)) as typeof setTimeout);
    const { event, documents, navigate } = documentFixture();
    const peerId = '55555555-5555-4555-8555-555555555555';
    const leavePosts = vi.fn();
    const onChanged = vi.fn();
    const archiveEntered = Promise.withResolvers<void>();
    const archiveRelease = Promise.withResolvers<void>();
    const stageEntered = Promise.withResolvers<void>();
    const stageRelease = Promise.withResolvers<void>();
    const withTransfer = scenario === 'transfer-ws-during-transfer'
      || scenario === 'transfer-ws-during-leave'
      || scenario === 'atomic-transfer-ws-during-leave';
    const atomicTransfer = scenario === 'atomic-transfer-ws-during-leave';
    request.mockImplementation(async ({ url, method, body }) => {
      const route = url.pathname;
      if (route.endsWith('/snapshot')) {
        if (scenario === 'left-before-post') {
          stageEntered.resolve();
          await stageRelease.promise;
        }
        return {
          status: 200, headers: new Headers(), body: Buffer.from(JSON.stringify({
            room: { id: roomId, name: 'Room', kind: 'group', archived: false, revision: 1 },
            members: [
              { id: self, kind: 'human', ownerActorId: self, role: 'owner', state: 'joined' },
              ...(withTransfer ? [{ id: peerId, kind: 'human', ownerActorId: peerId, role: 'admin', state: 'joined' }] : []),
            ],
            messages: [], cursor: '1',
          })),
        };
      }
      if (route.endsWith('/transfer') && method === 'POST') {
        if (scenario === 'transfer-ws-during-transfer') {
          stageEntered.resolve();
          await stageRelease.promise;
        }
        return { status: 200, headers: new Headers(), body: Buffer.from('{}') };
      }
      if (route.endsWith('/members') && method === 'POST') {
        leavePosts(JSON.parse(String(body)));
        if (scenario !== 'left-before-post' && scenario !== 'leave-ws-during-cleanup' && scenario !== 'transfer-ws-during-transfer') {
          stageEntered.resolve();
          await stageRelease.promise;
        }
        return { status: 200, headers: new Headers(), body: Buffer.from(JSON.stringify({ actorId: self, state: 'left' })) };
      }
      const responseBody = route.endsWith('/me')
        ? { actor: { id: self }, ...(atomicTransfer ? { capabilities: { groupOwnerTransferLeave: 1 } } : {}) }
        : [];
      return { status: 200, headers: new Headers(), body: Buffer.from(JSON.stringify(responseBody)) };
    });
    const archiveGroupLanes = vi.fn(async () => {
      if (scenario === 'leave-ws-during-cleanup') {
        archiveEntered.resolve();
        await archiveRelease.promise;
      }
    });
    const local = { dispose: vi.fn(), listGroups: async () => ({ ok: true, groups: [] }) } as unknown as BotGroupChatService;
    service = withChatServer(local, { onChanged, archiveGroupLanes, abortLane: vi.fn() } as unknown as BotGroupChatServiceDeps);
    await vi.advanceTimersByTimeAsync(2000);
    const socket = sockets[0]!;
    expect(socket).toBeDefined();
    const chat = service.chatServer!;
    const pending = documents.room(event, roomId, () => chat.manage!({
      groupId: roomId,
      action: {
        type: 'member',
        actorId: self,
        action: 'leave',
        ...(withTransfer ? { transferToActorId: peerId } : {}),
      },
    }));
    const emitMembership = async (state: 'left' | 'removed' | 'banned') => {
      socket.emit('message', JSON.stringify({
        type: 'changes', scope: 'actor:' + self, cursor: '2',
        changes: [{ type: 'membership.changed', entityId: roomId, data: { actorId: self, state } }],
      }));
      await vi.advanceTimersByTimeAsync(0);
    };
    if (scenario === 'leave-ws-during-cleanup') {
      await archiveEntered.promise;
      await emitMembership('left');
      archiveRelease.resolve();
    } else {
      await stageEntered.promise;
      if (scenario === 'document-during-post') navigate();
      else if (scenario === 'owner-during-post') owner = 'bob:2';
      else if (scenario === 'removed-during-post') await emitMembership('removed');
      else if (scenario === 'banned-during-post') await emitMembership('banned');
      else await emitMembership('left');
      stageRelease.resolve();
    }
    if (scenario === 'leave-ws-during-post'
      || scenario === 'leave-ws-during-cleanup'
      || scenario === 'transfer-ws-during-leave'
      || scenario === 'atomic-transfer-ws-during-leave') {
      await expect(pending).resolves.toMatchObject({ ok: true });
      expect(leavePosts).toHaveBeenCalledTimes(1);
    } else {
      const expectedError = scenario === 'document-during-post' || scenario === 'owner-during-post'
        ? 'Document changed' : 'ROOM_ACCESS_REVOKED';
      await expect(pending).rejects.toThrow(expectedError);
      if (scenario === 'left-before-post' || scenario === 'transfer-ws-during-transfer') {
        expect(leavePosts).not.toHaveBeenCalled();
      }
    }
  });

  it.each(['settled', 'in-flight'] as const)('clears stale %s attachment downloads after document navigation so fresh pages recover', async timing => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    const schedule = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, delay?: number) =>
      schedule(AsyncLocalStorage.bind(fn), delay)) as typeof setTimeout);
    const { event, documents, navigate } = documentFixture();
    const mediaId = '20000000-0000-4000-8000-000000000001';
    const payload = Buffer.from('hello-attachment');
    const onChanged = vi.fn();
    let mediaCalls = 0;
    const firstMediaEntered = Promise.withResolvers<void>();
    const firstMediaRelease = Promise.withResolvers<void>();
    const secondMediaEntered = Promise.withResolvers<void>();
    const secondMediaRelease = Promise.withResolvers<void>();
    request.mockImplementation(async ({ url }) => {
      const route = url.pathname;
      if (route.endsWith(`/media/${mediaId}`)) {
        mediaCalls += 1;
        if (mediaCalls === 1) {
          firstMediaEntered.resolve();
          await firstMediaRelease.promise;
        } else if (mediaCalls === 2) {
          secondMediaEntered.resolve();
          await secondMediaRelease.promise;
        }
        return {
          status: 200, headers: new Headers(),
          body: Buffer.from(JSON.stringify({ name: 'note.txt', type: 'text/plain', size: payload.length, url: 'https://cdn.example.test/note.txt' })),
        };
      }
      const message = {
        id: '40000000-0000-4000-8000-000000000001', seq: '1', authorId: self, author: { kind: 'human', name: 'Me' },
        origin: 'user', deleted: false, threadRootId: null, createdAt: '2026-12-12T00:00:00Z',
        content: [{ type: 'media', mediaId, caption: 'note.txt' }],
      };
      const body = route.endsWith('/me') ? { actor: { id: self } }
        : route.endsWith('/snapshot') ? {
          room: { id: roomId, name: 'Room', kind: 'group', archived: false, revision: 1, created_at: '2026-12-12T00:00:00Z', updated_at: '2026-12-12T00:00:00Z' },
          members: [{ id: self, kind: 'human', name: 'Me', ownerActorId: self, role: 'owner', state: 'joined' }],
          messages: [message], cursor: '1',
        }
        : route.includes('/messages') ? [message]
        : [];
      return { status: 200, headers: new Headers(), body: Buffer.from(JSON.stringify(body)) };
    });
    vi.mocked(net.fetch).mockImplementation(async () => new Response(payload, { status: 200, headers: { 'content-length': String(payload.length) } }));
    const local = {
      dispose: vi.fn(),
      listGroups: async () => ({ ok: true, groups: [] }),
      getGroup: async () => ({ ok: false, errorCode: 'NOT_FOUND', message: 'not local' }),
    } as unknown as BotGroupChatService;
    service = withChatServer(local, { onChanged, abortLane: vi.fn() } as unknown as BotGroupChatServiceDeps);
    const first = await documents.room(event, roomId, () => service!.getGroup(roomId));
    expect(first).toMatchObject({ ok: true });
    await firstMediaEntered.promise;
    navigate();
    if (timing === 'settled') {
      firstMediaRelease.resolve();
      await new Promise<void>(resolve => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(250);
      expect(onChanged.mock.calls.some(([change]) => change?.change === 'attachments')).toBe(false);
    }
    const second = await documents.room({ ...event }, roomId, () => service!.getGroup(roomId));
    expect(second).toMatchObject({ ok: true });
    await secondMediaEntered.promise;
    expect(mediaCalls).toBe(2);
    if (timing === 'in-flight') firstMediaRelease.resolve();
    secondMediaRelease.resolve();
    await vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(250);
      expect(onChanged.mock.calls.some(([change]) => change?.change === 'attachments')).toBe(true);
    });
    const third = await documents.room({ ...event }, roomId, () => service!.getGroup(roomId));
    const attachment = third.ok ? third.group.messages[0]?.attachments?.[0] : undefined;
    expect(attachment).toMatchObject({ id: mediaId, category: 'file', path: expect.any(String) });
    expect(readFileSync(attachment!.path!, 'utf8')).toBe('hello-attachment');
  });

  it.each(['revoked', 'document'] as const)('reconnects realtime socket when close fires inside an invalidated %s operation', async reason => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    const schedule = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, delay?: number) =>
      schedule(AsyncLocalStorage.bind(fn), delay)) as typeof setTimeout);
    const { event, documents, navigate } = documentFixture();
    request.mockImplementation(async ({ url }) => {
      const body = url.pathname.endsWith('/me') ? { actor: { id: self } } : [];
      return { status: 200, headers: new Headers(), body: Buffer.from(JSON.stringify(body)) };
    });
    const local = { dispose: vi.fn(), listGroups: async () => ({ ok: true, groups: [] }) } as unknown as BotGroupChatService;
    service = withChatServer(local, { onChanged: vi.fn(), abortLane: vi.fn() } as unknown as BotGroupChatServiceDeps);
    await vi.advanceTimersByTimeAsync(2000);
    const firstSocket = sockets[0]!;
    expect(firstSocket).toBeDefined();
    firstSocket.emit('open');
    firstSocket.emit('message', JSON.stringify({ type: 'ready' }));
    await vi.advanceTimersByTimeAsync(0);
    await expect(documents.room(event, roomId, async () => {
      await service!.chatServer!.status();
      if (reason === 'revoked') {
        firstSocket.emit('message', JSON.stringify({ type: 'changes', scope: 'actor:' + self, cursor: '2',
          changes: [{ type: 'membership.changed', entityId: roomId, data: { actorId: self, state: 'removed' } }] }));
        await vi.advanceTimersByTimeAsync(0);
      } else {
        navigate();
      }
      firstSocket.emit('close');
    })).rejects.toThrow(reason === 'revoked' ? 'ROOM_ACCESS_REVOKED' : 'Document changed');
    await vi.advanceTimersByTimeAsync(2000);
    expect(sockets.length).toBeGreaterThanOrEqual(2);
  });

  it('keeps companion cloud sync timers running after the first BOT_GROUP_GET document navigates', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    const schedule = globalThis.setTimeout;
    const repeat = globalThis.setInterval;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, delay?: number) =>
      schedule(AsyncLocalStorage.bind(fn), delay)) as typeof setTimeout);
    vi.spyOn(globalThis, 'setInterval').mockImplementation(((fn: () => void, delay?: number) =>
      repeat(AsyncLocalStorage.bind(fn), delay)) as typeof setInterval);
    const { event, documents, navigate } = documentFixture();
    const botId = 'bot-1';
    const botActorId = '50000000-0000-4000-8000-000000000001';
    const client = { drizzle: { select: () => ({ from: () => ({ where: () =>
      Object.assign(Promise.resolve([{ id: botId, status: 'active', displayName: 'Bot', avatar: '', avatarColor: '' }]),
        { limit: async () => [receipt] }) }) }) } } as unknown as ReturnType<typeof db.getDbClient>;
    vi.mocked(db.getCurrentDbClientSnapshot).mockReturnValue({ client, userId: 'alice', clientEpoch: 1 });
    vi.mocked(db.getDbClient).mockReturnValue(client);
    const readValues = vi.fn(async () => []);
    const canonicalSession = vi.fn(async () => null);
    let stateCurrent: (() => boolean) | undefined;
    const companionCloud = {
      homes: createCompanionHomeRegistry(),
      openState: (_endpoint: string, _humanActorId: string, current: () => boolean) => {
        stateCurrent = current;
        return createCompanionCloudState({ filePath: join(root, 'companion-state.json'), current });
      },
      readValues,
      canonicalSession,
      rowsAfter: vi.fn(async () => []),
      latestRows: vi.fn(async () => []),
      deliverToCanonical: vi.fn(async () => ({ ok: true })),
    } as unknown as NonNullable<BotGroupChatServiceDeps['companionCloud']>;
    request.mockImplementation(async ({ url }) => {
      const route = url.pathname;
      const body = route.endsWith('/me') ? { actor: { id: self }, deviceId: 'dev-1', capabilities: { companionHome: true } }
        : route.endsWith('/actors') ? [{ id: botActorId, kind: 'bot', externalId: botId, name: 'Bot', homeDeviceId: 'dev-1', disabled: false }]
        : route.endsWith('/snapshot') ? {
          room: { id: roomId, name: 'Room', kind: 'group', archived: false, revision: 1, created_at: '2026-12-12T00:00:00Z', updated_at: '2026-12-12T00:00:00Z' },
          members: [{ id: self, kind: 'human', name: 'Me', ownerActorId: self, role: 'owner', state: 'joined' }],
          messages: [], cursor: '1',
        } : [];
      return { status: 200, headers: new Headers(), body: Buffer.from(JSON.stringify(body)) };
    });
    const local = {
      dispose: vi.fn(),
      listGroups: async () => ({ ok: true, groups: [] }),
      getGroup: async () => ({ ok: false, errorCode: 'NOT_FOUND', message: 'not local' }),
    } as unknown as BotGroupChatService;
    service = withChatServer(local, { onChanged: vi.fn(), abortLane: vi.fn(), companionCloud } as unknown as BotGroupChatServiceDeps);
    await expect(documents.room(event, roomId, () => service!.getGroup(roomId))).resolves.toMatchObject({ ok: true });
    expect(stateCurrent).toBeDefined();
    expect(stateCurrent!()).toBe(true);
    navigate();
    expect(stateCurrent!()).toBe(true);
    readValues.mockClear();
    canonicalSession.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(readValues).toHaveBeenCalledWith(botId);
    expect(canonicalSession).toHaveBeenCalledWith(botId);
  });
});

describe.each(Array.from({ length: process.env.H1B_STRESS === '1' ? 20 : 1 }, (_, i) => i + 1))('collaboration settings writes round %i', () => {
  function settings() {
    const profile = mkdtempSync(join(root, 'profile-'));
    vi.spyOn(app, 'getPath').mockReturnValue(profile);
    configureUserDataDir(profile);
    vi.spyOn(state, 'getActiveDataOwnerPushStamp').mockReturnValue({ dataOwnerId: 'alice', ownerGeneration: 1 });
    vi.mocked(isPassiveSharedUserDataInstance).mockReturnValue(false);
    const { event, documents, navigate } = documentFixture();
    registerCollaborationSettingsWrites(documents);
    const file = join(profile, 'collaboration-settings.json');
    writeFileSync(file, JSON.stringify({ workerIdleReleaseMinutes: 7 }));
    const before = readCollaborationSettingsState();
    const run = (action: 'set' | 'reset') => action === 'set'
      ? handlers.get(MAKER_INVOKE.COLLABORATION_SETTINGS_SET)!(event, { key: 'workerIdleReleaseMinutes', value: 9 })
      : handlers.get(MAKER_INVOKE.COLLABORATION_SETTINGS_RESET)!(event);
    return { run, file, before, navigate };
  }

  it.each(['set', 'reset'] as const)('checks the original account, document and write permission after the lock for %s', async action => {
    for (const change of ['owner', 'profile', 'navigation', 'hold', 'passive']) {
      const { run, file, before, navigate } = settings();
      const bytes = readFileSync(file);
      const successor = mkdtempSync(join(root, 'successor-'));
      const successorFile = join(successor, 'collaboration-settings.json');
      const successorBytes = JSON.stringify({ workerIdleReleaseMinutes: 37 });
      writeFileSync(successorFile, successorBytes);
      const pending = await withCrossProcessLock(file + '.lock', { label: 'settings-test' }, async lock => {
        expect(lock.held).toBe(true);
        const pending = run(action).then(() => false, () => true);
        if (change === 'owner') owner += ':next';
        if (change === 'profile') {
          vi.mocked(app.getPath).mockReturnValue(successor);
          configureUserDataDir(successor);
          expect(readCollaborationSettingsState().value.workerIdleReleaseMinutes).toBe(37);
        }
        if (change === 'navigation') navigate();
        if (change === 'hold') state.beginAppSessionBoundary()();
        if (change === 'passive') vi.mocked(isPassiveSharedUserDataInstance).mockReturnValue(true);
        return { pending };
      });
      expect(await pending.pending).toBe(true);
      expect(readFileSync(file)).toEqual(bytes);
      expect(readFileSync(successorFile, 'utf8')).toBe(successorBytes);
      expect(readCollaborationSettingsState().value.workerIdleReleaseMinutes).toBe(change === 'profile' ? 37 : before.value.workerIdleReleaseMinutes);
      expect(win.webContents.send).not.toHaveBeenCalled();
    }
  });

  it.each(['set', 'reset'] as const)('publishes %s once, refreshes the GET cache and preserves committed bytes', async action => {
    for (const after of ['unchanged', 'hold', 'navigation']) {
      const { run, file, before, navigate } = settings();
      const committed = () => {
        if (after === 'hold') state.beginAppSessionBoundary()();
        if (after === 'navigation') navigate();
      };
      const rename = fs.renameSync, unlink = fs.unlinkSync;
      const moved = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        rename(from, to);
        if (to === file) committed();
      });
      const removed = vi.spyOn(fs, 'unlinkSync').mockImplementation(target => {
        unlink(target);
        if (target === file) committed();
      });
      try {
        const result = run(action);
        const receipt = after === 'navigation' ? await expect(result).rejects.toThrow('Document changed') : await result;
        const { value, defaults, customizedKeys, isCustomized } = readCollaborationSettingsState();
        if (after !== 'navigation') expect(receipt).toEqual({ ...value, defaults, customizedKeys, isCustomized });
        expect(value.workerIdleReleaseMinutes).toBe(action === 'set' ? 9 : before.defaults.workerIdleReleaseMinutes);
        expect(moved.mock.calls.filter(([, target]) => target === file)).toHaveLength(action === 'set' ? 1 : 0);
        expect(removed.mock.calls.filter(([target]) => target === file)).toHaveLength(action === 'reset' ? 1 : 0);
        expect(existsSync(file)).toBe(action === 'set');
        if (action === 'set') expect(JSON.parse(readFileSync(file, 'utf8')).workerIdleReleaseMinutes).toBe(9);
      } finally {
        moved.mockRestore();
        removed.mockRestore();
      }
    }
  });
});
