import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { REMOTE_AGENT_CHANNEL, REMOTE_RESOURCE_GET_CHANNEL, type RemoteResourceGetRequest } from '@cindy/device-link';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_FAMILIES, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import type { ProviderView } from '@cindy/model-providers';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { writeTestCindyPackage } from '../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { createGhostCardRemoteProvider } from '../../../desktop/src/main/cindy-brain/cardRemoteResource.js';
import { getGhostCard, upsertGhostCard } from '../../../desktop/src/main/cindy-brain/cardStoreDb.js';
import { GhostGrantConfirmBridge } from '../../../desktop/src/main/cindy-brain/ghostGrantConfirmBridge.js';
import { createGhostKvStore } from '../../../desktop/src/main/cindy-brain/ghostKvStore.js';
import { configureGhostSnapshotProcess } from '../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { renderMailCard } from '../../../desktop/src/main/cindy-brain/mailCards.js';
import { handleGhostModelsRequest } from '../../../desktop/src/main/cindy-brain/runtime/ghostModelsEndpoint.js';
import { setRemoteBotSessionLookup } from '../../../desktop/src/main/device-link/remoteBotSessionBoundary.js';
import { RemoteResourceRegistry } from '../../../desktop/src/main/device-link/remoteResourceRegistry.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient, getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { readRemoteBotSessionAccess } from '../../../desktop/src/main/localDb/ipc/botRemoteSessionAccess.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { pagePermissionGrants } from '../../../desktop/src/main/mcp-apps/pagePermissions.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import type { GhostPipeEventPush, GhostPipeToolCall } from '../../../desktop/src/shared/ghost.js';
import { findInstalledGhostForDeliveryTarget, installedGhostPhysicalRelId, installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createInputQueue } from '../agent/input-queue.mjs';
import { createWave4PluginInteractionCore } from '../agent/wave4/pluginInteractionCore.js';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.js';
import { createPreparedLinuxCredentialStore } from '../credentials/store.mjs';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostDocumentRegistry } from '../ipc/document-lifetime.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostGhostManager } from '../plugins-installed.js';
import { createHeadlessPluginSandbox } from '../plugins/chromium-sandbox.js';
import { createHostPluginGateway } from '../plugins/gateway.js';
import { createHostPluginRuntime } from '../plugins/runtime.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { createSnapshotProcess } from '../snapshot-process.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';
import { createHostAssemblyContext } from './context.js';
import { wave4PluginInteraction } from './wave4-plugin-interaction.js';
import { hostAssemblySources } from './wiring/index.js';
import { createLiveRuntimePorts, createSessionControlAdmission } from './wiring/services.js';

