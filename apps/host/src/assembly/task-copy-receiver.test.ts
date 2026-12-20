import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import sync, { realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableConfig, type SQLiteTable } from 'drizzle-orm/sqlite-core';
import JSZip from 'jszip';
import { acpProviderIdForHarness } from '@cindy/maker-core';
import { buildPeerAttachmentRef, TASK_MIGRATION_CHANNEL } from '@cindy/device-link';
import { getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { getPluginHarnessRegistry } from '../../../desktop/src/main/cindy-brain/pluginHarnesses.js';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { createPeerAttachmentStore } from '../../../desktop/src/main/device-link/peerAttachmentStoreCore.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbTransportError, DB_TRANSPORT_OUTCOME_UNKNOWN } from '../../../desktop/src/main/localDb/client/DbTransport.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { buildPlainFile } from '../../../desktop/src/main/session-share/xdtshareCrypto.js';
import { migrationScope } from '../../../desktop/src/main/task-migration/journal.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { createRecoveryArchive } from '../../../desktop/src/main/worktree/recoveryArchiveIO.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { captureTaskCopyReceiver } from './task-copy-receiver.js';
import { batchTwoSources } from './wiring/services.js';

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const root = realpathSync.native(await fs.mkdtemp(path.join(os.tmpdir(), 'task-copy-receiver-')));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await fs.rm(root, { recursive: true, force: true });
  });
  const profile = path.join(root, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const importSource = path.join(root, 'previous');
  await fs.mkdir(profile, { recursive: true });
  await fs.mkdir(importSource);
  const state = { held: false, generation: 0, pending: false };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent() {},
    verifyRetirement: async directory => ({
      profile: directory, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused',
    }),
  }, () => state.held);
  t.after(occupancy.release);
  const lease = occupancy.admission;
  assert.ok(lease);
  configureUserDataDir(profile);
  configureAppDataDir(root);
  const switchOwner = (ownerId: string | null) => configureHostOwner({ userDataDir: profile, ownerId });
  switchOwner('synthetic-a');
  t.after(() => switchOwner(null));
  const owner = getActiveDataOwnerPushStamp();
  const account = ownerScopedUserDataPath();
  await fs.mkdir(account, { recursive: true });
  const raw = new Database(path.join(account, 'fixture.sqlite'));
  t.after(() => raw.close());
  raw.exec(`
    CREATE TABLE orca_teams(id TEXT PRIMARY KEY, lead_session_id TEXT, status TEXT);
    CREATE TABLE orca_workers(id TEXT PRIMARY KEY, session_id TEXT, team_id TEXT);
  `);
  for (const table of [schema.mediaRefs, schema.mediaBlobs, schema.sessions, schema.messages, schema.sessionPrRefs, schema.ghostCards,
    schema.schedules, schema.sessionGoals, schema.imBindings, schema.sharedTaskEvents] as SQLiteTable[]) {
    const { name, columns } = getTableConfig(table);
    raw.exec('CREATE TABLE "' + name + '" (' + columns.map(c => '"' + c.name + '" ' + c.getSQLType() +
      (c.primary ? ' PRIMARY KEY' : '')).join(',') + ')');
  }
  raw.exec('CREATE UNIQUE INDEX uniq_messages_session_client ON messages(session_id, client_id)');
  const client = createDbClientForHandle({ db: raw, drizzle: drizzle(raw, { schema }) });
  setCurrentDbClient(client, owner.dataOwnerId!);
  t.after(async () => { clearCurrentDbClient(client); await client.dispose(); });
  const profileHoldGeneration = () => state.generation;
  const isOwnerBoundaryPending = () => state.pending;
  const assertWritable = () => { lease.assertCurrent(); };
  const authority = { readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending, assertWritable, profileHoldGeneration };
  const current = () => getActiveDataOwnerPushStamp().ownerGeneration === owner.ownerGeneration && !state.pending;
  const owners = createWave4RuntimeOwners({
    ...authority, profileDir: profile, instanceId: 'receiver-host', admission: () => lease,
    heldReason: () => state.held ? 'held' : null, maker: () => null, orca: () => null,
    captureDocument: (req, original) => confirmations.captureDocument(req, getActiveDataOwnerPushStamp, original),
  });
  const confirmations = owners.bindConfirmations(createHostConfirmations({ current }));
  t.after(() => confirmations.close());
  const session = { epoch: 1 };
  const services = {
    eventHub: createEventHub(), account: { realm: 'global' }, layout: { configDir: root },
    captureWave4: owners.capture, currentDeviceId: 'self',
    runtime: { state: 'ready', owner: owner.dataOwnerId }, profileDir: profile, admission: lease,
    taskWriteAdmission: authority, assertHostIpcWritable: assertWritable, inputQueue: { profileHoldGeneration },
    hostSessionStop: { ipc: {} }, hostAuxiliaryModels: { ipc: {} }, hostLog: { warn() {} },
    generatedImages: {}, interactionBroker: {}, profileHolds: {}, ownerBoundary: {},
    captureDeviceAuthority(peer: string, access: string, authorize: () => void) {
      if (peer !== 'peer' || access !== 'write') return null;
      const epoch = session.epoch;
      const check = () => { authorize(); assert.equal(session.epoch, epoch); };
      return { check, assertDeliveryCurrent: check, catalogCurrent: () => true };
    },
  };
  const link = { getSelfDeviceId: () => 'self' };
  const second = batchTwoSources(services as unknown as Parameters<typeof batchTwoSources>[0], {
    current, appPath: root, taskLink: () => link,
  } as unknown as Parameters<typeof batchTwoSources>[1]);
  (await owners.beginStartup())({ current, batch: {}, second, rotate: async () => assert.fail(), im: { official: () => null } } as never);
  t.after(owners.retire);
  owners.registerOwnerPorts(owner, lease, { binding: { assertCurrent() {}, close: async () => {} } });
  const providerId = acpProviderIdForHarness('example:agent');
  const harness = { key: 'example:agent', availability: { state: 'available' } };
  context.mock.method(getPluginHarnessRegistry(), 'list', () => [harness]);
  const hold = () => { state.held = true; ++state.generation; };
  return { root, account, raw, client, state, session, owner, link, providerId, harness, hold, switchOwner };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

