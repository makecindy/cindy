import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { once } from 'node:events';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import { startHostEventStream, type HostWallpaperStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_FAMILIES, checkHostIpcValue, findHostIpcEntry, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { LOCAL_PROFILE_DATA_OWNER_ID } from '../../../desktop/src/main/profile/profileRegistryModel.js';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { ServerApiError } from '../../../desktop/src/main/serverApiClient.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { clearCurrentDbClient, setCurrentDbClient, getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createHostGroupEntry } from '../agent/group-entry.js';
import { createHostGroupChatRequest } from '../agent/group-chat-request.js';
import { createHostGroupToolAuthority } from '../agent/group-execution-local.js';
import { bindHostGroupExecutionRuntime } from '../agent/group-execution-runtime.js';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import { createWave4RuntimeOwners, createWave4WindowRegistrar, receiveHostWindowKey } from '../agent/wave4/runtimeOwners.js';
import { createWave4GroupRoomWindowCapabilities } from './wave4-group-rooms-window.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createEventHub } from '../events.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostAssemblyContext } from './context.js';
import { assembleHostFamilies, createHostReplyScopes, HOST_FAMILY_ASSEMBLY } from './manifest.js';
import { hostAssemblySources } from './wiring/index.js';
import { batchThreeSources } from './wiring/services.js';

const defaultFamily = 'wave4-group-rooms';
const lifetime = 'internal:document-lifetime';

export interface RoomFixtureOptions {
  family?: 'wave4-group-rooms' | 'wave4-cloud-windows';
  mode?: 'cloud' | 'local';
  allowExecutorWarn?: boolean;
  extraEndpoints?: Record<string, string>;
  deviceLink?: Parameters<typeof batchThreeSources>[1]['deviceLink'];
  customizeThird?: (
    third: ReturnType<typeof batchThreeSources>,
    ctx: { profile: string; root: string; ownerId: string },
  ) => ReturnType<typeof batchThreeSources>;
  dispatchExtra?: (ctx: {
    url: string;
    route: string;
    method: string;
    body: Record<string, unknown> | undefined;
    options: Parameters<Parameters<typeof createHostGroupChatRequest>[0]['serverApi']>[1] & { authAdmission?: () => boolean };
    groupId: string;
    self: string;
    person: { id: string; externalId: string; kind: string; name: string };
    bots: Array<{ id: string; kind: string; name: string; externalId: string; homeDeviceId: string }>;
    members: unknown[];
    topicRoot: { id: string; conversationId: string; authorId: string; author: object; origin: string; threadRootId: string | null; seq: string; revision: number; createdAt: string; content: Array<{ type: string; text: string }> };
  }) => Promise<unknown> | unknown;
  onLog?: (event: { outcome: string; channel?: string; errorCode?: string; detail?: unknown }) => void;
}

type Owner = ReturnType<typeof getActiveDataOwnerPushStamp>;
type Stream = { id: string; owner: Owner; instance: string; signal: AbortSignal };
type WindowRole = 'main' | 'secondary';
type Client = {
  ready(port: HostWallpaperStream): void;
  open(doc: { id: string; abort: AbortController }, stream: Stream, owner: Owner, born: number): object | undefined;
};