const entries = HOST_IPC_FAMILIES['wave4-plugin-interaction'];
const lifetime = 'internal:document-lifetime';
const chRemote = 'ghosts:card:get-remote';
const chPending = 'ghosts:card:pending-snapshot';
const chMail = 'ghosts:mail-preview';
const chUsage = 'ghosts:record-view-activation';
const chRoute = 'ghosts:start-task:route';
const chAnswer = 'maker:answer-plugin-call:v1';
const d3Channels = [chRemote, chPending, chMail, chUsage, chRoute, chAnswer] as const;
const mailUrl = 'https://mail.example.com/draft';
const peerId = 'peer-computer';
const localModelRoute = { agentKind: 'codex', providerId: 'provider-local', model: 'codex-local' } as const;
const remoteModelRoute = { agentKind: 'codex', providerId: 'provider-remote', model: 'codex-remote', agentDeviceId: peerId } as const;
const localProviderViews = [{
  id: 'provider-local', name: 'Local Provider', source: 'user', connected: true, agents: ['codex'], routing: { codex: { enabled: true } },
  models: { codex: [{ id: 'codex-local', name: 'Local Codex', mode: 'chat', efforts: ['high'] }] },
}] as unknown as ProviderView[];
const remoteProviderViews = [{
  id: 'provider-remote', name: 'Remote Provider', source: 'user', connected: true, remoteInvocationEnabled: true, agents: ['codex'], routing: { codex: { enabled: true } },
  models: { codex: [{ id: 'codex-remote', name: 'Remote Codex', mode: 'chat', efforts: ['high'], remoteInvocationEnabled: true }] },
}] as unknown as ProviderView[];
const mailPayload = {
  accountId: 'acc-1', draftId: 'draft-1', messageId: 'msg-1', from: 'sender@example.test', to: 'reader@example.test',
  cc: '', bcc: '', subject: 'Quarterly Plan', date: '2026-12-17', bodyText: 'Hello team', bodyHtml: '<p>Hello team</p>',
  attachments: [],
};

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] } | undefined;
  trace?.first.splice(0);
  const root = realpathSync.native(await mkdtemp(path.join(tmpdir(), 'plugin-d3-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const priorAppData = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => {
    if (priorAppData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = priorAppData;
  });
  const profile = path.join(root, 'CindyHost', 'global');
  const importSource = path.join(root, 'source');
  await mkdir(profile, { recursive: true });
  await mkdir(importSource);
  const state = {
    held: false,
    generation: 0,
    leaseCurrent: true,
    botAllowed: true,
    peerAccess: true,
    peerEpoch: 1,
    peerOnline: true,
    peerCapsAvailable: true,
    peerCapsThrow: false,
    tamperRef: false,
    routeVerdict: { action: 'route', route: { ...localModelRoute, effort: 'high' }, reason: 'local-match' } as Record<string, unknown>,
    answerOk: true,
    viaQueue: false, created: 0, closed: 0,
    afterCreate: undefined as undefined | (() => void | Promise<void>),
    enterRestore: undefined as undefined | (() => Promise<void>),
    afterRestore: undefined as undefined | (() => Promise<void>),
    answerApproved: true,
    localAgents: ['codex'] as string[],
    onAnswerTool: undefined as (() => void) | undefined,
    onMailTool: undefined as (() => void) | undefined,
    onRemoteInvoke: undefined as (() => void) | undefined,
    afterHandler: undefined as (() => void | Promise<void>) | undefined,
  };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource,
    assertCurrent: () => assert.ok(state.leaseCurrent),
    async verifyRetirement(dir) {
      return { profile: dir, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' };
    },
  }, () => state.held);
  assert.ok(occupancy.admission);
  t.after(occupancy.release);
  configureAppDataDir(root);
  configureUserDataDir(profile);
  const ownerId = 'd3-owner-' + randomUUID().slice(0, 8);
  configureHostOwner({ userDataDir: profile, ownerId });
  commitVolatileAppSession('cloud', ownerId, true);
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const db = await openOwnerDatabase({
    userDataDir: profile, ownerId, isPackaged: false, drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath,
  });
  const client = createDbClientForHandle(db);
  setCurrentDbClient(client, ownerId);
  t.after(async () => { clearCurrentDbClient(client); await client.dispose(); db.db.close(); });
  await mkdir(ownerScopedUserDataPath(), { recursive: true });

  const localSessionId = randomUUID();
  const remoteSessionId = randomUUID();
  const draftCallId = randomUUID();
  const remoteCardCallId = randomUUID();
  const liveCardCallId = randomUUID();
  db.db.prepare('INSERT INTO sessions(id,created_at,updated_at,remote_host_id) VALUES (?,1,1,?)').run(localSessionId, null);
  db.db.prepare('INSERT INTO sessions(id,created_at,updated_at,remote_host_id) VALUES (?,1,1,?)').run(remoteSessionId, peerId);
  setRemoteBotSessionLookup(async (id, kind) => state.botAllowed ? readRemoteBotSessionAccess(id, kind) : 'hidden');
  t.after(() => setRemoteBotSessionLookup(null));

  const readOwner = getActiveDataOwnerPushStamp;
  const owner = readOwner();
  const invalidations = new Set<() => void>();
  const sessionControlAdmission = createSessionControlAdmission(
    occupancy.admission,
    () => isAppSessionBoundaryPending() ? null : readOwner(),
    listener => { invalidations.add(listener); return () => invalidations.delete(listener); },
  );
  assert.ok(sessionControlAdmission);
  t.after(() => sessionControlAdmission.dispose());
  const originalConfirmations = createHostConfirmations({ current: () => state.leaseCurrent });
  t.after(originalConfirmations.close);
  const authority = {
    readOwnerStamp: readOwner,
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
    assertWritable: occupancy.admission.assertCurrent,
    profileHoldGeneration: () => state.generation,
  };
  const instanceId = 'd3-host-' + randomUUID().slice(0, 8);
  const owners = createWave4RuntimeOwners({
    ...authority, profileDir: profile, instanceId, admission: () => occupancy.admission,
    heldReason: () => state.held ? 'held' : null, maker: () => null, orca: () => null,
    captureDocument: (req, lease) => confirmations.captureDocument(req, readOwner, lease),
  });
  const confirmations = owners.bindConfirmations(originalConfirmations);

  configureGhostSnapshotProcess(createSnapshotProcess);
  const manager = createHostGhostManager({ userDataDir: profile, ownerId, trustedSeedRoots: [] });
  t.after(() => manager.disposeNotificationIndex());

  const mailPkg = await writeTestCindyPackage(path.join(root, 'mail-helper.cindy'), {
    schemaVersion: 3, minCindyVersion: '0.1.61', id: 'mail-helper', name: 'Mail Helper', kind: 'chip', version: '1.0.0',
    entry: 'main.js', mail: true, card: {}, panel: { html: 'panel.html' },
    mailReader: { tool: 'preview', hosts: ['mail.example.com'], markRead: true },
    tools: [
      { name: 'preview', description: 'Preview mail', parameters: { type: 'object' } },
      { name: 'submit', description: 'Submit answer', parameters: { type: 'object' } },
    ],
  }, { 'main.js': '', 'panel.html': '<p>Panel</p>' });
  const mailInstalled = await manager.install(mailPkg, { namespace: 'local', uiCapabilityApproved: true });
  assert.ok('ghost' in mailInstalled, JSON.stringify(mailInstalled));
  const mailInstance = installedGhostStoragePart(mailInstalled.ghost);

  const routerPkg = await writeTestCindyPackage(path.join(root, 'task-router.cindy'), {
    schemaVersion: 3, minCindyVersion: '0.1.122-beta', id: 'task-router', name: 'Task Router', kind: 'chip', version: '1.0.0',
    entry: 'main.js', subscribe: { hooks: ['will-start-task'] }, models: { types: ['route'] },
  }, { 'main.js': '' });
  const routerInstalled = await manager.install(routerPkg, { namespace: null, approvedControlPoints: ['will-start-task'] });
  assert.ok('ghost' in routerInstalled, JSON.stringify(routerInstalled));
  const routerInstance = installedGhostStoragePart(routerInstalled.ghost);

  await upsertGhostCard({
    sessionId: localSessionId, callId: draftCallId, ghostId: mailInstance, height: 120, v: 1, updatedAt: 1,
    html: renderMailCard({
      accountId: 'acc-1', draftId: 'draft-1', key: randomUUID(), from: 'sender@example.test', attachments: [],
      state: 'draft', status: 'Ready', sendLabel: 'Send', fromLabel: 'From',
      fields: ['to', 'cc', 'bcc', 'subject', 'body'].map(name => ({ name, label: name, value: name })),
    }),
  });
  await upsertGhostCard({
    sessionId: remoteSessionId, callId: remoteCardCallId, ghostId: 'inbox', height: 320, v: 2, updatedAt: 1,
    html: '<script>evil()</script><p>Remote card body</p>',
  });
  await upsertGhostCard({
    sessionId: localSessionId, callId: liveCardCallId, ghostId: mailInstance, height: 160, v: 1, updatedAt: 1,
    html: '<p>Interactive card</p>',
  });

  const pages = new Map<string, { crash(): void; send(message: unknown): Promise<unknown> }>();
  const cardEvents: GhostPipeEventPush[] = [];
  const pushes: Array<{ channel: string; payload: unknown }> = [];
  const toolCalls: GhostPipeToolCall[] = [];
  const credentials = await createPreparedLinuxCredentialStore({ userDataDir: profile, keyPromise: Promise.resolve(randomBytes(16)) });
  let runtimeRef!: Awaited<ReturnType<typeof createHostPluginRuntime>>;
  const runtime = await createHostPluginRuntime({
    profileDir: profile, ownerId, manager, credentials,
    isProfileHeld: () => state.held, assertWritable: authority.assertWritable,
    getLoginEmail: () => null, getSession: () => undefined,
    requestFileConfirmation: async () => ({ confirmed: false, reason: 'cancelled' }),
    invalidateFileConfirmations() {},
    publish(channel, payload) { pushes.push({ channel, payload }); },
    modelRouteSources: () => ({ localViews: async () => localProviderViews, localAgents: () => state.localAgents }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }),
    createSandbox(ports) {
      return {
        ...createHeadlessPluginSandbox(ports),
        adapter: {
          create(source) {
            const key = installedGhostStoragePart(source);
            let crash: () => void = () => {};
            pages.set(key, { crash: () => crash(), send: message => ports.send(source, message) });
            return {
              load: async () => {},
              destroy() { pages.delete(key); },
              crashForTest: () => crash(),
              onGone(cb) { crash = () => cb({ reason: 'crashed' }); },
            };
          },
        },
        async deliver(key, raw) {
          const payload = raw as GhostPipeToolCall;
          toolCalls.push(payload);
          if (payload.tool === 'preview') {
            state.onMailTool?.();
            return runtimeRef.dispatcher.handleToolResult(key, { callId: payload.callId, ok: true, result: mailPayload }).accepted;
          }
          if (payload.tool === 'submit') {
            const answerResult = state.answerOk
              ? { ok: true as const, result: { echoed: payload.args.value ?? 'ok' } }
              : { ok: false as const, message: 'tool declined' };
            const accepted = runtimeRef.dispatcher.handleToolResult(key, { callId: payload.callId, ...answerResult }).accepted;
            state.onAnswerTool?.();
            return accepted;
          }
          return false;
        },
        acceptGatewayDelivery(key, message) {
          const event = message as { type?: string; name?: string; hookId?: string };
          if (event.type === 'event' && event.name === 'will-start-task' && event.hookId) {
            queueMicrotask(() => {
              void pages.get(key)?.send({ type: 'event-verdict', hookId: event.hookId, ...state.routeVerdict });
            });
            return true;
          }
          if (event.type === 'event' && event.name === 'card-action') {
            cardEvents.push(message as GhostPipeEventPush);
            return true;
          }
          return true;
        },
      };
    },
  });
  runtimeRef = runtime;
  t.after(() => runtime.close());

  const modelStore = createGhostKvStore({ getRootDir: () => runtime.root('ghost-published-models') });
  const published = await handleGhostModelsRequest({
    ghostId: routerInstance, method: 'PUT', isCurrent: () => true, store: modelStore, onChanged() {},
    readBodyText: async () => JSON.stringify({ models: [{ id: 'auto', name: 'Auto', target: { type: 'route' } }] }),
    needs: () => routerInstalled.ghost.manifest.models,
  });
  assert.equal(published.status, 200);
  await runtime.reconcile();

  const liveSession = { id: localSessionId, instanceId: randomUUID(), agentKind: 'pi', workDir: null };
  const maker = createFakeMaker();
  const make = maker.createSession.bind(maker);
  const close = maker.closeSessionIfCurrent.bind(maker);
  maker.createSession = async opts => {
    const next = await make(opts);
    state.created++;
    await state.afterCreate?.();
    return next;
  };
  maker.closeSessionIfCurrent = async (...args) => {
    const result = await close(...args);
    if (result === 'closed') state.closed++;
    return result;
  };
  const getSession = (id: string) => state.viaQueue ? maker.getSession(id) ?? undefined : id === localSessionId ? liveSession as never : undefined;
  const preload = () => make({ id: localSessionId, agentKind: 'pi', model: 'test', workingDir: root, permissionMode: 'ask' });
  const queue = createInputQueue({
    getOwner: getCurrentDbClientSnapshot, getMaker: () => maker, sessionControlAdmission, hub: { publish() {} },
    statDirectory: async () => ({ isDirectory: () => true }),
    async readSession(id: string) {
      const row = db.db.prepare('SELECT id, status, cleared_at AS clearedAt FROM sessions WHERE id=?').get(id);
      assert.ok(row);
      return { ...row, agentKind: 'pi', workingDir: root, model: 'test', permissionMode: 'ask' };
    },
    async admitLocalRoute() {}, async persistMessage() { assert.fail('not a task send'); },
  });
  t.after(() => queue.dispose());

  const pluginGateway = createHostPluginGateway({
    runtime,
    cards: {
      send: () => assert.fail('unexpected card send'),
      writeMessage: () => assert.fail('unexpected writeMessage'),
      publishMessage: () => assert.fail('unexpected publishMessage'),
      async request(sessionId, prompt) {
        assert.equal(sessionId, localSessionId);
        assert.equal(prompt.kind, 'permission');
        return state.answerApproved
          ? { kind: 'permission', behavior: 'allow', permissionUpdates: [] }
          : { kind: 'permission', behavior: 'deny', message: 'denied' };
      },
    },
    profileDir: profile,
    ownerId,
    version: 'test',
    getSession,
    credentials: {
      encrypt: () => assert.fail('unexpected encrypt'),
      decrypt: () => assert.fail('unexpected decrypt'),
      read: () => null,
    },
    requestHostPermission: async () => assert.fail('unexpected host permission'),
    fileConfirmation: new GhostGrantConfirmBridge({ broadcast: () => assert.fail('unexpected broadcast') }),
    pluginDevices: {
      getLocalDeviceId: () => assert.fail('unexpected device id'),
      deviceLabel: () => assert.fail('unexpected label'),
      captureCaller: () => assert.fail('unexpected caller'),
      captureTarget: () => assert.fail('unexpected target'),
      invoke: () => assert.fail('unexpected invoke'),
      withAccountAccess: () => assert.fail('unexpected account access'),
    },
    async restoreSession(id, check) {
      await check();
      if (!state.viaQueue) return getSession(id) ?? assert.fail('missing session');
      await state.enterRestore?.();
      const resolved = await queue.restoreSession(id, check);
      await state.afterRestore?.();
      return resolved;
    },
  });
  t.after(async () => { pagePermissionGrants.clearSession(localSessionId); await pluginGateway.close(); });

  const remoteResources = new RemoteResourceRegistry();
  remoteResources.register(createGhostCardRemoteProvider({
    readCard: getGhostCard,
    authorize: async id => { assert.equal(id, remoteSessionId); },
    captureScope: () => () => state.peerAccess,
    interactions: { dispatch: () => assert.fail('unexpected interaction'), externalLinks: () => true },
  }));
  const deviceStub = {
    canAuthorize: (id: string) => id === peerId && state.peerAccess,
    getRemoteLinkCloseEpoch: () => state.peerEpoch,
    captureRemoteAgentAccess(id: string, read?: boolean) {
      assert.equal(id, peerId);
      const check = () => {
        if (!state.peerAccess || (!read && state.held)) throw new Error('REMOTE_ACCESS_REVOKED');
      };
      return Object.assign(check, {
        assertDeliveryCurrent() {
          if (!state.peerAccess) throw new Error('REMOTE_ACCESS_REVOKED');
        },
      });
    },
    captureOrcaCatalogAuthority: () => () => () => state.peerAccess,
    async listAccountDevices() {
      return {
        devices: [{
          deviceId: peerId, isSelf: false, online: state.peerOnline,
          controlEnabled: true, remoteControlEnabled: true,
        }],
      };
    },
    async invokeGuardedProviderCatalog(peer: string, _args: unknown[], guard?: { assertCurrent?(): void }) {
      assert.equal(peer, peerId);
      guard?.assertCurrent?.();
      return { ok: true, result: { providers: remoteProviderViews } };
    },
    async invokeRemoteAgent(peer: string, channel: string, args: unknown[], options?: { beforeDispatch?(): void }) {
      assert.equal(peer, peerId);
      options?.beforeDispatch?.();
      state.onRemoteInvoke?.();
      if (channel === REMOTE_RESOURCE_GET_CHANNEL) {
        const result = await remoteResources.get({ controllerDeviceId: 'local' }, args[0] as RemoteResourceGetRequest);
        if (state.tamperRef) {
          return { ok: true, result: { ...result, ref: { ...result.ref, id: JSON.stringify([remoteSessionId, 'wrong-call']) } } };
        }
        return { ok: true, result };
      }
      if (channel === REMOTE_AGENT_CHANNEL && (args[0] as { op?: string } | undefined)?.op === 'caps') {
        if (state.peerCapsThrow) throw new Error('PEER_DISCONNECTED');
        return {
          ok: true,
          result: {
            version: 1,
            maxRuns: 4,
            uploadChunkBytes: 65_536,
            maxPayloadBytes: 1_048_576,
            virtualWorkspace: true,
            agents: [{ kind: 'codex', available: state.peerCapsAvailable }],
          },
        };
      }
      throw new Error('Unexpected remote channel ' + channel);
    },
  };

  const liveRuntime = createLiveRuntimePorts({
    lease: () => sessionControlAdmission.current() as ({ assertCurrent(): void; assertDeliveryCurrent(): void } | null),
    holdGeneration: () => state.generation,
    assertWritable: authority.assertWritable,
    device: () => deviceStub as never,
    memory: () => null,
    gateway: () => pluginGateway,
    pluginRevision(plugin, namespace) {
      const ghost = findInstalledGhostForDeliveryTarget(manager.listReadOnly(), {
        ghostId: plugin, ...(namespace ? { namespace } : {}),
      });
      return ghost?.approval.state === 'approved' ? ghost.approval.revision ?? null : null;
    },
    protection: () => null,
  });
  const finishLive = liveRuntime.beginStartup();
  finishLive({ credentials: credentials as never, current: () => state.leaseCurrent });
  t.after(() => liveRuntime.retire());

  const warnings: string[] = [];
  const services = {
    ...liveRuntime.ports,
    account: { realm: 'global' as const },
    admission: occupancy.admission,
    sessionControlAdmission,
    agentGraph: { maker: { getSession, listAvailableAgents: () => state.localAgents } },
    captureWave4: owners.capture,
    currentGateway: () => null,
    hostLog: { warn: (message: string) => { warnings.push(message); context.diagnostic(message); } },
    hostWriteRefusal: () => state.held ? 'held' : null,
    layout,
    listProviders: async () => ({ providers: localProviderViews }),
    plugins: runtime,
    profileDir: profile,
    runtime: { owner: ownerId },
    taskWriteAdmission: authority,
    generatedImages: {}, hostAutoTitle: {}, hostSessionStop: { ipc: {} }, hostAuxiliaryModels: { ipc: {} },
    inputQueue: {}, profileHolds: {}, ownerBoundary: {}, interactionBroker: {},
  };
  const startOwners = await owners.beginStartup();
  startOwners({ current: () => state.leaseCurrent, rotate: async () => assert.fail(), im: { official: () => null } });
  t.after(owners.retire);

  const assembly = createHostAssemblyContext(hostAssemblySources(services as never));
  const bound = wave4PluginInteraction.bind(assembly);
  const wrappedBindings = Object.fromEntries(Object.entries(bound).map(([channel, handler]) => [
    channel,
    async (args: readonly unknown[], request: Parameters<typeof handler>[1]) => {
      const result = await handler(args as unknown[], request);
      await state.afterHandler?.();
      return result;
    },
  ]));
  const route = createHostIpcRoute({
    entries, instanceId, readOwnerStamp: readOwner, assertWritable: authority.assertWritable, bindings: wrappedBindings,
  });
  const token = randomUUID();
  const server = createHostServer({
    token, instanceId, ipcRoute: route, events: createEventHub(), isOwnerReady: () => true,
    readSessionOwnerStamp: readOwner,
    connectController(caller: string, send: () => boolean) {
      const stop = confirmations.connect(caller, send);
      const register = stop.registerDocument;
      return Object.assign(stop, { registerDocument: (id: string, deliver: () => boolean) => register(id, owner, deliver) });
    },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const url = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;

  async function openWindow() {
    const doc = randomUUID();
    const connection = randomUUID();
    const headers = {
      authorization: 'Bearer ' + token,
      'x-cindy-host-instance': instanceId,
      'x-cindy-model-connection': connection,
      'x-cindy-host-owner': owner.dataOwnerId!,
      'x-cindy-host-owner-generation': String(owner.ownerGeneration),
    };
    const post = (channel: string, body: object, signal?: AbortSignal, document = doc, contractHash?: string) => fetch(
      url + '/api/ipc/' + encodeURIComponent(channel),
      {
        method: 'POST',
        headers: {
          ...headers,
          'x-cindy-ipc-document': document,
          'content-type': 'application/json',
          'x-cindy-ipc-contract': contractHash ?? hostIpcFingerprint(entries.find(e => e.channel === channel) ?? entries[0]),
        },
        body: JSON.stringify({ ...body, owner }),
        signal,
      },
    );
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({
      confirmations: true,
      open: (query, signal) => fetch(url + '/events' + query, { headers, signal }),
      onError: ready.reject,
      onEvent() {},
      onState(s) { if (s.status === 'connected') ready.resolve(); },
    });
    t.after(() => stream.stop());
    await ready.promise;
    const opened = await post(lifetime, { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    const ticket = (await opened.json()).result;
    return {
      doc,
      headers,
      ticket,
      post,
      invoke: (channel: string, args: unknown[], signal?: AbortSignal) => post(channel, { args, documentTicket: ticket }, signal),
      retire: () => post(lifetime, { operation: 'retire', ticket }),
    };
  }

  return {
    state, root, profile, db: db.db, ownerId, owner, manager, runtime, pluginGateway, services, route, openWindow,
    localSessionId, remoteSessionId, draftCallId, remoteCardCallId, liveCardCallId, mailInstance, routerInstance,
    mailInstalled, pages, cardEvents, pushes, toolCalls, warnings, liveSession, maker, preload,
    invalidateSessionLease: () => invalidations.forEach(fn => fn()),
  };
}

function usageEventCount(db: { prepare(sql: string): { get(...args: unknown[]): unknown } }, callId?: string) {
  if (callId) {
    return (db.prepare('SELECT COUNT(*) AS count FROM plugin_usage_events WHERE call_id=?').get(callId) as { count: number }).count;
  }
  return (db.prepare('SELECT COUNT(*) AS count FROM plugin_usage_events').get() as { count: number }).count;
}

function viewPayload(f: Awaited<ReturnType<typeof fixture>>, eventId = randomUUID()) {
  const approval = f.mailInstalled.ghost.approval;
  assert.equal(approval.state, 'approved');
  return {
    eventId,
    instanceId: f.mailInstance,
    kind: 'panel',
    source: 'user',
    owner: f.owner,
    revision: approval.revision,
  };
}

test('all six D3 channels enforce native document authentication, reject remote callers and cross-window tickets, and validate contracts and params', async t => {
  const f = await fixture(t);
  const a = await f.openWindow();
  const b = await f.openWindow();
  const sampleArgs: Record<typeof d3Channels[number], unknown[]> = {
    [chRemote]: [peerId, f.remoteSessionId, f.remoteCardCallId],
    [chPending]: [],
    [chMail]: [f.localSessionId, mailUrl, false],
    [chUsage]: [viewPayload(f)],
    [chRoute]: [f.routerInstance, { modelId: 'auto', text: 'plan', attachmentCount: 0, route: localModelRoute }],
    [chAnswer]: [f.localSessionId, { plugin: 'mail-helper', namespace: 'local', tool: 'submit', args: { value: 'hi' } }],
  };
  for (const channel of d3Channels) {
    const args = sampleArgs[channel];
    assert.equal((await a.post(channel, { args })).status, 403, channel + ' without ticket');
    assert.equal((await f.route.handle({ channel, caller: 'device', headers: a.headers, body: { args, owner: f.owner } })).status, 403, channel + ' device caller');
    assert.equal((await b.post(channel, { args, documentTicket: a.ticket })).status, 403, channel + ' cross-window ticket');
    assert.notEqual((await a.post(channel, { args, documentTicket: a.ticket }, undefined, a.doc, '0000000000000000')).status, 200, channel + ' bad fingerprint');
  }
  assert.equal((await a.invoke(chRemote, [123, f.remoteSessionId, f.remoteCardCallId])).status, 400);
  assert.equal((await a.invoke(chRemote, ['', f.remoteSessionId, f.remoteCardCallId])).status, 400);
  assert.equal((await a.invoke(chMail, [f.localSessionId, 123, true])).status, 400);
  assert.equal((await a.invoke(chUsage, [{ instanceId: f.mailInstance, kind: 'unknown', eventId: randomUUID() }])).status, 400);
  assert.equal((await a.invoke(chRoute, ['', {}])).status, 400);
  assert.equal((await a.invoke(chAnswer, [f.localSessionId, { plugin: 'mail-helper', tool: 'submit', extra: 1 }])).status, 400);
});

test('remote card fetch sanitizes HTML and guards dispatch while mail preview honors readWhenFalseAt during hold and links drafts', async t => {
  const f = await fixture(t);
  const a = await f.openWindow();

  const remoteOk = await a.invoke(chRemote, [peerId, f.remoteSessionId, f.remoteCardCallId]);
  assert.equal(remoteOk.status, 200);
  const remoteCard = (await remoteOk.json()).result;
  assert.equal(remoteCard.card.ghostId, 'inbox');
  assert.equal(remoteCard.card.height, 320);
  assert.equal(typeof remoteCard.card.revision, 'string');
  assert.equal(remoteCard.card.externalLinks, true);
  assert.ok(!String(remoteCard.card.html).includes('<script>'));
  assert.ok(String(remoteCard.card.html).includes('Remote card body'));

  f.state.tamperRef = true;
  assert.notEqual((await a.invoke(chRemote, [peerId, f.remoteSessionId, f.remoteCardCallId])).status, 200);
  f.state.tamperRef = false;

  f.state.onRemoteInvoke = () => { f.state.peerEpoch++; };
  assert.notEqual((await a.invoke(chRemote, [peerId, f.remoteSessionId, f.remoteCardCallId])).status, 200);
  f.state.onRemoteInvoke = undefined;

  assert.notEqual((await a.invoke(chRemote, [peerId, f.localSessionId, f.remoteCardCallId])).status, 200);

  f.state.held = true;
  f.state.generation++;
  assert.notEqual((await a.invoke(chRemote, [peerId, f.remoteSessionId, f.remoteCardCallId])).status, 200);
  const probeWhileHeld = await a.invoke(chMail, [f.localSessionId, mailUrl, false]);
  assert.equal(probeWhileHeld.status, 200);
  assert.deepEqual((await probeWhileHeld.json()).result, { supported: true });
  assert.equal(f.toolCalls.length, 0);
  assert.notEqual((await a.invoke(chMail, [f.localSessionId, mailUrl, true, true])).status, 200);
  f.state.held = false;

  const previewOk = await a.invoke(chMail, [f.localSessionId, mailUrl, true, true]);
  assert.equal(previewOk.status, 200);
  const preview = (await previewOk.json()).result;
  assert.equal(preview.supported, true);
  assert.equal(preview.message.subject, 'Quarterly Plan');
  assert.equal(preview.draftCallId, f.draftCallId);
  assert.equal(f.toolCalls.length, 1);

  f.state.botAllowed = false;
  assert.notEqual((await a.invoke(chMail, [f.localSessionId, mailUrl, true])).status, 200);
  f.state.botAllowed = true;

  f.state.onMailTool = () => { f.db.prepare('UPDATE sessions SET cleared_at=5 WHERE id=?').run(f.localSessionId); };
  assert.notEqual((await a.invoke(chMail, [f.localSessionId, mailUrl, true])).status, 200);
  f.state.onMailTool = undefined;
});

test('card pending snapshot mounts the live card delivery tracker and reflects real pending flights, ack transitions and retirement', async t => {
  const f = await fixture(t);
  const a = await f.openWindow();
  const initial = await a.invoke(chPending, []);
  assert.equal(initial.status, 200);
  assert.deepEqual((await initial.json()).result, {});

  assert.equal((await a.retire()).status, 200);
  assert.notEqual((await a.invoke(chPending, [])).status, 200);

  const b = await f.openWindow();
  assert.equal((await b.invoke(chPending, [])).status, 200);

  const core = createWave4PluginInteractionCore({
    profileDir: f.profile,
    admission: f.services.taskWriteAdmission,
    lease: () => f.services.sessionControlAdmission.current(),
    isHeldForDesktop: () => f.state.held,
    plugins: () => f.runtime,
    device: () => null,
    gateway: () => f.pluginGateway,
    capturePluginAnswer: f.services.capturePluginAnswer,
    getLiveSession: id => f.services.agentGraph.maker.getSession(id),
    localViews: async () => localProviderViews,
    localAgents: () => f.state.localAgents,
    pluginBaseUrl: () => 'https://example.invalid',
    warn: () => {},
  });
  const localProfile = realpathSync.native(await mkdtemp(path.join(tmpdir(), 'plugin-d3-cards-')));
  t.after(() => rm(localProfile, { recursive: true, force: true }));
  const cardsManager = createHostGhostManager({ userDataDir: localProfile, ownerId: f.ownerId, trustedSeedRoots: [] });
  t.after(() => cardsManager.disposeNotificationIndex());
  const pkg = await writeTestCindyPackage(path.join(localProfile, 'card.cindy'), {
    schemaVersion: 3, minCindyVersion: '0.1.61', id: 'card-live', name: 'Card Live', kind: 'chip', version: '1.0.0',
    entry: 'main.js', card: {}, tools: [{ name: 'echo', description: 'Echo', parameters: { type: 'object' } }],
  }, { 'main.js': '' });
  const installed = await cardsManager.install(pkg, { namespace: 'local', uiCapabilityApproved: true });
  assert.ok('ghost' in installed);
  const cardGhostId = installedGhostStoragePart(installed.ghost);
  const cardPages: Array<{ crash(): void; send(message: unknown): Promise<unknown> }> = [];
  const cardSent: GhostPipeEventPush[] = [];
  const cardSentGate = Promise.withResolvers<void>();
  const cardPushes: Array<{ channel: string; payload: unknown }> = [];
  const cardRuntime = await createHostPluginRuntime({
    profileDir: f.profile, ownerId: f.ownerId, manager: cardsManager,
    credentials: { read: () => null, write() {}, remove: () => true },
    isProfileHeld: () => f.state.held, assertWritable: f.services.taskWriteAdmission.assertWritable,
    getLoginEmail: () => null, getSession: () => undefined,
    requestFileConfirmation: async () => ({ confirmed: false, reason: 'cancelled' }),
    invalidateFileConfirmations() {},
    publish(channel, payload) { cardPushes.push({ channel, payload }); },
    modelRouteSources: () => ({ localViews: async () => localProviderViews, localAgents: () => f.state.localAgents }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }),
    createSandbox(ports) {
      return {
        ...createHeadlessPluginSandbox(ports),
        adapter: {
          create(source) {
            let crash: () => void = () => {};
            cardPages.push({ crash: () => crash(), send: message => ports.send(source, message) });
            return { load: async () => {}, destroy() {}, crashForTest: () => crash(), onGone(cb) { crash = () => cb({ reason: 'crashed' }); } };
          },
        },
        acceptGatewayDelivery(key, message) {
          assert.equal(key, cardGhostId);
          cardSent.push(message as GhostPipeEventPush);
          cardSentGate.resolve();
          return true;
        },
      };
    },
  });
  t.after(() => cardRuntime.close());
  const mounted = core.mountCardsForRuntime(cardRuntime);
  t.after(() => core.disposeCardsForRuntime(cardRuntime));
  const targetCall = randomUUID();
  await upsertGhostCard({
    sessionId: f.localSessionId, callId: targetCall, ghostId: cardGhostId, height: 120, v: 1, updatedAt: 1,
    html: '<p>Live card</p>',
  });
  const docs = createHostDocumentRegistry();
  const docScope = { document: 'doc-card', instance: 'inst-card', owner: f.owner };
  const docTicket = docs.control(docScope, 'open', Date.now(), undefined, undefined);
  assert.equal(typeof docTicket, 'string');
  const docAbort = new AbortController();
  const registration = { document: 'doc-card', connection: Symbol('conn-card'), owner: f.owner, signal: docAbort.signal };
  const grant = { registration, signal: docAbort.signal, assertCurrent() {}, assertBeforeCommit() {} };
  const reqCtx = {
    caller: 'local' as const, callerDocument: 'doc-card', owner: f.owner, signal: docAbort.signal,
    assertCallerAuthorized() {}, registerReplyCheck() {},
  };
  docs.bind(reqCtx, docScope, docTicket, () => true, true, []);
  const flight = mounted.action(reqCtx as never, grant, [targetCall, 'send']);
  await cardSentGate.promise;
  assert.equal(cardSent.length, 1);
  const sentEvent = cardSent[0] as Extract<GhostPipeEventPush, { name: 'card-action' }>;
  const clickId = sentEvent.clickId;
  assert.ok(clickId);
  const liveSnapshot = mounted.snapshot(reqCtx as never, grant) as Record<string, { clickId: string; actionId: string; phase: string }>;
  assert.equal(liveSnapshot[targetCall]?.clickId, clickId);
  assert.equal(liveSnapshot[targetCall]?.actionId, 'send');
  assert.equal(liveSnapshot[targetCall]?.phase, 'pending');
  assert.ok(cardPushes.some(item => item.channel === 'ghosts:card-pending'));

  await cardPages[0].send({ type: 'card-action-ack', clickId, callId: targetCall, status: 'accepted' });
  const acceptedSnapshot = mounted.snapshot(reqCtx as never, grant) as Record<string, { phase: string }>;
  assert.equal(acceptedSnapshot[targetCall]?.phase, 'pending');

  await cardPages[0].send({ type: 'card-action-ack', clickId, callId: targetCall, status: 'done' });
  assert.equal((await flight).ok, true);
  cardPages[0].crash();
  assert.deepEqual(mounted.snapshot(reqCtx as never, grant), {});
});

test('view activation persists idempotent SQLite usage and rejects hold, retired page, manifest tamper and owner switch', async t => {
  const f = await fixture(t);
  const a = await f.openWindow();
  const eventId = randomUUID();

  assert.equal(usageEventCount(f.db), 0);
  const first = await a.invoke(chUsage, [viewPayload(f, eventId)]);
  assert.equal(first.status, 200);
  assert.equal(usageEventCount(f.db, eventId), 1);

  const duplicate = await a.invoke(chUsage, [viewPayload(f, eventId)]);
  assert.equal(duplicate.status, 200);
  assert.equal(usageEventCount(f.db, eventId), 1);

  f.state.held = true;
  f.state.generation++;
  const heldEventId = randomUUID();
  assert.notEqual((await a.invoke(chUsage, [viewPayload(f, heldEventId)])).status, 200);
  assert.equal(usageEventCount(f.db, heldEventId), 0);
  f.state.held = false;

  f.invalidateSessionLease();
  f.state.held = true;
  assert.notEqual((await a.invoke(chUsage, [viewPayload(f)])).status, 200);
  f.state.held = false;

  await writeFile(path.join(f.mailInstalled.ghost.dir, 'ghost.json'), '{corrupt-json');
  const tamperedEventId = randomUUID();
  assert.notEqual((await a.invoke(chUsage, [viewPayload(f, tamperedEventId)])).status, 200);
  assert.equal(usageEventCount(f.db, tamperedEventId), 0);
  assert.equal(usageEventCount(f.db), 1);

  assert.equal((await a.retire()).status, 200);
  assert.notEqual((await a.invoke(chUsage, [viewPayload(f)])).status, 200);
});

test('start-task route resolves local and guarded remote routes, fails closed on peer loss, records usage and honors reply checks', async t => {
  const f = await fixture(t);
  const a = await f.openWindow();
  const point = { modelId: 'auto', text: 'Ship D3', attachmentCount: 0, route: localModelRoute };

  const localRes = await a.invoke(chRoute, [f.routerInstance, point]);
  assert.equal(localRes.status, 200);
  const localBody = (await localRes.json()).result;
  assert.equal(localBody.outcome, 'routed');
  assert.equal(localBody.route.model, 'codex-local');
  assert.equal(localBody.modelName, 'Local Codex');
  assert.equal(usageEventCount(f.db), 1);

  f.state.routeVerdict = { action: 'allow' };
  const keptRes = await a.invoke(chRoute, [f.routerInstance, point]);
  assert.equal(keptRes.status, 200);
  assert.equal((await keptRes.json()).result.why, 'no-opinion');
  assert.equal(usageEventCount(f.db), 1);

  f.state.routeVerdict = { action: 'route', route: { ...remoteModelRoute, effort: 'high' }, reason: 'remote-match' };
  const remoteRes = await a.invoke(chRoute, [f.routerInstance, point]);
  assert.equal(remoteRes.status, 200);
  const remoteBody = (await remoteRes.json()).result;
  assert.equal(remoteBody.outcome, 'routed');
  assert.equal(remoteBody.route.agentDeviceId, peerId);
  assert.equal(remoteBody.route.model, 'codex-remote');
  assert.equal(usageEventCount(f.db), 2);

  f.state.peerCapsAvailable = false;
  const unavailableCaps = await a.invoke(chRoute, [f.routerInstance, point]);
  assert.equal(unavailableCaps.status, 200);
  assert.equal((await unavailableCaps.json()).result.why, 'unavailable-route');
  f.state.peerCapsAvailable = true;

  f.state.peerCapsThrow = true;
  const peerFailed = await a.invoke(chRoute, [f.routerInstance, point]);
  assert.equal(peerFailed.status, 200);
  assert.equal((await peerFailed.json()).result.why, 'unavailable-route');
  f.state.peerCapsThrow = false;

  f.state.routeVerdict = { action: 'route', route: { ...localModelRoute, effort: 'high' }, reason: 'after-retire' };
  f.state.afterHandler = async () => { assert.equal((await a.retire()).status, 200); };
  assert.notEqual((await a.invoke(chRoute, [f.routerInstance, point])).status, 200);
  f.state.afterHandler = undefined;
});

test('answer plugin call executes through gateway, survives post-commit hold, rejects pre-commit hold and session changes, and reports slow fs', async t => {
  const f = await fixture(t);
  const a = await f.openWindow();
  const payload = { plugin: 'mail-helper', namespace: 'local', tool: 'submit', args: { value: 'alpha' } };

  const okRes = await a.invoke(chAnswer, [f.localSessionId, payload]);
  assert.equal(okRes.status, 200);
  assert.deepEqual((await okRes.json()).result, { ok: true, result: { echoed: 'alpha' } });

  f.state.answerOk = false;
  const declinedRes = await a.invoke(chAnswer, [f.localSessionId, payload]);
  assert.equal(declinedRes.status, 200);
  assert.deepEqual((await declinedRes.json()).result, { ok: false, message: 'tool declined' });
  f.state.answerOk = true;

  f.state.onAnswerTool = () => { f.state.held = true; f.state.generation++; };
  const postCommitHold = await a.invoke(chAnswer, [f.localSessionId, { ...payload, args: { value: 'beta' } }]);
  assert.equal(postCommitHold.status, 200);
  assert.deepEqual((await postCommitHold.json()).result, { ok: true, result: { echoed: 'beta' } });
  f.state.onAnswerTool = undefined;

  assert.notEqual((await a.invoke(chAnswer, [f.localSessionId, payload])).status, 200);
  f.state.held = false;

  f.db.prepare('UPDATE sessions SET cleared_at=9 WHERE id=?').run(f.localSessionId);
  f.state.onAnswerTool = () => { f.db.prepare('UPDATE sessions SET cleared_at=10 WHERE id=?').run(f.localSessionId); };
  assert.notEqual((await a.invoke(chAnswer, [f.localSessionId, payload])).status, 200);
  f.state.onAnswerTool = undefined;

  const usageEventId = randomUUID();
  assert.equal((await a.invoke(chUsage, [viewPayload(f, usageEventId)])).status, 200);
  assert.equal(usageEventCount(f.db, usageEventId), 1);

  f.services.sessionControlAdmission.dispose();
  assert.notEqual((await a.invoke(chAnswer, [f.localSessionId, payload])).status, 200);

  commitVolatileAppSession('cloud', 'successor-owner', true);
  assert.notEqual((await a.invoke(chAnswer, [f.localSessionId, payload])).status, 200);

  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] } | undefined;
    assert.ok(trace && trace.first.some(ms => ms > 0));
    t.diagnostic('positive fs delay ms=' + Math.max(...trace.first));
  }
});


