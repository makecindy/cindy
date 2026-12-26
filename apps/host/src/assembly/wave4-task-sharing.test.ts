import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { SHARED_TASK_CAPABILITY } from '@cindy/device-link';
import { Maker } from '@cindy/maker-core';
import { captureProjectRoot } from '@cindy/maker-core/at-resources';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_FAMILIES, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE } from '@cindy/maker-shared/interaction';
import {
  getActiveDataOwnerPushStamp,
  ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { createDeviceLinkSettingsStore } from '../../../desktop/src/main/device-link/settings-store.js';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.js';
import { loadAgentInputQueueSnapshot, saveAgentInputQueueSnapshot } from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { buildDialogueWorkspaceDir } from '../../../desktop/src/main/localDb/dialogueWorkspace.js';
import { OwnerSessionStorage } from '../../../desktop/src/main/localDb/sessionStorageAdapter.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createInputQueue } from '../agent/input-queue.mjs';
import { createInteractionBroker } from '../agent/interactions.mjs';
import { createHostOrca } from '../agent/orca.js';
import { createHostTaskBusy } from '../agent/session-close.js';
import { createHostPluginWindowPrompts } from '../agent/wave4/pluginConfirmationsCore.js';
import { createWave4RuntimeOwners, createWave4WindowRegistrar } from '../agent/wave4/runtimeOwners.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { resolveHostRegion } from '../profile-path.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { createHostService } from '../service.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostAssemblyContext } from './context.js';
import { assembleHostFamilies, createHostReplyScopes, HOST_FAMILY_ASSEMBLY } from './manifest.js';
import { hostAssemblySources } from './wiring/index.js';
import { batchTwoSources } from './wiring/services.js';

const entries = HOST_IPC_FAMILIES['wave4-task-sharing'];
const byChannel = (channel: string) => entries.find(entry => entry.channel === channel)!;

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'wave4-task-sharing-')));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const importSource = path.join(root, 'previous');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(importSource);
  const state = {
    held: false,
    generation: 0,
    pending: false,
    online: true,
    linkEpoch: 1,
    serverCalls: [] as Array<{ route: string; method: string }>,
    snapshots: [] as Array<{
      sharedTaskId: string; sessionId: string; ownerAccountId: string; hostDeviceId: string;
      status: string; revision: number; title: string; guests: unknown[];
    }>,
  };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile,
    importSource,
    assertCurrent() {},
    verifyRetirement: async dir => ({
      profile: dir, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused',
    }),
  }, () => state.held);
  assert.ok(occupancy.admission);
  const lease = occupancy.admission;
  t.after(occupancy.release);
  configureUserDataDir(profile);
  configureAppDataDir(root);
  const ownerId = 'http-sharing-owner';
  configureHostOwner({ userDataDir: profile, ownerId });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  const owner = getActiveDataOwnerPushStamp();
  const ownerDir = ownerScopedUserDataPath();
  fs.mkdirSync(ownerDir, { recursive: true });
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const opened = await openOwnerDatabase({
    userDataDir: profile, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath,
  });
  const client = createDbClientForHandle(opened);
  setCurrentDbClient(client, ownerId);
  t.after(async () => { clearCurrentDbClient(client); await client.dispose(); opened.db.close(); });

  const storage = new OwnerSessionStorage({ db: () => client });
  const model = { id: 'gpt-5', name: 'GPT-5', displayName: 'GPT-5', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' };
  const provider = {
    id: 'openai', name: 'OpenAI', source: 'user' as const, connected: true,
    agents: ['codex'], routing: { codex: { authStrategy: 'api-key' } },
    models: { codex: [model], 'claude-code': [], pi: [] },
  };
  const maker = new Maker({
    storage,
    logger: { child() { return this; }, debug() {}, info() {}, warn() {}, error() {} },
    agents: {
      codex: {
        async dispose() {},
        capabilities: { availableModels: [model] },
        async startSession() {
          const stop = Promise.withResolvers<void>();
          return {
            id: '<pending>',
            setInteractionResolver() {},
            async *events() { await stop.promise; },
            async close() { stop.resolve(); },
          };
        },
      },
    },
  } as never);
  t.after(() => maker.shutdown());
  const workDir = path.join(root, 'repo');
  fs.mkdirSync(workDir);
  await storage.create({
    id: 'lead-http', title: 'HTTP Lead', workDir, workspaceKind: 'project',
    agentKind: 'codex', model: model.id, providerId: provider.id, permissionMode: 'auto',
  });
  const eventHub = createEventHub();
  const queue = createInputQueue({
    getMaker: () => maker,
    getOwner: getCurrentDbClientSnapshot,
    hub: eventHub,
    sessionControlAdmission: { profile, current: () => lease },
    loadQueueSnapshot: loadAgentInputQueueSnapshot,
    persistQueueSnapshot: saveAgentInputQueueSnapshot,
    readOwnerStamp: getActiveDataOwnerPushStamp,
    readSession: async (id: string) => storage.get(id),
    sent: () => assert.fail(),
  });
  t.after(() => queue.dispose());
  const orca = createHostOrca({
    profileDir: profile,
    ownerDir,
    current: () => getCurrentDbClientSnapshot()?.client === client,
    getMaker: () => maker,
    input: {
      ...queue,
      profileHoldGeneration: () => state.generation,
      assertOrcaDispatchAllowed: () => { lease.assertCurrent(); },
      isHeldForDesktop: () => state.held,
      profileRouteStartupSignal: () => undefined,
      startPorts: () => ({ buildCreateOptsWithStderr: (opts: unknown) => opts, bindSession() {} }),
      closeRuntime: (id: string) => maker.closeSession(id),
      async send() { return { kind: 'session-dispatch', dispatched: true }; },
    },
    selection: {
      admitLocalRoute: async () => {},
      assertReviewSettingsUnlocked: async () => {},
      pendingSwitches: new Map(),
    },
    modelGroups: {},
    readProviderViews: async () => [provider],
    assertProviderExecutionSupported() {},
    selfDeviceId: () => 'host-self',
    readClaudeApiKey: () => null,
    publish() {},
  } as never);
  await orca.initialize();
  t.after(() => orca.close());

  const assertWritable = () => { lease.assertCurrent(); };
  const authority = {
    readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: () => state.pending,
    assertWritable,
    profileHoldGeneration: () => state.generation,
  };
  const current = () => getActiveDataOwnerPushStamp().ownerGeneration === owner.ownerGeneration && !state.pending;
  const owners = createWave4RuntimeOwners({
    ...authority, profileDir: profile, instanceId: 'sharing-host', admission: () => lease,
    heldReason: () => (state.held ? 'held' : null), maker: () => maker, orca: () => orca,
    captureDocument: (req, original) => confirmations.captureDocument(req, getActiveDataOwnerPushStamp, original),
  });
  t.after(() => owners.retire());
  const confirmations = owners.bindConfirmations(createHostConfirmations({
    current,
    onRegistered: createWave4WindowRegistrar(owners.registerSessionWindow),
  }));
  const settings = createDeviceLinkSettingsStore({
    getUserDataDir: () => profile,
    preserveUnreadable: true,
    withAvailabilityPolicyMutation: async (_scope, run) => run(),
  });
  const crossAccount = {
    getConnectionEpoch: () => state.linkEpoch,
    getStatus: () => (state.online ? 'online' : 'offline'),
    getSelfDeviceId: () => 'host-self',
    hasServerCapability: (cap: string) => cap === SHARED_TASK_CAPABILITY,
  };
  let shareSeq = 0;
  const serverApi = (async (route: string, opts: { method?: string; body?: unknown; beforeDispatch?: () => void }) => {
    opts.beforeDispatch?.();
    state.serverCalls.push({ route, method: opts.method ?? 'GET' });
    if (route === '/api/device-link/shared-tasks' && (!opts.method || opts.method === 'GET')) {
      return { sharedTasks: state.snapshots };
    }
    if (route === '/api/device-link/shared-tasks' && opts.method === 'POST') {
      const body = opts.body as { sessionId: string; title?: string };
      const created = {
        sharedTaskId: `http-share-${++shareSeq}`,
        sessionId: body.sessionId,
        ownerAccountId: ownerId,
        hostDeviceId: 'host-self',
        status: 'active',
        revision: 1,
        title: body.title ?? body.sessionId,
        guests: [],
      };
      state.snapshots.push(created);
      return created;
    }
    const closeMatch = /^\/api\/device-link\/shared-tasks\/([^/]+)\/close$/.exec(route);
    if (closeMatch) {
      const row = state.snapshots.find(s => s.sharedTaskId === closeMatch[1]);
      if (row) row.status = 'closed';
      return { sharedTaskId: closeMatch[1], status: 'closed' };
    }
    const getMatch = /^\/api\/device-link\/shared-tasks\/([^/]+)$/.exec(route);
    if (getMatch) {
      const row = state.snapshots.find(s => s.sharedTaskId === getMatch[1]);
      if (row) return row;
    }
    throw new Error(`Unexpected serverApi route ${route}`);
  }) as never;

  const busy = createHostTaskBusy({
    maker: () => ({ getSession: () => ({ isTurnRunning: () => false, listBackgroundTasks: () => [] }) }),
    queue: {
      isTurnRunning: () => false, isTurnRecovering: () => false, isTurnSettling: () => false,
      isTurnContinuationPending: () => false, hasPendingQueuedWork: () => false, hasQueuedItems: () => false,
    },
    isProvisional: () => false, hasBackgroundActivity: () => false, hasPendingInteraction: () => false,
  });
  const codec = {
    encrypt: (plain: string) => `enc:${Buffer.from(plain, 'utf8').toString('base64url')}`,
    decrypt: (cipher: string) => Buffer.from(cipher.slice(4), 'base64url').toString('utf8'),
  };
  const interactionBroker = createInteractionBroker({ hub: eventHub });
  t.after(() => interactionBroker.dispose());
  const windowPrompts = createHostPluginWindowPrompts({
    confirmations,
    admission: authority,
    lease: () => lease,
    readOwnerStamp: getActiveDataOwnerPushStamp,
  });
  const unbindPrompts = windowPrompts.bindRuntime({
    beginOperation: () => ({ assertCurrent() {}, signal: new AbortController().signal, finish() {} } as never),
    getGhost: () => null,
    installation: () => null,
    modelRouteSources: {} as never,
    ownerScopeKey: () => ownerId,
    isAvailable: () => current(),
  });
  t.after(() => { unbindPrompts(); windowPrompts.close(); });
  const services = {
    eventHub, account: { realm: 'global', authenticated: true }, accountUser: { id: ownerId, name: 'Owner' },
    agentGraph: { maker }, currentGateway: () => ({ endpoint: '', credential: '' }), listProviders: async () => ({ providers: [provider] }),
    layout: { configDir: layout.configDir }, captureWave4: owners.capture, currentDeviceId: 'host-self',
    runtime: { state: 'ready', owner: ownerId }, profileDir: profile, admission: lease,
    taskWriteAdmission: authority, assertHostIpcWritable: assertWritable,
    inputQueue: queue, hostSessionStop: { busy, ipc: {} }, hostAuxiliaryModels: { ipc: {} },
    hostLog: { warn() {} }, generatedImages: {}, interactionBroker, profileHolds: {},
    ownerBoundary: {}, serverApi, orca,
    targetedConfirmations: confirmations,
    pluginWindowPrompts: windowPrompts,
    readSessionOwnerStamp: getActiveDataOwnerPushStamp,
    captureOwnerCredentials: (grant: string) => (grant === 'codec' ? codec : null),
  };
  const second = batchTwoSources(services as unknown as Parameters<typeof batchTwoSources>[0], {
    current,
    appPath: root,
    configDir: layout.configDir,
    listCompanionDevices: async () => [],
    captureSharedTaskTransport: () => ({
      links: { crossAccountConnection: () => crossAccount, closeLink() {} } as never,
      routed: undefined,
      dispatch: { captureInboundController: () => () => true, purgeRevokedController() {}, forgetControllerInvokeState() {} },
      settings,
      getHello: () => ({ platform: process.platform, deviceName: 'Host', appVersion: '1.0.0', remoteControlEnabled: true, remoteDesktopEnabled: false, busy: false, capabilities: [SHARED_TASK_CAPABILITY] }),
      deviceId: () => 'host-self',
      generation: () => state.linkEpoch,
      hasCapability: (cap: string) => cap === SHARED_TASK_CAPABILITY,
      isOnline: () => state.online,
      assertCurrent() { if (!current()) throw new Error('[NOT_FOUND] Host account changed'); },
      bindSharedTaskHandler: () => () => {},
    }),
  } as unknown as Parameters<typeof batchTwoSources>[1]);

  const complete = await owners.beginStartup();
  complete({ current, rotate: async () => ({ changed: false, models: 0 }) as never, im: { official: () => null }, second });
  const sharingFamily = HOST_FAMILY_ASSEMBLY.find(item => item.family === 'wave4-task-sharing')!;
  const pluginConfirmFamily = HOST_FAMILY_ASSEMBLY.find(item => item.family === 'wave4-plugin-confirmations')!;
  assert.ok(sharingFamily);
  assert.ok(pluginConfirmFamily);
  const pluginEntries = HOST_IPC_FAMILIES['wave4-plugin-confirmations']!;
  const allEntries = [...entries, ...pluginEntries];
  const ctx = createHostAssemblyContext(hostAssemblySources(services as never));
  const assembled = assembleHostFamilies([sharingFamily, pluginConfirmFamily], ctx);
  const bindings = { ...assembled['wave4-task-sharing']!, ...assembled['wave4-plugin-confirmations']! };
  const route = createHostIpcRoute({
    instanceId: 'sharing-host',
    entries: allEntries,
    bindings,
    assertWritable,
    captureReplyScope: createHostReplyScopes(ctx, [sharingFamily, pluginConfirmFamily], [], {
      'wave4-task-sharing': entries,
      'wave4-plugin-confirmations': pluginEntries,
    } as never),
    readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: () => state.pending,
  });
  const service = createHostService({
    interactions: interactionBroker,
  } as unknown as Parameters<typeof createHostService>[0]);
  const token = randomUUID();
  const server = createHostServer({
    token,
    instanceId: 'sharing-host',
    events: eventHub,
    isOwnerReady: () => true,
    readSessionOwnerStamp: getActiveDataOwnerPushStamp,
    ipcRoute: route,
    connectController(caller: string, send: () => boolean) {
      const stop = confirmations.connect(caller, send);
      const register = stop.registerDocument;
      return Object.assign(stop, {
        registerDocument: (id: string, deliver: () => boolean) =>
          register(id, owner, Object.assign(deliver, {
            bindWindow: () => ({ windowRole: 'main' as const, connectionGeneration: 1 }),
          })),
      });
    },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  t.after(() => {
    confirmations.close();
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });

  const connectionId = randomUUID();
  const streamHeaders = {
    authorization: `Bearer ${token}`,
    'x-cindy-host-instance': 'sharing-host',
    'x-cindy-model-connection': connectionId,
    'x-cindy-host-owner': owner.dataOwnerId!,
    'x-cindy-host-owner-generation': String(owner.ownerGeneration),
  };
  const ready = Promise.withResolvers<void>();
  const stream = startHostEventStream({
    confirmations: true,
    open: (query, signal) => fetch(`${baseUrl}/events${query}`, { headers: streamHeaders, signal }),
    onError: ready.reject,
    onEvent() {},
    onState(next) { if (next.status === 'connected') ready.resolve(); },
  });
  t.after(() => stream.stop());
  await ready.promise;

  const connAbort = new AbortController();
  const modelConn = { id: connectionId, instance: 'sharing-host', owner, signal: connAbort.signal };
  const proxy = createHostIpcProxy({
    baseUrl, token, instanceId: 'sharing-host',
    readOwner: () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true }),
    isOwnerBoundaryPending: () => state.pending,
    applyAuthState() {},
    modelConnection: () => modelConn,
  });
  const docAbort = new AbortController();
  const doc = { id: randomUUID(), signal: docAbort.signal };
  return {
    root, profile, ownerDir, workDir, storage, settings, proxy, doc, docAbort,
    baseUrl, token, state, interactionBroker, second, service, pluginEntries,
  };
}

