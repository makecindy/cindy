import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import {
  HOST_IPC_FAMILIES,
  checkHostIpcValue,
  findHostIpcEntry,
  hostIpcAccessForArgs,
  hostIpcFingerprint,
} from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { announceHostWindowKey } from '../../../desktop/src/main/host-delegation.js';
import { createHostWindowRoles } from '../../../desktop/src/main/hostWindowRoleCore.js';
import { createBlobStore } from '../../../desktop/src/main/cindy-media/blobStore.js';
import { createMediaIngest } from '../../../desktop/src/main/cindy-media/ingestCore.js';
import { createMediaRefCompensationJournal } from '../../../desktop/src/main/cindy-media/refCompensationJournal.js';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { getSharp } from '../../../desktop/src/main/utils/lazySharp.js';
import { LOCAL_PROFILE_DATA_OWNER_ID } from '../../../desktop/src/main/profile/profileRegistryModel.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostGroupChatRequest } from '../agent/group-chat-request.js';
import { createHostGroupEntry } from '../agent/group-entry.js';
import { createHostGroupToolAuthority } from '../agent/group-execution-local.js';
import { bindHostGroupExecutionRuntime } from '../agent/group-execution-runtime.js';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import { CLOUD_CHAT_ROOM_CHANNELS } from '../agent/wave4/cloudChatRoomsCore.js';
import { createWave4RuntimeOwners, createWave4WindowRegistrar, receiveHostWindowKey } from '../agent/wave4/runtimeOwners.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostAssemblyContext } from './context.js';
import { assembleHostFamilies, createHostReplyScopes, HOST_FAMILY_ASSEMBLY } from './manifest.js';
import { createWave4GroupRoomWindowCapabilities } from './wave4-group-rooms-window.js';
import { hostAssemblySources } from './wiring/index.js';
import { batchThreeSources } from './wiring/services.js';
import { spawn } from 'node:child_process';

const FAMILY = 'wave4-cloud-windows';
const LIFETIME = 'internal:document-lifetime';

async function makePng(r: number, g: number, b: number): Promise<Buffer> {
  return getSharp()({
    create: { width: 4, height: 4, channels: 4, background: { r, g, b, alpha: 1 } },
  }).png().toBuffer();
}