function target(f: Fixture) {
  const controller = new AbortController();
  const admission = {
    controllerDeviceId: 'peer', signal: controller.signal,
    assertWritable() { assert.equal(f.state.held, false); },
    assertDelivery() { controller.signal.throwIfAborted(); },
  };
  const invoke = (request: unknown, peer = 'peer', channel: string = TASK_MIGRATION_CHANNEL) =>
    runDeviceLinkInvokeContext({ controllerDeviceId: peer, channel }, () => {
      const handler = captureTaskCopyReceiver(f.link) ?? assert.fail('receiver is not bound');
      return handler(request, admission);
    }) as Promise<{ stage?: string; supported?: true; deviceId?: string; handoff?: { digest?: string } } & Record<string, unknown>>;
  const request = { id: randomUUID(), sourceSessionId: 'original', action: 'cancel-receive' };
  const journal = migrationScope();
  const file = path.join(journal.root, 'receipts', request.id + '.json');
  return { controller, admission, invoke, request, journal, file };
}

async function material(f: Fixture, options: { media?: number; peer?: string } = {}) {
  const inbox = path.join(f.account, 'peer-attachment-inbox');
  const store = createPeerAttachmentStore(() => ({ root: inbox, current: () => true }));
  async function upload(data: Buffer, peer = options.peer ?? 'peer') {
    const integrity = { size: data.length, sha256: createHash('sha256').update(data).digest('hex') };
    const begin = await store.handlePeerAttachment(peer, { op: 'begin', ...integrity });
    assert.ok('ticket' in begin && begin.ticket);
    const ticket = begin.ticket;
    await store.handlePeerAttachment(peer, { op: 'write', ticket, offset: 0, data });
    await store.handlePeerAttachment(peer, { op: 'finish', ticket });
    return { ref: buildPeerAttachmentRef({ ...integrity, ticket }), ...integrity };
  }
  const workingDir = path.join(f.root, 'source-' + randomUUID());
  await fs.mkdir(workingDir);
  await fs.writeFile(path.join(workingDir, 'note.md'), 'example');
  const key = Buffer.alloc(32, 11);
  const archive = await createRecoveryArchive(workingDir, randomUUID(), f.root, key, '', Buffer.alloc(12, 12));
  const workspace = { version: 1, archive, key: key.toString('base64'), unpackedBytes: 7 };
  const manifest = Buffer.from(JSON.stringify(workspace));
  const zip = new JSZip();
  zip.file('manifest.json', JSON.stringify({
    formatVersion: 1, minReaderVersion: 1, appVersion: '1.0.0', platform: 'darwin', exportedAt: '2026-07-04T00:00:00.000Z',
    title: '会话', agentKind: 'acp', providerId: f.providerId, workspaceKind: 'project', originalWorkingDir: null,
    sdkSessionIds: [], activeSdkSessionId: null, exportFidelity: 'db-only', counts: { messages: 1, media: options.media ?? 0 },
    entries: [], transcripts: [],
  }));
  zip.file('session.json', JSON.stringify({ providerId: f.providerId, model: 'example', title: '会话', migrationSourceId: 'original' }));
  zip.file('messages.jsonl', JSON.stringify({ id: 'm', clientId: 'sample', role: 'user', content: '"hello"', createdAt: 1 }));
  zip.file('media-map.json', JSON.stringify({ entries: [] }));
  const files = {
    manifest: await upload(manifest), workspace: await upload(await fs.readFile(path.join(f.root, archive.file))),
    session: await upload(buildPlainFile(await zip.generateAsync({ type: 'nodebuffer' }))),
  };
  return { files, workspace, upload };
}

