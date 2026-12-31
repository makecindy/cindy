import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { SHARED_TASK_CAPABILITY, sharedTaskGuestPeer } from '@cindy/device-link';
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
import { assertSharedTaskInvoke, captureSharedTaskPeer, sharedTaskOwnedQueueReferences } from '../../../desktop/src/main/device-link/sharedTaskDispatch.js';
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
import { awaitBackgroundCheckout } from '../../../desktop/src/main/worktree/WorktreeManager.js';
import { normalizeWorkingDirForStorage } from '../../../desktop/src/shared/workingDir.js';
import { resolveProjectsRoot } from '../../../desktop/src/main/mcp-integrations/projectManagementCore.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createInputQueue } from '../agent/input-queue.mjs';
import { createInteractionBroker } from '../agent/interactions.mjs';
import { createHostOrca } from '../agent/orca.js';
import { createHostTaskBusy } from '../agent/session-close.js';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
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
import { startHostProductionOwner } from './production-owner-startup.js';
import { hostAssemblySources } from './wiring/index.js';
import { batchTwoSources, createSessionControlAdmission } from './wiring/services.js';

const entries = HOST_IPC_FAMILIES['wave4-task-sharing'];
const byChannel = (channel: string) => entries.find(entry => entry.channel === channel)!;