type Announce = (instanceId: string, parent: NodeJS.Process) => void;
const tokenFor = (issuer: string, subject: string) => {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'none', typ: 'JWT' })}.${encode({ iss: issuer, sub: subject })}.sig`;
};
async function roomKey(instanceId: string, announce: Announce) {
  const relay = spawn(process.execPath, ['-e', 'process.on("message", packet => process.send(packet))'],
    { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const parent = Object.assign(relay, { env: { CINDY_HOST_WINDOW_IPC: '1' } }) as unknown as NodeJS.Process;
  try {
    const hello = once(relay, 'message');
    const pending = receiveHostWindowKey(instanceId, parent);
    assert.deepEqual((await hello)[0], { type: 'cindy-window-ready-v1', instanceId });
    parent.env.CINDY_HOST_WINDOW_IPC = '1';
    announce(instanceId, parent);
    return await pending;
  } finally { relay.disconnect(); }
}

export async function createRoomFixture(context: TestContext, announce: Announce,
  clientFor: (role: WindowRole, deny: () => never) => Client, options: RoomFixtureOptions = {}) {
  const family = options.family ?? defaultFamily;
  const entries = HOST_IPC_FAMILIES[family];
  const mode = options.mode ?? 'cloud';
  const ownerId = mode === 'cloud' ? 'fixture' : LOCAL_PROFILE_DATA_OWNER_ID;
  const issuer = 'https://auth.invalid', instance = 'host-a';
  const token = mode === 'cloud' ? tokenFor(issuer, ownerId) : randomUUID();
  const deny = (): never => assert.fail('Unexpected external operation');
  const t = lifoCleanup(context);
  const root = realpathSync.native(await mkdtemp(path.join(tmpdir(), 'host-rooms-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const prior = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => { if (prior === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR; else process.env.CINDY_HOST_APP_DATA_DIR = prior; });
  const profile = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION ?? 'global');
  const importSource = path.join(root, 'source');
  await mkdir(profile, { recursive: true });
  await mkdir(importSource);
  const state = { held: false, generation: 0, current: true };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent: () => assert.ok(state.current),
    async verifyRetirement(profile) { return { profile, inventory: 'complete', writerPids: [],
      telegram: 'unused', discord: 'unused', feishu: 'unused' }; },
  }, () => state.held);
  assert.ok(occupancy.admission);
  t.after(occupancy.release);
  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profile, ownerId, mode });
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  const client = createDbClientForHandle(opened);
  setCurrentDbClient(client, ownerId);
  t.after(() => { clearCurrentDbClient(client); opened.db.close(); });
  const readOwner = getActiveDataOwnerPushStamp;
  const calls: string[] = [];
  const warnings: string[] = [];
  const events = createEventHub();
  const self = randomUUID(), groupId = randomUUID(), rootId = randomUUID();
  const person = { id: self, externalId: `${issuer}#${ownerId}`, kind: 'human', name: 'Human' };
  const bots = ['one', 'two'].map(externalId => ({ id: randomUUID(), kind: 'bot', name: externalId, externalId, homeDeviceId: 'away' }));
  const actors = [person, ...bots];
  const members = actors.map(actor => ({ ...actor, ownerActorId: self, state: 'joined', guestAccess: 'none',
    accessRevision: 1, role: actor === person ? 'owner' : 'member' }));
  const room = { id: groupId, kind: 'group', name: 'Group', state: 'joined', revision: 1, archived: false };
  const topicRoot = { id: rootId, conversationId: groupId, authorId: self, author: person, origin: 'user',
    threadRootId: null as string | null, seq: '1', revision: 1, createdAt: new Date().toISOString(),
    content: [{ type: 'text', text: 'Topic' }] };
  const threadReply = { ...topicRoot, id: randomUUID(), threadRootId: rootId as string | null, seq: '14' };
  const mainHistory = ['2', '5', '8'].map(seq => ({ ...topicRoot, id: randomUUID(), threadRootId: null as string | null, seq }));
  const messages = [topicRoot, ...mainHistory, threadReply];
  const base = '/conversations/' + groupId;
  const planId = randomUUID();
  const plan = { id: planId, creator_id: self, kind: 'work', status: 'proposed', revision: 1, source_message_id: rootId,
    steps: bots.map(({ id }, position) => ({ position, botId: id, status: 'pending' })) };
  const directId = randomUUID();
  const peer = { id: randomUUID(), externalId: 'peer', kind: 'human', name: 'Peer' };
  const direct = { id: directId, kind: 'direct', name: 'Peer', state: 'joined', revision: 1, archived: false };
  const directMembers = [person, peer].map(actor => ({ ...actor, ownerActorId: actor.id, state: 'joined', role: 'member' }));
  const directMessages = [{ ...topicRoot, id: randomUUID(), conversationId: directId, seq: '3' }];
  const writes: Array<Record<string, unknown>> = [];
  const changes: string[] = [];
  const hooks: {
    retryAt?: number; before?(): void; after?(): void | Promise<void>; snapshot?(): void | Promise<void>;
    read?(route: string): void | Promise<void>;
    preview?(allowedCodes: readonly string[]): unknown;
  } = {};
  const dispatch = (route: string, body: Record<string, unknown>) => {
    calls.push(route);
    if (hooks.retryAt && route.startsWith(base + '/threads?'))
      throw new ServerApiError('RATE_LIMITED', 429, 'deferred', hooks.retryAt);
    if (route === '/me') return { actor: person, deviceId: 'device', capabilities: { companionHome: true,
      workAvailabilityVersion: 1, workNotificationsVersion: 1, independentReplies: 1, groupDiscussionParity: 1,
      groupThreadIndex: 1, messageReaders: 1 } };
    if (route === '/actors') return actors;
    if (route === '/executions/availability') return { items: [] };
    if (route === '/invite-links/preview') return { groupId, name: 'Group', inviterName: 'Ann',
      expiresAt: null, reusable: true, joined: false };
    if (route === base + '/snapshot') return structuredClone({ room, members, messages, cursor: '1',
      reads: [{ thread_key: rootId, read_seq: '11', following: true }] });
    if (route === base + '/members') return members;
    if (route.startsWith(base + '/threads?')) return { threads: [{ replyCount: 1, lastReplySeq: '14',
      lastReplyAt: topicRoot.createdAt, following: true, participated: true, unread: { count: 1, mentioned: false, latestSeq: '14' },
      root: topicRoot, latestReply: threadReply, recentResponders: [] }], hasMore: false };
    if (route.startsWith(base + '/messages?')) {
      const query = new URLSearchParams(route.slice(route.indexOf('?') + 1));
      const threadRootId = query.get('threadRootId');
      if (threadRootId) return messages.filter(message => message.threadRootId === threadRootId).reverse();
      const before = query.get('before'), after = query.get('after');
      const limit = Math.max(1, Math.min(100, Number(query.get('limit') ?? '100') || 100));
      let page = [...mainHistory].sort((a, b) => Number(a.seq) - Number(b.seq));
      if (before !== null) page = page.filter(message => Number(message.seq) < Number(before));
      if (after !== null) page = page.filter(message => Number(message.seq) > Number(after));
      return page.slice(-limit).reverse();
    }
    if (route.endsWith('/readers')) return { messageId: rootId, eligibleCount: 1, readCount: 1, listed: true,
      readers: [{ actorId: self, readAt: topicRoot.createdAt }] };
    if (route.includes('/reactions?')) return [{ actor_id: self }];
    if (route.startsWith(base + '/messages/')) return messages.find(m => route === base + '/messages/' + m.id);
    if (route === base + '/executions') return [];
    if (route === base + '/plans?ids=' + planId) return [structuredClone(plan)];
    if (route === base + '/plans') return [structuredClone(plan)];
    if (route.startsWith(base + '/execution-failures?')) return [];
    if (route === '/conversations/' + directId + '/snapshot') return structuredClone({ room: direct, members: directMembers,
      messages: directMessages, cursor: '1' });
    if (route.startsWith('/conversations/' + directId + '/messages?')) return structuredClone(directMessages).reverse();
    if (route.startsWith('/changes?scope=conversation:' + directId + '&')) {
      return { cursor: new URLSearchParams(route.slice(route.indexOf('?') + 1)).get('after'), changes: [], hasMore: false };
    }
    if (route.startsWith('/changes?scope=conversation:' + groupId + '&')) {
      return { cursor: new URLSearchParams(route.slice(route.indexOf('?') + 1)).get('after'), changes: [], hasMore: false };
    }
    if (route === base + '/plans/' + planId) {
      assert.equal(body.expectedRevision, plan.revision);
      assert.match(String(body.operationId), /^[0-9a-f-]{36}$/);
      plan.revision++;
      return structuredClone(plan);
    }
    if (route === base + '/read') return { following: body.following, readSeq: body.readSeq };
    if (route === base + '/messages') {
      const id = randomUUID();
      const created = { ...topicRoot, id, content: body.content as typeof topicRoot.content, threadRootId: body.threadRootId ? rootId : null };
      messages.push(created);
      if (!created.threadRootId) mainHistory.push(created);
      return { id };
    }
    throw Error('Unexpected route ' + route);
  };
  type ServerApi = Parameters<typeof createHostGroupChatRequest>[0]['serverApi'];
  const serverApi: ServerApi = async <T>(url: string, requestOptions: Parameters<ServerApi>[1]) => {
    await requestOptions.prepareHop?.();
    const resolvedBase = typeof requestOptions.baseUrl === 'function' ? requestOptions.baseUrl() : requestOptions.baseUrl;
    assert.equal(typeof resolvedBase, 'string');
    requestOptions.beforeHop?.(String(resolvedBase));
    const route = url.slice(3);
    const method = requestOptions.method ?? 'GET';
    const body = requestOptions.body as Record<string, unknown> | undefined;
    const mutation = method !== 'GET' && route.startsWith('/conversations');
    if (options.dispatchExtra) {
      const extra = await options.dispatchExtra({
        url, route, method, body, options: requestOptions as Parameters<ServerApi>[1] & { authAdmission?: () => boolean },
        groupId, self, person, bots, members, topicRoot,
      });
      if (extra !== undefined) {
        if (mutation) await hooks.after?.();
        return extra as T;
      }
    }
    if (hooks.preview && (route === '/invite-links/preview' || route === '/public-addresses/preview')) {
      calls.push(route);
      assert.equal(requestOptions.redactErrorDetails, true);
      assert.equal(requestOptions.skipAutoRefresh, true);
      return await hooks.preview(requestOptions.allowedRedactedErrorCodes ?? []) as T;
    }
    if (!mutation) await hooks.read?.(route);
    if (mutation) hooks.before?.();
    requestOptions.beforeDispatch?.();
    if (mutation && route.endsWith('/read') && body && !('following' in body)) {
      assert.equal(requestOptions.transientGatewayRetries, 0);
      assert.equal(requestOptions.skipAutoRefresh, true);
    }
    const value = dispatch(route, body ?? {});
    if (mutation) { writes.push(body ?? {}); await hooks.after?.(); }
    if (route.endsWith('/snapshot')) await hooks.snapshot?.();
    return value as T;
  };
  let ws: WebSocket | undefined;
  let socketServer: WebSocketServer | undefined;
  let entry: ReturnType<typeof createHostGroupEntry> | null = null;
  let endpoint = (): string => assert.fail('Cloud endpoint unavailable');
  if (mode === 'cloud') {
    socketServer = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    t.after(async () => {
      entry?.dispose();
      for (const peer of socketServer!.clients) peer.terminate();
      await new Promise<void>(resolve => socketServer!.close(() => resolve()));
    });
    await once(socketServer, 'listening');
    const address = socketServer.address();
    assert.ok(address && typeof address !== 'string');
    const subscribed = Promise.withResolvers<void>();
    socketServer.on('connection', peer => peer.on('message', bytes => {
      const { type } = JSON.parse(bytes.toString());
      if (type === 'auth') peer.send(JSON.stringify({ type: 'ready', actorId: self }));
      if (type === 'subscribe') subscribed.resolve();
    }));
    endpoint = () => 'http://127.0.0.1:' + address.port;
    const send = createHostGroupChatRequest({ endpoint, serverApi });
    entry = createHostGroupEntry({
      endpoint, token: () => token, openSocket: async url => ws = new WebSocket(url),
      changed: id => changes.push(id), profileHeld: () => state.held, profileHoldGeneration: () => state.generation,
      captureAccess: deny, request: (...args) => send(endpoint(), ...args),
      execution: { deviceId: () => 'device', log: error => subscribed.reject(error),
        bind: scope => bindHostGroupExecutionRuntime(scope, {
          input: { dispatchGroup: deny, isGroupInputLive: deny, stopGroupInput: deny, closeRuntime: deny },
          authority: createHostGroupToolAuthority(key => key), maker: () => null, companionCanClaim: () => false,
          readPrimaryRoute: deny, openDefaults: deny, readLocalActivity: deny, pendingInteraction: deny,
          worktree: createHostWorktreeLifecycle(profile), sessionCreated: deny, sessionPatched: deny,
          decidePlan: deny, translate: key => key, log: { warn: options.allowExecutorWarn ? () => {} : deny },
        }),
      },
    });
    entry.refreshExecution();
    await subscribed.promise;
    assert.equal(entry.executionReady(), true);
  }
  const authority = { readOwnerStamp: readOwner, isOwnerBoundaryPending: isAppSessionBoundaryPending,
    assertWritable: occupancy.admission.assertCurrent, profileHoldGeneration: () => state.generation };
  const owners = createWave4RuntimeOwners({
    ...authority, profileDir: profile, instanceId: instance, admission: () => occupancy.admission,
    heldReason: () => state.held ? 'held' : null,
    captureDocument: (req, lease) => confirmations.captureDocument(req, readOwner, lease),
    maker: () => null, orca: () => null,
  });
  const confirmations = owners.bindConfirmations(createHostConfirmations({
    current: () => state.current,
    onRegistered: createWave4WindowRegistrar(owners.registerSessionWindow, createWave4GroupRoomWindowCapabilities({
      profile, admission: () => occupancy.admission, realm: () => 'global', groupEntry: () => entry,
    })),
  }));
  t.after(confirmations.close);
  t.after(owners.retire);
  await writeFile(path.join(root, 'endpoint.global.json'), JSON.stringify({
    authApiBaseUrl: 'https://auth.invalid', chatApiBaseUrl: 'https://chat.invalid', pluginApiBaseUrl: 'https://plugins.invalid',
    ...options.extraEndpoints,
  }));
  const services = {
    profileDir: profile, runtime: { owner: ownerId }, account: { authenticated: mode === 'cloud', realm: 'global' },
    currentSessionToken: token, accountUser: mode === 'cloud' ? { id: ownerId } : null, admission: occupancy.admission,
    taskWriteAdmission: authority, assertHostIpcWritable: authority.assertWritable, eventHub: events,
    captureWave4: owners.capture, serverApi, hostLog: { warn(msg: string) { warnings.push(msg); context.diagnostic(msg); } },
    inputQueue: { profileHoldGeneration: authority.profileHoldGeneration, isTurnRunning: deny, isTurnRecovering: deny },
    captureMaintenance: deny, hostWriteRefusal: () => state.held ? 'held' : null,
    generatedImages: {}, hostAutoTitle: {}, hostSessionStop: { ipc: {} }, hostAuxiliaryModels: {},
    profileHolds: {}, ownerBoundary: {}, interactionBroker: {},
  } as unknown as Parameters<typeof hostAssemblySources>[0] & Parameters<typeof batchThreeSources>[0];
  const baseThird = batchThreeSources(services, {
    current: () => state.current, layout: { ...layout, configDir: root }, plugins: () => null,
    deviceLink: options.deviceLink,
    groupEntry: () => entry, market: { catalog: deny }, refresh: deny, invalidate: deny, sessionCreated: deny,
    background: deny, getScheduler: deny, codexAuthInjection: deny, idleMaintenance: () => null,
  });
  const third = options.customizeThird ? options.customizeThird(baseThird, { profile, root, ownerId }) : baseThird;
  (await owners.beginStartup())({ current: () => state.current, rotate: deny, im: { official: () => null }, third });
  const ctx = createHostAssemblyContext(hostAssemblySources(services));
  const manifest = HOST_FAMILY_ASSEMBLY.filter(item => item.family === family);
  const bindings = assembleHostFamilies(manifest, ctx)[family];
  const owner = readOwner();
  const ipcRoute = createHostIpcRoute({
    ...(options.onLog && { log: options.onLog }),
    entries, bindings, instanceId: instance, captureReplyScope: createHostReplyScopes(ctx),
    readOwnerStamp: readOwner, assertWritable: ctx.assertWritable,
  });
  const server = createHostServer({ instanceId: instance, token, ipcRoute, events,
    nativeWindowPublicKey: await roomKey(instance, announce), readSessionOwnerStamp: readOwner,
    connectController(caller: string, send: () => boolean) {
      const disconnect = confirmations.connect(caller, send), register = disconnect.registerDocument;
      return Object.assign(disconnect, { registerDocument: (id: string, deliver: () => boolean) => register(id, readOwner(), deliver) });
    } });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });
  const url = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;
  async function window(role: WindowRole) {
    const stream = { instance, owner, id: randomUUID(), signal: new AbortController().signal };
    const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': instance, 'x-cindy-model-connection': stream.id,
      'x-cindy-host-owner': owner.dataOwnerId!, 'x-cindy-host-owner-generation': String(owner.ownerGeneration) };
    const signer = clientFor(role, deny);
    const ready = Promise.withResolvers<void>();
    const events = startHostEventStream({ confirmations: true, wallpaperProgress: {
      owner: readOwner, connection: () => stream, onReady: port => signer.ready(port),
    }, onEvent: deny, onError: ready.reject,
    open: (query, signal) => fetch(url + '/events' + query, { headers, signal }),
    onState: state => { if (state.status === 'connected') ready.resolve(); } });
    t.after(() => events.stop());
    await ready.promise;
    const born = Date.now(), ts = born.toString(16).padStart(12, '0');
    const doc = { id: ts.slice(0, 8) + '-' + ts.slice(8) + '-7' + randomUUID().slice(15), abort: new AbortController() };
    const post = async (channel: string, body: object, document = doc.id, connection: string = stream.id, origin?: string) => {
      const response = await fetch(url + '/api/ipc/' + encodeURIComponent(channel), {
        method: 'POST', headers: { ...headers, ...(origin && { origin }), 'x-cindy-model-connection': connection,
          'x-cindy-ipc-document': document, 'content-type': 'application/json',
          'x-cindy-ipc-contract': hostIpcFingerprint(findHostIpcEntry(channel) ?? entries[0]) },
        body: JSON.stringify({ ...body, owner }),
      });
      const data = await response.json();
      if (data.ok && channel !== lifetime) assert.equal(checkHostIpcValue(findHostIpcEntry(channel)!.result, data.result), null);
      return { status: response.status, body: data };
    };
    const open = { operation: 'open', born, windowBinding: signer.open(doc, stream, owner, born) };
    let ticket: string;
    return { open, post, doc, headers, stream,
      manifest: () => fetch(url + '/control/ipc-manifest', { method: 'POST', headers }),
      room: (channel: string, payload: unknown) => post(channel, { args: [payload], documentTicket: ticket }),
      call: (channel: string, args: unknown[] = []) => post(channel, { args, documentTicket: ticket }),
      async start() {
        const result = await post(lifetime, open);
        assert.equal(result.status, 200, JSON.stringify(result.body));
        ticket = result.body.result;
        return ticket;
      },
      ticket: () => ticket,
      renew: () => post(lifetime, { operation: 'renew', ticket, sent: Date.now() }),
      retire: () => post(lifetime, { operation: 'retire', ticket }),
    };
  }
  calls.length = 0;
  return { window, groupId, directId, rootId, planId, plan, bots, person, issuer, members, hooks, writes, calls, warnings, profile, root, ownerId, self,
    endpoint, baseUrl: url, token, instance, state, services, releaseLease: occupancy.release,
    stop: () => entry?.stopExecution(),
    hold() { state.held = true; state.generation++; entry?.stopExecution(); },
    release() { state.held = false; },
    async push(frame: object) {
      const received = once(ws!, 'message');
      const [client] = socketServer!.clients;
      client.send(JSON.stringify(frame));
      await received;
    },
    revoke(demote = false) { ws?.emit('message', JSON.stringify({ type: 'changes', scope: 'actor:' + self, cursor: '2',
      changes: [{ type: 'membership.changed', entityId: groupId, data: { actorId: self,
        ...(demote ? { role: 'guest', guestAccess: 'none', accessRevision: 2 } : { state: 'removed' }) } }] })); },
    async membershipChange(removed: boolean) {
      const received = once(ws!, 'message');
      const [peer] = socketServer!.clients;
      peer.send(JSON.stringify({ type: 'changes', scope: 'actor:' + self, cursor: '2',
        changes: [{ type: 'membership.changed', entityId: groupId, data: { actorId: self,
          ...(removed ? { state: 'removed' } : { role: 'guest', guestAccess: 'chat', accessRevision: 2 }) } }] }));
      await received;
    },
    async disconnect() { if (!ws) return; const closed = once(ws, 'close'); ws.terminate(); await closed; },
    device: (channel: string, headers: Record<string, string>, body: object) =>
      runDeviceLinkInvokeContext({ controllerDeviceId: 'peer', channel }, () => ipcRoute.handle({
        channel, headers, body, caller: 'device:peer', signal: new AbortController().signal,
      })),
  };
}

export function createPlanFixture(context: TestContext, options?: RoomFixtureOptions) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return createRoomFixture(context, (instanceId, parent) => {
    parent.send!({ type: 'cindy-window-key-v1', instanceId, spki: publicKey.export({ format: 'der', type: 'spki' }).toString('base64url') });
  }, role => {
    let challenge: string | undefined;
    return {
      ready(port) { challenge = port.windowChallenge; },
      open(doc, stream, owner, born) {
        assert.ok(challenge);
        const message = ['cindy-window-open', 1, 2, stream.instance, stream.id, challenge, 1, doc.id, born,
          owner.dataOwnerId, owner.ownerGeneration, role];
        return { version: 1, streamId: stream.id, connectionGeneration: 1, documentId: doc.id, ownerStamp: owner,
          windowRole: role, proof: sign(null, Buffer.from(JSON.stringify(message)), privateKey).toString('base64url') };
      },
    };
  }, options);
}