async function coldAnswer(t: TestContext) {
  const f = await fixture(t);
  f.state.viaQueue = true;
  const a = await f.openWindow();
  const submits = () => f.toolCalls.filter(call => call.tool === 'submit').length;
  const answer = async (window = a, value = 'restore') => {
    const res = await window.invoke(chAnswer, [f.localSessionId, { plugin: 'mail-helper', namespace: 'local', tool: 'submit', args: { value } }]);
    const body = await res.json();
    return { status: res.status, ok: res.status === 200 && body.result?.ok === true, calls: submits(), created: f.state.created, closed: f.state.closed };
  };
  return { f, a, answer, submits, live: () => f.maker.getSession(f.localSessionId) };
}

test('an approved unloaded local session restores on the first rich answer call and delivers once, then stays explicit', async t => {
  const { f, answer, live } = await coldAnswer(t);
  assert.equal(live(), null);
  assert.deepEqual(await answer(), { status: 200, ok: true, calls: 1, created: 1, closed: 0 });
  const restored = live();
  assert.ok(restored);
  assert.deepEqual(await answer(), { status: 200, ok: true, calls: 2, created: 1, closed: 0 });
  assert.equal(live(), restored);
  assert.equal(f.toolCalls.filter(call => call.tool === 'submit').map(call => call.args.value).join(), 'restore,restore');
});

