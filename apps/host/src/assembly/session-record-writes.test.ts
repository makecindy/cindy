import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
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
  HOST_IPC_FAMILIES,
  hostIpcFingerprint,
} from '@cindy/maker-shared/host-ipc-registry';
import {
  commitVolatileAppSession,
  getActiveDataOwnerPushStamp,
  isAppSessionBoundaryPending,
  ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { withWorktreeMutation } from '../../../desktop/src/main/localDb/ipc/createUserSession.js';
import { extractMessagePreview } from '../../../desktop/src/main/localDb/mapper.js';
import { setSessionArchiveSyncRequester } from '../../../desktop/src/main/localDb/sessionArchiveSync.js';
import { setSessionRestoreObserver } from '../../../desktop/src/main/localDb/sessionRestoreRetention.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { acquireSendToSessionLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { bindTaskRestoreRetention } from '../agent/task-restore.js';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.js';
import { createSessionRecordWriteExecutor } from '../agent/wave4/sessionRecordWriteCore.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { hostBlobStore } from '../media-store.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostAssemblyContext } from './context.js';
import { requiresNativeOwnerEvent } from './native-owner-events.js';
import { sessionRecordWrites } from './session-record-writes.js';
import { hostAssemblySources } from './wiring/index.js';
import { batchTwoSources, createSessionControlAdmission } from './wiring/services.js';
import { wireSessionRecords } from './wiring/session-records.js';

