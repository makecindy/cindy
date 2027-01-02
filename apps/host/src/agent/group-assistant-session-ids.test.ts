import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  BOT_GROUP_ASSISTANT_SESSION_LINK_REL,
  BOT_GROUP_CHAT_PRIMITIVE,
  BOT_GROUP_EXECUTION_PRIMITIVE,
  BOT_GROUP_READ_ONLY_PRIMITIVE,
  BOT_GROUP_REMOTE_COLLECTION_ID,
} from '@cindy/maker-shared/botGroupChat';
import { checkHostIpcValue, findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { chatServerAssistantSessions, chatServerTaskCards } from '../../../desktop/src/main/maker-ipc/chatServerWorkspaces.ts';
import { createChatGroupProjection } from '../../../desktop/src/main/maker-ipc/chatServerGroupCore.ts';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { configureHostOwner } from './claude-auth.mjs';
import { createHostGroupEntry } from './group-entry.ts';
import { createHostGroupExecutionLocal } from './group-execution-local.ts';
import { createHostGroupExecutionEntry } from './group-execution-entry.ts';

test('host group-entry emits assistantSessionIds and projects assistant-session links on remote group items', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-group-assistant-ids-'));
  const sharedProfile = process.env.XDT_OFFICIAL_SHARED_PROFILE;
  delete process.env.XDT_OFFICIAL_SHARED_PROFILE;
  const ownerId = 'owner-host-test';
  const endpoint = 'https://chat.example.test';
  const selfId = randomUUID();
  const assistantId = randomUUID();
  const roomId = randomUUID();
  const roomId2 = randomUUID();
  const deviceId = 'host-dev-1';

  configureHostOwner({ userDataDir: dir, ownerId });
  configureAppDataDir(path.join(dir, 'app-data'));
  const layout = hostRuntimeLayout();
  const db = await openOwnerDatabase({
    userDataDir: dir,
    ownerId,
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: process.env.CINDY_HOST_SQLITE_VEC_PATH?.trim() || layout.sqliteVecPath,
  });
  const database = createDbClientForHandle({
    db: db.db,
    drizzle: db.drizzle,
    dispose: async () => { db.db.close(); },
  });
  setCurrentDbClient(database, ownerId);
  t.after(async () => {
    clearCurrentDbClient();
    await database.dispose();
    if (sharedProfile !== undefined) process.env.XDT_OFFICIAL_SHARED_PROFILE = sharedProfile;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const assistantStore = chatServerAssistantSessions(endpoint, selfId, () => true);
  assistantStore.save({
    [roomId]: {
      sessionId: 'host-group-main-2',
      resolved: true,
      projectDir: '/repo/b',
      previousSessionIds: ['host-group-main-1'],
    },
    [roomId2]: {
      sessionId: 'host-group-2-main',
      resolved: true,
      projectDir: null,
    },
  });
  const cardStore = chatServerTaskCards(endpoint, selfId, () => true);
  cardStore.savePendingCards({
    p1: {
      taskId: 'host-pending-child',
      openerTaskId: 'host-group-main-2',
      deviceId,
      createdAt: Date.now(),
      target: { roomId, botId: assistantId, requesterId: selfId },
      turns: [],
      answers: [],
    },
  });
  cardStore.savePrivateOpeners({
    'host-private-child': {
      openerTaskId: 'host-group-main-1',
      deviceId,
      createdAt: Date.now(),
      target: { roomId, botId: assistantId, requesterId: selfId },
    },
  });

  const me = {
    actor: { id: selfId, kind: 'human' as const, name: 'Chris' },
    deviceId,
    groupAssistantActorId: assistantId,
    capabilities: {
      companionHome: true,
      workAvailabilityVersion: 1,
      workNotificationsVersion: 1,
      groupAssistant: 1,
      groupAssistantDevice: 1,
    },
  };
  const room = {
    id: roomId,
    kind: 'group',
    name: 'Host Group',
    topic: '',
    description: '',
    avatar: null,
    state: 'joined',
    role: 'owner',
    response_mode: 'mentioned',
    speaking_mode: 'auto',
    revision: 1,
    archived: false,
    dissolved_at: null,
    latest_seq: '1',
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
    assistant_device_id: deviceId,
  };
  const room2 = {
    ...room,
    id: roomId2,
    name: 'Host Group 2',
  };
  const snapshotPayload = {
    room,
    members: [
      { id: selfId, kind: 'human', name: 'Chris', nickname: 'Chris', avatar: null, state: 'joined', role: 'owner' },
      { id: assistantId, kind: 'bot', name: 'Cindy', nickname: 'Cindy', avatar: null, state: 'joined', role: 'member' },
    ],
    messages: [],
    cursor: '1',
  };
  const snapshotPayload2 = {
    ...snapshotPayload,
    room: room2,
  };

  const ownerSnapshot = getCurrentDbClientSnapshot()!;
  const rawLocal = createHostGroupExecutionLocal({
    owner: ownerSnapshot,
    userDataDir: dir,
    endpoint,
    actorId: selfId,
    current: () => true,
    request: async () => undefined as never,
    translate: (key) => key,
    authority: {
      deny: () => new Error('DENIED'),
      registerGroupToolAuthority: () => () => {},
    } as never,
    lane: {} as never,
    registeredProject: async () => null,
  });
  let assistantReads = 0;
  let cardReads = 0;
  let pendingReads = 0;
  let privateReads = 0;
  const local = {
    ...rawLocal,
    assistantSessionStore() {
      const store = rawLocal.assistantSessionStore();
      return {
        ...store,
        read() {
          assistantReads += 1;
          return store.read();
        },
      };
    },
    taskCardStore() {
      const store = rawLocal.taskCardStore();
      return {
        ...store,
        read() {
          cardReads += 1;
          return store.read();
        },
        readPendingCards() {
          pendingReads += 1;
          return store.readPendingCards();
        },
        readPrivateOpeners() {
          privateReads += 1;
          return store.readPrivateOpeners();
        },
      };
    },
  };

  let clock = 1_000;
  const entry = createHostGroupEntry({
    translate: key => key,
    endpoint: () => endpoint,
    now: () => clock,
    token: () => 'test-account-token',
    openSocket: async () => {
      const emitter = new EventEmitter();
      const socket = Object.assign(emitter, {
        OPEN: 1,
        readyState: 1,
        send() {},
        ping() { emitter.emit('pong'); },
        terminate() { socket.readyState = 3; emitter.emit('close'); },
      });
      setImmediate(() => {
        emitter.emit('open');
        emitter.emit('message', JSON.stringify({ type: 'ready', actorId: selfId }));
      });
      return socket as never;
    },
    profileHoldGeneration: () => 0,
    profileHeld: () => false,
    captureAccess: () => () => {},
    request: async (route) => {
      if (route === '/me') return me as never;
      if (route === '/actors') return [{ id: selfId, kind: 'human', name: 'Chris' }] as never;
      if (route === '/conversations' || route.startsWith('/conversations?')) return [room, room2] as never;
      if (route === `/conversations/${roomId}/snapshot`) return snapshotPayload as never;
      if (route === `/conversations/${roomId2}/snapshot`) return snapshotPayload2 as never;
      if (route.startsWith(`/conversations/${roomId}/messages`)) return [] as never;
      if (route.startsWith(`/conversations/${roomId2}/messages`)) return [] as never;
      if (route === `/conversations/${roomId}/executions`) return [] as never;
      if (route === `/conversations/${roomId2}/executions`) return [] as never;
      if (route === `/conversations/${roomId}/plans`) return [] as never;
      if (route === `/conversations/${roomId2}/plans`) return [] as never;
      if (route === '/work/available') return [] as never;
      throw new Error(`Unexpected route: ${route}`);
    },
    execution: {
      deviceId: () => deviceId,
      log: () => {},
      bind: () => ({
        local,
        runtime: {
          abortLane: async () => {},
          ensureGroupRoom: async () => {},
          joinGroupRoom: async () => {},
          dispatch: async () => ({ ok: true as const }),
        } as never,
        companion: { isDirectRoom: () => false } as never,
        projects: {
          available: async () => [],
          registered: async () => false,
          repoRoot: async () => null,
          repoOf: async () => null,
          clone: async () => ({ ok: false as const, errorCode: 'UNAVAILABLE', message: 'no' }),
        } as never,
        decidePlan: async () => ({ needsPlan: false, steps: [] }),
      }),
    },
  });

  entry.refreshExecution();
  for (let i = 0; i < 40 && !entry.executionReady(); i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(entry.executionReady(), true);

  assistantReads = 0;
  cardReads = 0;
  pendingReads = 0;
  privateReads = 0;
  const listed = await entry.list(
    { controllerDeviceId: 'ctrl-1', ownerAccountId: ownerId, sharedTask: false } as never,
    {
      client: {
        protocolVersion: 1,
        primitives: [
          'status',
          'session-link',
          BOT_GROUP_CHAT_PRIMITIVE,
          BOT_GROUP_READ_ONLY_PRIMITIVE,
          BOT_GROUP_EXECUTION_PRIMITIVE,
        ],
      },
      collectionId: BOT_GROUP_REMOTE_COLLECTION_ID,
      limit: 50,
    },
  );

  const item = listed.items.find((row) => row.ref.id === roomId);
  assert.ok(item, 'expected remote group item');
  const item2 = listed.items.find((row) => row.ref.id === roomId2);
  assert.ok(item2, 'expected second remote group item');
  const assistantLinks = (item.links ?? [])
    .filter((link) => link.rel === BOT_GROUP_ASSISTANT_SESSION_LINK_REL && link.target.kind === 'session')
    .map((link) => (link.target.kind === 'session' ? link.target.sessionId : ''))
    .sort();
  assert.deepEqual(assistantLinks, [
    'host-group-main-1',
    'host-group-main-2',
    'host-pending-child',
    'host-private-child',
  ]);
  const assistantLinks2 = (item2.links ?? [])
    .filter((link) => link.rel === BOT_GROUP_ASSISTANT_SESSION_LINK_REL && link.target.kind === 'session')
    .map((link) => (link.target.kind === 'session' ? link.target.sessionId : ''));
  assert.deepEqual(assistantLinks2, ['host-group-2-main']);
  assert.equal(assistantReads, 1);
  assert.equal(cardReads, 1);
  assert.equal(pendingReads, 1);
  assert.equal(privateReads, 1);

  assistantReads = 0;
  cardReads = 0;
  pendingReads = 0;
  privateReads = 0;
  const desktopList = await entry.listDesktopGroups();
  assert.equal(desktopList.ok, true);
  assert.equal(desktopList.groups.length, 2);
  assert.deepEqual(desktopList.groups.find((group) => group.id === roomId)?.assistantSessionIds, [
    'host-group-main-1',
    'host-group-main-2',
    'host-pending-child',
    'host-private-child',
  ]);
  assert.deepEqual(desktopList.groups.find((group) => group.id === roomId2)?.assistantSessionIds, [
    'host-group-2-main',
  ]);
  assert.equal(assistantReads, 1);
  assert.equal(cardReads, 1);
  assert.equal(pendingReads, 1);
  assert.equal(privateReads, 1);
  const listEntry = findHostIpcEntry('maker:bot-group:list');
  assert.ok(listEntry, 'expected maker:bot-group:list host IPC entry');
  const okVariant = listEntry.result.type === 'oneOf' ? listEntry.result.variants[0]! : listEntry.result;
  assert.equal(checkHostIpcValue(okVariant, desktopList, 'result'), null);
  assert.equal(checkHostIpcValue(listEntry.result, desktopList, 'result'), null);

  entry.stopExecution();
  clock += 60_000;
  const readOnlyDesktopList = await entry.listDesktopGroups();
  assert.equal(readOnlyDesktopList.ok, true);
  assert.equal(readOnlyDesktopList.groups[0]?.assistantSessionIds, undefined);

  const projection = createChatGroupProjection({
    selfId: () => selfId,
    selfDeviceId: () => deviceId,
    assistantActorId: () => assistantId,
    canChooseAssistantComputer: () => true,
    botId: () => undefined,
    localBot: () => undefined,
    actorHome: () => undefined,
    attachmentName: () => 'file',
    attachment: () => ({ id: 'a', name: 'file', type: 'file' } as never),
  });
  const directExec = createHostGroupExecutionEntry(
    { owner: ownerSnapshot, endpoint, deviceId, actorId: selfId, current: () => true, request: async () => [] as never },
    {
      me: me as never,
      assistant: assistantId,
      projection: projection as never,
      controllerRequest: async () => [] as never,
      outboxReceipt: () => undefined,
      rethrowOutboxError: () => {},
      snapshot: async () => snapshotPayload as never,
      controllerSnapshot: async () => snapshotPayload as never,
      controllerDirectSnapshot: async () => snapshotPayload as never,
      feed: { watchRoom: () => {}, watchExecutor: () => () => {}, on: () => () => {} } as never,
      changed: () => {},
      directory: { actors: [], localBot: () => undefined } as never,
      refreshActors: async () => ({ actors: [], localBot: () => undefined }) as never,
      local,
      runtime: { abortLane: async () => {} } as never,
      companion: { isDirectRoom: () => false } as never,
      projects: {
        available: async () => [],
        registered: async () => false,
        repoRoot: async () => null,
        repoOf: async () => null,
        clone: async () => ({ ok: false as const, errorCode: 'UNAVAILABLE', message: 'no' }),
      } as never,
      decidePlan: async () => ({ needsPlan: false, steps: [] }),
    },
  );
  assert.equal(directExec.defaultGroupForSession('host-group-main-1'), roomId);
  assert.equal(directExec.defaultGroupForSession('host-group-main-2'), roomId);
  directExec.dispose();
  entry.dispose();
});
