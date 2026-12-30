import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { AgentNetWorkerSocket } from '@cindy/agent-net';
import { createPrivateNetwork, generateIdentity, issueCertificate } from '@cindy/agent-net-relay';
import { AgentNetClient } from '@cindy/agent-net-relay/client';
import { PROTOCOL_VERSION, SHARED_TASK_CAPABILITY, sharedTaskGuestPeer } from '@cindy/device-link';
import { Maker } from '@cindy/maker-core';
import { captureProjectRoot } from '@cindy/maker-core/at-resources';
import { createSqliteExclusiveFileLock } from '@cindy/maker-core/runtime-owner-lock';
import {
  commitVolatileAppSession,
  getActiveDataOwnerPushStamp,
  ownerScopedUserDataPath,
} from '../../../../desktop/src/main/appSessionState.js';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import { setSelfHostedRelaySource } from '../../../../desktop/src/main/device-link/selfHostedRelayRouting.js';
import { createSharedTaskClientHandoff } from '../../../../desktop/src/main/device-link/sharedTaskClientHandoff.js';
import { isSessionSharedTaskActive } from '../../../../desktop/src/main/device-link/sharedTaskDispatch.js';
import { runDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { createDeviceLinkSettingsStore } from '../../../../desktop/src/main/device-link/settings-store.js';
import { loadAgentInputQueueSnapshot, saveAgentInputQueueSnapshot } from '../../../../desktop/src/main/localDb/agentInputQueueSnapshots.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { buildDialogueWorkspaceDir } from '../../../../desktop/src/main/localDb/dialogueWorkspace.js';
import { OwnerSessionStorage } from '../../../../desktop/src/main/localDb/sessionStorageAdapter.js';
import { openOwnerDatabase } from '../../../../desktop/src/main/localDb/startupCore.js';
import { configureSqliteVecExtPath } from '../../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { configureAppDataDir, configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { batchTwoSources } from '../../assembly/wiring/services.js';
import { createEventHub } from '../../events.mjs';
import { resolveHostRegion } from '../../profile-path.mjs';
import { hostRuntimeLayout } from '../../runtime-layout.mjs';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { configureHostOwner } from '../claude-auth.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { createInputQueue } from '../input-queue.mjs';
import { createHostOrca } from '../orca.js';
import { createHostTaskBusy } from '../session-close.js';
import { createHostSessionMovePorts } from '../session-move.js';
import type { SharedTaskCutover } from '../shared-task-cutover.js';
import { createHostDeviceLink } from '../../device-link.js';
import { createHostSharedTaskApi } from '../../shared-tasks.js';
import { createHostWorktreeLifecycle } from '../worktree-lifecycle.js';
import { captureSharedTaskNetwork } from '../shared-task-network.js';
import { createHostSharedTaskNetworkPorts } from './sharedTaskSelectionCore.js';
import { captureSharedTaskDeletion } from './deviceOpsBridge.js';
import { createTaskSharingCore, type TaskSharingScope, type TaskSharingTransportSource } from './taskSharingCore.js';

let migratedSchema: Buffer | undefined;

async function setup(context: TestContext) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'task-sharing-core-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
  });
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const importSource = path.join(root, 'retired');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(importSource);
  const state = {
    held: false,
    writable: true,
    generation: 0,
    linkEpoch: 1,
    online: true,
    hasCapability: true,
    transportAlive: true,
    paired: true,
    busySessions: new Set<string>(),
    busyUnavailable: false,
    replyCheck: () => true,
    changed: [] as string[],
    aliasesPublished: 0,
    afterSettingsPublish: undefined as (() => void) | undefined,
    beforeServerRequest: undefined as ((route: string, method: string) => Promise<void> | void) | undefined,
    serverCalls: [] as Array<{ route: string; method: string }>,
    statuses: new Set<(status: string) => void>(),
    nextBind: Promise.withResolvers<void>(),
    nextFailure: Promise.withResolvers<unknown>(),
    bindCount: 0,
    unbindCount: 0,
    closeCount: 0,
    failUnbind: false,
    failClose: false,
    boundHandler: null as ((peer: string, raw: unknown, assertAuthorized: () => void) => Promise<unknown>) | null,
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
  const ownerId = 'sharing-owner-a';
  configureHostOwner({ userDataDir: profile, ownerId });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  const owner = getActiveDataOwnerPushStamp();
  const ownerDir = ownerScopedUserDataPath();
  fs.mkdirSync(ownerDir, { recursive: true });
  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const dbPath = path.join(ownerDir, 'cindy.db');
  if (migratedSchema) fs.writeFileSync(dbPath, migratedSchema);
  const opened = await openOwnerDatabase({
    userDataDir: profile, ownerId, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath,
  });
  migratedSchema ??= opened.db.serialize();
  const client = createDbClientForHandle(opened);
  setCurrentDbClient(client, ownerId);
  t.after(async () => {
    clearCurrentDbClient(client);
    await client.dispose();
    opened.db.close();
  });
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
  const workDir = path.join(root, 'project');
  fs.mkdirSync(workDir);
  await storage.create({
    id: 'lead', title: 'Lead Task', workDir, workspaceKind: 'project',
    agentKind: 'codex', model: model.id, providerId: provider.id, permissionMode: 'auto',
  });
  const events = createEventHub();
  const queue = createInputQueue({
    getMaker: () => maker,
    getOwner: getCurrentDbClientSnapshot,
    hub: events,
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
      assertOrcaDispatchAllowed: () => {
        lease.assertCurrent();
        if (!state.writable) throw new Error('[PRECONDITION_FAILED] Unwritable');
      },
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

  const baseSettings = createDeviceLinkSettingsStore({
    getUserDataDir: () => profile,
    preserveUnreadable: true,
    withAvailabilityPolicyMutation: async (_scope, run) => run(),
  });
  const settings: TaskSharingTransportSource['settings'] = {
    readDeviceLinkSettings: (...args) => baseSettings.readDeviceLinkSettings(...args),
    updateDeviceLinkSetting: async (key, compute, opts, publish) => {
      return baseSettings.updateDeviceLinkSetting(key, compute, opts, (file, serialized) => {
        publish?.(file, serialized);
        state.afterSettingsPublish?.();
      });
    },
  };
  const crossAccount = {
    onStatusChange(listener: (status: string) => void) {
      state.statuses.add(listener);
      return () => state.statuses.delete(listener);
    },
    getConnectionEpoch: () => state.linkEpoch,
    getStatus: () => (state.online ? 'online' : 'offline'),
    getSelfDeviceId: () => 'host-self',
    hasServerCapability: (cap: string) => state.hasCapability && cap === SHARED_TASK_CAPABILITY,
  };
  const transportSource: TaskSharingTransportSource = {
    links: { crossAccountConnection: () => crossAccount, closeLink() {} } as never,
    dispatch: {
      captureInboundController: () => () => true,
      purgeRevokedController() {},
      forgetControllerInvokeState() {},
    },
    settings,
    getHello: () => ({ platform: process.platform, deviceName: 'Host', appVersion: '1.0.0', remoteControlEnabled: true, remoteDesktopEnabled: false, busy: false, capabilities: [SHARED_TASK_CAPABILITY] }),
    deviceId: () => 'host-self',
    generation: () => state.linkEpoch,
    hasCapability: cap => state.hasCapability && cap === SHARED_TASK_CAPABILITY,
    isOnline: () => state.online,
    assertCurrent: () => { if (!state.transportAlive) throw new Error('[NOT_FOUND] Host account changed'); },
    closeConnection: async () => {
      state.closeCount++;
      if (state.failClose) throw new Error('close failed');
    },
    bindSharedTaskHandler: handler => {
      state.bindCount++;
      state.boundHandler = handler;
      state.nextBind.resolve();
      return () => {
        if (state.failUnbind) throw new Error('unbind failed');
        state.unbindCount++;
        if (state.boundHandler === handler) state.boundHandler = null;
      };
    },
  };

  let shareSeq = 0;
  const serverApi = async (route: string, opts: { method?: string; body?: unknown; beforeDispatch?: () => void }) => {
    opts.beforeDispatch?.();
    const method = opts.method ?? 'GET';
    state.serverCalls.push({ route, method });
    await state.beforeServerRequest?.(route, method);
    if (route === '/api/device-link/shared-tasks' && method === 'GET') {
      return { sharedTasks: state.snapshots };
    }
    if (route === '/api/device-link/shared-tasks' && opts.method === 'POST') {
      const body = opts.body as { sessionId: string; title?: string };
      const existing = state.snapshots.find(s => s.sessionId === body.sessionId && s.status === 'active');
      if (existing) return existing;
      const created = {
        sharedTaskId: `share-${++shareSeq}`,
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
    const inviteMatch = /^\/api\/device-link\/shared-tasks\/([^/]+)\/invitations$/.exec(route);
    if (inviteMatch) {
      return { sharedTaskId: inviteMatch[1], invitationToken: 'tok-1', expiresAt: Date.now() + 60_000 };
    }
    const getMatch = /^\/api\/device-link\/shared-tasks\/([^/]+)$/.exec(route);
    if (getMatch) {
      const row = state.snapshots.find(s => s.sharedTaskId === getMatch[1]);
      if (!row) throw new Error('[NOT_FOUND] missing');
      return row;
    }
    throw new Error(`Unexpected serverApi route ${route}`);
  };

  const busyTracker = createHostTaskBusy({
    maker: () => ({ getSession: id => ({ isTurnRunning: () => state.busySessions.has(id), listBackgroundTasks: () => [] }) }),
    queue: {
      isTurnRunning: id => state.busySessions.has(id),
      isTurnRecovering: () => false,
      isTurnSettling: () => false,
      isTurnContinuationPending: () => false,
      hasPendingQueuedWork: () => false,
      hasQueuedItems: () => false,
    },
    isProvisional: () => false,
    hasBackgroundActivity: () => false,
    hasPendingInteraction: () => false,
  });

  const codec = {
    encrypt: (plain: string) => `enc:${Buffer.from(plain, 'utf8').toString('base64url')}`,
    decrypt: (cipher: string) => Buffer.from(cipher.slice(4), 'base64url').toString('utf8'),
  };

  let docSeq = 0;
  function openWindow(id = `doc-${++docSeq}`) {
    const abort = new AbortController();
    const registration = Object.freeze({
      connection: Symbol(),
      document: id,
      owner: Object.freeze({ ...owner }),
      signal: abort.signal,
    });
    const deliver = () => {
      abort.signal.throwIfAborted();
      const live = getActiveDataOwnerPushStamp();
      if (live.dataOwnerId !== owner.dataOwnerId || live.ownerGeneration !== owner.ownerGeneration) {
        throw new Error('[OWNER_CHANGED] Owner changed');
      }
      if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
      else lease.assertCurrent();
    };
    const beforeCommit = () => {
      deliver();
      if (state.held || !state.writable) throw new Error('[PRECONDITION_FAILED] Profile held');
      lease.assertCurrent();
    };
    const grant: TaskSharingScope = {
      registration,
      signal: abort.signal,
      assertCurrent: deliver,
      assertBeforeCommit: beforeCommit,
    };
    function makeRequest(extra: Partial<HostIpcHandlerContext> = {}): HostIpcHandlerContext {
      return {
        caller: 'local',
        nativeHostInstance: 'host',
        callerDocument: id,
        owner,
        signal: abort.signal,
        assertCallerAuthorized: deliver,
        registerReplyCheck(fn) { state.replyCheck = fn; },
        ...extra,
      };
    }
    return { id, grant, makeRequest, retire: () => abort.abort() };
  }

  function makeCore(overrides: Partial<Parameters<typeof createTaskSharingCore>[0]> = {}) {
    const core = createTaskSharingCore({
      profileDir: profile,
      admission: () => lease,
      profileHoldGeneration: () => state.generation,
      assertWritable() {
        lease.assertCurrent();
        if (state.held || !state.writable) throw new Error('[PRECONDITION_FAILED] Profile held');
      },
      readOwnerStamp: getActiveDataOwnerPushStamp,
      isOwnerBoundaryPending: () => false,
      heldReason: () => (state.held ? 'held' : null),
      orca: () => orca,
      captureDeviceAuthority(peer, _access, authorize) {
        if (!state.paired) return null;
        const check = () => {
          authorize();
          if (!state.paired) throw new Error('[PERMISSION_DENIED] Revoked');
          if (state.held || !state.writable) throw new Error('[PRECONDITION_FAILED] Profile held');
        };
        const assertDeliveryCurrent = () => {
          authorize();
          if (!state.paired) throw new Error('[PERMISSION_DENIED] Revoked');
        };
        check();
        return { check, assertDeliveryCurrent, catalogCurrent: () => state.paired };
      },
      sessionBusy: () => (state.busyUnavailable ? null : busyTracker.forIdleClose),
      moveSession: createHostSessionMovePorts({
        profileDir: profile,
        getMakerIfReady: () => maker,
        isTurnRunning: id => state.busySessions.has(id),
        closeRuntime: id => maker.closeSession(id),
        publish() {},
      }).move,
      publishProjectAliasesChanged: () => { state.aliasesPublished++; },
      sharedTasks: {
        deviceId: () => 'host-self',
        realm: () => 'global',
        credentials: () => codec,
        transport: () => transportSource,
        network: {
          selection: () => ({
            subject: ownerId,
            realm: 'global',
            app: 'cindy',
            serverRoot: 'https://fixture.invalid',
            authApiBaseUrl: 'https://auth.fixture.invalid',
            encryptedActive: false,
            allowLegacy: true,
            service: null,
          }),
          displayName: () => 'Owner Host',
          member: async () => { throw new Error('unused'); },
          serverApi: serverApi as never,
          outboundFetch: async () => { throw new Error('unused'); },
          openSocket: async () => { throw new Error('unused'); },
        },
        queue: () => undefined,
        interaction: () => undefined,
        changed: id => state.changed.push(id),
        refreshFailed(error) { state.nextFailure.resolve(error); },
      },
      ...overrides,
    });
    t.after(() => core.close());
    return core;
  }

  return {
    root, profile, ownerDir, workDir, ownerId, owner, client, db: opened.db, storage, lease,
    state, orca, settings, codec, serverApi, transportSource, openWindow, makeCore,
    hold(value = true) { state.held = value; state.generation++; },
  };
}

test('startSharing enforces exclusive SQLite lock, coalesces duplicate startup, serves local/paired commands, and fences deletion', async t => {
  const f = await setup(t);
  const core = f.makeCore();
  const lockFile = path.join(f.profile, `device-link-ownership-${f.ownerId}.lock.db`);
  const rival = createSqliteExclusiveFileLock(lockFile, file => new Database(file, { timeout: 0 }));
  assert.ok(rival.tryAcquire());
  await assert.rejects(core.startSharing(), /WRITER_STILL_RUNNING/);
  assert.equal(core.hasActiveSharing(), false);
  rival.release();

  const [first, second] = await Promise.all([core.startSharing(), core.startSharing()]);
  assert.equal(first, second);
  assert.equal(await core.startSharing(), first);
  assert.equal(core.hasActiveSharing(), true);
  assert.ok(f.state.boundHandler);

  const win = f.openWindow('main');
  const setTrue = await core.sharedTaskCommand(win.makeRequest(), win.grant, 'shared-task:account', {
    action: 'settings', guestDelegation: true,
  });
  assert.deepEqual(setTrue, { guestDelegation: true });
  assert.deepEqual(
    await core.sharedTaskCommand(win.makeRequest(), win.grant, 'shared-task:account', { action: 'settings' }),
    { guestDelegation: true },
  );

  const opened = await core.sharedTaskCommand(win.makeRequest(), win.grant, 'maker:shared-task', {
    action: 'open', sessionId: 'lead',
  }) as { sharedTaskId: string };
  assert.equal(opened.sharedTaskId, 'share-1');
  assert.equal(isSessionSharedTaskActive('lead'), true);

  const owned = await core.sharedTaskCommand(win.makeRequest(), win.grant, 'shared-task:account', {
    action: 'owned',
  }) as Array<{ sharedTaskId: string; local: boolean }>;
  assert.equal(owned.length, 1);
  assert.equal(owned[0]?.local, true);

  const pairedState = await runDeviceLinkInvokeContext(
    { controllerDeviceId: 'phone-1', channel: 'maker:shared-task' },
    () => f.state.boundHandler!('phone-1', { action: 'state', sessionId: 'lead' }, () => {}),
  ) as { available: boolean; detail: { sharedTaskId: string } | null };
  assert.equal(pairedState.available, true);
  assert.equal(pairedState.detail?.sharedTaskId, 'share-1');

  await assert.rejects(
    runDeviceLinkInvokeContext(
      {
        controllerDeviceId: 'shared:guest:share-1:m1',
        channel: 'maker:shared-task',
        sharedTask: {
          author: { sharedTaskId: 'share-1', sessionId: 'lead', memberId: 'm1', accountId: 'guest-acct', displayName: 'Guest' },
          isCurrent: () => true,
          authorize: () => false,
        },
      },
      () => core.pairedSharedTaskCommand('shared:guest:share-1:m1', { action: 'state', sessionId: 'lead' }, () => {}),
    ),
    /PERMISSION_DENIED/,
  );
  await assert.rejects(
    runDeviceLinkInvokeContext(
      { controllerDeviceId: 'phone-1', channel: 'shared-task:account' },
      () => core.sharedTaskCommand(win.makeRequest(), win.grant, 'shared-task:account', { action: 'owned' }),
    ),
    /PERMISSION_DENIED/,
  );

  const deletion = captureSharedTaskDeletion({
    owner: f.owner,
    database: getCurrentDbClientSnapshot()!,
    originalLease: f.lease,
    realm: 'global',
  });
  assert.ok(deletion);
  let removed = false;
  await deletion.withSessionDeletion(
    { kind: 'document', owner: f.ownerId, assertCurrent: win.grant.assertBeforeCommit },
    'lead',
    async check => { check(); removed = true; },
  );
  assert.equal(removed, true);
  assert.equal(isSessionSharedTaskActive('lead'), false);

  await core.close();
  assert.equal(f.state.boundHandler, null);
  assert.equal(captureSharedTaskDeletion({
    owner: f.owner, database: getCurrentDbClientSnapshot()!, originalLease: f.lease, realm: 'global',
  }), undefined);
});

test('shared-task handover, hold, owner switch, and late-delivery fences hold under real SQLite persistence', async t => {
  const f = await setup(t);
  const lockFile = path.join(f.profile, `device-link-ownership-${f.ownerId}.lock.db`);
  const legacyLock = createSqliteExclusiveFileLock(lockFile, file => new Database(file, { timeout: 0 }));
  assert.ok(legacyLock.tryAcquire());
  t.after(() => legacyLock.release());
  const dbSnap = getCurrentDbClientSnapshot()!;
  let transferred = false;
  let disconnected = false;
  const handoff = createSharedTaskClientHandoff({
    identity: () => ({
      profile: f.profile, owner: f.ownerId, ownerGeneration: f.owner.ownerGeneration,
      deviceId: 'host-self', dbEpoch: dbSnap.clientEpoch, realm: 'global' as const,
    }),
    assertCurrent: () => f.lease.assertCurrent(),
    holdsWriter: () => legacyLock.isHeld(),
    captureRuntime: () => ({
      async stopAndDrain() { transferred = true; },
      assertStopped() { assert.ok(transferred); },
    }),
    async disconnect(check) { check(); disconnected = true; },
    disconnected: () => disconnected,
    releaseWriter(check) { check(); legacyLock.release(); },
    async resume(check) { check(); assert.ok(legacyLock.tryAcquire()); transferred = disconnected = false; },
  });
  const cutover: SharedTaskCutover = {
    client: handoff,
    profile: f.profile,
    owner: f.ownerId,
    deviceId: 'host-self',
    db: f.client,
    settings: f.settings,
    credentials: f.codec,
    invitations: () => [],
    ownerGeneration: () => f.owner.ownerGeneration,
    dbEpoch: () => dbSnap.clientEpoch,
    holdGeneration: () => f.state.generation,
    assertTransfer: () => f.lease.assertCurrent(),
    assertOwner: () => assert.equal(getCurrentDbClientSnapshot(), dbSnap),
    async acquire(check) { check(); assert.ok(!legacyLock.isHeld() && disconnected); return f.lease; },
    network: {
      realm: 'global', serverRoot: 'https://fixture.invalid', member: () => null, service: () => null,
      allowLegacy: () => true, encryptedActive: () => false, app: 'cindy', displayName: () => 'Host',
      identityCard: async () => { throw new Error('unused'); },
      createWebSocket: async () => { throw new Error('unused'); },
      fetch: async () => { throw new Error('unused'); },
      legacyRequest: (url, opts) => f.serverApi(url, opts),
    },
    connection: {
      owner: f.ownerId, realm: 'global', deviceId: () => 'host-self', generation: () => f.state.linkEpoch,
      hasCapability: cap => cap === SHARED_TASK_CAPABILITY,
      async close() { f.state.linkEpoch++; },
      scoped: { open: async () => {}, session: async () => null, close() {} },
    },
    queue: () => undefined,
    interaction: () => undefined,
    changed: id => f.state.changed.push(id),
    revoke() {},
    refreshFailed() {},
  };
  const core = f.makeCore({ transfer: () => cutover });
  await core.startSharing();
  const win = f.openWindow('handover');

  f.hold(true);
  await assert.rejects(
    core.sharedTaskCommand(win.makeRequest(), win.grant, 'shared-task:account', { action: 'settings', guestDelegation: true }),
    /PRECONDITION_FAILED|WRITER_STILL_RUNNING/,
  );
  assert.equal(f.settings.readDeviceLinkSettings(true).sharedTaskGuestDelegation, undefined);
  f.hold(false);

  f.state.afterSettingsPublish = () => { f.hold(true); };
  const committed = await core.sharedTaskCommand(win.makeRequest(), win.grant, 'shared-task:account', {
    action: 'settings', guestDelegation: true,
  });
  f.state.afterSettingsPublish = undefined;
  assert.deepEqual(committed, { guestDelegation: true });
  assert.equal(f.state.replyCheck(), true);
  assert.equal(f.settings.readDeviceLinkSettings(true).sharedTaskGuestDelegation, true);

  f.hold(false);
  f.state.afterSettingsPublish = () => { win.retire(); };
  await assert.rejects(
    core.sharedTaskCommand(win.makeRequest(), win.grant, 'shared-task:account', { action: 'settings', guestDelegation: false }),
    /AbortError|PRECONDITION_FAILED|PERMISSION_DENIED/,
  );
  f.state.afterSettingsPublish = undefined;
  assert.equal(f.state.replyCheck(), false);

  const winB = f.openWindow('owner-boundary');
  f.state.afterSettingsPublish = () => { commitVolatileAppSession('cloud', 'other-owner', true); };
  await assert.rejects(
    core.sharedTaskCommand(winB.makeRequest(), winB.grant, 'shared-task:account', { action: 'settings', guestDelegation: true }),
    /OWNER_CHANGED|PRECONDITION_FAILED|PERMISSION_DENIED/,
  );
  f.state.afterSettingsPublish = undefined;
});

test('enable-orca enforces pickedProject for local overrides, dialogue shape, and physical root identity', async t => {
  const f = await setup(t);
  const core = f.makeCore();
  const win = f.openWindow('orca');
  const pickedDir = path.join(f.root, 'picked-repo');
  fs.mkdirSync(pickedDir);
  const pickedRoot = await captureProjectRoot(pickedDir);

  await assert.rejects(
    core.enableOrca(win.makeRequest(), win.grant, 'lead', { workingDir: pickedDir }),
    /PERMISSION_DENIED/,
  );
  await assert.rejects(
    core.enableOrca(win.makeRequest(), win.grant, 'lead', { workerDialogue: true, workingDir: pickedDir }),
    /INVALID_PARAMS/,
  );

  const enabled = await core.enableOrca(
    win.makeRequest({ pickedProject: pickedRoot }),
    win.grant,
    'lead',
    { workingDir: pickedDir, workerAgent: 'codex', role: 'reviewer' },
  ) as { ok?: boolean };
  assert.ok(enabled);
  const historyPath = path.join(f.profile, 'orca-worker-projects.json');
  assert.equal(fs.existsSync(historyPath), true);
  const history = JSON.parse(fs.readFileSync(historyPath, 'utf8')) as { byOwner?: Record<string, string[]> };
  assert.ok(Array.isArray(history.byOwner?.['sharing-owner-a']));
  assert.ok(history.byOwner['sharing-owner-a'].includes(pickedDir));

  const swappedDir = path.join(f.root, 'swapped-repo');
  fs.mkdirSync(swappedDir);
  const stalePick = await captureProjectRoot(swappedDir);
  fs.renameSync(swappedDir, path.join(f.root, 'swapped-repo-old'));
  fs.mkdirSync(swappedDir);
  await assert.rejects(
    core.enableOrca(win.makeRequest({ pickedProject: stalePick }), win.grant, 'lead', { workingDir: swappedDir }),
    /PERMISSION_DENIED|Project directory changed/,
  );
});

test('create-project-from-task moves managed dialogue files, enforces pickedProject and busy guard, and persists remembered root', async t => {
  const f = await setup(t);
  const core = f.makeCore();
  const win = f.openWindow('project-from-task');
  const dialogueId = 'dlg-task-1';
  const dialogueDir = buildDialogueWorkspaceDir(dialogueId, Date.now());
  fs.mkdirSync(dialogueDir, { recursive: true });
  fs.writeFileSync(path.join(dialogueDir, 'notes.txt'), 'task-content');
  await f.storage.create({
    id: dialogueId, title: 'Dialogue Task', workDir: dialogueDir, workspaceKind: 'dialogue',
    agentKind: 'codex', model: 'gpt-5', providerId: 'openai', permissionMode: 'auto',
  });

  const customParent = path.join(f.root, 'custom-projects');
  fs.mkdirSync(customParent);
  const pickedParent = await captureProjectRoot(customParent);

  f.state.busyUnavailable = true;
  await assert.rejects(
    core.createProjectFromTask(win.makeRequest({ pickedProject: pickedParent }), win.grant, {
      sessionId: dialogueId, name: 'FailClosed', parentDir: customParent,
    }),
    /PRECONDITION_FAILED/,
  );
  f.state.busyUnavailable = false;
  assert.equal(fs.existsSync(path.join(customParent, 'FailClosed')), false);

  f.state.busySessions.add(dialogueId);
  await assert.rejects(
    core.createProjectFromTask(win.makeRequest({ pickedProject: pickedParent }), win.grant, {
      sessionId: dialogueId, name: 'BusyTask', parentDir: customParent,
    }),
    /PRECONDITION_FAILED|SESSION_BUSY|INVALID_PARAMS/,
  );
  f.state.busySessions.delete(dialogueId);
  assert.equal(fs.existsSync(path.join(customParent, 'BusyTask')), false);

  await assert.rejects(
    core.createProjectFromTask(win.makeRequest(), win.grant, {
      sessionId: dialogueId, name: 'Unpicked', parentDir: customParent,
    }),
    /INVALID_PARAMS/,
  );
  assert.equal(fs.existsSync(path.join(customParent, 'Unpicked')), false);

  const created = await core.createProjectFromTask(win.makeRequest({ pickedProject: pickedParent }), win.grant, {
    sessionId: dialogueId, name: 'RealProject', parentDir: customParent, remember: true,
  });
  const expectedDir = path.join(customParent, 'RealProject');
  assert.equal(created.movedEntries, 1);
  assert.equal(fs.readFileSync(path.join(expectedDir, 'notes.txt'), 'utf8'), 'task-content');
  assert.equal(fs.existsSync(path.join(dialogueDir, 'notes.txt')), false);
  assert.ok(f.state.aliasesPublished >= 1);
  const rootSetting = JSON.parse(fs.readFileSync(path.join(f.ownerDir, 'projects-root-settings.json'), 'utf8')) as { directory?: string };
  assert.equal(rootSetting.directory, customParent);

  const swapParent = path.join(f.root, 'swap-parent');
  fs.mkdirSync(swapParent);
  const staleParentPick = await captureProjectRoot(swapParent);
  fs.renameSync(swapParent, path.join(f.root, 'swap-parent-old'));
  fs.mkdirSync(swapParent);
  await assert.rejects(
    core.createProjectFromTask(win.makeRequest({ pickedProject: staleParentPick }), win.grant, {
      sessionId: dialogueId, name: 'AfterSwap', parentDir: swapParent,
    }),
    /PERMISSION_DENIED/,
  );

  const imId = 'im-bound-task';
  const imDir = buildDialogueWorkspaceDir(imId, Date.now());
  fs.mkdirSync(imDir, { recursive: true });
  await f.storage.create({
    id: imId, title: 'IM Bound Task', workDir: imDir, workspaceKind: 'dialogue',
    agentKind: 'codex', model: 'gpt-5', providerId: 'openai', permissionMode: 'auto',
  });
  f.db.prepare(
    'INSERT INTO im_bindings (channel, bot_context_id, user_id, scope_key, target_session_id, attached_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run('telegram', 'bot-1', 'user-1', '', imId, Date.now());
  await assert.rejects(
    core.createProjectFromTask(win.makeRequest({ pickedProject: pickedParent }), win.grant, {
      sessionId: imId, name: 'BlockedByIm', parentDir: customParent,
    }),
    /PRECONDITION_FAILED/,
  );
  assert.equal(fs.existsSync(path.join(customParent, 'BlockedByIm')), false);

  const slow = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { seed: number; first: number[] } | undefined;
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const sample = slow?.first.find(ms => ms > 0);
    assert.ok(sample, 'expected real filesystem delay under CINDY_TEST_SLOW_FS=1');
    t.diagnostic('seed=' + slow!.seed + ' positive_ms=' + sample);
  }
});

test('batchTwoSources enforces real encrypted-only, dedicated-relay, account/region policy and forbids legacy downgrade', async t => {
  const f = await setup(t);
  t.after(() => setSelfHostedRelaySource(null));
  const endpointDir = path.join(f.root, 'endpoints');
  fs.mkdirSync(endpointDir, { recursive: true });
  fs.writeFileSync(path.join(endpointDir, 'endpoint.global.json'), JSON.stringify({
    authApiBaseUrl: 'https://auth.fixture.invalid',
    deviceLinkApiBaseUrl: 'https://dl.fixture.invalid',
    agentNetApiBaseUrl: 'https://an.fixture.invalid',
  }));
  fs.writeFileSync(path.join(endpointDir, 'endpoint.json'), JSON.stringify({
    authApiBaseUrl: 'https://auth-cn.fixture.invalid',
    deviceLinkApiBaseUrl: 'https://dl-cn.fixture.invalid',
    agentNetApiBaseUrl: 'https://an-cn.fixture.invalid',
  }));

  const profileSettings = createDeviceLinkSettingsStore({
    getUserDataDir: () => f.profile,
    preserveUnreadable: true,
    withAvailabilityPolicyMutation: async (_scope, run) => run(),
  });
  await profileSettings.writeDeviceLinkSetting('agentNetEnabled', true);
  await profileSettings.writeDeviceLinkSetting('agentNetOnlyEncrypted', true);
  const liveSettings = f.transportSource.settings.readDeviceLinkSettings(true);
  assert.equal(liveSettings.agentNetEnabled, true);
  assert.equal(liveSettings.agentNetOnlyEncrypted, true);

  const wireState = {
    current: true,
    authenticated: true,
    realm: 'global' as 'global' | 'cn',
    deviceId: 'host-self',
  };
  const services = {
    profileDir: f.profile,
    eventHub: createEventHub(),
    agentGraph: null,
    inputQueue: { isTurnRunning: () => false, hasPendingQueuedWork: () => false, closeRuntime: async () => {}, drainHistories: async () => {}, projection: () => ({ items: [] }) },
    telegram: null,
    plugins: null,
    layout: { configDir: endpointDir, packaged: false },
    runtime: { state: 'ready', owner: f.ownerId },
    get currentDeviceId() { return wireState.deviceId; },
    get account() { return { authenticated: wireState.authenticated, realm: wireState.realm }; },
    accountUser: { id: f.ownerId, name: 'Owner' },
    taskWriteAdmission: { readOwnerStamp: getActiveDataOwnerPushStamp, assertWritable() {} },
    hostSessionStop: { busy: { forIdleClose: () => false } },
    hostLog: { warn() {} },
    interactionBroker: {},
    serverApi: f.serverApi,
    captureOwnerCredentials: (grant: string) => (grant === 'codec' ? f.codec : null),
  };
  const second = batchTwoSources(services as unknown as Parameters<typeof batchTwoSources>[0], {
    current: () => wireState.current,
    appPath: f.root,
    configDir: endpointDir,
    listCompanionDevices: async () => [],
    captureSharedTaskTransport: () => f.transportSource,
  } as unknown as Parameters<typeof batchTwoSources>[1]);
  const sharedTasks = second.taskSharing!.sharedTasks!;
  const encryptedOnlySelection = sharedTasks.network.selection();
  assert.equal(encryptedOnlySelection.subject, f.ownerId);
  assert.equal(encryptedOnlySelection.realm, 'global');
  assert.equal(encryptedOnlySelection.app, 'cindy');
  assert.equal(encryptedOnlySelection.serverRoot, 'https://dl.fixture.invalid');
  assert.equal(encryptedOnlySelection.authApiBaseUrl, 'https://auth.fixture.invalid');
  assert.equal(encryptedOnlySelection.allowLegacy, false);
  assert.equal(encryptedOnlySelection.encryptedActive, false);
  assert.equal(encryptedOnlySelection.service, null);

  const core = f.makeCore({ sharedTasks });
  const win = f.openWindow('policy-prod');
  await assert.rejects(core.startSharing(), /SharedTask network unavailable/);
  await assert.rejects(
    core.sharedTaskCommand(win.makeRequest(), win.grant, 'shared-task:account', { action: 'owned' }),
    /SharedTask network unavailable/,
  );
  assert.equal(f.state.serverCalls.length, 0);
  await assert.rejects(
    sharedTasks.network.member({
      v: 2, kind: 'shared-task', resourceId: 'pending-resource',
      server: 'https://an.fixture.invalid', networkId: 'account:test',
      rootPublicKey: generateIdentity('net').signingKey, hostDeviceId: 'host-self', region: 'global',
    }, () => {}),
    /UNSUPPORTED_CAPABILITY/,
  );

  await profileSettings.writeDeviceLinkSetting('agentNetOnlyEncrypted', false);
  assert.equal(sharedTasks.network.selection().allowLegacy, true);
  const capturedBeforeDrift = captureSharedTaskNetwork(sharedTasks.network, 'host-self', () => {}, () => {});
  const networkBeforeDrift = await capturedBeforeDrift.prefetch([]);
  assert.equal(networkBeforeDrift.allowLegacy(), true);

  await core.startSharing();
  const opened = await core.sharedTaskCommand(win.makeRequest(), win.grant, 'maker:shared-task', {
    action: 'open', sessionId: 'lead',
  }) as { sharedTaskId: string };
  assert.equal(opened.sharedTaskId, 'share-1');
  const callsAfterNormal = f.state.serverCalls.length;
  assert.ok(callsAfterNormal > 0);

  await profileSettings.writeDeviceLinkSetting('agentNetOnlyEncrypted', true);
  assert.equal(sharedTasks.network.selection().allowLegacy, false);
  assert.equal(core.hasActiveSharing(), false);
  assert.throws(() => networkBeforeDrift.allowLegacy(), /SharedTask selection changed/);
  await assert.rejects(
    networkBeforeDrift.legacyRequest('/api/device-link/shared-tasks', { method: 'GET', isCurrent: () => true }),
    /SharedTask selection changed/,
  );
  await assert.rejects(
    core.sharedTaskCommand(win.makeRequest(), win.grant, 'shared-task:account', { action: 'owned' }),
    /SharedTask network unavailable/,
  );
  assert.equal(f.state.serverCalls.length, callsAfterNormal);

  await profileSettings.writeDeviceLinkSetting('agentNetEnabled', false);
  await profileSettings.writeDeviceLinkSetting('agentNetOnlyEncrypted', false);
  assert.equal(sharedTasks.network.selection().allowLegacy, true);

  const relayId = '11111111-2222-4333-8444-555555555555';
  const relayDir = ownerScopedPath(f.profile, f.ownerId, 'device-link-relay');
  const secretsDir = path.join(relayDir, 'secrets');
  fs.mkdirSync(secretsDir, { recursive: true });
  const relayConfigPath = path.join(relayDir, 'config.json');
  const relaySecretPath = path.join(secretsDir, `${relayId}.enc`);
  fs.writeFileSync(relayConfigPath, JSON.stringify({
    version: 2,
    active: {
      relayId, name: 'Private V2', baseUrl: 'https://relay.fixture.invalid',
      role: 'owner', origin: 'server', deviceId: 'host-self', ownerPublicKey: generateIdentity('relay').signingKey,
    },
    host: { enabled: false, port: 8787, listenAll: false, externalUrl: null, relayId: null },
    deployments: [],
  }));
  fs.writeFileSync(relaySecretPath, f.codec.encrypt(JSON.stringify({
    credential: '',
    seed: 'synthetic-seed',
    agentNet: { version: 2 },
  })));
  assert.equal(sharedTasks.network.selection().allowLegacy, false);
  await assert.rejects(core.startSharing(), /SharedTask network unavailable/);
  assert.equal(f.state.serverCalls.length, callsAfterNormal);

  fs.unlinkSync(relaySecretPath);
  assert.equal(sharedTasks.network.selection().allowLegacy, false);
  fs.rmSync(relayDir, { recursive: true, force: true });
  assert.equal(sharedTasks.network.selection().allowLegacy, true);

  setSelfHostedRelaySource(() => ({
    relayId, name: 'Routed V2', baseUrl: 'https://relay.fixture.invalid',
    role: 'owner', credential: '', deviceId: 'host-self', signingSeed: 'seed',
    ownerPublicKey: generateIdentity('relay2').signingKey,
  }));
  assert.equal(sharedTasks.network.selection().allowLegacy, false);
  setSelfHostedRelaySource(null);
  assert.equal(sharedTasks.network.selection().allowLegacy, true);

  wireState.realm = 'cn';
  const cnSelection = sharedTasks.network.selection();
  assert.equal(cnSelection.realm, 'cn');
  assert.equal(cnSelection.app, 'cindycn');
  assert.equal(cnSelection.serverRoot, 'https://dl-cn.fixture.invalid');
  wireState.realm = 'global';
  wireState.authenticated = false;
  assert.equal(sharedTasks.network.selection().subject, null);
  assert.equal(sharedTasks.network.selection().allowLegacy, false);
  wireState.authenticated = true;

  await profileSettings.writeDeviceLinkSetting('agentNetEnabled', true);
  await profileSettings.writeDeviceLinkSetting('agentNetOnlyEncrypted', true);
  const rootId = generateIdentity('network');
  const hostId = generateIdentity('host-self');
  const cert = issueCertificate(rootId.signingPrivateKey, {
    identity: hostId, role: 'owner', networkId: 'account:test', subject: f.ownerId,
  });
  const memberClient = new AgentNetClient('https://an.fixture.invalid', hostId, cert, rootId.signingKey);
  let memberPortActive = true;
  f.transportSource.encryptedMember = {
    active: () => memberPortActive,
    current: () => (memberPortActive ? memberClient : null),
    resolve: async guard => { guard(); return memberClient; },
  };
  const encryptedSelection = sharedTasks.network.selection();
  assert.equal(encryptedSelection.allowLegacy, false);
  assert.equal(encryptedSelection.encryptedActive, true);
  assert.ok(encryptedSelection.service);
  assert.equal(encryptedSelection.service?.server, 'https://an.fixture.invalid');
  assert.equal(encryptedSelection.service?.networkId, 'account:test');
  const resolved = await sharedTasks.network.member(encryptedSelection.service!, () => {});
  assert.equal(resolved, memberClient);
  await assert.rejects(
    sharedTasks.network.member({ ...encryptedSelection.service!, rootPublicKey: generateIdentity('other').signingKey }, () => {}),
    /UNSUPPORTED_CAPABILITY/,
  );
  memberPortActive = false;
  assert.equal(sharedTasks.network.selection().encryptedActive, false);
  assert.equal(sharedTasks.network.selection().allowLegacy, false);
  await assert.rejects(core.startSharing(), /SharedTask network unavailable/);
  assert.equal(f.state.serverCalls.length, callsAfterNormal);
  f.transportSource.encryptedMember = undefined;
});

test('background reconnect restores guest and paired access without a local command and never renews old grants', async t => {
  const f = await setup(t);
  t.mock.timers.enable({ apis: ['setInterval'] });
  const core = f.makeCore();
  const win = f.openWindow('owner');
  await core.startSharing();
  await core.sharedTaskCommand(win.makeRequest(), win.grant, 'shared-task:account', {
    action: 'settings', guestDelegation: true,
  });
  const opened = await core.sharedTaskCommand(win.makeRequest(), win.grant, 'maker:shared-task', {
    action: 'open', sessionId: 'lead',
  }) as { sharedTaskId: string };
  const sharedTaskId = opened.sharedTaskId;
  const snapshot = f.state.snapshots.find(item => item.sharedTaskId === sharedTaskId)!;
  snapshot.revision += 1;
  snapshot.guests = [{
    memberId: 'member-guest-1',
    accountId: 'guest-acct-1',
    displayName: 'Guest 1',
    status: 'joined',
    version: 1,
    joinedAt: 1000,
    deviceIds: ['guest-dev-1'],
  }];
  await core.sharedTaskCommand(win.makeRequest(), win.grant, 'maker:shared-task', {
    action: 'state', sessionId: 'lead',
  });
  const guestPeer = sharedTaskGuestPeer(sharedTaskId, 'member-guest-1', 'guest-dev-1');
  const priorGrant = core.captureGuestDelegation(guestPeer);
  priorGrant();
  const pairedState = () => runDeviceLinkInvokeContext(
    { controllerDeviceId: 'phone-1', channel: 'maker:shared-task' },
    () => f.state.boundHandler!('phone-1', { action: 'state', sessionId: 'lead' }, () => {}),
  ) as Promise<{ available: boolean; detail: { sharedTaskId: string } | null }>;
  assert.equal((await pairedState()).detail?.sharedTaskId, sharedTaskId);
  win.retire();
  f.state.nextBind = Promise.withResolvers<void>();
  f.state.online = false;
  f.state.linkEpoch++;
  assert.throws(priorGrant);
  f.state.online = true;
  t.mock.timers.tick(5000);
  const result = await Promise.race([
    f.state.nextBind.promise.then(() => 'bound'),
    f.state.nextFailure.promise.then(() => 'failed'),
  ]);
  assert.equal(result, 'bound');
  assert.equal(core.hasActiveSharing(), true);
  assert.equal(f.state.bindCount, 2);
  assert.equal(f.state.unbindCount, 1);
  assert.throws(priorGrant);
  core.captureGuestDelegation(guestPeer)();
  const paired = await pairedState();
  assert.ok(paired.available);
  assert.equal(paired.detail?.sharedTaskId, sharedTaskId);
  f.state.paired = false;
  await assert.rejects(pairedState(), /PERMISSION_DENIED/);
  assert.throws(priorGrant);
});

test('background reconnect coalesces online events and retries failed retirement only under the original authority', async t => {
  const f = await setup(t);
  t.mock.timers.enable({ apis: ['setInterval'] });
  const core = f.makeCore();
  await core.startSharing();
  const original = [...f.state.statuses];
  assert.equal(original.length, 1);
  const online = () => original[0]('online');
  const settled = () => new Promise<void>(resolve => setImmediate(resolve));
  f.state.linkEpoch++;
  f.state.online = false;
  online();
  f.state.online = true;
  f.hold();
  online();
  f.hold(false);
  f.state.hasCapability = false;
  online();
  f.state.hasCapability = true;
  const device = f.transportSource.deviceId;
  f.transportSource.deviceId = () => 'other-device';
  online();
  f.transportSource.deviceId = device;
  await settled();
  assert.equal(f.state.unbindCount, 0);
  f.state.failClose = true;
  f.state.nextBind = Promise.withResolvers<void>();
  online();
  online();
  assert.match(String(await f.state.nextFailure.promise), /close failed/);
  await settled();
  assert.equal(f.state.bindCount, 1);
  assert.equal(f.state.closeCount, 1);
  const lock = createSqliteExclusiveFileLock(path.join(f.profile, `device-link-ownership-${f.ownerId}.lock.db`),
    file => new Database(file, { timeout: 0 }));
  assert.equal(lock.tryAcquire(), false);
  f.state.failClose = false;
  f.hold();
  t.mock.timers.tick(5000);
  await settled();
  assert.equal(f.state.closeCount, 1);
  f.hold(false);
  t.mock.timers.tick(5000);
  await f.state.nextBind.promise;
  await settled();
  assert.equal(f.state.bindCount, 2);
  assert.equal(f.state.unbindCount, 1);
  assert.equal(f.state.closeCount, 2);
  assert.equal(f.state.statuses.size, 1);
  assert.equal(lock.tryAcquire(), false);
  f.state.linkEpoch++;
  online();
  await settled();
  assert.equal(f.state.unbindCount, 1);
  commitVolatileAppSession('cloud', 'other-owner', true);
  for (const listener of f.state.statuses) listener('online');
  t.mock.timers.tick(5000);
  await settled();
  assert.equal(f.state.bindCount, 2);
  assert.equal(f.state.unbindCount, 1);
  await core.close();
  assert.equal(f.state.statuses.size, 0);
  assert.ok(lock.tryAcquire());
  lock.release();
});

test('background reconnect rechecks hold after draining and close cancels a pending retry', async t => {
  const f = await setup(t);
  t.mock.timers.enable({ apis: ['setInterval'] });
  const core = f.makeCore();
  await core.startSharing();
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  f.transportSource.closeConnection = async () => {
    entered.resolve();
    await resume.promise;
  };
  f.state.linkEpoch++;
  const [online] = f.state.statuses;
  online('online');
  await entered.promise;
  f.hold();
  f.hold(false);
  resume.resolve();
  assert.match(String(await f.state.nextFailure.promise), /PERMISSION_DENIED/);
  assert.equal(f.state.bindCount, 1);
  assert.equal(core.hasActiveSharing(), false);
  await core.close();
  t.mock.timers.tick(15000);
  online('online');
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(f.state.statuses.size, 0);
  assert.equal(f.state.bindCount, 1);
  assert.equal(f.state.boundHandler, null);
});

test('reconnect drains, unbinds, releases old generation before single-flight takeover, preserves old-gen rejection, and retries failures safely', async t => {
  const f = await setup(t);
  const core = f.makeCore();
  const lockFile = path.join(f.profile, `device-link-ownership-${f.ownerId}.lock.db`);
  const canAcquireExclusiveLock = () => {
    const probe = createSqliteExclusiveFileLock(lockFile, file => new Database(file, { timeout: 0 }));
    const acquired = probe.tryAcquire();
    if (acquired) probe.release();
    return acquired;
  };

  const first = await core.startSharing();
  assert.equal(core.hasActiveSharing(), true);
  assert.equal(canAcquireExclusiveLock(), false);
  const origWin = f.openWindow('orig');
  assert.deepEqual(
    await core.sharedTaskCommand(origWin.makeRequest(), origWin.grant, 'shared-task:account', { action: 'settings' }),
    { guestDelegation: false },
  );
  await core.sharedTaskCommand(origWin.makeRequest(), origWin.grant, 'maker:shared-task', {
    action: 'open', sessionId: 'lead',
  });

  f.state.online = false;
  assert.equal(core.hasActiveSharing(), false);
  f.state.linkEpoch++;
  f.state.online = true;
  assert.equal(core.hasActiveSharing(), false);

  const second = await core.startSharing();
  assert.notEqual(second, first);
  assert.equal(core.hasActiveSharing(), true);
  assert.equal(f.state.unbindCount, 1);
  assert.equal(f.state.bindCount, 2);

  const newA = f.openWindow('new-a');
  const newB = f.openWindow('new-b');
  const [resA, resB] = await Promise.all([
    core.sharedTaskCommand(newA.makeRequest(), newA.grant, 'shared-task:account', { action: 'settings' }),
    core.sharedTaskCommand(newB.makeRequest(), newB.grant, 'shared-task:account', { action: 'settings' }),
  ]);
  assert.deepEqual(resA, { guestDelegation: false });
  assert.deepEqual(resB, { guestDelegation: false });

  const oldEntered = Promise.withResolvers<void>();
  const oldRelease = Promise.withResolvers<void>();
  f.state.beforeServerRequest = async (route, method) => {
    if (route === '/api/device-link/shared-tasks' && method === 'GET') {
      f.state.beforeServerRequest = undefined;
      oldEntered.resolve();
      await oldRelease.promise;
    }
  };
  const oldInflightWin = f.openWindow('old-inflight');
  const oldInflight = core.sharedTaskCommand(oldInflightWin.makeRequest(), oldInflightWin.grant, 'shared-task:account', {
    action: 'owned',
  });
  await oldEntered.promise;

  const bindsBeforeDrain = f.state.bindCount;
  const listCallsBeforeReconnect = f.state.serverCalls.filter(c => c.route === '/api/device-link/shared-tasks' && c.method === 'GET').length;
  f.state.online = false;
  f.state.linkEpoch++;
  f.state.online = true;

  const concA = f.openWindow('conc-a');
  const concB = f.openWindow('conc-b');
  const takeoverA = core.sharedTaskCommand(concA.makeRequest(), concA.grant, 'maker:shared-task', {
    action: 'state', sessionId: 'lead',
  });
  const takeoverB = core.sharedTaskCommand(concB.makeRequest(), concB.grant, 'maker:shared-task', {
    action: 'state', sessionId: 'lead',
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(core.hasActiveSharing(), false);
  assert.equal(canAcquireExclusiveLock(), false);
  assert.equal(f.state.bindCount, bindsBeforeDrain);

  oldRelease.resolve();
  await assert.rejects(oldInflight, /PERMISSION_DENIED|Shared task authority changed/);
  const [concResA, concResB] = await Promise.all([takeoverA, takeoverB]);
  assert.equal((concResA as { detail: { sharedTaskId: string } | null }).detail?.sharedTaskId, 'share-1');
  assert.equal((concResB as { detail: { sharedTaskId: string } | null }).detail?.sharedTaskId, 'share-1');
  assert.equal(f.state.bindCount, bindsBeforeDrain + 1);
  assert.equal(f.state.unbindCount, 2);
  const listCallsAfterReconnect = f.state.serverCalls.filter(c => c.route === '/api/device-link/shared-tasks' && c.method === 'GET').length;
  assert.equal(listCallsAfterReconnect, listCallsBeforeReconnect + 1);
  assert.equal(core.hasActiveSharing(), true);

  const lateWin = f.openWindow('old-late');
  f.state.afterSettingsPublish = () => {
    f.state.online = false;
    f.state.linkEpoch++;
    f.state.online = true;
  };
  await assert.rejects(
    core.sharedTaskCommand(lateWin.makeRequest(), lateWin.grant, 'shared-task:account', {
      action: 'settings', guestDelegation: true,
    }),
    /PERMISSION_DENIED|Shared task authority changed/,
  );
  f.state.afterSettingsPublish = undefined;
  assert.equal(f.state.replyCheck(), false);
  assert.equal(core.hasActiveSharing(), false);

  const bindsBeforeUnbindFail = f.state.bindCount;
  f.state.failUnbind = true;
  const retryA1 = f.openWindow('retry-unbind-a');
  const retryB1 = f.openWindow('retry-unbind-b');
  const unbindResults = await Promise.allSettled([
    core.sharedTaskCommand(retryA1.makeRequest(), retryA1.grant, 'shared-task:account', {
      action: 'settings', guestDelegation: false,
    }),
    core.sharedTaskCommand(retryB1.makeRequest(), retryB1.grant, 'maker:shared-task', {
      action: 'state', sessionId: 'lead',
    }),
  ]);
  assert.equal(unbindResults[0].status, 'rejected');
  assert.equal(unbindResults[1].status, 'rejected');
  assert.equal(canAcquireExclusiveLock(), false);
  assert.equal(f.state.bindCount, bindsBeforeUnbindFail);
  assert.equal(f.settings.readDeviceLinkSettings(true).sharedTaskGuestDelegation, true);
  assert.equal(core.hasActiveSharing(), false);

  f.state.failUnbind = false;
  const [afterUnbindA, afterUnbindB] = await Promise.all([
    core.sharedTaskCommand(retryA1.makeRequest(), retryA1.grant, 'maker:shared-task', {
      action: 'state', sessionId: 'lead',
    }),
    core.sharedTaskCommand(retryB1.makeRequest(), retryB1.grant, 'maker:shared-task', {
      action: 'state', sessionId: 'lead',
    }),
  ]);
  assert.equal((afterUnbindA as { detail: { sharedTaskId: string } | null }).detail?.sharedTaskId, 'share-1');
  assert.equal((afterUnbindB as { detail: { sharedTaskId: string } | null }).detail?.sharedTaskId, 'share-1');
  assert.equal(f.state.bindCount, bindsBeforeUnbindFail + 1);
  assert.equal(core.hasActiveSharing(), true);
  assert.deepEqual(
    await core.sharedTaskCommand(retryA1.makeRequest(), retryA1.grant, 'shared-task:account', { action: 'settings' }),
    { guestDelegation: true },
  );

  f.state.online = false;
  f.state.linkEpoch++;
  f.state.online = true;
  const bindsBeforeCloseFail = f.state.bindCount;
  f.state.failClose = true;
  const retryA2 = f.openWindow('retry-close-a');
  const retryB2 = f.openWindow('retry-close-b');
  const closeResults = await Promise.allSettled([
    core.sharedTaskCommand(retryA2.makeRequest(), retryA2.grant, 'shared-task:account', {
      action: 'settings', guestDelegation: false,
    }),
    core.sharedTaskCommand(retryB2.makeRequest(), retryB2.grant, 'maker:shared-task', {
      action: 'state', sessionId: 'lead',
    }),
  ]);
  assert.equal(closeResults[0].status, 'rejected');
  assert.equal(closeResults[1].status, 'rejected');
  assert.equal(canAcquireExclusiveLock(), false);
  assert.equal(f.state.bindCount, bindsBeforeCloseFail);
  assert.equal(f.settings.readDeviceLinkSettings(true).sharedTaskGuestDelegation, true);
  assert.equal(core.hasActiveSharing(), false);

  f.state.failClose = false;
  const [afterCloseA, afterCloseB] = await Promise.all([
    core.sharedTaskCommand(retryA2.makeRequest(), retryA2.grant, 'maker:shared-task', {
      action: 'state', sessionId: 'lead',
    }),
    core.sharedTaskCommand(retryB2.makeRequest(), retryB2.grant, 'shared-task:account', {
      action: 'owned',
    }),
  ]);
  assert.equal((afterCloseA as { detail: { sharedTaskId: string } | null }).detail?.sharedTaskId, 'share-1');
  assert.equal(Array.isArray(afterCloseB), true);
  assert.equal(f.state.bindCount, bindsBeforeCloseFail + 1);
  assert.equal(core.hasActiveSharing(), true);
  assert.deepEqual(
    await core.sharedTaskCommand(retryA2.makeRequest(), retryA2.grant, 'shared-task:account', {
      action: 'settings', guestDelegation: false,
    }),
    { guestDelegation: false },
  );
});

test('local guestDelegation settings work offline or without capability, survive reconnect revoked, block resurrection, and enforce writer locks and hold', async t => {
  const f = await setup(t);
  const core = f.makeCore();
  const win = f.openWindow('local-settings');
  const closedWin = f.openWindow('closed-local-settings');
  closedWin.retire();
  const lockFile = path.join(f.profile, `device-link-ownership-${f.ownerId}.lock.db`);
  const canAcquireExclusiveLock = () => {
    const probe = createSqliteExclusiveFileLock(lockFile, file => new Database(file, { timeout: 0 }));
    const acquired = probe.tryAcquire();
    if (acquired) probe.release();
    return acquired;
  };

  f.state.online = false;
  assert.deepEqual(
    await core.sharedTaskCommand(win.makeRequest(), win.grant, 'shared-task:account', { action: 'settings' }),
    { guestDelegation: false },
  );
  assert.equal(f.state.replyCheck(), true);
  assert.equal(core.hasActiveSharing(), false);
  assert.equal(canAcquireExclusiveLock(), true);
  await assert.rejects(
    core.sharedTaskCommand(win.makeRequest(), win.grant, 'shared-task:account', { action: 'owned' }),
    /DEVICE_LINK_NOT_CONNECTED/,
  );
  await assert.rejects(
    core.sharedTaskCommand(closedWin.makeRequest(), closedWin.grant, 'shared-task:account', {
      action: 'settings', guestDelegation: true,
    }),
    /AbortError|aborted|PRECONDITION_FAILED|PERMISSION_DENIED/,
  );

  f.state.online = true;
  await core.startSharing();
  await core.sharedTaskCommand(win.makeRequest(), win.grant, 'shared-task:account', {
    action: 'settings', guestDelegation: true,
  });
  const opened = await core.sharedTaskCommand(win.makeRequest(), win.grant, 'maker:shared-task', {
    action: 'open', sessionId: 'lead',
  }) as { sharedTaskId: string };
  const sharedTaskId = opened.sharedTaskId;
  const snapshot = f.state.snapshots.find(item => item.sharedTaskId === sharedTaskId)!;
  snapshot.revision += 1;
  snapshot.guests = [{
    memberId: 'member-guest-1',
    accountId: 'guest-acct-1',
    displayName: 'Guest 1',
    status: 'joined',
    version: 1,
    joinedAt: 1000,
    deviceIds: ['guest-dev-1'],
  }];
  await core.sharedTaskCommand(win.makeRequest(), win.grant, 'maker:shared-task', {
    action: 'state', sessionId: 'lead',
  });
  const guestPeer = sharedTaskGuestPeer(sharedTaskId, 'member-guest-1', 'guest-dev-1');
  const priorGrant = core.captureGuestDelegation(guestPeer);
  priorGrant();

  const bindsBeforeOffline = f.state.bindCount;
  f.state.online = false;
  assert.equal(core.hasActiveSharing(), false);

  assert.deepEqual(
    await core.sharedTaskCommand(win.makeRequest(), win.grant, 'shared-task:account', { action: 'settings' }),
    { guestDelegation: true },
  );
  assert.deepEqual(
    await core.sharedTaskCommand(win.makeRequest(), win.grant, 'shared-task:account', {
      action: 'settings', guestDelegation: false,
    }),
    { guestDelegation: false },
  );
  assert.equal(f.state.bindCount, bindsBeforeOffline);
  assert.equal(canAcquireExclusiveLock(), true);
  assert.equal(f.settings.readDeviceLinkSettings(true).sharedTaskGuestDelegation === true, false);
  assert.throws(() => priorGrant(), /PERMISSION_DENIED|Shared task/);

  await assert.rejects(
    runDeviceLinkInvokeContext({ controllerDeviceId: 'peer-1', channel: 'shared-task:account' }, () =>
      core.sharedTaskCommand(win.makeRequest(), win.grant, 'shared-task:account', {
        action: 'settings', guestDelegation: true,
      }),
    ),
    /PERMISSION_DENIED/,
  );

  f.state.held = true;
  await assert.rejects(
    core.sharedTaskCommand(win.makeRequest(), win.grant, 'shared-task:account', {
      action: 'settings', guestDelegation: true,
    }),
    /PRECONDITION_FAILED|WRITER_STILL_RUNNING/,
  );
  f.state.held = false;
  assert.equal(f.settings.readDeviceLinkSettings(true).sharedTaskGuestDelegation === true, false);

  const externalLock = createSqliteExclusiveFileLock(lockFile, file => new Database(file, { timeout: 0 }));
  assert.equal(externalLock.tryAcquire(), true);
  try {
    await assert.rejects(
      core.sharedTaskCommand(win.makeRequest(), win.grant, 'shared-task:account', {
        action: 'settings', guestDelegation: true,
      }),
      /PRECONDITION_FAILED|WRITER_STILL_RUNNING/,
    );
  } finally {
    externalLock.release();
  }
  assert.equal(f.settings.readDeviceLinkSettings(true).sharedTaskGuestDelegation === true, false);

  f.state.online = true;
  f.state.hasCapability = false;
  assert.deepEqual(
    await core.sharedTaskCommand(win.makeRequest(), win.grant, 'shared-task:account', { action: 'settings' }),
    { guestDelegation: false },
  );
  assert.deepEqual(
    await core.sharedTaskCommand(win.makeRequest(), win.grant, 'shared-task:account', {
      action: 'settings', guestDelegation: true,
    }),
    { guestDelegation: true },
  );
  assert.deepEqual(
    await core.sharedTaskCommand(win.makeRequest(), win.grant, 'shared-task:account', {
      action: 'settings', guestDelegation: false,
    }),
    { guestDelegation: false },
  );
  await assert.rejects(
    core.sharedTaskCommand(win.makeRequest(), win.grant, 'shared-task:account', { action: 'owned' }),
    /DEVICE_LINK_NOT_CONNECTED/,
  );

  f.state.hasCapability = true;
  f.state.linkEpoch++;
  await core.startSharing();
  assert.deepEqual(
    await core.sharedTaskCommand(win.makeRequest(), win.grant, 'shared-task:account', { action: 'settings' }),
    { guestDelegation: false },
  );
  assert.throws(() => core.captureGuestDelegation(guestPeer), /PERMISSION_DENIED/);
  assert.throws(() => priorGrant(), /PERMISSION_DENIED|Shared task/);

  await core.sharedTaskCommand(win.makeRequest(), win.grant, 'shared-task:account', {
    action: 'settings', guestDelegation: true,
  });
  assert.throws(() => priorGrant(), /PERMISSION_DENIED|Shared task/);
  const freshGrant = core.captureGuestDelegation(guestPeer);
  freshGrant();

  await core.sharedTaskCommand(win.makeRequest(), win.grant, 'shared-task:account', {
    action: 'settings', guestDelegation: false,
  });
  await core.sharedTaskCommand(win.makeRequest(), win.grant, 'shared-task:account', {
    action: 'settings', guestDelegation: true,
  });
  assert.throws(() => freshGrant(), /PERMISSION_DENIED|Shared task/);
  const thirdGrant = core.captureGuestDelegation(guestPeer);
  thirdGrant();

  f.state.failClose = true;
  f.state.online = false;
  await assert.rejects(
    core.sharedTaskCommand(win.makeRequest(), win.grant, 'shared-task:account', {
      action: 'settings', guestDelegation: false,
    }),
    /close failed|PRECONDITION_FAILED/,
  );
  assert.equal(canAcquireExclusiveLock(), false);
  assert.equal(f.settings.readDeviceLinkSettings(true).sharedTaskGuestDelegation, true);
  f.state.failClose = false;

  assert.deepEqual(
    await core.sharedTaskCommand(win.makeRequest(), win.grant, 'shared-task:account', {
      action: 'settings', guestDelegation: false,
    }),
    { guestDelegation: false },
  );
  assert.equal(canAcquireExclusiveLock(), true);
  assert.throws(() => thirdGrant(), /PERMISSION_DENIED|Shared task/);
  f.state.online = true;
  f.state.linkEpoch++;
  await core.startSharing();
  await core.sharedTaskCommand(win.makeRequest(), win.grant, 'shared-task:account', {
    action: 'settings', guestDelegation: true,
  });
  assert.throws(() => thirdGrant(), /PERMISSION_DENIED|Shared task/);

  f.state.online = false;
  const winConc = f.openWindow('local-settings-conc');
  const concurrentLocal = core.sharedTaskCommand(win.makeRequest(), win.grant, 'shared-task:account', {
    action: 'settings', guestDelegation: false,
  });
  f.state.online = true;
  f.state.linkEpoch++;
  const [localDone, restarted] = await Promise.all([
    concurrentLocal,
    core.sharedTaskCommand(winConc.makeRequest(), winConc.grant, 'shared-task:account', { action: 'owned' }),
  ]);
  assert.deepEqual(localDone, { guestDelegation: false });
  assert.equal(Array.isArray(restarted), true);
  assert.equal(core.hasActiveSharing(), true);
  assert.throws(() => core.captureGuestDelegation(guestPeer), /PERMISSION_DENIED/);
});

test('production createHostDeviceLink + agentNetNode never accepts private: certificates and fail-closes self-hosted agentNetOnly selection without v2 identity-card fallback', async t => {
  const f = await setup(t);
  const relayId = '11111111-2222-4333-8444-555555555555';
  const { root: privateRoot, bootstrap: privateBootstrap } = createPrivateNetwork('Private Relay', generateIdentity('priv-root'));
  const { root: officialRoot, bootstrap: officialBootstrap } = createPrivateNetwork('Official Net', generateIdentity('off-root'));

  const requestedPaths: string[] = [];
  const relayServer = http.createServer((req, res) => {
    const url = req.url ?? '/';
    requestedPaths.push(`${req.method} ${url}`);
    if (url === '/api/agent-net/info') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ mode: 'self-hosted', features: ['private-sharing-v1'] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>(resolve => relayServer.listen(0, '127.0.0.1', resolve));
  const relayBase = `http://127.0.0.1:${(relayServer.address() as AddressInfo).port}`;
  t.after(() => new Promise<void>(resolve => relayServer.close(() => resolve())));

  const endpointDir = path.join(f.root, 'endpoints-priv-boundary');
  fs.mkdirSync(endpointDir, { recursive: true });
  fs.writeFileSync(path.join(endpointDir, 'endpoint.global.json'), JSON.stringify({
    authApiBaseUrl: 'https://auth.fixture.invalid',
    deviceLinkApiBaseUrl: 'https://dl.fixture.invalid',
    agentNetApiBaseUrl: relayBase,
  }));

  const privateSecrets = new Map<string, string>();
  const { createAgentNetNode } = await import('../../../../desktop/src/main/device-link/agentNetNode.js');
  const privateNode = createAgentNetNode({
    base: () => relayBase,
    subject: () => f.ownerId,
    deviceId: () => 'host-self',
    deviceName: () => 'Host Self',
    enabled: () => true,
    current: () => true,
    readSecret: async key => privateSecrets.get(key) ?? null,
    writeSecret: async (key, value) => { privateSecrets.set(key, value); },
    enroll: async (_base, body) => ({
      rootPublicKey: privateBootstrap.rootPublicKey,
      certificate: issueCertificate(privateRoot, {
        networkId: `private:${relayId}`,
        subject: f.ownerId,
        identity: body as { deviceId: string; signingKey: string; transportKey: string },
        role: 'owner',
      }),
    }),
    fetch: (input, init) => fetch(input, init),
    createWebSocket: async () => { throw new Error('unexpected websocket'); },
    workerFile: () => 'synthetic-worker.mjs',
    coreModule: async () => ({}) as WebAssembly.Module,
    log: { info() {}, warn() {} },
  });
  await assert.rejects(() => privateNode.member(), /ENROLLMENT_IDENTITY_MISMATCH/);
  assert.equal(privateNode.currentMember(), null);

  class SimWire extends EventEmitter {
    bufferedAmount = 0;
    send() {}
    close() { this.emit('close', 1000); }
    useSessions() {}
    restrictPeers() {}
    knowsPeer() { return false; }
    supports() { return false; }
    session() { return null; }
    pathTo() { return null; }
    peerSnapshot() { return null; }
  }
  const openSockets: SimWire[] = [];
  const socketOpened = Promise.withResolvers<void>();
  t.mock.method(AgentNetWorkerSocket, 'open', async () => {
    const sock = new SimWire();
    openSockets.push(sock);
    setImmediate(() => {
      sock.emit('open');
      socketOpened.resolve();
    });
    return sock as never;
  });

  const secrets = new Map<string, string>();
  const dl = createHostDeviceLink({
    profileDir: f.profile,
    worktree: createHostWorktreeLifecycle(f.profile),
    version: '0.0.0-test',
    sessionInTurn: () => false,
    getWsUrl: () => 'ws://127.0.0.1:9',
    getToken: async () => 'synthetic-token',
    canRegister: () => true,
    invoke: async () => ({ status: 200, body: {} }),
    subscribe: () => () => {},
    createRuntimeSession: async () => ({}),
    closeRuntimeSession: async () => {},
    disableShareAvailability: async () => {},
    createWebSocket: async () => {
      const sock = new SimWire();
      setImmediate(() => sock.emit('open'));
      return sock as never;
    },
    agentNet: {
      base: () => relayBase,
      subject: () => f.ownerId,
      deviceId: () => 'host-self',
      deviceName: () => 'Host Self',
      readSecret: async (key: string) => secrets.get(key) ?? null,
      writeSecret: async (key: string, value: string) => { secrets.set(key, value); },
      enroll: async (_base: string, body: unknown) => ({
        rootPublicKey: officialBootstrap.rootPublicKey,
        certificate: issueCertificate(officialRoot, {
          networkId: 'account:official',
          subject: f.ownerId,
          identity: body as { deviceId: string; signingKey: string; transportKey: string },
          role: 'member',
        }),
      }),
      fetch: (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => fetch(input, init),
      createWebSocket: async () => new SimWire() as never,
      workerFile: () => 'synthetic-worker.mjs',
      coreModule: async () => ({}) as WebAssembly.Module,
      log: { info() {}, warn() {} },
    },
  } as unknown as Parameters<typeof createHostDeviceLink>[0]);
  t.after(() => dl.stop());
  await dl.setAgentNetEnabled(true);
  await dl.setEnabled(true);
  await socketOpened.promise;
  assert.ok(dl.captureSharedTaskTransport()?.encryptedMember?.current());

  const networkPorts = createHostSharedTaskNetworkPorts({
    profileDir: f.profile,
    current: () => true,
    account: () => ({ authenticated: true, realm: 'global' }),
    accountUser: () => ({ id: f.ownerId, name: 'Host User' }),
    runtimeOwner: () => f.ownerId,
    deviceId: () => 'host-self',
    hasExplicitDeviceId: () => true,
    endpointDir: () => endpointDir,
    transport: () => dl.captureSharedTaskTransport(),
    credentials: () => ({ decrypt: value => value }),
    serverApi: f.serverApi as never,
  });

  const officialSelected = networkPorts.selection();
  assert.equal(officialSelected.encryptedActive, true);
  assert.equal(officialSelected.service?.v, 2);
  assert.equal(officialSelected.service?.networkId, 'account:official');

  setSelfHostedRelaySource(() => ({
    relayId,
    name: 'Private Self-Hosted Relay',
    baseUrl: relayBase,
    role: 'owner',
    credential: '',
    deviceId: 'host-self',
    signingSeed: 'seed',
    ownerPublicKey: privateBootstrap.rootPublicKey,
  }));
  t.after(() => setSelfHostedRelaySource(null));

  const selfHostedSelected = networkPorts.selection();
  assert.equal(selfHostedSelected.encryptedActive, false);
  assert.equal(selfHostedSelected.service, null);
  assert.equal(selfHostedSelected.allowLegacy, false);

  let identityCardCalls = 0;
  const api = createHostSharedTaskApi(
    f.profile,
    f.ownerId,
    'host-self',
    { encrypt: v => v, decrypt: v => v },
    {
      service: () => networkPorts.selection().service,
      allowLegacy: () => networkPorts.selection().allowLegacy,
      encryptedActive: () => networkPorts.selection().encryptedActive,
      serverRoot: 'https://dl.fixture.invalid',
      app: 'cindy',
      realm: 'global',
      displayName: () => 'Host User',
      legacyRequest: async () => { throw new Error('unexpected legacy request'); },
      member: () => dl.captureSharedTaskTransport()?.encryptedMember?.current() ?? null,
      identityCard: async () => {
        identityCardCalls += 1;
        return { card: 'unexpected-card', expiresAt: new Date(Date.now() + 60_000).toISOString() };
      },
      fetch: (input, init) => fetch(input, init),
      createWebSocket: async () => new SimWire() as never,
    },
    () => {},
  );
  await assert.rejects(() => api.tasks.create('lead', 'Private Task'), /DEVICE_LINK_NOT_CONNECTED/);
  assert.equal(identityCardCalls, 0);
  assert.equal(requestedPaths.some(entry => entry.includes('/api/agent-net/sharing/')), false);
});
