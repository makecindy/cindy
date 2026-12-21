import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { hostIpcFingerprint, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../../desktop/src/main/localDb/schema.js';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { configureAppDataDir, configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { createEventHub } from '../../events.mjs';
import { createHostConfirmations } from '../../host-confirmations.js';
import { createHostIpcRoute } from '../../ipc-route.mjs';
import { resolveHostRegion } from '../../profile-path.mjs';
import { createHostServer } from '../../server.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { runDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { createDesktopRemoteOutboxStore, serializeOutboxOperation } from '../../../../desktop/src/main/maker-host/remoteOutboxStoreCore.js';
import { createMediaPublicationLock } from '../../../../desktop/src/main/cindy-media/mediaPublicationLock.js';
import { createBlobStore } from '../../../../desktop/src/main/cindy-media/blobStore.js';
import { createSenderOutboxOwner, withSenderOutboxWriter, type SenderOutboxPorts } from './senderOutboxOwner.js';

const channel = 'outbox:owner-test';
const entry: HostIpcEntry = {
  channel, audience: ['local'], nativeOnly: true, documentScope: 'connection', access: 'read',
  contractVersion: 1, sender: 'trusted-app-renderer', params: [{ type: 'json' }], result: { type: 'json' },
};
const { join } = path;

function message(clientId = 'c', sessionId = 's') {
  return { kind: 'message', deviceId: 'device', sessionId, clientId, createdAt: 1,
    queued: { clientId, content: 'body', createdAt: new Date(1).toISOString() } };
}
type Writer = Parameters<Parameters<typeof withSenderOutboxWriter>[1]>[0];
type Action = 'list' | 'upsert' | 'remove' | 'remove-session';
const supports = !!fs.constants.O_NOFOLLOW;
const pinnedRead = supports || process.platform === 'win32';

async function fixture(t: TestContext) {
  const root = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'outbox-owner-')));
  const profile = join(root, 'CindyHost', resolveHostRegion());
  const importSource = join(root, 'source');
  for (const dir of [profile, importSource]) fs.mkdirSync(dir, { recursive: true });
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  const cleanup: Array<() => unknown> = [];
  t.after(async () => {
    for (const close of cleanup.reverse()) await close();
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await fs.promises.rm(root, { recursive: true, force: true });
  });

  const state = {
    proof: undefined as Writer['proof'] | undefined,
    held: false, generation: 0, location: 'local' as 'local' | 'remote',
    origin: 'document' as 'document' | 'device', device: false, authorized: true,
    onReply: undefined as (() => unknown) | undefined, onQueued: undefined as (() => void) | undefined,
  };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent() { assert.equal(process.env.CINDY_HOST_APP_DATA_DIR, root); },
    verifyRetirement: async profile => ({ profile, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' }),
  }, () => state.held);
  cleanup.push(() => occupancy.release());
  const lease = occupancy.admission;
  assert.ok(lease);
  configureAppDataDir(root); configureUserDataDir(profile);
  commitVolatileAppSession('cloud', 'A', true);
  const owner = getActiveDataOwnerPushStamp(), dir = ownerScopedUserDataPath();
  fs.mkdirSync(dir, { recursive: true });
  const db = new Database(join(profile, 'account.sqlite'));
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, 'A');
  cleanup.push(() => { clearCurrentDbClient(client); db.close(); });

  const file = join(dir, 'desktop-remote-outbox.json');
  const entered = Promise.withResolvers<Writer>(), finish = Promise.withResolvers<void>();
  const lifetime = withSenderOutboxWriter(dir, async writer => {
    entered.resolve(writer);
    await finish.promise;
  });
  lifetime.catch(entered.reject);
  cleanup.push(() => { finish.resolve(); return lifetime; });
  const writer = await entered.promise;
  const target = { location: 'local' as const, profile, ownerId: 'A' };
  let registration: SenderOutboxPorts['registration'];
  let api: ReturnType<typeof createSenderOutboxOwner> | undefined;
  const controllers = createHostConfirmations({ current: () => !!getCurrentDbClientSnapshot() });
  const token = randomUUID(), instanceId = randomUUID();
  const route = createHostIpcRoute({
    instanceId, entries: [entry], readOwnerStamp: getActiveDataOwnerPushStamp, assertWritable: lease.assertCurrent,
    bindings: { async [channel](args, ctx) {
      const [action, input] = args[0] as [Action | 'bind', { sessionId: string; clientId: string; kind?: 'creation' | 'message' }];
      if (action === 'bind') {
        const doc = controllers.captureDocument(ctx, getActiveDataOwnerPushStamp, { assertCurrent: lease.assertDeliveryCurrent });
        assert.ok(doc && !registration);
        registration = doc.registration;
        return true;
      }
      api ??= createSenderOutboxOwner({
        registration, captureDocument: controllers.captureDocument, admission: () => lease,
        authority: { readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: () => false,
          profileHoldGeneration: () => state.generation, assertWritable: () => { assert.ok(state.authorized); } },
        sender: () => ({ proof: state.proof ?? writer.proof, location: state.location }),
      });
      const ownerApi = api;
      const capture = () => ownerApi.capture(ctx, state.origin);
      const calls = state.device ? runDeviceLinkInvokeContext({ controllerDeviceId: 'peer', channel }, capture) : capture();
      const operation = action === 'list' ? calls.list() : action === 'upsert' ? calls.upsert(input)
        : action === 'remove' ? calls.remove(input)
        : calls.removeSession(input.sessionId);
      state.onQueued?.();
      const result = await operation;
      await state.onReply?.();
      return result;
    } },
  });
  const server = createHostServer({
    instanceId, token, events: createEventHub(), ipcRoute: route,
    readSessionOwnerStamp: getActiveDataOwnerPushStamp, isOwnerReady: () => !!getCurrentDbClientSnapshot(),
    connectController(caller: string, send: Parameters<typeof controllers.connect>[1]) {
      const disconnect = controllers.connect(caller, send);
      return Object.assign(() => disconnect(), {
        registerDocument: (id: string, deliver: typeof send) => disconnect.registerDocument(id, owner, deliver),
      });
    },
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  cleanup.push(async () => {
    controllers.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = 'http://127.0.0.1:' + address.port;
  async function window() {
    const document = randomUUID();
    const headers = {
      authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId, 'x-cindy-model-connection': randomUUID(),
      'x-cindy-host-owner': 'A', 'x-cindy-host-owner-generation': String(owner.ownerGeneration),
      'x-cindy-ipc-document': document, 'x-cindy-ipc-contract': hostIpcFingerprint(entry), 'content-type': 'application/json',
    };
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({
      confirmations: true, open: (query, signal) => fetch(base + '/events' + query, { headers, signal }),
      onState: s => { if (s.status === 'connected') ready.resolve(); },
      onError: ready.reject, onEvent: () => assert.fail('Unexpected event'),
    });
    cleanup.push(stream.stop);
    await ready.promise;
    const post = async (key: string, body: object) => {
      const response = await fetch(base + '/api/ipc/' + encodeURIComponent(key), {
        method: 'POST', headers, body: JSON.stringify({ owner, ...body }),
      });
      return { status: response.status, ...await response.json() as { ok: boolean; result: unknown; error?: { code: string } } };
    };
    const opened = await post(DOCUMENT_LIFETIME_CONTROL, { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    return {

      ticket: opened.result,
      call: (action: Action | 'bind', input: object = {}, ticket = opened.result) =>
        post(channel, { documentTicket: ticket, args: [[action, input]] }),
      retire: () => post(DOCUMENT_LIFETIME_CONTROL, { operation: 'retire', ticket: opened.result }),
    };
  }

  const [one, two] = await Promise.all([window(), window()]);
  assert.equal((await one.call('bind')).ok, true);
  const lock = createMediaPublicationLock(() => profile);
  const sender = createDesktopRemoteOutboxStore({
    resolveOwnerScope: () => owner.dataOwnerId!, resolveProfileRoot: () => profile,
    resolveFilePath: () => file, withMediaLock: lock.withMediaLock,
  });
  return {
    profile, dir, file, lock, sender, writer, target, state, one, two, call: one.call,
    reinstall: () => setCurrentDbClient(client, 'A'), lose: lease.release,
    switchAccount: () => commitVolatileAppSession('cloud', 'B', true),
    stop: () => { finish.resolve(); return lifetime; },
    bytes: () => fs.readFileSync(file, 'utf8'),
    rows: () => JSON.parse(fs.readFileSync(file, 'utf8')).records as Array<ReturnType<typeof message>>,
  };
}

test('one physical sender excludes a second process and drains old admissions and the file queue', async t => {
  const f = await fixture(t);
  const script = `
    import { withSenderOutboxWriter } from ${JSON.stringify(new URL('./senderOutboxOwner.ts', import.meta.url).href)};
    try { await withSenderOutboxWriter(process.argv[1], async () => { process.exitCode = 2; }); }
    catch (error) { if (!String(error).includes('Original outbox writer unavailable')) throw error; }
  `;
  const child = spawn(process.execPath, ['--import', 'tsx', '--import', new URL('../../loaders/register-raw.mjs', import.meta.url).href, '--input-type=module', '-e', script, f.dir],
    { stdio: ['ignore', 'ignore', 'inherit'] });
  assert.equal((await once(child, 'exit'))[0], 0);
  const actions: Action[] = ['list', 'upsert', 'remove', 'remove-session'];
  const denied = async () => {
    for (const action of actions) assert.equal((await f.call(action, message())).ok, false, action);
  };
  await denied();
  await assert.rejects(f.writer.stopAndDrain({ ...f.target, location: 'remote' }));
  await assert.rejects(f.writer.stopAndDrain({ ...f.target, ownerId: 'B' }));
  assert.deepEqual(await f.writer.submit(() => f.sender.list()), []);
  assert.equal(fs.existsSync(f.file), false);
  const release = Promise.withResolvers<void>();
  const job = f.writer.submit(async () => {
    await release.promise;
    if (supports) await f.sender.upsert(message());
  });
  let done = false;
  const drain = f.writer.stopAndDrain(f.target).then(() => { done = true; });
  try {
    await denied();
    assert.equal(done, false);
    await assert.rejects(f.writer.submit(() => f.sender.upsert(message())));
    assert.equal(fs.existsSync(f.file), false);
    release.resolve();
    await job;
    await drain;
  } finally { release.resolve(); }
  const read = await f.call('list');
  assert.equal(read.ok, true);
  assert.equal((read.result as unknown[]).length, supports ? 1 : 0);
  await f.stop();
  assert.equal((await f.call('list')).ok, false);
});

test('only the original native registration and physical account may operate the outbox', async t => {
  const f = await fixture(t);
  await f.writer.stopAndDrain(f.target);
  f.state.location = 'remote';
  assert.equal((await f.call('list')).ok, false);
  f.state.location = 'local';
  const other = f.profile + '-other';
  const account = join(other, path.relative(f.profile, f.dir));
  fs.mkdirSync(account, { recursive: true });
  await withSenderOutboxWriter(account, async writer => {
    await writer.stopAndDrain({ ...f.target, profile: other });
    f.state.proof = writer.proof;
    assert.equal((await f.call('list')).ok, false);
  });
  f.state.proof = undefined;
  assert.equal((await f.call('list')).ok, true);
  assert.equal((await f.two.call('list')).ok, false);
  assert.equal((await f.two.call('list', {}, f.one.ticket)).ok, false);
  assert.equal((await f.call('list', {}, null)).ok, false);
  f.state.origin = 'device';
  assert.equal((await f.call('list')).ok, false);
  f.state.origin = 'document';
  f.state.device = true;
  assert.equal((await f.call('list')).ok, false);
  f.state.device = false;
  f.state.location = 'remote';
  assert.equal((await f.call('list')).ok, false);
  f.state.location = 'local';
  const old = f.dir + '-old';
  fs.renameSync(f.dir, old);
  try {
    fs.mkdirSync(f.dir);
    assert.equal((await f.call('list')).ok, false);
    assert.deepEqual(fs.readdirSync(f.dir), []);
  } finally { fs.rmdirSync(f.dir); fs.renameSync(old, f.dir); }
  assert.equal((await f.call('list')).ok, true);
});

test('media lock protects real blobs, ordered retries and exact removals', async t => {
  const f = await fixture(t);
  await f.writer.stopAndDrain(f.target);
  const row = message();
  if (!supports) {
    assert.equal((await f.call('upsert', row)).error?.code, 'UNSUPPORTED_CAPABILITY');
    assert.equal(fs.existsSync(f.file), false);
    const clean = JSON.stringify({ version: 1, records: [], nextSeq: 1 });
    fs.writeFileSync(f.file, clean);
    if (!pinnedRead) {
      assert.equal((await f.call('list')).error?.code, 'UNSUPPORTED_CAPABILITY');
      return;
    }
    const read = await f.call('list');
    assert.equal(read.ok, true);
    assert.deepEqual(read.result, []);
    assert.equal(f.bytes(), clean);
    assert.equal((await f.call('upsert', row)).error?.code, 'UNSUPPORTED_CAPABILITY');
    assert.equal(f.bytes(), clean);
    const expired = JSON.stringify({ version: 1, nextSeq: 2, records: [{ ...row, localSeq: 1 }] });
    fs.writeFileSync(f.file, expired);
    assert.equal((await f.call('list')).error?.code, 'UNSUPPORTED_CAPABILITY');
    assert.equal(f.bytes(), expired);
    assert.deepEqual(fs.readdirSync(path.dirname(f.file)).filter(name => name.endsWith('.tmp')), []);
    return;
  }
  const blobs = createBlobStore({ getUserDataDir: () => f.profile });
  const attached = (url: string) => ({ ...row, queued: { ...row.queued,
    attachments: [{ id: 'a', category: 'image', name: 'file.png', url }] } });
  const missing = blobs.blobUrl('a'.repeat(64), '.png');
  assert.equal((await f.call('upsert', attached(missing))).ok, false);
  assert.equal(fs.existsSync(f.file), false);
  const blob = await blobs.writeBlob({ buffer: Buffer.from('data'), mimeType: 'image/png' });
  const first = await f.call('upsert', attached(blob.url));
  assert.equal((first.result as { localSeq: number }).localSeq, 1);
  assert.equal(fs.statSync(f.lock.revisionPath()).size, 36);
  const upsert = async (item: object, seq: number) => {
    const saved = await f.call('upsert', { ...item, localSeq: 1 });
    assert.equal((saved.result as { localSeq: number }).localSeq, seq);
  };
  await upsert(row, 1);
  await upsert(message('other'), 2);
  await upsert({ ...row, kind: 'creation', createArgs: {}, firstMessage: row.queued }, 3);
  await upsert(message('c', 'x'), 4);
  assert.equal((await f.call('remove', { ...row, kind: '' })).ok, false);
  assert.equal((await f.call('remove', row)).result, true);
  assert.deepEqual(f.rows().map(x => [x.sessionId, x.clientId, x.kind]),
    [['s', 'other', 'message'], ['s', 'c', 'creation'], ['x', 'c', 'message']]);
  assert.equal((await f.call('remove', { sessionId: 's', clientId: 'c' })).result, true);
  assert.equal((await f.call('remove-session', row)).result, 1);
  assert.deepEqual(f.rows().map(x => x.sessionId), ['x']);
  await upsert(message('d'), 5);
});

test('dirty list refuses to bypass an outstanding queue fence or publish during hold', async t => {
  const f = await fixture(t);
  const expired = JSON.stringify({ version: 1, nextSeq: 2, records: [{ ...message(), localSeq: 1 }] });
  fs.writeFileSync(f.file, expired);
  const release = Promise.withResolvers<void>();
  assert.equal((await f.call('list')).ok, false);
  assert.equal(f.bytes(), expired);
  const prior = serializeOutboxOperation(f.file, () => release.promise);
  let drained = false;
  const stop = f.writer.stopAndDrain(f.target).then(() => { drained = true; });
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(drained, false);
    assert.throws(() => f.writer.proof.assertStoppedAndDrained());
    assert.equal((await f.call('list')).ok, false);
    assert.equal(f.bytes(), expired);
  } finally { release.resolve(); await prior; await stop; }
  if (!supports) {
    assert.equal((await f.call('list')).error?.code, 'UNSUPPORTED_CAPABILITY');
    return;
  }
  f.state.held = true;
  assert.equal((await f.call('list')).ok, false);
  assert.equal(f.bytes(), expired);
  assert.equal(fs.existsSync(f.lock.revisionPath()), false);
  f.state.held = false;
  assert.deepEqual((await f.call('list')).result, []);
  assert.deepEqual(f.rows(), []);
  const revision = fs.readFileSync(f.lock.revisionPath(), 'utf8');
  f.state.held = true;
  assert.deepEqual((await f.call('list')).result, []);
  assert.equal(fs.readFileSync(f.lock.revisionPath(), 'utf8'), revision);
});

test('the physical media lock fences the host through transient hold and document retirement', async t => {
  const f = await fixture(t);
  await f.writer.stopAndDrain(f.target);
  if (!supports) return assert.equal((await f.call('upsert', message())).ok, false);
  const attempt = async (change: () => unknown) => {
    const queued = Promise.withResolvers<void>();
    f.state.onQueued = queued.resolve;
    let request!: ReturnType<typeof f.call>;
    await f.lock.withRootLock(async () => {
      request = f.call('upsert', message());
      await Promise.race([queued.promise, request.then(() => assert.fail('request not admitted'))]);
      await change();
      assert.equal(fs.existsSync(f.file), false);
    });
    assert.equal((await request).ok, false);
    assert.equal(fs.existsSync(f.file), false);
    assert.equal(fs.existsSync(f.lock.revisionPath()), false);
  };
  await attempt(() => f.state.generation++);
  await attempt(() => { f.state.held = true; });
  f.state.held = false;
  await attempt(() => { f.state.authorized = false; });
  f.state.authorized = true;
  await attempt(f.one.retire);
});

test('a change at the media revision blocks the main replace and hold after replace preserves delivery', async t => {
  const f = await fixture(t);
  await f.writer.stopAndDrain(f.target);
  if (!supports) return assert.equal((await f.call('upsert', message())).ok, false);
  let published = 0, before = true;
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (source: fs.PathLike, target: fs.PathLike) => {
    rename(source, target);
    if (String(target) === f.lock.revisionPath() && before) f.state.held = true;
    if (path.basename(String(target)) === path.basename(f.file)) {
      published++;
      f.state.held = true;
      f.state.generation++;
    }
  });
  assert.equal((await f.call('upsert', message())).ok, false);
  assert.equal(f.state.held, true);
  assert.equal(fs.existsSync(f.file), false);
  f.state.held = before = false;
  assert.equal((await f.call('upsert', message())).ok, true);
  assert.equal(f.state.held, true);
  assert.equal(published, 1);
  assert.deepEqual(f.rows().map(row => row.clientId), ['c']);
});

for (const timing of ['queued', 'reply']) {
  for (const fault of ['database', 'account', 'lease', 'document', 'writer']) {
    if (timing === 'queued' && fault === 'document') continue;
    test(timing + ' revocation of ' + fault + ' refuses stale publication or delivery', async t => {
      const f = await fixture(t);
      await f.writer.stopAndDrain(f.target);
      if (!supports) return assert.equal((await f.call('upsert', message())).ok, false);
      const change = () => {
        if (fault === 'database') f.reinstall();
        if (fault === 'account') f.switchAccount();
        if (fault === 'lease') f.lose();
        if (fault === 'writer') f.state.location = 'remote';
      };
      if (timing === 'queued') f.state.onQueued = change;
      else f.state.onReply = fault === 'document' ? f.one.retire : change;
      const result = await f.call('upsert', message());
      assert.equal(result.ok, false);
      assert.equal(result.result, undefined);
      if (timing === 'reply') assert.deepEqual(f.rows().map(row => row.clientId), ['c']);
      else {
        assert.equal(fs.existsSync(f.file), false);
        assert.equal(fs.existsSync(f.lock.revisionPath()), false);
      }
    });
  }
}