test('wave4-task-sharing serves all four channels over real HTTP with pickedProject and denies untrusted or unpicked calls', async t => {
  const f = await fixture(t);
  const setSettings = await f.proxy.invoke(byChannel('shared-task:account'), [{ action: 'settings', guestDelegation: true }], f.doc);
  assert.deepEqual(setSettings, { guestDelegation: true });
  const opened = await f.proxy.invoke(byChannel('maker:shared-task'), [{ action: 'open', sessionId: 'lead-http' }], f.doc) as { sharedTaskId: string };
  assert.equal(opened.sharedTaskId, 'http-share-1');
  const closed = await f.proxy.invoke(byChannel('maker:shared-task'), [{ action: 'close', sharedTaskId: opened.sharedTaskId }], f.doc);
  assert.deepEqual(closed, { ok: true });

  const orcaDir = path.join(f.root, 'orca-http-project');
  fs.mkdirSync(orcaDir);
  const orcaPick = await captureProjectRoot(orcaDir);
  await assert.rejects(
    f.proxy.invoke(byChannel('maker:session:enable-orca'), ['lead-http', { workingDir: orcaDir }], f.doc),
    /PERMISSION_DENIED/,
  );
  const orcaOk = await f.proxy.invoke(
    byChannel('maker:session:enable-orca'),
    ['lead-http', { workingDir: orcaDir, workerAgent: 'codex' }],
    { ...f.doc, pickedProject: orcaPick },
  );
  assert.ok(orcaOk);

  const dlgId = 'http-dlg-1';
  const dlgDir = buildDialogueWorkspaceDir(dlgId, Date.now());
  fs.mkdirSync(dlgDir, { recursive: true });
  fs.writeFileSync(path.join(dlgDir, 'hello.txt'), 'world');
  await f.storage.create({
    id: dlgId, title: 'HTTP Dialogue', workDir: dlgDir, workspaceKind: 'dialogue',
    agentKind: 'codex', model: 'gpt-5', providerId: 'openai', permissionMode: 'auto',
  });
  const parentDir = path.join(f.root, 'http-parent');
  fs.mkdirSync(parentDir);
  const parentPick = await captureProjectRoot(parentDir);
  await assert.rejects(
    f.proxy.invoke(byChannel('create-project-from-task:create'), [{ sessionId: dlgId, name: 'NoPick', parentDir }], f.doc),
    /INVALID_PARAMS/,
  );
  const created = await f.proxy.invoke(
    byChannel('create-project-from-task:create'),
    [{ sessionId: dlgId, name: 'FromHttp', parentDir, remember: true }],
    { ...f.doc, pickedProject: parentPick },
  ) as { movedEntries: number; workingDir: string };
  assert.equal(created.movedEntries, 1);
  assert.equal(fs.readFileSync(path.join(parentDir, 'FromHttp', 'hello.txt'), 'utf8'), 'world');

  const entry = byChannel('shared-task:account');
  const originDenied = await fetch(`${f.baseUrl}/api/ipc/${encodeURIComponent(entry.channel)}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${f.token}`,
      origin: 'http://127.0.0.1',
      'content-type': 'application/json',
      'x-cindy-host-instance': 'sharing-host',
      'x-cindy-ipc-contract': hostIpcFingerprint(entry),
    },
    body: JSON.stringify({ args: [{ action: 'settings' }], owner: getActiveDataOwnerPushStamp() }),
  });
  assert.equal(originDenied.status, 403);

  f.state.held = true;
  f.state.generation++;
  await assert.rejects(
    f.proxy.invoke(byChannel('shared-task:account'), [{ action: 'settings', guestDelegation: false }], f.doc),
    /PRECONDITION_FAILED|WRITER_STILL_RUNNING/,
  );
  f.state.held = false;
  f.state.generation++;

  f.state.online = false;
  const offlineRevoked = await f.proxy.invoke(
    byChannel('shared-task:account'),
    [{ action: 'settings', guestDelegation: false }],
    f.doc,
  );
  assert.deepEqual(offlineRevoked, { guestDelegation: false });
  assert.equal(f.settings.readDeviceLinkSettings(true).sharedTaskGuestDelegation === true, false);
  await assert.rejects(
    f.proxy.invoke(byChannel('shared-task:account'), [{ action: 'owned' }], f.doc),
    /DEVICE_LINK_NOT_CONNECTED/,
  );

  f.state.linkEpoch++;
  f.state.online = true;
  const docA = { id: randomUUID(), signal: new AbortController().signal };
  const docB = { id: randomUUID(), signal: new AbortController().signal };
  const [reconnectedA, reconnectedB] = await Promise.all([
    f.proxy.invoke(byChannel('shared-task:account'), [{ action: 'owned' }], docA),
    f.proxy.invoke(byChannel('shared-task:account'), [{ action: 'settings' }], docB),
  ]);
  assert.equal(Array.isArray(reconnectedA), true);
  assert.deepEqual(reconnectedB, { guestDelegation: false });

  const callsBeforeEncryptedOnly = f.state.serverCalls.length;
  await f.settings.writeDeviceLinkSetting('agentNetEnabled', true);
  await f.settings.writeDeviceLinkSetting('agentNetOnlyEncrypted', true);
  await assert.rejects(
    f.proxy.invoke(byChannel('shared-task:account'), [{ action: 'owned' }], docA),
    /SharedTask network unavailable|INTERNAL|PRECONDITION_FAILED/,
  );
  assert.equal(f.state.serverCalls.length, callsBeforeEncryptedOnly);

  const slow = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { seed: number; first: number[] } | undefined;
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const sample = slow?.first.find(ms => ms > 0);
    assert.ok(sample, 'expected real filesystem delay under CINDY_TEST_SLOW_FS=1');
    t.diagnostic('seed=' + slow!.seed + ' positive_ms=' + sample);
  }
});