async function deliverWindowKey(instanceId: string) {
  const relay = spawn(process.execPath, ['-e', 'process.on("message", packet => process.send(packet))'],
    { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const parent = Object.assign(relay, { env: { CINDY_HOST_WINDOW_IPC: '1' } }) as unknown as NodeJS.Process;
  try {
    const hello = once(relay, 'message');
    const pending = receiveHostWindowKey(instanceId, parent);
    assert.deepEqual((await hello)[0], { type: 'cindy-window-ready-v1', instanceId });
    parent.env.CINDY_HOST_WINDOW_IPC = '1';
    announceHostWindowKey({ instanceId, baseUrl: 'http://127.0.0.1', token: randomUUID() }, parent);
    return await pending;
  } finally {
    relay.disconnect();
  }
}

async function createCloudRoomsFixture(context: TestContext, mode: 'cloud' | 'local' = 'cloud') {
  const ownerId = mode === 'cloud' ? 'd1-owner' : LOCAL_PROFILE_DATA_OWNER_ID;
  const instance = 'host-d1';
  const token = randomUUID();
  const deny = (): never => assert.fail('Unexpected external operation');
  const t = lifoCleanup(context);
  const root = realpathSync.native(await mkdtemp(path.join(tmpdir(), 'host-d1-rooms-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const prior = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => {
    if (prior === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = prior;
  });
  const profile = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION ?? 'global');
  const importSource = path.join(root, 'source');
  await mkdir(profile, { recursive: true });
  await mkdir(importSource);

  const state = {
    held: false,
    generation: 0,
    current: true,
    remoteOnline: true,
    selfRole: 'owner' as 'owner' | 'member',
    roomArchived: false,
    roomDissolvedAt: null as string | null,
    publicAddress: null as string | null,
    beforeMutation: null as ((route: string) => Promise<void> | void) | null,
    afterMutation: null as ((route: string) => Promise<void> | void) | null,
  };

  const occupancy = await admitHostProfile(profile, root, {
    target: profile,
    importSource,
    assertCurrent: () => assert.ok(state.current),
    async verifyRetirement(dir) {
      return { profile: dir, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' };
    },
  }, () => state.held);
  assert.ok(occupancy.admission);
  t.after(occupancy.release);

  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profile, ownerId, mode });
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const opened = await openOwnerDatabase({
    userDataDir: profile,
    ownerId,
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
  });
  const dbClient = createDbClientForHandle(opened);
  setCurrentDbClient(dbClient, ownerId);
  t.after(() => { clearCurrentDbClient(dbClient); opened.db.close(); });

  const readOwner = getActiveDataOwnerPushStamp;
  const events = createEventHub();
  const selfId = randomUUID();
  const peerHumanId = randomUUID();
  const botId = randomUUID();
  const assistantId = randomUUID();
  const groupId = randomUUID();
  const directId = randomUUID();
  const messageId = randomUUID();
  const executionId = randomUUID();
  const avatarPng = await makePng(30, 150, 240);
  const groupAvatarPng = await makePng(230, 100, 40);
  const publicAvatarPng = await makePng(40, 210, 110);

  const person = { id: selfId, externalId: ownerId, kind: 'human', name: 'Owner', disabled: false, avatar: null, homeDeviceId: null };
  const bot = { id: botId, externalId: 'bot-ext-1', kind: 'bot', name: 'BotOne', disabled: false, avatar: null, homeDeviceId: 'dev-remote' };
  const actors = [person, bot];
  const makeMembers = () => [
    { ...person, ownerActorId: selfId, role: state.selfRole, state: 'joined', guestAccess: 'none', accessRevision: 1 },
    { id: peerHumanId, externalId: 'peer-owner', kind: 'human', name: 'Peer', ownerActorId: peerHumanId, role: 'member', state: 'joined', guestAccess: 'none', accessRevision: 1 },
    { ...bot, ownerActorId: selfId, role: 'member', state: 'joined', guestAccess: 'chat', accessRevision: 1 },
    { id: assistantId, externalId: 'asst', kind: 'bot', assistant: true, name: 'Assistant', ownerActorId: selfId, role: 'member', state: 'joined', guestAccess: 'tools', accessRevision: 1 },
  ];
  const makeRoom = (id: string, kind: 'group' | 'direct') => ({
    id,
    kind,
    name: kind === 'group' ? 'Cloud Group' : 'Direct',
    topic: 'Topic',
    description: 'Description',
    state: 'joined',
    revision: 2,
    archived: state.roomArchived,
    dissolved_at: state.roomDissolvedAt,
    allow_member_invites: false,
    chat_mode: 'topic',
    public_address: state.publicAddress,
    response_mode: 'mentioned',
    speaking_mode: 'auto',
    created_at: '2026-01-01T00:00:00.000Z',
  });
  const message = {
    id: messageId,
    seq: '5',
    conversationId: groupId,
    authorId: selfId,
    author: { id: selfId, kind: 'human', name: 'Owner' },
    origin: 'user',
    threadRootId: null,
    deleted: false,
    locked: false,
    revision: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    content: [{ type: 'text', text: 'Original' }],
  };

  const calls: Array<{ method: string; route: string; body?: unknown }> = [];
  const ossUploads: Array<{ url: string; method?: string }> = [];
  const shareCreated: string[] = [];
  const shareRevoked: string[] = [];
  const changes: string[] = [];

  type ServerApi = Parameters<typeof createHostGroupChatRequest>[0]['serverApi'];
  const serverApi: ServerApi = async <T>(url: string, options: Parameters<ServerApi>[1]) => {
    await options.prepareHop?.();
    options.beforeHop?.(String(options.baseUrl));
    const route = url.slice(3);
    const method = options.method ?? 'GET';
    if (method !== 'GET') await state.beforeMutation?.(route);
    options.beforeDispatch?.();
    const body = options.body as Record<string, unknown> | undefined;
    calls.push({ method, route, body });
    const respond = (): unknown => {
      if (route === '/me') {
        return {
          actor: person,
          deviceId: 'dev-local',
          groupAssistantActorId: assistantId,
          capabilities: {
            companionHome: true,
            workAvailabilityVersion: 1,
            workNotificationsVersion: 1,
            independentReplies: 1,
            groupDiscussionParity: 1,
            conversationListStateVersion: 1,
            groupLifecycleVersion: 1,
            groupDissolveHide: 1,
            groupOwnerTransferLeave: 1,
            groupMemberAvatar: 1,
            groupAvatar: 1,
            messageReaders: 1,
            groupNotificationSettings: 1,
            groupMemberInvites: 1,
            groupMemberMentionAll: 1,
            groupMentionAudiences: 1,
            personalMentionHistory: 1,
            groupPublicAddress: 1,
            groupThreadIndex: 1,
            groupBotReplyInThread: 1,
            groupTopicMode: 1,
            groupMessageDelete: 1,
            groupSlowmode: 1,
            groupTopicLock: 1,
            personalMask: 1,
            groupAssistant: 1,
            groupAssistantDevice: 1,
          },
        };
      }
      if (route === '/actors') return actors;
      if (route === '/executions/availability') return { items: [] };
      if (route === `/conversations/${groupId}/snapshot`) {
        return { room: makeRoom(groupId, 'group'), members: makeMembers(), messages: [message], cursor: '5', reads: [{ thread_key: 'main', read_seq: '1' }] };
      }
      if (route === `/conversations/${directId}/snapshot`) {
        return { room: makeRoom(directId, 'direct'), members: makeMembers(), messages: [{ ...message, conversationId: directId }], cursor: '5', reads: [{ thread_key: 'main', read_seq: '1' }] };
      }
      if (route === `/conversations/${groupId}/mask`) {
        return {
          settings: {
            companionId: botId, enabled: true, trigger: 'always', start: '09:00', end: '18:00',
            timeZone: 'UTC', resumeMinutes: 30, collectTodos: false, digest: 'manual',
          },
          revision: method === 'POST' ? 2 : 1,
          status: 'enabled',
          manualRunning: false,
          self: { id: selfId, name: 'Owner', avatarUrl: null },
          companions: [{ id: botId, name: 'BotOne', avatarUrl: null }],
        };
      }
      if (route === `/conversations/${groupId}/messages/${messageId}`) return message;
      if (route === `/conversations/${groupId}/mentions/read`) return {};
      if (route.startsWith(`/conversations/${groupId}/mentions?`)) {
        return { messages: [{ ...message, reply: null }], hasMore: false };
      }
      if (route === `/conversations/${groupId}/messages/${messageId}/reactions`) return {};
      if (route === `/conversations/${groupId}/invite-links`) {
        return { token: 'B'.repeat(43), expiresAt: '2026-12-31T00:00:00.000Z', reusable: true };
      }
      if (route === `/conversations/${groupId}/invite-links/revoke`) return { revoked: true };
      if (route === '/invite-links/accept' || route === '/public-addresses/join') return { groupId };
      if (route === `/conversations/${groupId}/executions`) {
        return [{ id: executionId, bot_id: assistantId, requester_id: selfId, status: 'queued', source_message_id: messageId, run_epoch: 1 }];
      }
      if (route === `/conversations/${groupId}/dissolve`) {
        return { revision: 3, dissolvedAt: '2026-01-02T00:00:00.000Z', dissolvedBy: selfId, listState: { conversationId: groupId, hidden: true, revision: 1 } };
      }
      if (route.startsWith('/conversation-list-state')) return [];
      if (route === `/conversations/${groupId}/list-state`) {
        return { conversationId: groupId, hidden: true, revision: 1 };
      }
      if (route.startsWith('/conversations/')) return {};
      throw new Error(`Unexpected chat route ${method} ${route}`);
    };
    const result = respond();
    if (method !== 'GET') await state.afterMutation?.(route);
    return result as T;
  };

  let ws: WebSocket | undefined;
  let socketServer: WebSocketServer | undefined;
  let entry: ReturnType<typeof createHostGroupEntry> | null = null;
  if (mode === 'cloud') {
    socketServer = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(socketServer, 'listening');
    const addr = socketServer.address();
    assert.ok(addr && typeof addr !== 'string');
    const subscribed = Promise.withResolvers<void>();
    socketServer.on('connection', peer => peer.on('message', raw => {
      const parsed = JSON.parse(raw.toString());
      if (parsed.type === 'auth') peer.send(JSON.stringify({ type: 'ready', actorId: selfId }));
      if (parsed.type === 'subscribe') subscribed.resolve();
    }));
    const chatEndpoint = () => `http://127.0.0.1:${addr.port}`;
    const send = createHostGroupChatRequest({ endpoint: chatEndpoint, serverApi });
    entry = createHostGroupEntry({
      endpoint: chatEndpoint,
      token: () => 'fixture',
      openSocket: async url => { ws = new WebSocket(url); return ws; },
      changed: id => changes.push(id),
      profileHeld: () => state.held,
      profileHoldGeneration: () => state.generation,
      captureAccess: deny,
      request: (...args) => send(chatEndpoint(), ...args),
      execution: {
        deviceId: () => 'dev-local',
        log: err => subscribed.reject(err),
        bind: scope => bindHostGroupExecutionRuntime(scope, {
          input: { dispatchGroup: deny, isGroupInputLive: deny, stopGroupInput: deny, closeRuntime: deny },
          authority: createHostGroupToolAuthority(key => key),
          maker: () => null,
          companionCanClaim: () => true,
          readPrimaryRoute: deny,
          openDefaults: deny,
          readLocalActivity: deny,
          pendingInteraction: deny,
          worktree: createHostWorktreeLifecycle(profile),
          sessionCreated: deny,
          sessionPatched: deny,
          decidePlan: deny,
          translate: key => key,
          log: { warn: () => {} },
        }),
      },
    });
    t.after(async () => {
      entry?.dispose();
      for (const peer of socketServer!.clients) peer.terminate();
      await new Promise<void>(resolve => socketServer!.close(() => resolve()));
    });
    entry.refreshExecution();
    await subscribed.promise;
  }

  const authority = {
    readOwnerStamp: readOwner,
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
    assertWritable: occupancy.admission.assertCurrent,
    profileHoldGeneration: () => state.generation,
  };
  const owners = createWave4RuntimeOwners({
    ...authority,
    profileDir: profile,
    instanceId: instance,
    admission: () => occupancy.admission,
    heldReason: () => state.held ? 'held' : null,
    captureDocument: (req, lease) => confirmations.captureDocument(req, readOwner, lease),
    maker: () => null,
    orca: () => null,
  });
  const confirmations = owners.bindConfirmations(createHostConfirmations({
    current: () => state.current,
    onRegistered: createWave4WindowRegistrar(owners.registerSessionWindow, createWave4GroupRoomWindowCapabilities({
      profile,
      admission: () => occupancy.admission,
      realm: () => 'global',
      groupEntry: () => entry,
    })),
  }));
  t.after(confirmations.close);
  t.after(owners.retire);

  await writeFile(path.join(root, 'endpoint.global.json'), JSON.stringify({
    authApiBaseUrl: 'https://auth.invalid',
    chatApiBaseUrl: 'https://chat.invalid',
    pluginApiBaseUrl: 'https://plugins.invalid',
    ossApiBaseUrl: 'https://oss.invalid',
    shareBaseUrl: 'https://share.invalid',
    deviceLinkApiBaseUrl: 'https://dl.invalid',
  }));

  const blobStore = createBlobStore({ getUserDataDir: () => profile });
  const journal = createMediaRefCompensationJournal({
    getUserDataDir: () => profile,
    activeOwnerScopeKey() {
      const snap = getCurrentDbClientSnapshot();
      if (!snap) throw new Error('DbClient not ready');
      return `${snap.userId}:${snap.clientEpoch}`;
    },
    getActiveAppSession: () => ({ dataOwnerId: getCurrentDbClientSnapshot()?.userId ?? null }),
    isAppSessionBoundaryPending: () => getCurrentDbClientSnapshot() === null,
  });
  const ingest = createMediaIngest({ blobStore, withMediaRefCompensation: journal.withMediaRefCompensation });

  const services = {
    profileDir: profile,
    runtime: { owner: ownerId },
    account: { authenticated: mode === 'cloud', realm: 'global' },
    currentSessionToken: token,
    accountUser: mode === 'cloud' ? { id: ownerId } : null,
    admission: occupancy.admission,
    taskWriteAdmission: authority,
    assertHostIpcWritable: authority.assertWritable,
    eventHub: events,
    captureWave4: owners.capture,
    serverApi,
    hostLog: { warn() {} },
    inputQueue: { profileHoldGeneration: authority.profileHoldGeneration, isTurnRunning: deny, isTurnRecovering: deny },
    captureMaintenance: deny,
    hostWriteRefusal: () => state.held ? 'held' : null,
    generatedImages: {},
    hostAutoTitle: {},
    hostSessionStop: { ipc: {} },
    hostAuxiliaryModels: {},
    profileHolds: {},
    ownerBoundary: {},
    interactionBroker: {},
  } as unknown as Parameters<typeof hostAssemblySources>[0] & Parameters<typeof batchThreeSources>[0];

  const baseThird = batchThreeSources(services, {
    current: () => state.current,
    layout: { ...layout, configDir: root },
    plugins: () => null,
    deviceLink: () => ({
      listCompanionDevices: async () => [{ deviceId: 'dev-remote', online: state.remoteOnline }],
    }),
    groupEntry: () => entry,
    market: { catalog: deny },
    refresh: deny,
    invalidate: deny,
    sessionCreated: deny,
    background: deny,
    getScheduler: deny,
    codexAuthInjection: deny,
    idleMaintenance: () => null,
  });

  const shareId = 'd'.repeat(32);
  const shareLink = `https://share.invalid/chat-invite/${shareId}`;
  const third = {
    ...baseThird,
    reads: {
      ...baseThird.reads,
      shares: {
        chatInviteShareBase: () => 'https://share.invalid',
        async createChatInviteShare(_roomId: string, inviteToken: string, _actor: string, access: { assertWritable(): void }) {
          access.assertWritable();
          shareCreated.push(inviteToken);
          return shareLink;
        },
        async resolveChatInviteShare(id: string, access: { assertDeliveryCurrent(): void }) {
          access.assertDeliveryCurrent();
          if (id === shareId) return 'B'.repeat(43);
          throw new Error('INVITATION_NOT_FOUND');
        },
        async notifyChatInviteRevoked(id: string, access: { assertWritable(): void }) {
          access.assertWritable();
          shareRevoked.push(id);
        },
      },
    },
    cloudChat: {
      ...baseThird.cloudChat!,
      async outboundFetch(url: string, init: RequestInit, beforeDispatch?: () => void) {
        beforeDispatch?.();
        ossUploads.push({ url, method: init.method });
        if (url.includes('/presign')) {
          return new Response(JSON.stringify({
            putUrl: 'https://bucket.invalid/d1-avatar.png',
            publicUrl: 'https://cdn.invalid/d1-avatar.png',
            key: 'avatars/d1-avatar.png',
            headers: {},
          }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response(null, { status: 200 });
      },
    },
    companionAvatar: {
      blobStore,
      ingestMedia: ingest.ingestMedia,
      async guardedFetch({ url }: { url: string }) {
        return {
          response: new Response(new Uint8Array(publicAvatarPng), {
            status: 200,
            headers: { 'content-type': 'image/png', 'content-length': String(publicAvatarPng.byteLength) },
          }),
          finalUrl: url,
          async release() {},
        };
      },
    },
  };

  (await owners.beginStartup())({ current: () => state.current, rotate: deny, im: { official: () => null }, third });

  const entries = HOST_IPC_FAMILIES[FAMILY];
  const assemblyCtx = createHostAssemblyContext(hostAssemblySources(services));
  const manifest = HOST_FAMILY_ASSEMBLY.filter(item => item.family === FAMILY);
  const bindings = assembleHostFamilies(manifest, assemblyCtx)[FAMILY];
  const mismatches: string[] = [];
  t.after(() => assert.deepEqual(mismatches, []));
  const ipcRoute = createHostIpcRoute({
    log(event: { outcome: string; channel?: string; errorCode?: string; detail?: unknown }) {
      if (event.outcome === 'result_mismatch') mismatches.push(event.outcome);
      if (event.errorCode === 'INTERNAL') context.diagnostic(`INTERNAL on ${event.channel}: ${JSON.stringify(event)}`);
    },
    entries,
    bindings,
    instanceId: instance,
    captureReplyScope: createHostReplyScopes(assemblyCtx),
    readOwnerStamp: readOwner,
    assertWritable: assemblyCtx.assertWritable,
  });

  const nativeWindowPublicKey = await deliverWindowKey(instance);
  const server = createHostServer({
    instanceId: instance,
    token,
    ipcRoute,
    events,
    nativeWindowPublicKey,
    readSessionOwnerStamp: readOwner,
    connectController(caller: string, send: () => boolean) {
      const disconnect = confirmations.connect(caller, send);
      const register = disconnect.registerDocument;
      return Object.assign(disconnect, {
        registerDocument: (id: string, deliver: () => boolean) => register(id, readOwner(), deliver),
      });
    },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;

  async function openWindow(role: 'main' | 'secondary' = 'main') {
    const owner = readOwner();
    const stream = { instance, owner, id: randomUUID(), signal: new AbortController().signal };
    const headers = {
      authorization: `Bearer ${token}`,
      'x-cindy-host-instance': instance,
      'x-cindy-model-connection': stream.id,
      'x-cindy-host-owner': owner.dataOwnerId!,
      'x-cindy-host-owner-generation': String(owner.ownerGeneration),
    };
    const frame = {
      parent: null,
      isDestroyed: () => false,
      url: `file:///index.html${role === 'secondary' ? '?secondaryWindow=1' : ''}`,
      send: deny,
    };
    const sender = { mainFrame: frame, isDestroyed: () => false };
    const winObj = { webContents: sender, isDestroyed: () => false } as unknown as Electron.BrowserWindow;
    const roles = createHostWindowRoles({
      main: () => (role === 'main' ? winObj : null),
      fromSender: () => winObj,
      secondary: () => role === 'secondary',
      trusted: candidate => candidate === winObj,
      shell: address => address === 'file:///index.html',
    });
    const ready = Promise.withResolvers<void>();
    const eventStream = startHostEventStream({
      confirmations: true,
      wallpaperProgress: {
        owner: readOwner,
        connection: () => stream,
        onReady(port) { roles.ready(port); },
      },
      onEvent() {},
      onError: ready.reject,
      open: (query, signal) => fetch(`${baseUrl}/events${query}`, { headers, signal }),
      onState(next) { if (next.status === 'connected') ready.resolve(); },
    });
    t.after(() => eventStream.stop());
    await ready.promise;

    const born = Date.now();
    const ts = born.toString(16).padStart(12, '0');
    const docId = `${ts.slice(0, 8)}-${ts.slice(8)}-7${randomUUID().slice(15)}`;
    const docAbort = new AbortController();
    t.after(() => docAbort.abort());
    roles.capture({ sender, senderFrame: frame } as unknown as Electron.IpcMainInvokeEvent, { id: docId, abort: docAbort });
    const proof = roles.open(docId, docAbort.signal, stream, { ...owner, canEnterApp: true }, born, () => true);
    assert.ok(proof?.metadata);
    const windowBinding = proof.metadata;
    const post = async (channel: string, body: object, document = docId) => {
      const response = await fetch(`${baseUrl}/api/ipc/${encodeURIComponent(channel)}`, {
        method: 'POST',
        headers: {
          ...headers,
          'x-cindy-ipc-document': document,
          'content-type': 'application/json',
          'x-cindy-ipc-contract': hostIpcFingerprint(findHostIpcEntry(channel) ?? entries[0]!),
        },
        body: JSON.stringify({ ...body, owner }),
      });
      const data = await response.json();
      if (data.ok && channel !== LIFETIME) {
        assert.equal(checkHostIpcValue(findHostIpcEntry(channel)!.result, data.result), null, channel);
      }
      return { status: response.status, body: data };
    };
    const opened = await post(LIFETIME, { operation: 'open', born, windowBinding });
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    const ticket = opened.body.result as string;
    const proxy = createHostIpcProxy({
      baseUrl,
      token,
      instanceId: instance,
      windows: roles,
      readOwner: () => ({ ...readOwner(), canEnterApp: true }),
      isOwnerBoundaryPending: isAppSessionBoundaryPending,
      applyAuthState() {},
      modelConnection: () => stream,
    });
    const proxyAbort = new AbortController();
    t.after(() => proxyAbort.abort());
    const proxyTs = Date.now().toString(16).padStart(12, '0');
    const proxyDocId = `${proxyTs.slice(0, 8)}-${proxyTs.slice(8)}-7${randomUUID().slice(15)}`;
    roles.capture({ sender, senderFrame: frame } as unknown as Electron.IpcMainInvokeEvent, { id: proxyDocId, abort: proxyAbort });
    const proxyDoc = { id: proxyDocId, signal: proxyAbort.signal };

    return {
      docId,
      ticket,
      headers,
      post,
      call: (channel: string, args: unknown[] = []) => post(channel, { args, documentTicket: ticket }),
      proxyCall: <T>(channel: string, args: unknown[] = []) =>
        proxy.invoke(findHostIpcEntry(channel)!, args, proxyDoc) as Promise<T>,
      retire: () => post(LIFETIME, { operation: 'retire', ticket }),
    };
  }

  return {
    root, profile, ownerId, selfId, peerHumanId, botId, assistantId, groupId, directId, messageId, executionId,
    shareId, shareLink, avatarPng, groupAvatarPng, state, calls, ossUploads, shareCreated, shareRevoked, changes, ipcRoute, openWindow,
    disconnectWs: async () => { if (ws) { const closed = once(ws, 'close'); ws.terminate(); await closed; } },
    demoteViaWs: () => {
      ws?.emit('message', JSON.stringify({
        type: 'changes',
        scope: `actor:${selfId}`,
        cursor: '9',
        changes: [{
          type: 'membership.changed',
          entityId: groupId,
          data: { actorId: selfId, role: 'guest', guestAccess: 'none', accessRevision: 2 },
        }],
      }));
    },
    deviceInvoke: (channel: string, headers: Record<string, string>, body: object) =>
      runDeviceLinkInvokeContext({ controllerDeviceId: 'peer', channel }, () => ipcRoute.handle({
        channel, headers, body, caller: 'device:peer', signal: new AbortController().signal,
      })),
  };
}

test('contract registry mounts all 10 D1 keys in wave4-cloud-windows and retains maker:bot-group:get as A', () => {
  const familyEntries = HOST_IPC_FAMILIES[FAMILY];
  for (const channel of CLOUD_CHAT_ROOM_CHANNELS) {
    const entry = findHostIpcEntry(channel);
    assert.ok(entry, `missing ${channel}`);
    assert.ok(familyEntries.some(item => item.channel === channel), `${channel} must belong to ${FAMILY}`);
    assert.equal(entry.nativeOnly, true);
    assert.equal(entry.documentScope, 'connection');
    assert.equal(entry.sender, 'trusted-app-renderer');
    assert.deepEqual(entry.audience, ['local']);
  }
  assert.equal(findHostIpcEntry('maker:bot-group:get'), undefined);
  const maskEntry = findHostIpcEntry('maker:chat-server:mask')!;
  assert.equal(hostIpcAccessForArgs(maskEntry, [{ groupId: randomUUID() }]), 'read');
  assert.equal(hostIpcAccessForArgs(maskEntry, [{ groupId: randomUUID(), action: { type: 'stop' }, operationId: 'op' }]), 'write');
  const mentionsEntry = findHostIpcEntry('maker:chat-server:mentions')!;
  assert.equal(hostIpcAccessForArgs(mentionsEntry, [{ groupId: randomUUID() }]), 'read');
  assert.equal(hostIpcAccessForArgs(mentionsEntry, [{ groupId: randomUUID(), readIds: [randomUUID()], operationId: 'op' }]), 'write');
  const avatarEntry = findHostIpcEntry('maker:companion-avatar:resolve')!;
  assert.equal(hostIpcAccessForArgs(avatarEntry, [{ avatar: 'https://a.invalid/1.png' }]), 'read');
  assert.equal(hostIpcAccessForArgs(avatarEntry, [{ avatar: 'https://a.invalid/1.png', fetch: false }]), 'read');
  assert.equal(hostIpcAccessForArgs(avatarEntry, [{ avatar: 'https://a.invalid/1.png', fetch: true }]), 'write');
});

test('all 10 mounted D1 channels succeed end-to-end through Desktop proxy, HTTP/SSE, Ed25519 proof, and real FS/SQLite', async t => {
  const f = await createCloudRoomsFixture(t, 'cloud');
  const win = await f.openWindow('main');

  const status = await win.proxyCall<{ enabled: boolean; connected: boolean; personalMask?: boolean }>('maker:chat-server:status');
  assert.deepEqual(status, { enabled: true, connected: true });

  const bots = await win.proxyCall<{ ok: true; bots: Array<{ actorId: string }> }>('maker:chat-server:ownedBots');
  assert.equal(bots.ok, true);
  assert.deepEqual(bots.bots.map(b => b.actorId), [f.botId]);

  const maskRead = await win.proxyCall<{ ok: true; state: { status: string } }>('maker:chat-server:mask', [{ groupId: f.groupId }]);
  assert.equal(maskRead.ok, true);
  assert.equal(maskRead.state.status, 'enabled');

  const maskWrite = await win.proxyCall<{ ok: false; errorCode: string }>('maker:chat-server:mask', [{
    groupId: f.groupId, action: { type: 'stop' }, operationId: randomUUID(),
  }]);
  assert.deepEqual(maskWrite, { ok: false, errorCode: 'UNSUPPORTED_OPERATION' });

  const mentionsRead = await win.proxyCall<{ ok: true; mentions: Array<{ messageId: string }> }>('maker:chat-server:mentions', [{ groupId: f.groupId }]);
  assert.equal(mentionsRead.ok, true);
  assert.equal(mentionsRead.mentions[0]?.messageId, f.messageId);

  const mentionsWrite = await win.proxyCall<{ ok: true }>('maker:chat-server:mentions', [{
    groupId: f.groupId, readIds: [f.messageId], operationId: randomUUID(),
  }]);
  assert.equal(mentionsWrite.ok, true);

  const reacted = await win.proxyCall<{ ok: true }>('maker:chat-server:react', [{
    groupId: f.groupId, messageId: f.messageId, emoji: '🚀', present: true,
  }]);
  assert.equal(reacted.ok, true);

  const inviteClientId = randomUUID();
  const created = await win.proxyCall<{ ok: true; link: string }>('maker:chat-server:createInvite', [{
    groupId: f.groupId, clientId: inviteClientId,
  }]);
  assert.equal(created.ok, true);
  assert.equal(created.link, f.shareLink);

  const revoked = await win.proxyCall<{ ok: true; revoked: true }>('maker:chat-server:revokeInvite', [{
    groupId: f.groupId, link: created.link, clientId: randomUUID(),
  }]);
  assert.deepEqual(revoked, { ok: true, revoked: true });
  assert.deepEqual(f.shareRevoked, [f.shareId]);

  const accepted = await win.proxyCall<{ ok: true; groupId: string }>('maker:chat-server:acceptInvite', [{
    link: created.link, clientId: randomUUID(),
  }]);
  assert.deepEqual(accepted, { ok: true, groupId: f.groupId });

  const memberAvatar = await win.proxyCall<{ ok: true }>('maker:chat-server:manage', [{
    groupId: f.groupId,
    action: { type: 'avatar', actorId: f.botId, avatar: { type: 'set', data: new Uint8Array(f.avatarPng), mimeType: 'image/png' } },
  }]);
  assert.deepEqual(memberAvatar, { ok: true });
  assert.ok(f.ossUploads.some(upload => upload.url.includes('/presign')));

  const groupAvatar = await win.proxyCall<{ ok: true }>('maker:chat-server:manage', [{
    groupId: f.groupId,
    action: { type: 'groupAvatar', avatar: { type: 'set', data: new Uint8Array(f.groupAvatarPng), mimeType: 'image/png' } },
  }]);
  assert.deepEqual(groupAvatar, { ok: true });

  const directRead = await win.proxyCall<{ ok: true }>('maker:chat-server:manage', [{
    groupId: f.directId,
    action: { type: 'read', messageId: f.messageId, conversationKind: 'direct' },
  }]);
  assert.deepEqual(directRead, { ok: true });

  const cancelWait = await win.proxyCall<{ ok: true }>('maker:chat-server:manage', [{
    groupId: f.groupId,
    action: { type: 'cancelAssistantDeviceWait', executionId: f.executionId },
  }]);
  assert.deepEqual(cancelWait, { ok: true });

  const resolvedAvatar = await win.proxyCall<string | null>('maker:companion-avatar:resolve', [{
    avatar: 'https://avatars.invalid/d1-e2e.png', fetch: true,
  }]);
  assert.ok(resolvedAvatar && resolvedAvatar.startsWith('cindy-media://blobs/'));

  f.state.held = true;
  f.state.generation++;

  const statusHeld = await win.call('maker:chat-server:status', []);
  assert.equal(statusHeld.status, 200);
  assert.equal(statusHeld.body.result.connected, true);

  const ownedBotsHeld = await win.call('maker:chat-server:ownedBots', []);
  assert.equal(ownedBotsHeld.status, 200);

  const maskReadHeld = await win.call('maker:chat-server:mask', [{ groupId: f.groupId }]);
  assert.equal(maskReadHeld.status, 200);

  const mentionsReadHeld = await win.call('maker:chat-server:mentions', [{ groupId: f.groupId }]);
  assert.equal(mentionsReadHeld.status, 200);

  const avatarReadHeld = await win.call('maker:companion-avatar:resolve', [{
    avatar: 'https://avatars.invalid/d1-e2e.png', fetch: false,
  }]);
  assert.equal(avatarReadHeld.status, 200);
  assert.equal(avatarReadHeld.body.result, resolvedAvatar);

  const maskWriteHeld = await win.call('maker:chat-server:mask', [{
    groupId: f.groupId, action: { type: 'stop' }, operationId: randomUUID(),
  }]);
  assert.equal(maskWriteHeld.status, 409);

  const avatarWriteHeld = await win.call('maker:companion-avatar:resolve', [{
    avatar: 'https://avatars.invalid/d1-held-new.png', fetch: true,
  }]);
  assert.equal(avatarWriteHeld.status, 409);

  f.state.held = false;
  f.state.generation++;

  f.state.roomArchived = true;
  const unarchived = await win.call('maker:chat-server:manage', [{
    groupId: f.groupId, action: { type: 'archive', archived: false, expectedRevision: 2 },
  }]);
  assert.equal(unarchived.status, 200);
  assert.deepEqual(unarchived.body.result, { ok: true });

  f.state.roomDissolvedAt = '2026-01-02T00:00:00.000Z';
  const hiddenDissolved = await win.call('maker:chat-server:manage', [{
    groupId: f.groupId, action: { type: 'hide' },
  }]);
  assert.equal(hiddenDissolved.status, 200);
  assert.equal(hiddenDissolved.body.result.ok, true);
});

test('regular non-manager members can run member manage actions while manager actions are denied, and security boundaries hold', async t => {
  const f = await createCloudRoomsFixture(t, 'cloud');
  f.state.selfRole = 'member';
  const win = await f.openWindow('main');

  const notify = await win.call('maker:chat-server:manage', [{
    groupId: f.groupId, action: { type: 'notifications', mode: 'mentions' },
  }]);
  assert.equal(notify.status, 200);
  assert.deepEqual(notify.body.result, { ok: true });

  const deniedUpdate = await win.call('maker:chat-server:manage', [{
    groupId: f.groupId,
    action: { type: 'update', name: 'Hijack', topic: '', description: '', expectedRevision: 2 },
  }]);
  assert.equal(deniedUpdate.status, 403);

  const unauthDoc = await win.post('maker:chat-server:status', { args: [] }, 'unregistered-doc');
  assert.equal(unauthDoc.status, 403);

  const deviceRejected = await f.deviceInvoke('maker:chat-server:status', {
    ...win.headers,
    'x-cindy-ipc-document': win.docId,
    'x-cindy-ipc-contract': hostIpcFingerprint(findHostIpcEntry('maker:chat-server:status')!),
  }, { args: [], owner: getActiveDataOwnerPushStamp(), documentTicket: win.ticket });
  assert.equal(deviceRejected.status, 403);

  f.state.selfRole = 'owner';
  f.state.afterMutation = () => { f.demoteViaWs(); };
  const demoted = await win.call('maker:chat-server:react', [{
    groupId: f.groupId, messageId: f.messageId, emoji: '👀', present: true,
  }]);
  assert.notEqual(demoted.status, 200);
  f.state.afterMutation = null;

  f.state.afterMutation = () => {
    configureHostOwner({ userDataDir: f.profile, ownerId: 'other-account', mode: 'cloud' });
  };
  const switched = await win.call('maker:chat-server:react', [{
    groupId: f.groupId, messageId: f.messageId, emoji: '⚡', present: true,
  }]);
  assert.notEqual(switched.status, 200);
  assert.equal(switched.body.result, undefined);
});

test('status and companion-avatar:resolve operate cleanly in local mode without cloud WS', async t => {
  const f = await createCloudRoomsFixture(t, 'local');
  const win = await f.openWindow('main');

  const status = await win.call('maker:chat-server:status', []);
  assert.equal(status.status, 200);
  assert.deepEqual(status.body.result, { enabled: false, connected: false });

  const resolved = await win.call('maker:companion-avatar:resolve', [{
    avatar: 'https://avatars.invalid/local-e2e.png', fetch: true,
  }]);
  assert.equal(resolved.status, 200);
  assert.ok(typeof resolved.body.result === 'string' && resolved.body.result.startsWith('cindy-media://blobs/'));
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const slow = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { seed: number; first: number[] } | undefined;
    assert.ok(slow && slow.first.some(ms => ms > 0), 'expected positive slow-fs business delay');
    t.diagnostic(`slow-fs rooms seed=${slow.seed} ops=${slow.first.length} max=${Math.max(...slow.first)}ms`);
  }
});
