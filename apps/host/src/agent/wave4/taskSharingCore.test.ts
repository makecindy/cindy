import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { SHARED_TASK_CAPABILITY } from '@cindy/device-link';
import { Maker } from '@cindy/maker-core';
import { captureProjectRoot } from '@cindy/maker-core/at-resources';
import { createSqliteExclusiveFileLock } from '@cindy/maker-core/runtime-owner-lock';
import {
  commitVolatileAppSession,
  getActiveDataOwnerPushStamp,
  ownerScopedUserDataPath,
} from '../../../../desktop/src/main/appSessionState.js';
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
    paired: true,
    busySessions: new Set<string>(),
    busyUnavailable: false,
    replyCheck: () => true,
    changed: [] as string[],
    aliasesPublished: 0,
    afterSettingsPublish: undefined as (() => void) | undefined,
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
    getConnectionEpoch: () => state.linkEpoch,
    getStatus: () => (state.online ? 'online' : 'offline'),
    getSelfDeviceId: () => 'host-self',
    hasServerCapability: (cap: string) => cap === SHARED_TASK_CAPABILITY,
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
    hasCapability: cap => cap === SHARED_TASK_CAPABILITY,
    isOnline: () => state.online,
    assertCurrent: () => { if (!state.online) throw new Error('offline'); },
    bindSharedTaskHandler: handler => {
      state.boundHandler = handler;
      return () => { if (state.boundHandler === handler) state.boundHandler = null; };
    },
  };

  let shareSeq = 0;
  const serverApi = async (route: string, opts: { method?: string; body?: unknown; beforeDispatch?: () => void }) => {
    opts.beforeDispatch?.();
    if (route === '/api/device-link/shared-tasks' && (!opts.method || opts.method === 'GET')) {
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
        refreshFailed() {},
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
  assert.ok(fs.readFileSync(historyPath, 'utf8').includes(pickedDir));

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