async function incomingCopy(t: TestContext) {
  const f = await fixture(t);
  const endpoint = target(f);
  const { files, workspace, upload } = await material(f);
  const receive = { ...endpoint.request, action: 'receive', targetProject: null, files };
  const status = { ...endpoint.request, action: 'receipt' };
  const count = () => f.raw.prepare('SELECT id FROM sessions').all().length;
  const leftovers = async () => (await fs.readdir(endpoint.journal.root).catch(() => [] as string[]))
    .filter(name => /^(receiving|project)-/.test(name));
  return { ...f, ...endpoint, files, workspace, upload, receive, status, count, leftovers };
}

async function read(file: string) {
  return JSON.parse(await fs.readFile(file, 'utf8'));
}

async function absent(file: string) {
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
}

test('Host receiver offers plain ACP copies only and refuses other requests before reserving anything', async t => {
  const f = await fixture(t);
  const { invoke, request, journal } = target(f);
  assert.deepEqual(await invoke({ action: 'caps' }),
    { supported: true, deviceId: 'self', projects: [], agents: ['acp'], acpProviders: [f.providerId] });
  const resources = { transferBytes: 1, unpackedBytes: 1, contextBytes: 1, manifestBytes: 1, repositoryBytes: 0, entries: 1 };
  assert.deepEqual(await invoke({ action: 'preflight', targetProject: null, resources }), { supported: true, deviceId: 'self' });
  await assert.rejects(invoke({ action: 'preflight', targetProject: null, resources: { ...resources, repositoryBytes: 1 } }), /MIGRATION_UNSUPPORTED/);
  await assert.rejects(invoke({ action: 'preflight', targetProject: f.root, resources }), /MIGRATION_UNSUPPORTED/);
  await assert.rejects(invoke({ action: 'preflight', targetProject: null, resources: { ...resources, transcriptBytes: 1 } }), /MIGRATION_UNSUPPORTED/);
  for (const action of ['status', 'retry', 'cancel', 'move-info']) {
    await assert.rejects(invoke({ action, sessionId: 'task' }), /MIGRATION_UNSUPPORTED/);
  }
  await assert.rejects(invoke({ action: 'start', sessionId: 'task', targetDeviceId: 'self', targetProject: null }), /MIGRATION_UNSUPPORTED/);
  await assert.rejects(invoke(request, 'other'));
  await assert.rejects(invoke(request, 'peer', 'other'));
  assert.deepEqual(await fs.readdir(journal.root).catch(() => []), []);
});

test('Host receiver imports a peer-bound encrypted workspace and SQLite session exactly once', async t => {
  const f = await incomingCopy(t);
  const result = await f.invoke(f.receive);
  assert.equal(result.stage, 'active');
  assert.match(result.handoff?.digest ?? '', /^[a-f0-9]{64}$/);
  assert.deepEqual(await f.invoke(f.receive), result);
  assert.deepEqual(await f.invoke(f.status), result);
  assert.equal(f.count(), 1);
  const record = f.journal.readIncoming(f.request.id)!;
  assert.equal(record.receiverDeviceId, 'self');
  assert.equal(path.dirname(record.workingDir), f.journal.root);
  assert.equal(await fs.readFile(path.join(record.workingDir, 'note.md'), 'utf8'), 'example');
  assert.deepEqual(f.raw.prepare('SELECT client_id FROM messages WHERE id=?').get(record.copyProof!.messageId), { client_id: 'sample' });
  assert.deepEqual(await f.invoke(f.request), result);
  assert.equal(f.journal.readIncoming(f.request.id)?.stage, 'active');
  assert.deepEqual(await f.leftovers(), [record.workingDir].map(dir => path.basename(dir)));
});