async function fixture(context: TestContext, options: { attached?: boolean } = {}) {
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
  const occupancy = options.attached
    ? await admitHostProfile(profile, root, undefined, () => state.held)
    : await admitHostProfile(profile, root, {
        target: profile,
        importSource,
        assertCurrent() {},
        verifyRetirement: async dir => ({
          profile: dir, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused',
        }),
      }, () => state.held);
  if (options.attached) {
    assert.equal(occupancy.admission, null);
  } else {
    assert.ok(occupancy.admission);
  }
  const lease = options.attached ? occupancy.attachedAdmission! : occupancy.admission!;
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
  createHostWorktreeLifecycle(profile);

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
  const sessionControlAdmission = createSessionControlAdmission(
    lease,
    () => state.pending ? null : getActiveDataOwnerPushStamp(),
    () => () => {},
  );
  t.after(() => sessionControlAdmission?.dispose());
  const queue = createInputQueue({
    getMaker: () => maker,
    getOwner: getCurrentDbClientSnapshot,
    hub: eventHub,
    sessionControlAdmission: sessionControlAdmission ?? { profile, current: () => lease },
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
  const agentGraph = { maker };
  const services = {
    eventHub, account: { realm: 'global', authenticated: true }, accountUser: { id: ownerId, name: 'Owner' },
    agentGraph, currentGateway: () => ({ endpoint: '', credential: '' }), listProviders: async () => ({ providers: [provider] }),
    layout: { configDir: layout.configDir }, captureWave4: owners.capture, currentDeviceId: 'host-self',
    runtime: { state: 'ready', owner: ownerId }, profileDir: profile, admission: lease,
    sessionControlAdmission,
    taskWriteAdmission: authority, assertHostIpcWritable: assertWritable,
    inputQueue: queue, hostSessionStop: { busy, ipc: {} }, hostAuxiliaryModels: { ipc: {} },
    hostLog: { warn() {} }, generatedImages: {}, interactionBroker, profileHolds: {},
    ownerBoundary: {}, serverApi, orca,
    targetedConfirmations: confirmations,
    pluginWindowPrompts: windowPrompts,
    readSessionOwnerStamp: getActiveDataOwnerPushStamp,
    captureDocument(context: Parameters<typeof confirmations.captureDocument>[0]) {
      const currentLease = sessionControlAdmission?.current();
      return currentLease && !state.held ? confirmations.captureDocument(context, getActiveDataOwnerPushStamp, currentLease) ?? null : null;
    },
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
  if (options.attached) {
    const startupQueue = { profileHoldGeneration: () => state.generation };
    startHostProductionOwner(complete, {
      current, rotate: async () => ({ changed: false, models: 0 }) as never, im: { official: () => null }, second,
      batch: { realm: () => 'global' } as never,
    }, {
      ownerId, accountEpoch: owner.ownerGeneration, accountRealm: 'global', fallbackRegion: resolveHostRegion,
      startupLease: lease, originalDatabase: getCurrentDbClientSnapshot(), originalGraph: agentGraph,
      readCurrent: () => ({ graph: agentGraph, lease }),
      queue: startupQueue as never,
      worktrees: () => ({}) as never,
      assertWritable,
      registerWave4OwnerPorts: owners.registerOwnerPorts,
      captureWave4: owners.capture,
      onCompensationError: () => {},
      iconPartition: undefined as never,
      orca: orca as never,
      drainHistories: async () => {},
      closeRuntime: async () => {},
      disposeSession: async () => {},
      clearSessionIntent: () => {},
      pinned: () => [] as never,
      markManuallyRenamed: () => {},
      acknowledgeSessionRead: async () => {},
    });
  } else {
    complete({ current, rotate: async () => ({ changed: false, models: 0 }) as never, im: { official: () => null }, second });
  }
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
    root, profile, ownerDir, workDir, storage, settings, proxy, doc, docAbort, db: opened.db, client, lease,
    baseUrl, token, state, interactionBroker, second, service, pluginEntries, queue,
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

test('attached profile lets a member edit and withdraw only their own queued shared task message', async t => {
  const f = await fixture(t, { attached: true });
  const opened = await f.proxy.invoke(byChannel('maker:shared-task'), [{ action: 'open', sessionId: 'lead-http' }], f.doc) as { sharedTaskId: string };
  const snapshot = f.state.snapshots.find(item => item.sharedTaskId === opened.sharedTaskId)!;
  const members = ['one', 'two'].map(name => ({
    memberId: `member-${name}`, accountId: `account-${name}`, displayName: name, status: 'joined',
    version: 1, joinedAt: 1000, deviceIds: [`device-${name}`],
  }));
  snapshot.guests.push(...members);
  snapshot.revision += 1;
  await f.proxy.invoke(byChannel('maker:shared-task'), [{ action: 'state', sessionId: 'lead-http' }], f.doc);
  const [one, two] = members.map(member => {
    const controllerDeviceId = sharedTaskGuestPeer(opened.sharedTaskId, member.memberId, member.deviceIds[0]!);
    const capture = captureSharedTaskPeer(controllerDeviceId);
    assert.ok(capture);
    return {
      capture,
      invoke: <T>(channel: string, args: unknown[], run: () => T) => {
        assertSharedTaskInvoke(capture, { channel, args });
        return runDeviceLinkInvokeContext({ controllerDeviceId, controllerPlatform: 'darwin', channel, sharedTask: capture }, run);
      },
    };
  });
  const id = 'lead-http';
  await f.queue.ensureQueueRestored(id);
  f.queue.setInteractionLock(id, 'hold', true);
  const item = { clientId: 'mine', text: 'first text' };
  await one!.invoke('maker:input:enqueue', [id, item], () => f.queue.enqueue(id, item, undefined, {}));
  await f.queue.enqueue(id, { clientId: 'owner', text: 'owner text' });
  assert.deepEqual(f.queue.projection(id).pendingQueue.map((row: { clientId: string; sharedTaskAuthor?: { memberId: string } }) =>
    [row.clientId, row.sharedTaskAuthor?.memberId]), [['mine', 'member-one'], ['owner', undefined]]);

  const unreachable = () => assert.fail('the request must be refused before it reaches the queue');
  for (const [member, clientId] of [[two!, 'mine'], [one!, 'owner'], [one!, 'absent']] as const) {
    assert.throws(() => member.invoke('maker:input:update-text', [id, clientId, 'changed'], unreachable), /PERMISSION_DENIED/);
    assert.throws(() => member.invoke('maker:input:remove', [id, clientId], unreachable), /PERMISSION_DENIED/);
    assert.deepEqual([...sharedTaskOwnedQueueReferences(member.capture, clientId)], []);
  }
  await one!.invoke('maker:input:update-text', [id, 'mine', 'second text'], () => f.queue.updateText(id, 'mine', 'second text'));
  assert.equal(f.queue.projection(id).pendingQueue[0].text, 'second text');
  await one!.invoke('maker:input:remove', [id, 'mine'], () => f.queue.remove(id, 'mine'));
  assert.deepEqual(f.queue.projection(id).pendingQueue.map((row: { clientId: string }) => row.clientId), ['owner']);
});

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['--no-optional-locks', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function insertDialogueMessage(f: Awaited<ReturnType<typeof fixture>>, sessionId: string, content: string) {
  f.db.prepare('INSERT INTO messages (id, client_id, session_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(`msg-${randomUUID()}`, randomUUID(), sessionId, 'user', content, Date.now());
}

function sessionRow(f: Awaited<ReturnType<typeof fixture>>, sessionId: string) {
  return f.db.prepare('SELECT status, workspace_kind, working_dir, project_dir, worktree_path, orca_role FROM sessions WHERE id = ?')
    .get(sessionId) as { status: string; workspace_kind: string; working_dir: string | null; project_dir: string | null;
      worktree_path: string | null; orca_role: string | null } | undefined;
}

test('attached profile without handover enables collaboration and creates the first worker over real HTTP', async t => {
  const f = await fixture(t, { attached: true });
  git(f.workDir, 'init', '-q', '-b', 'main');
  git(f.workDir, 'config', 'user.email', 'fixture@example.invalid');
  git(f.workDir, 'config', 'user.name', 'fixture');
  git(f.workDir, 'config', 'commit.gpgsign', 'false');
  git(f.workDir, 'commit', '-q', '--allow-empty', '-m', 'seed');
  await f.storage.create({
    id: 'lead-worktree', title: 'Worktree Lead', workDir: f.workDir, workspaceKind: 'project',
    agentKind: 'codex', model: 'gpt-5', providerId: 'openai', permissionMode: 'auto',
  });
  const otherDir = path.join(f.root, 'other-lead');
  fs.mkdirSync(otherDir);
  await f.storage.create({
    id: 'lead-picked', title: 'Picked Lead', workDir: otherDir, workspaceKind: 'project',
    agentKind: 'codex', model: 'gpt-5', providerId: 'openai', permissionMode: 'auto',
  });

  const keep = await f.proxy.invoke(
    byChannel('maker:session:enable-orca'),
    ['lead-http', { workerAgent: 'codex', role: 'developer' }],
    f.doc,
  ) as { teamId: string; workerSessionId: string; workerId: string };
  assert.ok(keep.teamId && keep.workerSessionId && keep.workerId);
  const keepTeam = f.db.prepare('SELECT lead_session_id, status FROM orca_teams WHERE id = ?').get(keep.teamId) as
    { lead_session_id: string; status: string } | undefined;
  assert.deepEqual(keepTeam, { lead_session_id: 'lead-http', status: 'active' });
  const keepWorker = f.db.prepare('SELECT team_id, session_id, worktree_branch FROM orca_workers WHERE id = ?').get(keep.workerId) as
    { team_id: string; session_id: string; worktree_branch: string | null } | undefined;
  assert.deepEqual(keepWorker, { team_id: keep.teamId, session_id: keep.workerSessionId, worktree_branch: null });
  assert.deepEqual(sessionRow(f, keep.workerSessionId), {
    status: 'active', workspace_kind: 'project', working_dir: normalizeWorkingDirForStorage(f.workDir), project_dir: null,
    worktree_path: null, orca_role: 'worker',
  });
  assert.equal(sessionRow(f, 'lead-http')?.orca_role, 'lead');

  const repoPick = await captureProjectRoot(f.workDir);
  const worktree = await f.proxy.invoke(
    byChannel('maker:session:enable-orca'),
    ['lead-worktree', { workerAgent: 'codex', workingDir: f.workDir, worktree: { sourceBranch: 'main' } }],
    { ...f.doc, pickedProject: repoPick },
  ) as { teamId: string; workerSessionId: string; workerId: string };
  const worktreeWorker = f.db.prepare('SELECT team_id, session_id FROM orca_workers WHERE id = ?').get(worktree.workerId) as
    { team_id: string; session_id: string } | undefined;
  assert.deepEqual(worktreeWorker, { team_id: worktree.teamId, session_id: worktree.workerSessionId });
  await awaitBackgroundCheckout(worktree.workerSessionId);
  const worktreeSession = sessionRow(f, worktree.workerSessionId);
  assert.ok(worktreeSession?.working_dir);
  assert.notEqual(worktreeSession.working_dir, normalizeWorkingDirForStorage(f.workDir));
  assert.equal(normalizeWorkingDirForStorage(worktreeSession.worktree_path), worktreeSession.working_dir);
  assert.equal(fs.existsSync(worktreeSession.working_dir), true);
  assert.equal(fs.existsSync(path.join(worktreeSession.working_dir, '.git')), true);
  const branch = git(worktreeSession.working_dir, 'rev-parse', '--abbrev-ref', 'HEAD');
  assert.ok(branch && branch !== 'main');
  assert.equal(git(f.workDir, 'rev-parse', '--verify', `refs/heads/${branch}`), git(worktreeSession.working_dir, 'rev-parse', 'HEAD'));
  assert.equal(worktreeSession.orca_role, 'worker');

  const selectedDir = path.join(f.root, 'selected-repo');
  fs.mkdirSync(selectedDir);
  const selectedPick = await captureProjectRoot(selectedDir);
  const picked = await f.proxy.invoke(
    byChannel('maker:session:enable-orca'),
    ['lead-picked', { workerAgent: 'codex', workingDir: selectedDir }],
    { ...f.doc, pickedProject: selectedPick },
  ) as { teamId: string; workerSessionId: string; workerId: string };
  const pickedWorker = f.db.prepare('SELECT worktree_branch FROM orca_workers WHERE id = ?').get(picked.workerId) as
    { worktree_branch: string | null } | undefined;
  assert.equal(pickedWorker?.worktree_branch, null);
  assert.equal(sessionRow(f, picked.workerSessionId)?.working_dir, normalizeWorkingDirForStorage(selectedDir));
  const history = JSON.parse(fs.readFileSync(path.join(f.profile, 'orca-worker-projects.json'), 'utf8')) as
    { byOwner?: Record<string, string[]> };
  assert.ok(history.byOwner?.['http-sharing-owner']?.includes(selectedDir));
});

test('attached profile creates projects from dialogue tasks at the default and a picked location', async t => {
  const f = await fixture(t, { attached: true });
  const home = path.join(f.root, 'home');
  fs.mkdirSync(home);
  const previousHome = process.env.HOME;
  const previousUserProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = previousUserProfile;
  });
  const defaultRoot = await resolveProjectsRoot(getCurrentDbClientSnapshot()!.client);
  assert.equal(defaultRoot.source, 'default');
  assert.ok(defaultRoot.path.startsWith(f.root));

  const defaultDlg = 'attached-default-dlg';
  const defaultDialogueDir = buildDialogueWorkspaceDir(defaultDlg, Date.now());
  fs.mkdirSync(defaultDialogueDir, { recursive: true });
  fs.writeFileSync(path.join(defaultDialogueDir, 'marker.txt'), 'default-marker');
  fs.writeFileSync(path.join(defaultDialogueDir, '.dialogue-marker'), 'hidden-marker');
  await f.storage.create({
    id: defaultDlg, title: 'Default Dialogue', workDir: defaultDialogueDir, workspaceKind: 'dialogue',
    agentKind: 'codex', model: 'gpt-5', providerId: 'openai', permissionMode: 'auto',
  });
  insertDialogueMessage(f, defaultDlg, 'default-history');
  const defaultCreated = await f.proxy.invoke(
    byChannel('create-project-from-task:create'),
    [{ sessionId: defaultDlg, name: 'DefaultProject', parentDir: defaultRoot.path }],
    f.doc,
  ) as { movedEntries: number; workingDir: string; session: { workingDir: string; projectDir: string | null } };
  const expectedDefault = normalizeWorkingDirForStorage(path.join(defaultRoot.path, 'DefaultProject'))!;
  assert.equal(defaultCreated.movedEntries, 2);
  assert.equal(defaultCreated.workingDir, expectedDefault);
  assert.equal(defaultCreated.session.workingDir, expectedDefault);
  assert.equal(defaultCreated.session.projectDir, null);
  assert.equal(fs.readFileSync(path.join(expectedDefault, 'marker.txt'), 'utf8'), 'default-marker');
  assert.equal(fs.readFileSync(path.join(expectedDefault, '.dialogue-marker'), 'utf8'), 'hidden-marker');
  assert.equal(fs.existsSync(path.join(defaultDialogueDir, 'marker.txt')), false);
  assert.deepEqual(sessionRow(f, defaultDlg), {
    status: 'active', workspace_kind: 'project', working_dir: expectedDefault, project_dir: null,
    worktree_path: null, orca_role: null,
  });
  const defaultMessages = f.db.prepare('SELECT content FROM messages WHERE session_id = ?').all(defaultDlg) as Array<{ content: string }>;
  assert.deepEqual(defaultMessages.map(row => row.content), ['default-history']);

  const customDlg = 'attached-custom-dlg';
  const customDialogueDir = buildDialogueWorkspaceDir(customDlg, Date.now());
  fs.mkdirSync(customDialogueDir, { recursive: true });
  fs.writeFileSync(path.join(customDialogueDir, 'notes.md'), 'custom-content');
  fs.writeFileSync(path.join(customDialogueDir, 'marker.json'), JSON.stringify({ marker: true }));
  await f.storage.create({
    id: customDlg, title: 'Custom Dialogue', workDir: customDialogueDir, workspaceKind: 'dialogue',
    agentKind: 'codex', model: 'gpt-5', providerId: 'openai', permissionMode: 'auto',
  });
  insertDialogueMessage(f, customDlg, 'custom-history');
  const parentDir = path.join(f.root, 'attached-projects');
  fs.mkdirSync(parentDir);
  const parentPick = await captureProjectRoot(parentDir);
  const created = await f.proxy.invoke(
    byChannel('create-project-from-task:create'),
    [{ sessionId: customDlg, name: 'CustomProject', parentDir, remember: true }],
    { ...f.doc, pickedProject: parentPick },
  ) as { movedEntries: number; workingDir: string; session: { workingDir: string; projectDir: string | null } };
  const expectedCustom = normalizeWorkingDirForStorage(path.join(parentDir, 'CustomProject'))!;
  assert.equal(created.movedEntries, 2);
  assert.equal(created.workingDir, expectedCustom);
  assert.equal(created.session.workingDir, expectedCustom);
  assert.equal(created.session.projectDir, null);
  assert.equal(fs.readFileSync(path.join(expectedCustom, 'notes.md'), 'utf8'), 'custom-content');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(expectedCustom, 'marker.json'), 'utf8')), { marker: true });
  assert.equal(fs.existsSync(path.join(customDialogueDir, 'notes.md')), false);
  assert.deepEqual(sessionRow(f, customDlg), {
    status: 'active', workspace_kind: 'project', working_dir: expectedCustom, project_dir: null,
    worktree_path: null, orca_role: null,
  });
  const customMessages = f.db.prepare('SELECT content FROM messages WHERE session_id = ?').all(customDlg) as Array<{ content: string }>;
  assert.deepEqual(customMessages.map(row => row.content), ['custom-history']);
  const rootSetting = JSON.parse(fs.readFileSync(path.join(f.ownerDir, 'projects-root-settings.json'), 'utf8')) as { directory?: string };
  assert.equal(rootSetting.directory, parentDir);
});

test('attached profile rejects collaboration and project creation without a current writable window or picked directory', async t => {
  const f = await fixture(t, { attached: true });
  const rejectedDir = path.join(f.root, 'rejected-repo');
  fs.mkdirSync(rejectedDir);
  const stalePick = await captureProjectRoot(rejectedDir);
  fs.renameSync(rejectedDir, rejectedDir + '-old');
  fs.mkdirSync(rejectedDir);
  await assert.rejects(
    f.proxy.invoke(byChannel('maker:session:enable-orca'), ['lead-http', { workingDir: rejectedDir, workerAgent: 'codex' }], f.doc),
    /PERMISSION_DENIED/,
  );
  await assert.rejects(
    f.proxy.invoke(
      byChannel('maker:session:enable-orca'),
      ['lead-http', { workingDir: rejectedDir, workerAgent: 'codex' }],
      { ...f.doc, pickedProject: stalePick },
    ),
    /PERMISSION_DENIED/,
  );

  const dlgId = 'attached-reject-dlg';
  const dialogueDir = buildDialogueWorkspaceDir(dlgId, Date.now());
  fs.mkdirSync(dialogueDir, { recursive: true });
  fs.writeFileSync(path.join(dialogueDir, 'keep.txt'), 'keep');
  await f.storage.create({
    id: dlgId, title: 'Reject Dialogue', workDir: dialogueDir, workspaceKind: 'dialogue',
    agentKind: 'codex', model: 'gpt-5', providerId: 'openai', permissionMode: 'auto',
  });
  const parentDir = path.join(f.root, 'rejected-parent');
  fs.mkdirSync(parentDir);
  const staleParentPick = await captureProjectRoot(parentDir);
  fs.renameSync(parentDir, parentDir + '-old');
  fs.mkdirSync(parentDir);
  await assert.rejects(
    f.proxy.invoke(byChannel('create-project-from-task:create'), [{ sessionId: dlgId, name: 'Unpicked', parentDir }], f.doc),
    /INVALID_PARAMS/,
  );
  assert.equal(fs.existsSync(path.join(parentDir, 'Unpicked')), false);
  await assert.rejects(
    f.proxy.invoke(
      byChannel('create-project-from-task:create'),
      [{ sessionId: dlgId, name: 'Stale', parentDir, remember: true }],
      { ...f.doc, pickedProject: staleParentPick },
    ),
    /PERMISSION_DENIED/,
  );
  assert.equal(fs.existsSync(path.join(parentDir, 'Stale')), false);

  const writableParent = path.join(f.root, 'writable-parent');
  fs.mkdirSync(writableParent);
  const writablePick = await captureProjectRoot(writableParent);
  const teamCount = () => (f.db.prepare('SELECT count(*) AS count FROM orca_teams').get() as { count: number }).count;
  assert.equal(teamCount(), 0);

  f.state.held = true;
  f.state.generation++;
  await assert.rejects(
    f.proxy.invoke(byChannel('maker:session:enable-orca'), ['lead-http', { workerAgent: 'codex' }], f.doc),
    /PRECONDITION_FAILED|WRITER_STILL_RUNNING/,
  );
  await assert.rejects(
    f.proxy.invoke(
      byChannel('create-project-from-task:create'),
      [{ sessionId: dlgId, name: 'Held', parentDir: writableParent, remember: true }],
      { ...f.doc, pickedProject: writablePick },
    ),
    /PRECONDITION_FAILED|WRITER_STILL_RUNNING/,
  );
  assert.equal(fs.existsSync(path.join(writableParent, 'Held')), false);
  assert.equal(teamCount(), 0);
  f.state.held = false;
  f.state.generation++;

  f.state.pending = true;
  await assert.rejects(
    f.proxy.invoke(byChannel('maker:session:enable-orca'), ['lead-http', { workerAgent: 'codex' }], f.doc),
    /OWNER_CHANGED|PRECONDITION_FAILED|PERMISSION_DENIED/,
  );
  await assert.rejects(
    f.proxy.invoke(
      byChannel('create-project-from-task:create'),
      [{ sessionId: dlgId, name: 'Pending', parentDir: writableParent, remember: true }],
      { ...f.doc, pickedProject: writablePick },
    ),
    /OWNER_CHANGED|PRECONDITION_FAILED|PERMISSION_DENIED/,
  );
  assert.equal(fs.existsSync(path.join(writableParent, 'Pending')), false);
  assert.equal(teamCount(), 0);
  f.state.pending = false;

  f.docAbort.abort();
  await assert.rejects(
    f.proxy.invoke(byChannel('maker:session:enable-orca'), ['lead-http', { workerAgent: 'codex' }], f.doc),
    /AbortError|aborted|PRECONDITION_FAILED|PERMISSION_DENIED/,
  );
  await assert.rejects(
    f.proxy.invoke(
      byChannel('create-project-from-task:create'),
      [{ sessionId: dlgId, name: 'Lost', parentDir: writableParent, remember: true }],
      { ...f.doc, pickedProject: writablePick },
    ),
    /AbortError|aborted|PRECONDITION_FAILED|PERMISSION_DENIED/,
  );
  assert.equal(fs.existsSync(path.join(writableParent, 'Lost')), false);
  assert.equal(teamCount(), 0);
  assert.equal(fs.readFileSync(path.join(dialogueDir, 'keep.txt'), 'utf8'), 'keep');
  assert.equal(sessionRow(f, dlgId)?.workspace_kind, 'dialogue');
});
