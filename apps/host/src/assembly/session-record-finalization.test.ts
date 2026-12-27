import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs, { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import {
  HOST_INSTANCE_HEADER,
  HOST_IPC_CALLER_DOCUMENT_HEADER,
  HOST_IPC_CONTRACT_HEADER,
  HOST_IPC_ENTRIES,
  hostIpcFingerprint,
} from '@cindy/maker-shared/host-ipc-registry';
import {
  commitVolatileAppSession,
  getActiveDataOwnerPushStamp,
  isAppSessionBoundaryPending,
  ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { createDeviceLinkSettingsStore } from '../../../desktop/src/main/device-link/settings-store.js';
import { isSessionSharedTaskActive } from '../../../desktop/src/main/device-link/sharedTaskDispatch.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { setSessionArchiveSyncRequester } from '../../../desktop/src/main/localDb/sessionArchiveSync.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { acquireSendToSessionLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createInputQueue } from '../agent/input-queue.mjs';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';
import { createHostTaskBusy } from '../agent/session-close.js';
import { bindTaskRestoreRetention } from '../agent/task-restore.js';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.js';
import {
  createSessionRecordFinalizationExecutor,
  inspectSessionRecordFinalizationReadiness,
  publishSessionRecordFinalizationPorts,
  SESSION_RECORD_FINALIZATION_CHANNELS,
  type SessionRecordFinalizationCentralPorts,
  type SessionRecordFinalizationChannel,
  type SessionRecordFinalizationGeneration,
  type SessionRecordFinalizationServices,
} from '../agent/wave4/sessionRecordFinalizationCore.js';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { requiresNativeOwnerEvent } from './native-owner-events.js';
import { families as sessionRecordDomain } from './domains/session-records.js';
import {
  SESSION_RECORD_FINALIZATION_ENTRIES,
  sessionRecordFinalization,
  wireSessionRecordFinalization,
} from './session-record-finalization.js';
import { wireSessionRecords } from './wiring/session-records.js';
import { startHostProductionOwner } from './production-owner-startup.js';
import { startHostSharedTasks } from './shared-tasks-stage5.js';
import { batchTwoSources, createSessionControlAdmission } from './wiring/services.js';

const entries = SESSION_RECORD_FINALIZATION_ENTRIES;
const discard = 'local-db:sessions:discard-unused';
const patchMeta = 'local-db:sessions:patch-meta';
const projectArchive = 'local-db:sessions:project-archive';
const lifetime = 'internal:document-lifetime';

function unexpected(): never {
  throw new Error('Unexpected fixture call');
}

interface FixtureOptions {
  readonly withCentral?: boolean;
  readonly omitCentral?: keyof SessionRecordFinalizationCentralPorts | 'busy.forArchive';
  readonly startShared?: boolean;
  readonly registry?: boolean;
  readonly production?: boolean;
  readonly productionShared?: boolean;
}

async function fixture(context: TestContext, options: FixtureOptions = {}) {
  const t = lifoCleanup(context);
  const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] } | undefined;
  trace?.first.splice(0);

  const root = realpathSync.native(await mkdtemp(path.join(tmpdir(), 'session-record-finalization-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const prior = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => {
    if (prior === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = prior;
  });

  const profile = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const importSource = path.join(root, 'source');
  const workspaceDir = path.join(root, 'workspace');
  await mkdir(profile, { recursive: true });
  await mkdir(importSource, { recursive: true });
  await mkdir(workspaceDir, { recursive: true });

  let archiveSyncCalls = 0;
  setSessionArchiveSyncRequester(() => { archiveSyncCalls++; });
  t.after(() => setSessionArchiveSyncRequester(null));

  const state = {
    held: false,
    generation: 0,
    leaseCurrent: true,
    makerAvailable: true,
    recoveringIds: new Set<string>(),
    backgroundTaskIds: new Set<string>(),
    provisionalIds: new Set<string>(),
    runningIds: new Set<string>(),
    failSharedClose: false,
    failSharedDeletionDirectly: false,
    dropSharedHandle: false,
    onDispatch() {},
    onDisconnect() {},
    afterCommit: null as null | (() => void),
    beforeDelivery: null as null | (() => Promise<void> | void),
  };

  const occupancy = await admitHostProfile(profile, root, {
    target: profile,
    importSource,
    assertCurrent() { if (!state.leaseCurrent) throw Error('retired'); },
    async verifyRetirement(dir) {
      return { profile: dir, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' };
    },
  }, () => state.held);
  t.after(() => occupancy.release());
  assert.ok(occupancy.admission);
  const admission = occupancy.admission;

  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profile, ownerId: 'owner-a' });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  t.after(bindTaskRestoreRetention());

  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const opened = await openOwnerDatabase({
    userDataDir: profile,
    ownerId: 'owner-a',
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
  });
  const dbPath = opened.dbPath;
  const raw = opened.db;
  const client = createDbClientForHandle(opened);
  const member = client.withMemberDatabase!;
  client.withMemberDatabase = work => {
    const result = member(work);
    state.afterCommit?.();
    return result;
  };
  let currentClient = client;
  setCurrentDbClient(currentClient, 'owner-a');
  t.after(async () => {
    clearCurrentDbClient(currentClient);
    await client.dispose();
    raw.close();
  });

  raw.exec('CREATE TABLE transitions (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, old_status TEXT, new_status TEXT)');
  raw.exec(`
    CREATE TRIGGER track_terminal AFTER UPDATE OF status ON sessions
    WHEN NEW.status <> OLD.status
    BEGIN
      INSERT INTO transitions (session_id, old_status, new_status) VALUES (NEW.id, OLD.status, NEW.status);
    END;
  `);

  const now = Date.now();
  const insertSession = raw.prepare(`
    INSERT INTO sessions (id, title, status, working_dir, project_dir, workspace_kind, remote_host_id, created_at, updated_at, source, agent_kind)
    VALUES (?, ?, 'active', ?, ?, 'project', NULL, ?, ?, ?, 'cc')
  `);
  for (const id of ['unused', 'used', 'patch-target', 'parent-del', 'project-a', 'project-b', 'busy-task']) {
    insertSession.run(id, id, workspaceDir, workspaceDir, now, now, 'desktop');
  }
  raw.prepare(`
    INSERT INTO sessions (id, title, status, working_dir, project_dir, workspace_kind, remote_host_id, created_at, updated_at, source, agent_kind, parent_session_id, side_chat_promoted, orca_role)
    VALUES ('linked-side', 'Linked Side', 'active', ?, ?, 'project', NULL, ?, ?, 'side-chat', 'cc', 'patch-target', 1, 'lead')
  `).run(workspaceDir, workspaceDir, now, now);
  raw.prepare(`
    INSERT INTO sessions (id, title, status, working_dir, project_dir, workspace_kind, remote_host_id, created_at, updated_at, source, agent_kind, parent_session_id, side_chat_promoted)
    VALUES ('child-side', 'Child Side', 'active', ?, ?, 'project', NULL, ?, ?, 'side-chat', 'cc', 'parent-del', 0)
  `).run(workspaceDir, workspaceDir, now, now);
  raw.prepare(`
    INSERT INTO messages (id, session_id, client_id, role, content, created_at)
    VALUES ('msg-used', 'used', 'c-used', 'user', 'hello', ?)
  `).run(now);

  const accountDir = ownerScopedUserDataPath();
  await mkdir(accountDir, { recursive: true });
  fs.writeFileSync(path.join(profile, 'ghost-skill-projection-boundary.json'), JSON.stringify({
    version: 1, phase: 'stable', ownerId: 'owner-a', transitionId: 'finalization-test', updatedAt: now,
  }));

  const readOwner = getActiveDataOwnerPushStamp;
  const initialOwner = readOwner();
  const events = createEventHub();

  const originalConfirmations = createHostConfirmations({ current: () => state.leaseCurrent });
  t.after(originalConfirmations.close);

  const authority = {
    readOwnerStamp: readOwner,
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
    assertWritable() {
      if (state.held) throw Object.assign(Error('profile held'), { code: 'PROFILE_HELD' });
      admission.assertCurrent();
    },
    profileHoldGeneration: () => state.generation,
  };

  let invalidateAdmission = () => {};
  const sessionControl = createSessionControlAdmission(admission, readOwner, listener => {
    invalidateAdmission = listener;
    return () => { invalidateAdmission = () => {}; };
  })!;
  t.after(() => sessionControl.dispose());

  const sharedSessionIds = ['unused', 'patch-target', 'parent-del', 'child-side', 'project-a', 'project-b', 'linked-side'];
  const snapshots = sharedSessionIds.map(sessionId => ({
    sharedTaskId: 'share-' + sessionId,
    sessionId,
    ownerAccountId: 'owner-a',
    hostDeviceId: 'device-a',
    status: 'active',
    revision: 1,
    title: sessionId,
    guests: [],
  }));
  const remoteClosed: string[] = [];
  const revokedShares: string[] = [];
  let sharedRuntime: Awaited<ReturnType<typeof startHostSharedTasks>> | undefined;
  if (options.startShared !== false) {
    sharedRuntime = await startHostSharedTasks({
      profile,
      owner: 'owner-a',
      deviceId: 'device-a',
      admission,
      db: client,
      assertOwner() {
        const snap = getCurrentDbClientSnapshot();
        const stamp = readOwner();
        if (!snap || snap.client !== client || stamp.dataOwnerId !== 'owner-a' || stamp.ownerGeneration !== initialOwner.ownerGeneration) {
          throw new Error('owner changed');
        }
      },
      settings: createDeviceLinkSettingsStore({
        getUserDataDir: () => profile,
        preserveUnreadable: true,
        withAvailabilityPolicyMutation: async (_scope, run) => run(),
      }),
      credentials: { encrypt: unexpected, decrypt: unexpected },
      network: {
        realm: 'global',
        serverRoot: 'https://fixture.invalid',
        member: () => null,
        service: () => null,
        allowLegacy: () => true,
        encryptedActive: () => false,
        app: 'cindy',
        displayName: () => 'Test',
        identityCard: unexpected,
        createWebSocket: unexpected,
        fetch: unexpected,
        async legacyRequest(url) {
          if (url.endsWith('/shared-tasks')) return { sharedTasks: snapshots };
          for (const row of snapshots) {
            if (url.endsWith('/' + row.sharedTaskId)) return row;
            if (url.endsWith('/' + row.sharedTaskId + '/close')) {
              if (state.failSharedClose) throw new Error('Shared close endpoint unavailable');
              remoteClosed.push(row.sharedTaskId);
              return { sharedTaskId: row.sharedTaskId, status: 'closed' };
            }
          }
          return unexpected();
        },
      },
      async connect(check) {
        check('owner-a', 'device-a', 'global');
        return {
          owner: 'owner-a',
          realm: 'global',
          generation: () => 1,
          deviceId: () => 'device-a',
          hasCapability: () => true,
          close: async () => {},
          scoped: { open: unexpected, session: unexpected, close: unexpected },
        };
      },
      queue: () => undefined,
      interaction: () => undefined,
      revoke: id => revokedShares.push(id),
      changed() {},
      refreshFailed: unexpected,
    });
    t.after(async () => { await sharedRuntime?.stop(); });
  }

  const realBusy = createHostTaskBusy({
    maker: () => (state.makerAvailable ? {
      getSession: (id: string) => ({
        isTurnRunning: () => state.runningIds.has(id),
        listBackgroundTasks: () => (state.backgroundTaskIds.has(id) ? [{ id: 'bg-1' }] : []),
      }),
    } : null),
    queue: {
      isTurnRunning: id => state.runningIds.has(id),
      isTurnRecovering: id => state.recoveringIds.has(id),
      isTurnSettling: () => false,
      isTurnContinuationPending: () => false,
      hasPendingQueuedWork: () => false,
      hasQueuedItems: () => false,
    },
    isProvisional: id => state.provisionalIds.has(id),
    hasPendingInteraction: () => false,
    hasBackgroundActivity: () => false,
  });

  const effectsLog: string[] = [];
  const worktrees = createHostWorktreeLifecycle(profile);
  const orca = {
    async endTeam(id: string, check?: () => void): Promise<{ ok: true }> {
      check?.();
      effectsLog.push('orca.endTeam:' + id);
      return { ok: true };
    },
  };
  const sharedHandle = sharedRuntime && {
    withSessionDeletion: <T>(
      caller: Parameters<typeof sharedRuntime.withSessionDeletion>[0],
      sessionId: string,
      remove: Parameters<typeof sharedRuntime.withSessionDeletion>[2],
    ): Promise<T> => {
      if (state.failSharedDeletionDirectly) {
        return Promise.reject(Object.assign(new Error('Shared task deletion refused'), { code: 'PRECONDITION_FAILED' }));
      }
      return sharedRuntime!.withSessionDeletion(caller, sessionId, remove) as Promise<T>;
    },
  };

  const instanceId = 'original-host';
  const owners = createWave4RuntimeOwners({
    ...authority,
    profileDir: profile,
    instanceId,
    admission: () => admission,
    heldReason: () => (state.held ? 'held' : null),
    maker: () => null,
    orca: () => null,
    captureDocument: (req, lease) => confirmations.captureDocument(req, readOwner, lease),
  });
  const confirmations = owners.bindConfirmations(originalConfirmations);

  const centralFull: Partial<SessionRecordFinalizationCentralPorts> = {
    ...(options.omitCentral === 'sharedTasks' ? {} : { sharedTasks: sharedHandle }),
    ...(options.omitCentral === 'worktrees' ? {} : { worktrees }),
    ...(options.omitCentral === 'orca' ? {} : { orca }),
    ...(options.omitCentral === 'acknowledgeSessionRead' ? {} : {
      acknowledgeSessionRead: async (id: string, intent: 'explicit') => {
        effectsLog.push(`acknowledgeSessionRead:${id}:${intent}`);
      },
    }),
    ...(options.omitCentral === 'clearSessionIntent' ? {} : {
      clearSessionIntent: (id: string) => {
        effectsLog.push('clearSessionIntent:' + id);
      },
    }),
  };

  const resolveCentral = (gen: SessionRecordFinalizationGeneration) => {
    if (state.dropSharedHandle) return { ...centralFull, sharedTasks: undefined };
    if (gen.owner.dataOwnerId !== 'owner-a') return undefined;
    return centralFull;
  };
  const resolveFinalizationPorts = options.withCentral === false || options.registry ? undefined : resolveCentral;
  if (options.registry && options.withCentral !== false) {
    t.after(publishSessionRecordFinalizationPorts(getCurrentDbClientSnapshot()!, resolveCentral));
  }

  const services: SessionRecordFinalizationServices = {
    profileDir: profile,
    captureWave4: owners.capture,
    admission,
    sessionControlAdmission: sessionControl,
    taskWriteAdmission: authority,
    eventHub: events,
    hostSessionStop: options.omitCentral === 'busy.forArchive' ? { busy: {} } : { busy: realBusy },
    inputQueue: {
      drainHistories: async () => { effectsLog.push('drainHistories'); },
      closeRuntime: async (id: string) => { effectsLog.push('closeRuntime:' + id); },
      disposeSession: async (id: string, opts?: { deleted?: boolean }) => {
        effectsLog.push(`disposeSession:${id}:${String(opts?.deleted ?? false)}`);
      },
    },
    hostAutoTitle: {
      markManuallyRenamed: (id: string) => { effectsLog.push('markManuallyRenamed:' + id); },
    },
    hostTaskSummary: {
      pinned: (id: string) => { effectsLog.push('pinned:' + id); },
    },
    resolveFinalizationPorts,
  };
  const batchTwoFixtureServices = {
    ...services,
    hostSessionStop: { ipc: {} },
    inputQueue: {
      isTurnRunning: (id: string) => state.runningIds.has(id),
      hasPendingQueuedWork: () => false,
    },
    generatedImages: {},
    hostAuxiliaryModels: { ipc: {} },
    profileHolds: {},
    hostLog: { warn: (message: string) => context.diagnostic(message) },
    ownerBoundary: {},
    interactionBroker: {},
  };

  const source = { current: () => state.leaseCurrent };
  const start = await owners.beginStartup();
  const startup = {
    ...source,
    rotate: async () => assert.fail('unexpected rotate'),
    im: { official: () => null },
    second: batchTwoSources(batchTwoFixtureServices as never, source as never),
  };
  let production: ReturnType<typeof startHostProductionOwner>;
  if (options.production) {
    const graph = {};
    production = startHostProductionOwner(start, { ...startup, batch: { realm: () => 'global' } } as never, {
      ownerId: initialOwner.dataOwnerId!, accountEpoch: initialOwner.ownerGeneration,
      accountRealm: 'global', fallbackRegion: () => 'global',
      startupLease: admission, originalDatabase: getCurrentDbClientSnapshot()!, originalGraph: graph,
      readCurrent: () => ({ graph, lease: state.leaseCurrent ? admission : null }),
      queue: authority as never, worktrees: () => worktrees, assertWritable: authority.assertWritable,
      registerWave4OwnerPorts: owners.registerOwnerPorts, captureWave4: owners.capture,
      onCompensationError: () => assert.fail('unexpected compensation'), orca,
      drainHistories: services.inputQueue!.drainHistories!, closeRuntime: services.inputQueue!.closeRuntime!,
      disposeSession: services.inputQueue!.disposeSession!,
      clearSessionIntent: centralFull.clearSessionIntent!, acknowledgeSessionRead: centralFull.acknowledgeSessionRead!,
      pinned: services.hostTaskSummary!.pinned!, markManuallyRenamed: services.hostAutoTitle!.markManuallyRenamed!,
      iconPartition: { credentials: { read: unexpected, write: unexpected } as never, outbound: unexpected },
      ...(sharedHandle && options.productionShared !== false ? { sharedTasks: sharedHandle } : {}),
    });
    assert.ok(production);
    t.after(() => production?.dispose());
  } else {
    start(startup);
  }
  t.after(() => owners.retire());

  const wired = wireSessionRecordFinalization(services);
  const rawBindings = sessionRecordFinalization.bind(wired as never);
  const bindings = Object.fromEntries(Object.entries(rawBindings).map(([ch, fn]) => [
    ch,
    async (args: readonly unknown[], req: Parameters<typeof fn>[1]) => {
      state.onDispatch();
      const value = await fn(args, req);
      if (state.beforeDelivery) await state.beforeDelivery();
      return value;
    },
  ]));

  const route = createHostIpcRoute({
    entries,
    instanceId,
    readOwnerStamp: readOwner,
    isOwnerBoundaryPending: isAppSessionBoundaryPending,
    assertWritable: authority.assertWritable,
    bindings,
  });

  const token = randomUUID();
  const server = createHostServer({
    token,
    instanceId,
    ipcRoute: route,
    events,
    requiresNativeOwnerEvent,
    isOwnerReady: () => true,
    readSessionOwnerStamp: readOwner,
    connectController(caller: string, send: () => boolean) {
      const stop = confirmations.connect(caller, send);
      const register = stop.registerDocument;
      return Object.assign(() => {
        stop();
        state.onDisconnect();
      }, {
        registerDocument: (id: string, deliver: () => boolean) => register(id, initialOwner, deliver),
      });
    },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });
  const baseUrl = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;

  async function window(label = 'win-' + randomUUID().slice(0, 8)) {
    const docId = label;
    const connection = randomUUID();
    const baseHeaders = {
      authorization: `Bearer ${token}`,
      [HOST_INSTANCE_HEADER]: instanceId,
      'x-cindy-model-connection': connection,
      'x-cindy-host-owner': initialOwner.dataOwnerId!,
      'x-cindy-host-owner-generation': String(initialOwner.ownerGeneration),
    };
    const post = (
      channel: string,
      body: Record<string, unknown>,
      signal?: AbortSignal,
      opts?: { doc?: string; owner?: { dataOwnerId: string | null; ownerGeneration: number } },
    ) => {
      const entry = entries.find(e => e.channel === channel);
      const docHeader = opts?.doc === undefined ? docId : opts.doc;
      const headers: Record<string, string> = {
        ...baseHeaders,
        'content-type': 'application/json',
        [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry ?? entries[0]),
      };
      if (docHeader) headers[HOST_IPC_CALLER_DOCUMENT_HEADER] = docHeader;
      return fetch(`${baseUrl}/api/ipc/${encodeURIComponent(channel)}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ owner: opts?.owner ?? readOwner(), ...body }),
        signal,
      });
    };

    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({
      confirmations: true,
      open: (query, signal) => fetch(`${baseUrl}/events${query}`, { headers: baseHeaders, signal }),
      onEvent: () => {},
      onError: ready.reject,
      onState: s => { if (s.status === 'connected') ready.resolve(); },
    });
    t.after(() => stream.stop());
    await ready.promise;

    const openedDoc = await post(lifetime, { operation: 'open', born: Date.now() });
    assert.equal(openedDoc.status, 200);
    const ticket = (await openedDoc.json()).result;

    const call = (
      channel: SessionRecordFinalizationChannel,
      args: readonly unknown[],
      signal?: AbortSignal,
      opts?: {
        doc?: string;
        owner?: { dataOwnerId: string | null; ownerGeneration: number };
        ticket?: unknown;
      },
    ) => post(
      channel,
      { args, documentTicket: opts?.ticket === undefined ? ticket : opts.ticket },
      signal,
      opts,
    );

    const retire = () => post(lifetime, { operation: 'retire', ticket });

    return { docId, ticket, baseHeaders, post, call, retire, stop: () => stream.stop() };
  }

  function cold(sqlText: string, ...params: (string | number | null)[]) {
    const reader = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = reader.prepare(sqlText).get(...params) as { value?: unknown } | undefined;
      return row?.value;
    } finally {
      reader.close();
    }
  }

  return {
    root,
    profile,
    workspaceDir,
    raw,
    route,
    state,
    events,
    services,
    effectsLog,
    remoteClosed,
    revokedShares,
    initialOwner,
    readOwner,
    cold,
    window,
    archiveSyncCalls: () => archiveSyncCalls,
    production: () => production,
    sharedHandle,
    hold() {
      state.held = true;
      state.generation++;
    },
    async release() {
      state.leaseCurrent = false;
      await occupancy.release();
    },
    switchOwner() {
      commitVolatileAppSession('cloud', 'owner-b', true);
      invalidateAdmission();
    },
    cycleOwner() {
      commitVolatileAppSession('cloud', 'owner-a', true);
      invalidateAdmission();
    },
    reinstallDb() {
      const fresh = createDbClientForHandle(opened);
      setCurrentDbClient(fresh, 'owner-a');
      currentClient = fresh;
    },
  };
}

test('the three terminal lifecycle channels are mounted once through the session records domain and wire lazily', () => {
  for (const ch of SESSION_RECORD_FINALIZATION_CHANNELS) {
    assert.equal(HOST_IPC_ENTRIES.filter(e => e.channel === ch).length, 1, ch);
  }
  assert.deepEqual(entries.map(e => e.channel), [...SESSION_RECORD_FINALIZATION_CHANNELS]);
  assert.equal(sessionRecordDomain.filter(family => family === sessionRecordFinalization).length, 1);
  assert.deepEqual(Object.keys(sessionRecordFinalization.bind({} as never)).sort(), [...SESSION_RECORD_FINALIZATION_CHANNELS].sort());
  assert.deepEqual(Object.keys(sessionRecordFinalization.ports), ['sessionRecordFinalization']);

  const reads: PropertyKey[] = [];
  const proxy = new Proxy({}, {
    get(_target, key) {
      reads.push(key);
      return undefined;
    },
  });
  const wired = wireSessionRecordFinalization(proxy as never);
  assert.equal(typeof wired.sessionRecordFinalization, 'function');
  assert.deepEqual(reads, []);
  assert.equal(typeof wireSessionRecords({} as never).sessionRecordFinalization, 'function');
});

test('missing central finalization capabilities refuse all three channels without fake bindings or side effects', async t => {
  const f = await fixture(t, { withCentral: false, startShared: false });
  const a = await f.window('win-missing');

  const readiness = inspectSessionRecordFinalizationReadiness(f.services);
  assert.equal(readiness.ready, false);
  assert.deepEqual(
    [...readiness.missing].sort(),
    ['acknowledgeSessionRead', 'clearSessionIntent', 'orca.endTeam', 'worktrees.captureRecordRecycle'],
  );

  for (const [ch, args] of [
    [discard, ['unused']],
    [patchMeta, ['patch-target', { status: 'archived', title: 'renamed' }]],
    [projectArchive, [{ directory: f.workspaceDir, operation: 'apply', action: 'archive', sessionId: 'project-a' }]],
  ] as const) {
    const res = await a.call(ch, args);
    assert.notEqual(res.status, 200);
    assert.equal((await res.json()).error?.code, 'UNSUPPORTED_CAPABILITY');
  }

  assert.equal(f.cold('SELECT count(*) AS value FROM transitions'), 0);
  assert.equal(f.effectsLog.length, 0);
  assert.equal(f.events.getEventsSince(0).length, 0);
});

test('without the shared task writer only tasks with an open share are refused before commit', async t => {
  const f = await fixture(t, { omitCentral: 'sharedTasks' });
  const a = await f.window('win-no-shared-writer');
  for (const [ch, args, id] of [
    [discard, ['unused'], 'unused'],
    [patchMeta, ['patch-target', { status: 'archived' }], 'patch-target'],
    [patchMeta, ['parent-del', { status: 'deleted' }], 'parent-del'],
  ] as const) {
    const res = await a.call(ch, args);
    assert.equal((await res.json()).error?.code, 'PRECONDITION_FAILED', id);
    assert.equal(f.cold('SELECT status AS value FROM sessions WHERE id = ?', id), 'active', id);
    assert.equal(isSessionSharedTaskActive(id), true, id);
  }
  assert.equal(f.cold("SELECT status AS value FROM sessions WHERE id = 'child-side'"), 'active');
  assert.equal(f.cold('SELECT count(*) AS value FROM transitions'), 0);
  assert.equal(f.cold("SELECT count(*) AS value FROM shared_task_events WHERE kind = 'local-close'"), 0);
  assert.deepEqual(f.effectsLog, []);

  const ordinary = await a.call(patchMeta, ['busy-task', { status: 'archived' }]);
  assert.equal(ordinary.status, 200);
  assert.equal(f.cold("SELECT status AS value FROM sessions WHERE id = 'busy-task'"), 'archived');
});

for (const omitted of ['worktrees', 'orca', 'acknowledgeSessionRead', 'clearSessionIntent', 'busy.forArchive'] as const) {
  test('omitting single required port refuses all three channels cleanly: ' + omitted, async t => {
    const f = await fixture(t, { omitCentral: omitted });
    const a = await f.window('win-omit-' + omitted.replace(/\./g, '-'));

    for (const [ch, args] of [
      [discard, ['unused']],
      [patchMeta, ['patch-target', { status: 'archived' }]],
      [projectArchive, [{ directory: f.workspaceDir, operation: 'preview', action: 'archive' }]],
    ] as const) {
      const res = await a.call(ch, args);
      assert.notEqual(res.status, 200);
      assert.equal((await res.json()).error?.code, 'UNSUPPORTED_CAPABILITY');
    }

    assert.equal(f.cold('SELECT count(*) AS value FROM transitions'), 0);
    assert.equal(f.effectsLog.length, 0);
  });
}

test('closing a promoted side chat settles an ordinary queued turn before archiving', { timeout: 30_000 }, async context => {
  const t = lifoCleanup(context);
  const f = await fixture(t);
  const maker = createFakeMaker();
  const queue = createInputQueue({
    getMaker: () => maker, getOwner: getCurrentDbClientSnapshot, hub: f.events,
    readSession: async (id: string) => ({ id, status: 'active', agentKind: 'pi', model: 'stored-model', workingDir: f.workspaceDir }),
    persistMessage: async () => {}, readAuthorizationHistory: async () => [], sent() {}, admitLocalRoute: async () => {},
  } as never);
  t.after(() => queue.dispose());
  Object.assign(f.services.inputQueue!, queue);
  Object.assign(f.services.hostSessionStop!.busy!, createHostTaskBusy({
    maker: () => maker,
    queue: {
      isTurnRunning: queue.isTurnRunning,
      isTurnRecovering: queue.isTurnRecovering,
      isTurnSettling: queue.isTurnSettling,
      isTurnContinuationPending: queue.isTurnContinuationPending,
      hasPendingQueuedWork: queue.hasPendingQueuedWork,
      hasQueuedItems: queue.hasQueuedItems,
    },
    isProvisional: () => false, hasPendingInteraction: () => false, hasBackgroundActivity: () => false,
  }));
  const id = 'linked-side';
  const a = await f.window('win-close-running');
  const sent = Promise.withResolvers<void>();
  t.after(maker.onSent((sessionId: string) => { if (sessionId === id) sent.resolve(); }));
  await queue.enqueue(id, { clientId: 'ordinary-turn', text: 'hello' });
  await sent.promise;
  const session = maker.getSession(id)!;
  assert.equal(queue.isTurnRunning(id), true);
  const res = await a.call(patchMeta, [id, { status: 'archived', archiveSideChatParentId: 'patch-target' }]);
  assert.equal(res.status, 200, await res.text());
  assert.equal(session.aborted, 1);
  assert.equal(queue.isTurnRunning(id), false);
  assert.equal(maker.getSession(id), null);
  assert.equal(f.cold("SELECT status AS value FROM sessions WHERE id = 'linked-side'"), 'archived');
  assert.equal(f.cold("SELECT status AS value FROM sessions WHERE id = 'patch-target'"), 'active');
});

test('busy.forArchive enforces recovering turns, background tasks, provisional sessions, and missing maker fail-closed', async t => {
  const f = await fixture(t);
  const a = await f.window('win-busy');

  const cases: Array<[string, () => void, () => void]> = [
    ['recovering', () => f.state.recoveringIds.add('busy-task'), () => f.state.recoveringIds.clear()],
    ['background-tasks', () => f.state.backgroundTaskIds.add('busy-task'), () => f.state.backgroundTaskIds.clear()],
    ['provisional', () => f.state.provisionalIds.add('busy-task'), () => f.state.provisionalIds.clear()],
    ['missing-maker', () => { f.state.makerAvailable = false; }, () => { f.state.makerAvailable = true; }],
  ];

  for (const [label, enable, reset] of cases) {
    enable();
    try {
      const patchRes = await a.call(patchMeta, ['busy-task', { status: 'archived' }]);
      assert.notEqual(patchRes.status, 200, label + ' must reject patch-meta archive');
      const projRes = await a.call(projectArchive, [{
        directory: f.workspaceDir,
        operation: 'apply',
        action: 'archive',
        sessionId: 'busy-task',
      }]);
      assert.equal(projRes.status, 200);
      assert.equal((await projRes.json()).result, 'running', label + ' must report running in project-archive');
    } finally {
      reset();
    }
  }

  assert.equal(f.cold("SELECT status AS value FROM sessions WHERE id = 'busy-task'"), 'active');
  assert.equal(f.cold('SELECT count(*) AS value FROM transitions'), 0);
  assert.equal(f.effectsLog.length, 0);
});

test('a production cold start without the shared task runtime serves ordinary tasks and refuses only a task with an open share before commit', async t => {
  const f = await fixture(t, { production: true, startShared: false, withCentral: false });
  const generation = { owner: f.initialOwner, database: getCurrentDbClientSnapshot()!, originalLease: f.services.admission! };
  assert.deepEqual(inspectSessionRecordFinalizationReadiness(f.services, generation), { ready: true, missing: [] });
  f.raw.prepare(`INSERT INTO shared_task_events (shared_task_id, session_id, revision, kind, terminal, snapshot, recorded_at)
    VALUES ('share-project-b', 'project-b', 1, 'authority', 0, NULL, ?)`).run(Date.now());
  const a = await f.window('win-cold');
  const ok = async (ch: SessionRecordFinalizationChannel, args: readonly unknown[]) => {
    const res = await a.call(ch, args);
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    return body.result;
  };

  await ok(patchMeta, ['used', { title: '冷启动改名' }]);
  assert.equal(f.cold("SELECT title AS value FROM sessions WHERE id = 'used'"), '冷启动改名');
  await ok(projectArchive, [{ directory: f.workspaceDir, operation: 'preview', action: 'archive' }]);
  await ok(discard, ['unused']);
  assert.equal(f.cold("SELECT status AS value FROM sessions WHERE id = 'unused'"), 'deleted');
  assert.deepEqual(['disposeSession:unused:true', 'clearSessionIntent:unused', 'acknowledgeSessionRead:unused:explicit']
    .map(step => f.effectsLog.filter(e => e === step).length), [1, 1, 1]);

  const shared = await a.call(patchMeta, ['project-b', { status: 'archived' }]);
  assert.equal(shared.status, 409);
  assert.equal((await shared.json()).error?.code, 'PRECONDITION_FAILED');
  assert.equal(f.cold("SELECT status AS value FROM sessions WHERE id = 'project-b'"), 'active');
  assert.equal(f.cold("SELECT count(*) AS value FROM transitions WHERE session_id = 'project-b'"), 0);
  assert.equal(f.cold("SELECT count(*) AS value FROM shared_task_events WHERE session_id = 'project-b'"), 1);
  assert.equal(f.effectsLog.some(e => e.endsWith(':project-b') || e.includes(':project-b:')), false);

  f.hold();
  const held = await a.call(patchMeta, ['project-a', { status: 'archived' }]);
  assert.notEqual(held.status, 200);
  assert.equal(f.cold("SELECT status AS value FROM sessions WHERE id = 'project-a'"), 'active');
  f.state.held = false;
  await ok(patchMeta, ['project-a', { status: 'archived' }]);
  const archivedAt = f.cold("SELECT archived_at AS value FROM sessions WHERE id = 'project-a'");
  assert.equal(typeof archivedAt, 'number');
  await ok(patchMeta, ['project-a', { status: 'archived' }]);
  assert.equal(f.cold("SELECT status AS value FROM sessions WHERE id = 'project-a'"), 'archived');
  assert.equal(f.cold("SELECT archived_at AS value FROM sessions WHERE id = 'project-a'"), archivedAt);
  assert.equal(f.cold("SELECT count(*) AS value FROM transitions WHERE session_id = 'project-a'"), 1);

  await f.production()!.dispose();
  const retired = await a.call(patchMeta, ['used', { title: '退役后改名' }]);
  assert.notEqual(retired.status, 200);
  assert.equal(f.cold("SELECT title AS value FROM sessions WHERE id = 'used'"), '冷启动改名');
});

test('a production start whose shared task writer is not registered refuses shared tasks before commit and keeps ordinary tasks', async t => {
  const f = await fixture(t, { production: true, productionShared: false, withCentral: false });
  const a = await f.window('win-unregistered');
  const res = await a.call(discard, ['unused']);
  assert.equal(res.status, 409);
  assert.equal((await res.json()).error?.code, 'PRECONDITION_FAILED');
  assert.equal(f.cold("SELECT status AS value FROM sessions WHERE id = 'unused'"), 'active');
  assert.equal(isSessionSharedTaskActive('unused'), true);
  assert.equal(f.cold("SELECT count(*) AS value FROM shared_task_events WHERE kind = 'local-close'"), 0);
  const ordinary = await a.call(patchMeta, ['busy-task', { status: 'archived' }]);
  assert.equal(ordinary.status, 200);
  assert.equal(f.cold("SELECT status AS value FROM sessions WHERE id = 'busy-task'"), 'archived');
  assert.equal(f.effectsLog.some(e => e.includes('unused')), false);
});

test('patch-meta rename marks the title once without lifecycle teardown and a retired window cannot rename again', async t => {
  const f = await fixture(t, { registry: true });
  const a = await f.window('win-rename-a');
  const b = await f.window('win-rename-b');

  const renamed = await a.call(patchMeta, ['used', { title: '改名后的任务' }]);
  assert.equal(renamed.status, 200);
  assert.equal(f.cold("SELECT title AS value FROM sessions WHERE id = 'used'"), '改名后的任务');
  assert.equal(f.cold("SELECT status AS value FROM sessions WHERE id = 'used'"), 'active');
  assert.deepEqual(f.effectsLog, ['markManuallyRenamed:used']);

  assert.equal((await a.retire()).status, 200);
  const stale = await a.call(patchMeta, ['used', { title: '旧窗口改名' }]);
  assert.notEqual(stale.status, 200);
  assert.equal(f.cold("SELECT title AS value FROM sessions WHERE id = 'used'"), '改名后的任务');
  assert.deepEqual(f.effectsLog, ['markManuallyRenamed:used']);

  const again = await b.call(patchMeta, ['used', { title: '新窗口改名' }]);
  assert.equal(again.status, 200);
  assert.equal(f.cold("SELECT title AS value FROM sessions WHERE id = 'used'"), '新窗口改名');
  assert.deepEqual(f.effectsLog, ['markManuallyRenamed:used', 'markManuallyRenamed:used']);
});

for (const via of ['explicit', 'registry'] as const) test('all three channels execute single cleanup, real shared-task closure, child deletion, and unauthorized rejection via ' + via + ' ports', async t => {
  const f = await fixture(t, { registry: via === 'registry' });
  const a = await f.window('win-a');
  const b = await f.window('win-b');

  for (const [ch, args] of [
    [discard, ['unused']],
    [patchMeta, ['patch-target', { status: 'archived' }]],
    [projectArchive, [{ directory: f.workspaceDir, operation: 'apply', action: 'archive', sessionId: 'project-a' }]],
  ] as const) {
    const devRes = await f.route.handle({
      channel: ch,
      caller: 'device',
      headers: {
        ...a.baseHeaders,
        [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entries.find(e => e.channel === ch)!),
      },
      body: { args, owner: f.readOwner() },
    });
    assert.equal(devRes.status, 403);
    assert.equal((await b.call(ch, args, undefined, { ticket: a.ticket })).status, 403);
  }

  const exec = createSessionRecordFinalizationExecutor(f.services);
  await runDeviceLinkInvokeContext(
    { channel: discard, controllerDeviceId: 'peer' },
    async () => {
      await assert.rejects(
        exec(
          {
            caller: 'local',
            callerDocument: a.docId,
            nativeHostInstance: 'original-host',
            owner: f.readOwner(),
            signal: new AbortController().signal,
            assertCallerAuthorized() {},
            registerReplyCheck() {},
          },
          discard,
          ['unused'],
        ),
        { code: 'PERMISSION_DENIED' },
      );
    },
  );

  assert.equal(isSessionSharedTaskActive('unused'), true);
  const usedReject = await a.call(discard, ['used']);
  assert.notEqual(usedReject.status, 200);
  assert.equal((await usedReject.json()).error?.code, 'PRECONDITION_FAILED');
  assert.equal(f.cold("SELECT status AS value FROM sessions WHERE id = 'used'"), 'active');

  const started = performance.now();
  const discarded = await a.call(discard, ['unused']);
  assert.equal(discarded.status, 200);
  assert.equal(f.cold("SELECT status AS value FROM sessions WHERE id = 'unused'"), 'deleted');
  assert.equal(isSessionSharedTaskActive('unused'), false);
  assert.equal(f.cold("SELECT terminal AS value FROM shared_task_events WHERE session_id = 'unused' AND kind = 'local-close'"), 1);
  assert.equal(f.effectsLog.filter(e => e === 'acknowledgeSessionRead:unused:explicit').length, 1);
  assert.equal(f.effectsLog.filter(e => e === 'clearSessionIntent:unused').length, 1);
  assert.equal(f.effectsLog.filter(e => e === 'disposeSession:unused:true').length, 1);

  const deletedParent = await b.call(patchMeta, ['parent-del', { status: 'deleted' }]);
  assert.equal(deletedParent.status, 200);
  assert.equal(f.cold("SELECT status AS value FROM sessions WHERE id = 'parent-del'"), 'deleted');
  assert.equal(f.cold("SELECT status AS value FROM sessions WHERE id = 'child-side'"), 'deleted');
  assert.equal(f.effectsLog.filter(e => e === 'acknowledgeSessionRead:parent-del:explicit').length, 1);
  assert.equal(f.effectsLog.filter(e => e === 'acknowledgeSessionRead:child-side:explicit').length, 1);
  assert.equal(f.effectsLog.filter(e => e === 'clearSessionIntent:parent-del').length, 1);
  assert.equal(f.effectsLog.filter(e => e === 'clearSessionIntent:child-side').length, 1);
  assert.equal(isSessionSharedTaskActive('parent-del'), false);
  assert.equal(isSessionSharedTaskActive('child-side'), false);

  const projArgs = [{
    directory: f.workspaceDir,
    operation: 'apply',
    action: 'archiveOnRemoval',
    sessionId: 'project-a',
  }];
  const [r1, r2] = await Promise.all([a.call(projectArchive, projArgs), b.call(projectArchive, projArgs)]);
  const [p1, p2] = await Promise.all([r1.json(), r2.json()]);
  assert.deepEqual([r1.status, r2.status], [200, 200]);
  assert.deepEqual([p1.result, p2.result].sort(), ['changed', 'updated']);
  assert.equal(f.cold("SELECT count(*) AS value FROM transitions WHERE session_id = 'project-a'"), 1);
  assert.equal(isSessionSharedTaskActive('project-a'), false);
  assert.equal(f.cold("SELECT terminal AS value FROM shared_task_events WHERE session_id = 'project-a' AND kind = 'local-close'"), 1);
  assert.equal(f.revokedShares.filter(id => id === 'share-project-a').length, 1);
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    const slow = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] } | undefined;
    assert.ok(slow && slow.first.some(ms => ms > 0));
    t.diagnostic('positive fs delay ms=' + Math.max(...slow.first) + ' business elapsed ms=' + Math.round(performance.now() - started));
  }
});

test('shared-task teardown failure propagates without swallowing, skips finish, and retries cleanly once without double transitions', async t => {
  const f = await fixture(t);
  const a = await f.window('win-share-a');
  const b = await f.window('win-share-b');

  f.state.failSharedDeletionDirectly = true;
  const failed = await a.call(patchMeta, ['patch-target', { status: 'archived', title: 'Archived Title' }]);
  assert.notEqual(failed.status, 200);
  assert.equal(f.cold("SELECT status AS value FROM sessions WHERE id = 'patch-target'"), 'archived');
  const firstArchivedAt = f.cold("SELECT archived_at AS value FROM sessions WHERE id = 'patch-target'");
  assert.equal(typeof firstArchivedAt, 'number');
  assert.equal(f.cold("SELECT count(*) AS value FROM transitions WHERE session_id = 'patch-target'"), 1);
  assert.equal(f.effectsLog.filter(e => e === 'drainHistories').length, 0);
  assert.equal(f.events.getEventsSince(0).filter(e => e.type === 'session_changed' && e.sessionId === 'patch-target').length, 0);

  f.state.failSharedDeletionDirectly = false;
  const retried = await b.call(patchMeta, ['patch-target', { status: 'archived' }]);
  assert.equal(retried.status, 200);
  assert.equal(f.cold("SELECT archived_at AS value FROM sessions WHERE id = 'patch-target'"), firstArchivedAt);
  assert.equal(f.cold("SELECT count(*) AS value FROM transitions WHERE session_id = 'patch-target'"), 1);
  assert.equal(f.cold("SELECT terminal AS value FROM shared_task_events WHERE session_id = 'patch-target' AND kind = 'local-close'"), 1);
  assert.equal(f.effectsLog.filter(e => e === 'drainHistories').length, 1);
  assert.equal(isSessionSharedTaskActive('patch-target'), false);
  assert.equal(f.revokedShares.filter(id => id === 'share-patch-target').length, 1);
  assert.equal(f.events.getEventsSince(0).filter(e => e.type === 'session_changed' && e.sessionId === 'patch-target').length, 1);

  f.state.dropSharedHandle = true;
  const dropped = await b.call(discard, ['unused']);
  assert.notEqual(dropped.status, 200);
  assert.equal((await dropped.json()).error?.code, 'PRECONDITION_FAILED');
  assert.equal(f.cold("SELECT status AS value FROM sessions WHERE id = 'unused'"), 'active');
});

test('partial-commit retries settle linked archive once across two windows and refuse duplicate terminal cleanup on discard and project-archive', async t => {
  const f = await fixture(t);
  const a = await f.window('win-retry-a');
  const b = await f.window('win-retry-b');

  f.state.afterCommit = () => {
    f.state.afterCommit = null;
    f.hold();
  };
  const linkedRes = await a.call(patchMeta, ['linked-side', { status: 'archived', archiveSideChatParentId: 'patch-target' }]);
  assert.equal(linkedRes.status, 200);
  assert.equal((await linkedRes.json()).result.orcaRole, 'lead');
  assert.equal(f.state.held, true);
  assert.equal(f.cold("SELECT status AS value FROM sessions WHERE id = 'linked-side'"), 'archived');
  assert.equal(f.cold("SELECT side_chat_close_pending AS value FROM sessions WHERE id = 'linked-side'"), 1);
  assert.equal(f.effectsLog.filter(e => e === 'closeRuntime:linked-side').length, 0);
  assert.equal(f.effectsLog.filter(e => e === 'orca.endTeam:linked-side').length, 0);

  f.state.held = false;
  const [lr1, lr2] = await Promise.all([
    a.call(patchMeta, ['linked-side', { status: 'archived', archiveSideChatParentId: 'patch-target' }]),
    b.call(patchMeta, ['linked-side', { status: 'archived', archiveSideChatParentId: 'patch-target' }]),
  ]);
  assert.deepEqual([lr1.status, lr2.status], [200, 200]);
  assert.equal(f.cold("SELECT side_chat_close_pending AS value FROM sessions WHERE id = 'linked-side'"), 0);
  assert.equal(f.cold("SELECT orca_role AS value FROM sessions WHERE id = 'linked-side'"), null);
  assert.equal(f.cold("SELECT count(*) AS value FROM transitions WHERE session_id = 'linked-side'"), 1);
  assert.equal(f.effectsLog.filter(e => e === 'closeRuntime:linked-side').length, 1);
  assert.equal(f.effectsLog.filter(e => e === 'orca.endTeam:linked-side').length, 1);

  f.state.afterCommit = () => {
    f.state.afterCommit = null;
    f.hold();
  };
  const heldDiscard = await a.call(discard, ['unused']);
  assert.equal(heldDiscard.status, 200);
  assert.equal(f.cold("SELECT status AS value FROM sessions WHERE id = 'unused'"), 'deleted');
  assert.equal(f.effectsLog.filter(e => e === 'clearSessionIntent:unused').length, 0);

  f.state.held = false;
  const retryDiscard = await b.call(discard, ['unused']);
  assert.notEqual(retryDiscard.status, 200);
  assert.equal((await retryDiscard.json()).error?.code, 'PRECONDITION_FAILED');
  assert.equal(f.cold("SELECT count(*) AS value FROM transitions WHERE session_id = 'unused'"), 1);
  assert.equal(f.effectsLog.filter(e => e === 'clearSessionIntent:unused').length, 0);

  f.state.afterCommit = () => {
    f.state.afterCommit = null;
    f.hold();
  };
  const heldProj = await a.call(projectArchive, [{
    directory: f.workspaceDir,
    operation: 'apply',
    action: 'archiveOnRemoval',
    sessionId: 'project-b',
  }]);
  assert.equal(heldProj.status, 200);
  assert.equal((await heldProj.json()).result, 'updated');
  assert.equal(f.cold("SELECT status AS value FROM sessions WHERE id = 'project-b'"), 'archived');

  f.state.held = false;
  const retryProj = await b.call(projectArchive, [{
    directory: f.workspaceDir,
    operation: 'apply',
    action: 'archiveOnRemoval',
    sessionId: 'project-b',
  }]);
  assert.equal(retryProj.status, 200);
  assert.equal((await retryProj.json()).result, 'changed');
  assert.equal(f.cold("SELECT count(*) AS value FROM transitions WHERE session_id = 'project-b'"), 1);
});

test('pre-commit hold, account switch, and stale generation while queued write nothing', async t => {
  for (const mode of ['hold', 'owner', 'generation'] as const) {
    await t.test(mode, async child => {
      const f = await fixture(child);
      const a = await f.window('win-pre-' + mode);
      const b = await f.window('win-pre-peer-' + mode);
      const unlock = await acquireSendToSessionLock('patch-target');
      const dispatched = Promise.withResolvers<void>();
      f.state.onDispatch = dispatched.resolve;
      const queued = a.call(patchMeta, ['patch-target', { status: 'archived', title: 'blocked' }]);
      try {
        await dispatched.promise;
        if (mode === 'hold') f.hold();
        if (mode === 'owner') f.switchOwner();
        if (mode === 'generation') f.cycleOwner();
      } finally {
        unlock();
      }
      assert.notEqual((await queued).status, 200);
      assert.equal(f.cold("SELECT status AS value FROM sessions WHERE id = 'patch-target'"), 'active');
      assert.equal(f.cold("SELECT title AS value FROM sessions WHERE id = 'patch-target'"), 'patch-target');
      assert.equal(f.cold('SELECT count(*) AS value FROM transitions'), 0);
      assert.equal(f.effectsLog.length, 0);
      if (mode !== 'hold') {
        const stalePeer = await b.call(discard, ['unused'], undefined, {
          owner: f.initialOwner,
        });
        assert.notEqual(stalePeer.status, 200);
      }
    });
  }
});

for (const boundary of ['owner', 'generation', 'database', 'hold'] as const) {
  test('post-commit terminal finalization stops derived writes on ' + boundary + ' and preserves hold receipt', async t => {
    const f = await fixture(t);
    const a = await f.window('win-commit-' + boundary);
    const b = await f.window('win-commit-peer-' + boundary);
    f.state.afterCommit = () => {
      f.state.afterCommit = null;
      if (boundary === 'hold') f.hold();
      if (boundary === 'owner') f.switchOwner();
      if (boundary === 'generation') f.cycleOwner();
      if (boundary === 'database') f.reinstallDb();
    };

    const reply = await a.call(discard, ['unused']);
    if (boundary === 'hold') {
      assert.equal(reply.status, 200);
      assert.equal((await reply.json()).result.status, 'deleted');
    } else {
      assert.notEqual(reply.status, 200);
    }
    assert.equal(f.cold("SELECT status AS value FROM sessions WHERE id = 'unused'"), 'deleted');
    assert.equal(f.cold("SELECT count(*) AS value FROM transitions WHERE session_id = 'unused'"), 1);
    assert.equal(f.effectsLog.filter(e => e === 'clearSessionIntent:unused').length, 0);
    assert.equal(f.effectsLog.filter(e => e === 'acknowledgeSessionRead:unused:explicit').length, 0);
    if (boundary === 'owner' || boundary === 'generation') {
      const stale = await b.call(patchMeta, ['patch-target', { status: 'archived' }], undefined, {
        owner: f.initialOwner,
      });
      assert.notEqual(stale.status, 200);
      assert.equal(f.cold("SELECT status AS value FROM sessions WHERE id = 'patch-target'"), 'active');
    }
  });
}

for (const boundary of ['release', 'retire', 'disconnect', 'abort', 'hold'] as const) {
  test('post-commit terminal finalization enforces HTTP reply receiver boundary on ' + boundary, async t => {
    const f = await fixture(t);
    const a = await f.window('win-reply-' + boundary);
    const b = await f.window('win-reply-peer-' + boundary);
    assert.ok(b.ticket);
    const signal = new AbortController();
    const committed = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    f.state.beforeDelivery = () => {
      committed.resolve();
      return resume.promise;
    };

    const response = a.call(discard, ['unused'], signal.signal);
    try {
      await committed.promise;
      if (boundary === 'hold') f.hold();
      if (boundary === 'release') await f.release();
      if (boundary === 'retire') assert.equal((await a.retire()).status, 200);
      if (boundary === 'disconnect') {
        const closed = Promise.withResolvers<void>();
        f.state.onDisconnect = () => queueMicrotask(() => closed.resolve());
        a.stop();
        await closed.promise;
        assert.equal(f.events.size(), 1);
      }
      if (boundary === 'abort') {
        signal.abort();
        await assert.rejects(response, { name: 'AbortError' });
      }
    } finally {
      resume.resolve();
    }

    if (boundary !== 'abort') {
      const reply = await response;
      if (boundary === 'hold') {
        assert.equal(reply.status, 200);
        assert.equal((await reply.json()).result.status, 'deleted');
      } else {
        assert.notEqual(reply.status, 200);
      }
    }
    assert.equal(f.cold("SELECT status AS value FROM sessions WHERE id = 'unused'"), 'deleted');
    assert.equal(f.cold("SELECT count(*) AS value FROM transitions WHERE session_id = 'unused'"), 1);
  });
}