test('Host receiver refuses unsupported copy content before any journal, project or SQLite write', async t => {
  const f = await incomingCopy(t);
  const changed = (files: Partial<typeof f.files> & Record<string, unknown>) => ({ ...f.receive, files: { ...f.files, ...files } });
  await assert.rejects(f.invoke(changed({ repository: f.files.manifest })), /MIGRATION_UNSUPPORTED/);
  await assert.rejects(f.invoke(changed({ transcripts: [f.files.manifest] })), /MIGRATION_UNSUPPORTED/);
  await assert.rejects(f.invoke({ ...f.receive, targetProject: f.root }), /MIGRATION_UNSUPPORTED/);
  assert.deepEqual(await fs.readdir(f.journal.root).catch(() => []), []);
  const foreign = await f.upload(Buffer.from(JSON.stringify(f.workspace)), 'other');
  await assert.rejects(f.invoke(changed({ manifest: foreign })));
  const moved = await f.upload(Buffer.from(JSON.stringify({ ...f.workspace, move: { autoContinue: false } })));
  await assert.rejects(f.invoke(changed({ manifest: moved })), /MIGRATION_INVALID_MANIFEST/);
  const escaped = structuredClone(f.workspace);
  (escaped.archive.files as Record<string, unknown>)['../outside'] = (escaped.archive.files as Record<string, unknown>)['note.md'];
  await assert.rejects(f.invoke(changed({ manifest: await f.upload(Buffer.from(JSON.stringify(escaped))) })), /MIGRATION_INVALID_MANIFEST/);
  const media = await material(f, { media: 1 });
  await assert.rejects(f.invoke({ ...f.receive, files: media.files }), /MIGRATION_UNSUPPORTED/);
  await assert.rejects(f.invoke({ ...f.receive, sourceSessionId: 'alien' }), /INCOMPLETE_CONTEXT/);
  f.harness.availability.state = 'unavailable';
  await assert.rejects(f.invoke(f.receive), /TARGET_MODEL_UNAVAILABLE/);
  assert.equal(f.count(), 0);
  assert.deepEqual(await f.leftovers(), []);
  await absent(f.file);
  assert.equal((await f.invoke(f.status)).stage, undefined);
  assert.equal((await f.invoke(f.request)).stage, 'cancelled');
  f.harness.availability.state = 'available';
  assert.equal((await f.invoke(f.receive)).stage, 'cancelled');
  assert.equal(f.count(), 0);
});

for (const [event, recoveries] of [
  ['hold', ['retry', 'cancel']], ['disconnect', ['retry', 'cancel']], ['rejected', ['retry', 'cancel']],
  ['account', ['none']], ['device', ['none']], ['database', ['none']],
] as const) {
  for (const recovery of recoveries) {
    test('Host receiver settles a definite SQLite rollback on ' + event + (recovery === 'none' ? ' as unsent' : ' so the sender can ' + recovery), async t => {
      const f = await incomingCopy(t);
      const original = f.client.tx;
      let calls = 0;
      f.client.tx = async (name: string, input: unknown, transfer?: unknown[], check?: () => void) => {
        calls++;
        assert.equal(name, 'session.importShare');
        if (calls > 1) return original(name, input, transfer, check);
        if (event === 'rejected') {
          check!();
          assert.equal(JSON.parse(sync.readFileSync(f.file, 'utf8')).commitPending, true);
          throw new Error('SQLITE_CONSTRAINT');
        }
        if (event === 'hold') { f.hold(); f.state.held = false; }
        if (event === 'disconnect') f.controller.abort();
        if (event === 'account') f.switchOwner('synthetic-b');
        if (event === 'device') f.session.epoch++;
        if (event === 'database') setCurrentDbClient(f.client, f.owner.dataOwnerId!);
        return original(name, input, transfer, check);
      };
      await assert.rejects(f.invoke(f.receive));
      assert.equal(calls, 1);
      assert.equal(f.count(), 0);
      const unsent = await read(f.file);
      assert.equal(unsent.stage, 'receiving');
      assert.equal(unsent.commitPending, false);
      assert.ok(!(await fs.readdir(f.journal.root)).some(name => name.startsWith('receiving-')));
      if (recovery === 'none') return;
      const next = target(f);
      assert.equal((await next.invoke(f.status)).stage, undefined);
      if (recovery === 'cancel') {
        assert.equal((await next.invoke(f.request)).stage, 'cancelled');
        assert.equal((await next.invoke(f.receive)).stage, 'cancelled');
        assert.equal((await next.invoke(f.status)).stage, 'cancelled');
        assert.equal(calls, 1);
        assert.equal(f.count(), 0);
        assert.deepEqual(await f.leftovers(), []);
        return;
      }
      const result = await next.invoke(f.receive);
      assert.equal(result.stage, 'active');
      assert.deepEqual(await next.invoke(f.status), result);
      assert.deepEqual(await next.invoke(f.request), result);
      assert.equal(calls, 2);
      assert.equal(f.count(), 1);
      const record = f.journal.readIncoming(f.request.id)!;
      assert.notEqual(record.workingDir, unsent.workingDir);
      assert.equal(await fs.readFile(path.join(record.workingDir, 'note.md'), 'utf8'), 'example');
      assert.deepEqual(await f.leftovers(), [path.basename(record.workingDir)]);
    });
  }
}