test('a loaded local session keeps answering without creating a new instance', async t => {
  const { f, answer } = await coldAnswer(t);
  await f.preload();
  assert.deepEqual(await answer(), { status: 200, ok: true, calls: 1, created: 0, closed: 0 });
  assert.deepEqual(await answer(), { status: 200, ok: true, calls: 2, created: 0, closed: 0 });
});

for (const change of ['cleared', 'rebuilt'] as const) {
  test('first restoration refuses a ' + change + ' record before delivery and the next explicit call recovers', async t => {
    const { f, answer } = await coldAnswer(t);
    f.state.afterCreate = () => {
      f.db.prepare(change === 'cleared' ? 'UPDATE sessions SET cleared_at=9 WHERE id=?' : 'UPDATE sessions SET created_at=created_at+1 WHERE id=?')
        .run(f.localSessionId);
    };
    const refused = await answer();
    assert.notEqual(refused.status, 200);
    assert.deepEqual([refused.calls, refused.created, refused.closed], [0, 1, 1]);
    f.state.afterCreate = undefined;
    assert.deepEqual(await answer(), { status: 200, ok: true, calls: 1, created: 2, closed: 1 });
  });
}

test('an instance replaced after this request restored it is refused and is never adopted as the restored one', async t => {
  const { f, answer, live } = await coldAnswer(t);
  f.state.afterRestore = async () => {
    f.state.afterRestore = undefined;
    await f.maker.closeSession(f.localSessionId);
    await f.preload();
  };
  const refused = await answer();
  assert.notEqual(refused.status, 200);
  assert.deepEqual([refused.calls, refused.created], [0, 1]);
  const replacement = live();
  assert.ok(replacement);
  assert.deepEqual(await answer(), { status: 200, ok: true, calls: 1, created: 1, closed: 0 });
  assert.equal(live(), replacement);
});