test('wave4-task-sharing and wave4-plugin-confirmations mount simultaneously with distinct interactionBroker boundaries and original-window enforcement', async t => {
  const f = await fixture(t);
  let sessionCurrent = true;
  const session: {
    id: string;
    listener: null | ((request: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>);
    setInteractionListener(fn: (request: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>): void;
  } = {
    id: 'lead-http',
    listener: null,
    setInteractionListener(fn) { session.listener = fn; },
  };
  f.interactionBroker.attach(session, session.id, { isCurrent: () => sessionCurrent });

  const abort = new AbortController();
  const pluginInstallDecision = session.listener!({
    requestId: 'req-coexist-plugin',
    kind: 'permission',
    toolName: 'mcp__cindy__ghost_forge_install',
    input: { secretArg: 'host-private-secret' },
    metadata: { hostOwnedConfirmation: 'plugin_install', hiddenMeta: 'internal-only' },
    suggestions: [PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE],
  }, abort.signal);
  await Promise.resolve();

  const sharedProjection = f.second.taskSharing!.sharedTasks!.interaction('req-coexist-plugin');
  assert.deepEqual(sharedProjection, {
    sessionId: 'lead-http',
    kind: 'permission',
    toolName: 'mcp__cindy__ghost_forge_install',
    suggestions: [PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE],
    hostOwnedConfirmation: true,
  });
  assert.equal('request' in (sharedProjection as unknown as Record<string, unknown>), false);
  assert.equal('input' in (sharedProjection as unknown as Record<string, unknown>), false);
  assert.equal('metadata' in (sharedProjection as unknown as Record<string, unknown>), false);
  assert.equal(JSON.stringify(sharedProjection).includes('host-private-secret'), false);
  assert.equal(JSON.stringify(sharedProjection).includes('internal-only'), false);

  const alwaysAllowDecision = {
    kind: 'permission',
    behavior: 'allow',
    permissionUpdates: [PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE],
  };

  await assert.rejects(
    () => f.service('/api/interactions/respond', {
      sessionId: 'lead-http',
      requestId: 'req-coexist-plugin',
      decision: alwaysAllowDecision,
    }, { trustedNativeClient: false }),
    /PERMISSION_DENIED/,
  );

  await assert.rejects(
    () => runDeviceLinkInvokeContext(
      {
        controllerDeviceId: 'guest-peer-1',
        channel: 'maker:interaction:resolve',
        sharedTask: {
          sharedTaskId: 'http-share-1',
          sessionId: 'lead-http',
          memberId: 'member-1',
          accountId: 'guest-acct-1',
          displayName: 'Guest',
          version: 1,
          author: { kind: 'shared_member', memberId: 'member-1', displayName: 'Guest' },
        },
      } as never,
      () => f.service('/api/interactions/respond', {
        sessionId: 'lead-http',
        requestId: 'req-coexist-plugin',
        decision: alwaysAllowDecision,
      }, { trustedNativeClient: true }),
    ),
    /PERMISSION_DENIED/,
  );

  sessionCurrent = false;
  assert.equal(f.second.taskSharing!.sharedTasks!.interaction('req-coexist-plugin'), undefined);
  assert.equal(f.interactionBroker.getPending('req-coexist-plugin'), undefined);
  sessionCurrent = true;
  assert.ok(f.second.taskSharing!.sharedTasks!.interaction('req-coexist-plugin'));
  assert.ok(f.interactionBroker.getPending('req-coexist-plugin'));

  const accepted = await f.service('/api/interactions/respond', {
    sessionId: 'lead-http',
    requestId: 'req-coexist-plugin',
    decision: alwaysAllowDecision,
  }, { trustedNativeClient: true });
  assert.equal(accepted.status, 200);
  assert.deepEqual(accepted.body, { ok: true, accepted: true });
  assert.deepEqual(await pluginInstallDecision, alwaysAllowDecision);
  assert.equal(f.second.taskSharing!.sharedTasks!.interaction('req-coexist-plugin'), undefined);
  assert.equal(f.interactionBroker.getPending('req-coexist-plugin'), undefined);

  const nonPluginDecision = session.listener!({
    requestId: 'req-plain-tool',
    kind: 'permission',
    toolName: 'Bash',
    input: { command: 'ls' },
  });
  await Promise.resolve();
  await assert.rejects(
    () => f.service('/api/interactions/respond', {
      sessionId: 'lead-http',
      requestId: 'req-plain-tool',
      decision: alwaysAllowDecision,
    }, { trustedNativeClient: true }),
    /INVALID_PARAMS/,
  );
  f.interactionBroker.detach('lead-http', 'session_closed');
  await nonPluginDecision;
  assert.equal(f.second.taskSharing!.sharedTasks!.interaction('req-plain-tool'), undefined);

  const formResolveEntry = f.pluginEntries.find(entry => entry.channel === 'ghosts:form:resolve')!;
  assert.deepEqual(
    await f.proxy.invoke(formResolveEntry, [{ requestId: 'unknown-form', answer: { status: 'cancelled' } }], f.doc),
    { handled: false },
  );
  assert.deepEqual(
    await f.proxy.invoke(byChannel('shared-task:account'), [{ action: 'settings' }], f.doc),
    { guestDelegation: false },
  );

  f.docAbort.abort();
  await assert.rejects(
    f.proxy.invoke(byChannel('shared-task:account'), [{ action: 'settings', guestDelegation: true }], f.doc),
    /AbortError|aborted|PRECONDITION_FAILED|PERMISSION_DENIED/,
  );
  await assert.rejects(
    f.proxy.invoke(formResolveEntry, [{ requestId: 'unknown-form', answer: { status: 'cancelled' } }], f.doc),
    /AbortError|aborted|PRECONDITION_FAILED|PERMISSION_DENIED/,
  );
});