test('Host receiver keeps an unknown SQLite outcome pending and refuses retry and cancel', async t => {
  const f = await incomingCopy(t);
  let calls = 0;
  f.client.tx = async (_name: string, _input: unknown, _transfer?: unknown[], check?: () => void) => {
    calls++;
    check!();
    throw createDbTransportError(DB_TRANSPORT_OUTCOME_UNKNOWN, 'synthetic lost reply');
  };
  await assert.rejects(f.invoke(f.receive), { code: DB_TRANSPORT_OUTCOME_UNKNOWN });
  assert.equal(calls, 1);
  assert.equal(f.count(), 0);
  const pending = await read(f.file);
  assert.equal(pending.stage, 'receiving');
  assert.equal(pending.commitPending, true);
  assert.deepEqual(await f.leftovers(), [path.basename(pending.workingDir)]);
  const next = target(f);
  assert.equal((await next.invoke(f.status)).stage, 'receiving');
  await assert.rejects(next.invoke(f.request), /CANNOT_CANCEL/);
  await assert.rejects(next.invoke(f.receive), /CANNOT_CANCEL/);
  assert.equal(calls, 1);
  assert.deepEqual(await read(f.file), pending);
  assert.deepEqual(await f.leftovers(), [path.basename(pending.workingDir)]);
});

test('Host receiver holds the incoming lock through SQL and reconciles a lost reply without a second import', async t => {
  const f = await incomingCopy(t);
  const original = f.client.tx;
  let calls = 0;
  f.client.tx = async (name: string, input: unknown, transfer?: unknown[], check?: () => void) => {
    calls++;
    await assert.rejects(target(f).invoke(f.status), /TARGET_BUSY/);
    await assert.rejects(target(f).invoke(f.receive), /TARGET_BUSY/);
    const result = await original(name, input, transfer, check);
    f.controller.abort();
    return result;
  };
  await assert.rejects(f.invoke(f.receive));
  assert.equal(f.count(), 1);
  const pending = f.journal.readIncoming(f.receive.id)!;
  assert.equal(pending.stage, 'receiving');
  const next = target(f);
  const id = pending.copyProof!.messageId;
  f.raw.prepare("UPDATE messages SET id='foreign' WHERE id=?").run(id);
  await assert.rejects(next.invoke(f.status), /CONFLICT/);
  f.raw.prepare("UPDATE messages SET id=? WHERE id='foreign'").run(id);
  await fs.rename(pending.workingDir, pending.workingDir + '.old');
  await fs.mkdir(pending.workingDir);
  await assert.rejects(next.invoke(f.status), /CONFLICT/);
  await fs.rmdir(pending.workingDir);
  await fs.rename(pending.workingDir + '.old', pending.workingDir);
  next.admission.assertDelivery = () => {
    if (JSON.parse(sync.readFileSync(f.file, 'utf8')).stage === 'active' && !f.state.held) f.hold();
  };
  const receipt = await next.invoke(f.status);
  assert.equal(f.state.held, true);
  assert.equal(receipt.stage, 'active');
  f.state.held = false;
  next.admission.assertDelivery = () => {};
  assert.deepEqual(await next.invoke(f.receive), receipt);
  assert.deepEqual(await next.invoke(f.status), receipt);
  assert.equal(calls, 1);
  assert.equal(f.count(), 1);
});