test('concurrent first restorations deliver once; the request that did not create the instance is refused without closing it', async t => {
  const { f, answer, live } = await coldAnswer(t);
  const second = Promise.withResolvers<void>();
  let entered = 0;
  f.state.enterRestore = async () => {
    entered++;
    if (entered === 1) await second.promise;
    else second.resolve();
  };
  const results = await Promise.all([answer(), answer()]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
  assert.deepEqual([f.toolCalls.filter(call => call.tool === 'submit').length, f.state.created, f.state.closed], [1, 1, 0]);
  const restored = live();
  assert.ok(restored);
  f.state.enterRestore = undefined;
  assert.deepEqual(await answer(), { status: 200, ok: true, calls: 2, created: 1, closed: 0 });
  assert.equal(live(), restored);
});

const firstRestoreRefusals: Array<[string, (c: Awaited<ReturnType<typeof coldAnswer>>) => void | Promise<void>, boolean]> = [
  ['a hold', ({ f }) => { f.state.held = true; f.state.generation++; }, true],
  ['an approval withdrawal', async ({ f }) => {
    assert.deepEqual(await f.manager.setEnabled(installedGhostPhysicalRelId(f.mailInstalled.ghost), false), { ok: true });
    await f.runtime.reconcile();
  }, false],
  ['a retired document', async ({ a }) => { assert.equal((await a.retire()).status, 200); }, false],
  ['an account switch', () => { commitVolatileAppSession('cloud', 'successor-owner', true); }, false],
];
for (const [name, change, recovers] of firstRestoreRefusals) {
  test('first restoration is refused before delivery by ' + name, async t => {
    const c = await coldAnswer(t);
    c.f.state.afterCreate = () => change(c);
    const refused = await c.answer();
    assert.notEqual(refused.status, 200);
    assert.deepEqual([refused.calls, refused.created], [0, 1]);
    if (!recovers) return;
    c.f.state.afterCreate = undefined;
    c.f.state.held = false;
    assert.deepEqual(await c.answer(), { status: 200, ok: true, calls: 1, created: c.f.state.created, closed: c.f.state.closed });
    assert.ok(c.live());
  });
}

test('a cold restoration that committed survives a late hold and refuses a late clear without resending', async t => {
  const { f, answer } = await coldAnswer(t);
  f.state.onAnswerTool = () => { f.state.held = true; f.state.generation++; };
  assert.deepEqual(await answer(), { status: 200, ok: true, calls: 1, created: 1, closed: 0 });
  f.state.held = false;
  f.state.onAnswerTool = () => { f.db.prepare('UPDATE sessions SET cleared_at=10 WHERE id=?').run(f.localSessionId); };
  const late = await answer();
  assert.notEqual(late.status, 200);
  assert.deepEqual([late.calls, late.created], [2, 1]);
});

test('remote card fetch reads a card owned by a peer session that has no local session row', async t => {
  const f = await fixture(t);
  const a = await f.openWindow();
  f.db.prepare('DELETE FROM sessions WHERE id=?').run(f.remoteSessionId);
  const res = await a.invoke(chRemote, [peerId, f.remoteSessionId, f.remoteCardCallId]);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.result.card.ghostId, 'inbox');
  assert.match(body.result.card.html, /Remote card body/);
});

test('mail preview reads mail for a session hosted on an SSH remote host', async t => {
  const f = await fixture(t);
  const a = await f.openWindow();
  f.db.prepare('UPDATE sessions SET remote_host_id=? WHERE id=?').run('ssh-host', f.localSessionId);
  const res = await a.invoke(chMail, [f.localSessionId, mailUrl, true, true]);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.result.supported, true);
  assert.equal(body.result.message.subject, 'Quarterly Plan');
});