const entries = HOST_IPC_FAMILIES['session-record-writes'];
const edit = 'local-db:messages:updateContent';
const restore = 'local-db:sessions:restore-if-archived';
const lifetime = 'internal:document-lifetime';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aC0AAAAASUVORK5CYII=',
  'base64',
);

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[] } | undefined;
  trace?.first.splice(0);
  const root = realpathSync.native(await mkdtemp(path.join(tmpdir(), 'session-record-writes-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const prior = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => {
    if (prior === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = prior;
  });

  const profile = path.join(root, 'CindyHost', 'global');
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
    onDispatch() {},
    onDisconnect() {},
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
  bindTaskRestoreRetention();
  t.after(() => setSessionRestoreObserver(null));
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
  let currentClient = createDbClientForHandle(opened);
  setCurrentDbClient(currentClient, 'owner-a');
  t.after(() => { clearCurrentDbClient(currentClient); opened.db.close(); });

  const raw = opened.db;
  raw.exec('CREATE TABLE transitions (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, old_status TEXT, new_status TEXT)');
  raw.exec(`
    CREATE TRIGGER track_restore AFTER UPDATE OF status ON sessions
    WHEN NEW.status = 'active' AND OLD.status = 'archived'
    BEGIN
      INSERT INTO transitions (session_id, old_status, new_status) VALUES (NEW.id, OLD.status, NEW.status);
    END;
  `);

  const expected = { workspaceKind: 'project' as const, workingDir: workspaceDir, remoteHostId: null };
  const now = Date.now();
  raw.prepare(`
    INSERT INTO sessions (id, title, status, working_dir, workspace_kind, remote_host_id, created_at, updated_at, source)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run('original', 'Original', 'active', workspaceDir, 'project', null, now, now, 'desktop');
  raw.prepare(`
    INSERT INTO sessions (id, title, status, working_dir, workspace_kind, remote_host_id, archived_at, created_at, updated_at, source)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run('archived', 'Archived', 'archived', workspaceDir, 'project', null, now, now, now, 'desktop');
  raw.prepare(`
    INSERT INTO sessions (id, title, status, working_dir, workspace_kind, remote_host_id, created_at, updated_at, source)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run('deleted-task', 'Deleted', 'deleted', workspaceDir, 'project', null, now, now, 'desktop');
  raw.prepare(`
    INSERT INTO sessions (id, title, status, working_dir, workspace_kind, remote_host_id, archived_at, created_at, updated_at, source, side_chat_close_pending)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run('closing-side-chat', 'Closing Side Chat', 'archived', workspaceDir, 'project', null, now, now, now, 'side-chat', 1);
  raw.prepare(`
    INSERT INTO sessions (id, title, status, working_dir, workspace_kind, remote_host_id, archived_at, created_at, updated_at, source)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run('bot-history', 'Bot History', 'archived', workspaceDir, 'project', null, now, now, now, 'bot');

  raw.prepare(`
    INSERT INTO messages (id, session_id, client_id, role, content, agent_kind, agent_meta, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'message',
    'original',
    'm',
    'user',
    'Before edit',
    'cc',
    JSON.stringify({ autoReviewUserText: 'auto-review', parentUuid: 'parent-1' }),
    now,
  );

  const dir = ownerScopedUserDataPath();
  await mkdir(dir, { recursive: true });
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

  const services = {
    profileDir: profile,
    captureWave4: owners.capture,
    admission,
    sessionControlAdmission: sessionControl,
    taskWriteAdmission: authority,
    eventHub: events,
    agentGraph: null,
    generatedImages: {},
    hostAutoTitle: {},
    hostSessionStop: { ipc: {} },
    hostAuxiliaryModels: { ipc: {} },
    inputQueue: { isTurnRunning: () => false, hasPendingQueuedWork: () => false },
    profileHolds: {},
    hostLog: { warn: (message: string) => context.diagnostic(message) },
    ownerBoundary: {},
    interactionBroker: {},
  };

  const source = { current: () => state.leaseCurrent };
  const start = await owners.beginStartup();
  start({
    ...source,
    rotate: async () => assert.fail('unexpected rotate'),
    im: { official: () => null },
    second: batchTwoSources(services as never, source as never),
  });
  t.after(() => owners.retire());

  const assembly = createHostAssemblyContext(hostAssemblySources(services as never));
  const rawBindings = sessionRecordWrites.bind(assembly);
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
      options?: { doc?: string; owner?: { dataOwnerId: string | null; ownerGeneration: number } },
    ) => {
      const entry = entries.find(e => e.channel === channel);
      const docHeader = options?.doc === undefined ? docId : options.doc;
      const headers: Record<string, string> = {
        ...baseHeaders,
        'content-type': 'application/json',
        [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry ?? entries[0]),
      };
      if (docHeader) headers[HOST_IPC_CALLER_DOCUMENT_HEADER] = docHeader;
      return fetch(`${baseUrl}/api/ipc/${encodeURIComponent(channel)}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ owner: options?.owner ?? readOwner(), ...body }),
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
      channel: string,
      args: readonly unknown[],
      signal?: AbortSignal,
      options?: {
        doc?: string;
        owner?: { dataOwnerId: string | null; ownerGeneration: number };
        ticket?: unknown;
      },
    ) => post(
      channel,
      { args, documentTicket: options?.ticket === undefined ? ticket : options.ticket },
      signal,
      options,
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
    dbPath,
    raw,
    route,
    expected,
    state,
    events,
    services,
    readOwner,
    cold,
    window,
    archiveSyncCalls: () => archiveSyncCalls,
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
    currentSnapshot: () => getCurrentDbClientSnapshot(),
  };
}

test('session-record-writes registers only its own channels, leaves lifecycle keys to the finalization family, and wires lazily', () => {
  assert.deepEqual(
    entries.map(e => e.channel),
    [edit, restore],
  );
  assert.equal(hostIpcFingerprint(entries[0]), '5d302e00166e1d06');
  assert.equal(hostIpcFingerprint(entries[1]), '7146f19ecc9e48d0');

  for (const channel of ['local-db:sessions:discard-unused', 'local-db:sessions:patch-meta', 'local-db:sessions:project-archive']) {
    assert.deepEqual(HOST_IPC_ENTRIES.filter(e => e.channel === channel).map(e => e.channel), [channel]);
    assert.ok(!entries.some(e => e.channel === channel), channel);
    assert.ok(HOST_IPC_FAMILIES['session-record-finalization'].some(e => e.channel === channel), channel);
  }

  const reads: PropertyKey[] = [];
  const proxy = new Proxy({}, {
    get(_target, key) {
      reads.push(key);
      return undefined;
    },
  });
  const wired = wireSessionRecords(proxy as never);
  assert.equal(typeof wired.sessionRecordWrites, 'function');
  assert.deepEqual(reads, []);
});

test('two native windows check expected identity inside route lock, restore once, notify once, and do not redo', async t => {
  const f = await fixture(t);
  const a = await f.window('win-a');
  const b = await f.window('win-b');
  const args = ['archived', f.expected];

  for (const mismatch of [
    { ...f.expected, workingDir: path.join(f.root, 'other') },
    { ...f.expected, remoteHostId: 'remote-1' },
    { ...f.expected, workspaceKind: 'dialogue' as const },
  ]) {
    const res = await a.call(restore, ['archived', mismatch]);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).result, null);
  }
  assert.equal(f.cold('SELECT count(*) AS value FROM transitions'), 0);
  assert.equal(f.events.getEventsSince(0).filter(e => e.type === 'session_changed').length, 0);
  assert.equal(f.archiveSyncCalls(), 0);

  const unlockMutate = await acquireSendToSessionLock('archived');
  const dispatchedMutate = Promise.withResolvers<void>();
  f.state.onDispatch = dispatchedMutate.resolve;
  const racedMismatch = a.call(restore, args);
  try {
    await dispatchedMutate.promise;
    f.raw.prepare('UPDATE sessions SET working_dir = ? WHERE id = ?').run(path.join(f.root, 'moved'), 'archived');
  } finally {
    unlockMutate();
  }
  const racedBody = await (await racedMismatch).json();
  assert.equal(racedBody.ok, true);
  assert.equal(racedBody.result, null);
  assert.equal(f.cold('SELECT count(*) AS value FROM transitions'), 0);
  assert.equal(f.archiveSyncCalls(), 0);
  f.raw.prepare('UPDATE sessions SET working_dir = ? WHERE id = ?').run(f.workspaceDir, 'archived');

  const unlockHold = await acquireSendToSessionLock('archived');
  const dispatchedHold = Promise.withResolvers<void>();
  f.state.onDispatch = dispatchedHold.resolve;
  const queued = a.call(restore, args);
  try {
    await dispatchedHold.promise;
    f.hold();
  } finally {
    unlockHold();
  }
  assert.notEqual((await queued).status, 200);
  assert.equal(f.cold('SELECT count(*) AS value FROM transitions'), 0);
  assert.equal(f.archiveSyncCalls(), 0);

  f.state.held = false;
  f.state.onDispatch = () => {};
  const responses = await Promise.all([a.call(restore, args), b.call(restore, args)]);
  const payloads = await Promise.all(responses.map(res => res.json()));
  assert.deepEqual(responses.map(res => res.status), [200, 200], JSON.stringify(payloads));
  assert.deepEqual(payloads.map(row => row.result?.status ?? null).sort(), ['active', null]);
  assert.equal(f.cold('SELECT count(*) AS value FROM transitions'), 1);
  assert.equal(f.cold("SELECT status AS value FROM sessions WHERE id = 'archived'"), 'active');

  const repeat = await b.call(restore, args);
  assert.equal(repeat.status, 200);
  assert.equal((await repeat.json()).result, null);
  assert.equal(f.cold('SELECT count(*) AS value FROM transitions'), 1);
  assert.deepEqual(
    f.events.getEventsSince(0).filter(e => e.type === 'session_changed').map(e => [e.sessionId, e.action, e.status]),
    [['archived', 'update', 'active']],
  );
  assert.equal(f.archiveSyncCalls(), 1);
});

test('restore-if-archived enforces NOT_FOUND, deleted no-op, side-chat close pending, bot lifecycle, and retention failures', async t => {
  const f = await fixture(t);
  const a = await f.window('win-guards');

  const missing = await a.call(restore, ['does-not-exist', f.expected]);
  assert.notEqual(missing.status, 200);
  assert.equal((await missing.json()).error?.code, 'NOT_FOUND');

  const deleted = await a.call(restore, ['deleted-task', f.expected]);
  assert.equal(deleted.status, 200);
  assert.equal((await deleted.json()).result, null);

  const closing = await a.call(restore, ['closing-side-chat', f.expected]);
  assert.notEqual(closing.status, 200);
  assert.equal((await closing.json()).error?.code, 'PRECONDITION_FAILED');
  assert.equal(f.cold("SELECT status AS value FROM sessions WHERE id = 'closing-side-chat'"), 'archived');

  const bot = await a.call(restore, ['bot-history', f.expected]);
  assert.notEqual(bot.status, 200);
  assert.equal((await bot.json()).error?.code, 'PRECONDITION_FAILED');
  assert.equal(f.cold("SELECT status AS value FROM sessions WHERE id = 'bot-history'"), 'archived');

  setSessionRestoreObserver(async () => { throw Error('retention failed'); });
  const retentionFail = await a.call(restore, ['archived', f.expected]);
  assert.notEqual(retentionFail.status, 200);
  assert.equal(f.cold("SELECT status AS value FROM sessions WHERE id = 'archived'"), 'archived');
  assert.equal(f.cold('SELECT count(*) AS value FROM transitions'), 0);
  assert.equal(f.archiveSyncCalls(), 0);
});

test('restore-if-archived waits for worktree resource lock and aborts cleanly if held during the wait', async t => {
  const f = await fixture(t);
  const a = await f.window('win-wt');
  const releaseLock = Promise.withResolvers<void>();
  const locked = Promise.withResolvers<void>();
  const holder = withWorktreeMutation([f.workspaceDir], async () => {
    locked.resolve();
    await releaseLock.promise;
  });
  await locked.promise;

  const dispatched = Promise.withResolvers<void>();
  f.state.onDispatch = dispatched.resolve;
  const waiting = a.call(restore, ['archived', f.expected]);
  try {
    await dispatched.promise;
    f.hold();
  } finally {
    releaseLock.resolve();
    await holder;
  }
  assert.notEqual((await waiting).status, 200);
  assert.equal(f.cold("SELECT status AS value FROM sessions WHERE id = 'archived'"), 'archived');
  assert.equal(f.cold('SELECT count(*) AS value FROM transitions'), 0);
  assert.equal(f.archiveSyncCalls(), 0);
});

test('unauthorized callers, Device Link, sharedTask, and borrowed tickets cannot write either channel', async t => {
  const f = await fixture(t);
  const a = await f.window('win-owner');
  const b = await f.window('win-other');

  for (const ch of [restore, edit] as const) {
    const args = ch === restore ? ['archived', f.expected] : ['original', 'm', 'bad'];
    const deviceRes = await f.route.handle({
      channel: ch,
      caller: 'device',
      headers: {
        ...a.baseHeaders,
        [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entries.find(e => e.channel === ch)!),
      },
      body: { args, owner: f.readOwner() },
    });
    assert.equal(deviceRes.status, 403);

    const borrowed = await b.call(ch, args, undefined, { ticket: a.ticket });
    assert.equal(borrowed.status, 403);
  }

  const noDoc = await a.call(restore, ['archived', f.expected], undefined, { doc: '' });
  assert.notEqual(noDoc.status, 200);

  const foreignDoc = await a.call(restore, ['archived', f.expected], undefined, { doc: 'unknown-doc' });
  assert.notEqual(foreignDoc.status, 200);

  const wrongOwner = await a.call(edit, ['original', 'm', 'bad'], undefined, {
    owner: { dataOwnerId: 'other-owner', ownerGeneration: 99 },
  });
  assert.notEqual(wrongOwner.status, 200);

  const exec = createSessionRecordWriteExecutor(f.services as never);
  await runDeviceLinkInvokeContext(
    {
      channel: restore,
      controllerDeviceId: 'peer-device',
      sharedTask: {
        author: {
          sharedTaskId: 'shared-task-1',
          sessionId: 'archived',
          memberId: 'member-1',
          accountId: 'peer-account',
          displayName: 'Peer',
        },
        isCurrent: () => true,
        authorize: () => true,
      },
    },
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
          restore,
          ['archived', f.expected],
        ),
        { code: 'PERMISSION_DENIED' },
      );
    },
  );

  assert.equal(f.cold("SELECT status AS value FROM sessions WHERE id = 'archived'"), 'archived');
  assert.equal(f.cold("SELECT content AS value FROM messages WHERE id = 'message'"), 'Before edit');
  assert.equal(f.cold('SELECT count(*) AS value FROM transitions'), 0);
  assert.equal(f.events.getEventsSince(0).length, 0);
});

test('messages:updateContent commits media refs, strips autoReviewUserText, invalidates subagents, and ingests assistant images', async t => {
  const f = await fixture(t);
  const a = await f.window('win-edit');

  const blob = await hostBlobStore.writeBlob({ buffer: TINY_PNG, mimeType: 'image/png' });
  const editedUser = `Updated user message ![img](${blob.url})`;

  const unregistered = await a.call(edit, ['original', 'm', editedUser]);
  assert.equal(unregistered.status, 404);
  assert.equal((await unregistered.json()).error?.code, 'NOT_FOUND');
  assert.equal(f.cold("SELECT content AS value FROM messages WHERE id = 'message'"), 'Before edit');

  f.raw.prepare('INSERT INTO media_blobs(hash,ext,mime_type,bytes,is_cache,created_at,last_access_at) VALUES(?,?,?,?,1,1,1)')
    .run(blob.hash, blob.ext, blob.mimeType, blob.bytes);
  const userRes = await a.call(edit, ['original', 'm', editedUser]);
  const userBody = await userRes.json();
  assert.equal(userRes.status, 200, JSON.stringify(userBody));
  assert.equal(userBody.result.content, editedUser);
  assert.equal(f.cold("SELECT content AS value FROM messages WHERE id = 'message'"), editedUser);
  assert.equal(f.cold('SELECT is_cache AS value FROM media_blobs WHERE hash = ?', blob.hash), 0);

  const savedMeta = JSON.parse(String(f.cold("SELECT agent_meta AS value FROM messages WHERE id = 'message'")));
  assert.equal('autoReviewUserText' in savedMeta, false);
  assert.equal(savedMeta.parentUuid, 'parent-1');
  assert.equal(f.cold("SELECT count(*) AS value FROM media_refs WHERE ref_id = 'original'"), 1);

  const eventsAfterUser = f.events.getEventsSince(0);
  assert.deepEqual(
    eventsAfterUser.filter(e => e.type === 'subagent_runs_changed').map(e => [e.sessionId, e.runId, e.created, e.firstForSession]),
    [['original', null, false, false]],
  );
  assert.deepEqual(
    eventsAfterUser.filter(e => e.type === 'session_changed').map(e => [e.sessionId, e.patch?.preview]),
    [['original', extractMessagePreview(editedUser, 'user')]],
  );

  f.raw.prepare("UPDATE messages SET role = 'assistant' WHERE id = 'message'").run();
  const outsideImg = path.join(f.root, 'outside.png');
  await writeFile(outsideImg, TINY_PNG);
  const outsideRes = await a.call(edit, ['original', 'm', `![outside](${outsideImg})`]);
  const outsideBody = await outsideRes.json();
  assert.equal(outsideRes.status, 200, JSON.stringify(outsideBody));
  assert.equal(outsideBody.result.content, `![outside](${outsideImg})`);

  const localImg = path.join(f.workspaceDir, 'capture.png');
  await writeFile(localImg, TINY_PNG);
  const assistantRes = await a.call(edit, ['original', 'm', `![capture](${localImg})`]);
  const assistantBody = await assistantRes.json();
  assert.equal(assistantRes.status, 200, JSON.stringify(assistantBody));
  assert.match(assistantBody.result.content, /cindy-media:\/\/blobs\/[a-f0-9]{64}\.png/);
  assert.equal(f.cold("SELECT content AS value FROM messages WHERE id = 'message'"), assistantBody.result.content);

  const missingMsg = await a.call(edit, ['original', 'no-such-client-id', 'text']);
  assert.notEqual(missingMsg.status, 200);
  assert.equal((await missingMsg.json()).error?.code, 'NOT_FOUND');

  f.hold();
  const heldEdit = await a.call(edit, ['original', 'm', 'blocked-during-hold']);
  assert.notEqual(heldEdit.status, 200);
  assert.equal(f.cold("SELECT content AS value FROM messages WHERE id = 'message'"), assistantBody.result.content);
});

for (const boundary of ['release', 'owner', 'generation', 'database', 'retire', 'disconnect', 'abort', 'hold'] as const) {
  test('committed restore-if-archived checks the original receiver on ' + boundary, async t => {
    const f = await fixture(t);
    const a = await f.window('win-' + boundary);
    const signal = new AbortController();
    const committed = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    f.state.beforeDelivery = () => {
      committed.resolve();
      return resume.promise;
    };

    const response = a.call(restore, ['archived', f.expected], signal.signal);
    try {
      await committed.promise;
      if (boundary === 'release') await f.release();
      if (boundary === 'owner') f.switchOwner();
      if (boundary === 'generation') f.cycleOwner();
      if (boundary === 'database') f.reinstallDb();
      if (boundary === 'retire') assert.equal((await a.retire()).status, 200);
      if (boundary === 'disconnect') {
        const closed = Promise.withResolvers<void>();
        f.state.onDisconnect = () => queueMicrotask(() => closed.resolve());
        a.stop();
        await closed.promise;
        assert.equal(f.events.size(), 0);
      }
      if (boundary === 'abort') {
        signal.abort();
        await assert.rejects(response, { name: 'AbortError' });
      }
      if (boundary === 'hold') f.hold();
    } finally {
      resume.resolve();
    }

    if (boundary !== 'abort') {
      const reply = await response;
      if (boundary === 'hold') assert.equal((await reply.json()).result.status, 'active');
      else assert.notEqual(reply.status, 200);
    }
    assert.equal(f.cold('SELECT count(*) AS value FROM transitions'), 1);
    assert.equal(f.events.getEventsSince(0).filter(e => e.type === 'session_changed').length, 1);
    assert.equal(f.archiveSyncCalls(), 1);
  });
}

for (const boundary of ['hold', 'release', 'owner', 'retire'] as const) {
  test('committed messages:updateContent checks the original receiver on ' + boundary, async t => {
    const f = await fixture(t);
    const a = await f.window('win-edit-' + boundary);
    const committed = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    f.state.beforeDelivery = () => {
      committed.resolve();
      return resume.promise;
    };

    const nextText = 'Committed edit ' + boundary;
    const response = a.call(edit, ['original', 'm', nextText]);
    try {
      await committed.promise;
      if (boundary === 'hold') f.hold();
      if (boundary === 'release') await f.release();
      if (boundary === 'owner') f.switchOwner();
      if (boundary === 'retire') assert.equal((await a.retire()).status, 200);
    } finally {
      resume.resolve();
    }

    const reply = await response;
    if (boundary === 'hold') {
      assert.equal(reply.status, 200);
      assert.equal((await reply.json()).result.content, nextText);
    } else {
      assert.notEqual(reply.status, 200);
    }
    assert.equal(f.cold("SELECT content AS value FROM messages WHERE id = 'message'"), nextText);
  });
}
