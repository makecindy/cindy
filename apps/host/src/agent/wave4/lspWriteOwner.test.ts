import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { withCrossProcessLock } from '../../../../desktop/src/main/device-link/crossProcessLock.js';
import { createLspSettingsOwner } from '../../../../desktop/src/main/maker-host/lspSettingsOwnerCore.js';
import { savedSettingsFamily } from '../../assembly/saved-settings.js';
import { testAssemblyContext } from '../../test-support/assembly-context.mjs';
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
import { createLspWriteOwner } from './lspWriteOwner.js';

const channel = 'maker:lsp-mode:set';
const entry: HostIpcEntry = {
  channel, audience: ['local'], nativeOnly: true, documentScope: 'connection', access: 'write',
  contractVersion: 1, sender: 'trusted-app-renderer', params: [{ type: 'json' }], result: { type: 'json' },
};
const receipt = { effective: 'next-session' };
type Hook = () => void;

async function fixture(t: TestContext, legacy = false) {
  const root = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'lsp-owner-')));
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const importSource = path.join(root, 'source');
  const file = path.join(profile, 'lsp-mode-settings.json');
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
    held: false, generation: 0, active: true, exclusive: true, commits: 0, authorized: true,
    entered: undefined as Hook | undefined, committed: undefined as Hook | undefined, onReply: undefined as Hook | undefined,
  };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent() { assert.ok(state.active); },
    verifyRetirement: async profile => ({ profile, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' }),
  }, () => state.held);
  cleanup.push(() => occupancy.release());
  const lease = occupancy.admission;
  assert.ok(lease);
  configureAppDataDir(root);
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', 'A', true);
  const owner = getActiveDataOwnerPushStamp();
  const dir = ownerScopedUserDataPath();
  fs.mkdirSync(dir, { recursive: true });
  const db = new Database(path.join(dir, 'lsp.sqlite'));
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  setCurrentDbClient(client, 'A');
  cleanup.push(() => { clearCurrentDbClient(client); db.close(); });
  const admission = legacy ? { profile, assertCurrent: lease.assertCurrent } : lease;
  const proof = { profile, lease: admission, assertCurrent() { assert.ok(state.authorized); } };
  const log = {
    info() { state.commits++; state.committed?.(); },
    warn() { assert.fail('Unexpected settings warning'); },
  };
  const ports = {
    profileDir: profile, log, exclusive: () => state.exclusive ? proof : null,
    holdGeneration: () => state.generation, admission: () => admission,
  };
  const cloud = createLspSettingsOwner(() => profile, { ...log, info: message => assert.ok(message) }, 'host').getLspSettingsStore();
  const write = createLspWriteOwner(ports);
  const read = savedSettingsFamily.bind(testAssemblyContext({
    profileDir: profile, localDbAdmission: {
      readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: () => !state.active,
      profileHoldGeneration: ports.holdGeneration, assertWritable: lease.assertCurrent,
    },
  }))['maker:lsp-mode:get'];
  const controllers = createHostConfirmations({ current: () => !!getCurrentDbClientSnapshot() });
  const token = randomUUID();
  const instanceId = randomUUID();
  const route = createHostIpcRoute({
    instanceId, entries: [entry], readOwnerStamp: getActiveDataOwnerPushStamp, assertWritable: lease.assertCurrent,
    bindings: { async [channel](args, ctx) {
      const document = controllers.captureDocument(ctx, getActiveDataOwnerPushStamp, { assertCurrent: lease.assertDeliveryCurrent });
      assert.ok(document);
      const scope = { ...document, assertBeforeCommit: lease.assertCurrent };
      const pending = write(ctx, scope, args[0]);
      state.entered?.();
      const result = await pending;
      if (!state.committed) assert.deepEqual(await read([], ctx), { enabled: args[0] });
      state.onReply?.();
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
    const post = async (key: string, body: object, extra = {}) => {
      const response = await fetch(base + '/api/ipc/' + encodeURIComponent(key), {
        method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify({ owner, ...body }),
      });
      return { status: response.status, ...await response.json() as { ok: boolean; result: unknown; error?: { code: string } } };
    };
    const opened = await post(DOCUMENT_LIFETIME_CONTROL, { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    const documentTicket = opened.result;
    return {
      headers,
      call: (payload: unknown = true, extra = {}) => post(channel, { documentTicket, args: [payload] }, extra),
      retire: () => post(DOCUMENT_LIFETIME_CONTROL, { operation: 'retire', ticket: documentTicket }),
    };
  }
  return { state, profile, file, window, cloud, ports, proof, controllers, client, lease,
    hold() { state.generation++; state.held = true; },
    content: () => fs.readFileSync(file, 'utf8'),
    leftovers: () => fs.readdirSync(profile).filter(name => name.startsWith('lsp-mode-settings.json.')),
  };
}

test('two native documents read the next-session value back from the same profile', async t => {
  const f = await fixture(t);
  const a = await f.window(), b = await f.window();
  assert.deepEqual((await a.call()).result, receipt);
  assert.deepEqual(JSON.parse(f.content()), { enabled: true });
  assert.equal((await a.call(false, { 'x-cindy-model-connection': b.headers['x-cindy-model-connection'] })).status, 403);
  assert.notEqual((await b.call(false, { origin: 'https://untrusted.invalid' })).status, 200);
  assert.deepEqual((await b.call(false)).result, receipt);
  assert.deepEqual(JSON.parse(f.content()), { enabled: false });
  assert.equal(f.state.commits, 2);
  assert.deepEqual(f.leftovers(), []);
});

test('non-boolean requests and missing exclusive ownership cannot write', async t => {
  const f = await fixture(t);
  const w = await f.window();
  for (const input of [1, 'false', null, { enabled: true }]) {
    assert.equal((await w.call(input)).error?.code, 'INVALID_PARAMS');
  }
  f.state.exclusive = false;
  assert.equal((await w.call()).error?.code, 'UNSUPPORTED_CAPABILITY');
  f.state.exclusive = true;
  f.proof.profile += '-other';
  assert.notEqual((await w.call()).status, 200);
  assert.equal(fs.existsSync(f.file), false);
  assert.equal(f.state.commits, 0);
});

test('cloud and local updates serialize on one physical settings lock', async t => {
  const f = await fixture(t);
  const w = await f.window();
  let pending: ReturnType<typeof w.call> | undefined;
  const entered = Promise.withResolvers<void>();
  f.state.entered = entered.resolve;
  await withCrossProcessLock(f.file + '.lock', { label: 'lsp-mode-settings' }, async status => {
    assert.ok(status.held);
    pending = w.call(true);
    await entered.promise;
    assert.equal(f.state.commits, 0);
    f.cloud.writePatch({ enabled: false }, { preserveDefaults: true });
  });
  assert.notEqual((await pending!).status, 200);
  assert.deepEqual(JSON.parse(f.content()), { enabled: false });
  let cloud: Promise<void> | undefined;
  f.state.committed = () => {
    assert.ok(fs.existsSync(f.file + '.lock'));
    cloud = f.cloud.writePatchAtomic({ enabled: false }, { preserveDefaults: true });
  };
  assert.deepEqual((await w.call()).result, receipt);
  assert.ok(cloud);
  await cloud;
  assert.deepEqual(JSON.parse(f.content()), { enabled: false });
});

test('preserves unreadable or extended settings and linked files', async t => {
  const f = await fixture(t);
  const w = await f.window();
  for (const bytes of ['{', '{"enabled":"false"}', '{"enabled":false,"future":true}']) {
    fs.writeFileSync(f.file, bytes);
    assert.notEqual((await w.call()).status, 200);
    assert.equal(f.content(), bytes);
  }
  fs.writeFileSync(f.file, '{}');
  fs.linkSync(f.file, f.file + '.other');
  assert.notEqual((await w.call()).status, 200);
  assert.equal(f.content(), '{}');
  assert.equal(f.state.commits, 0);
});

type Fixture = Awaited<ReturnType<typeof fixture>>;
const revoke: Record<string, (f: Fixture) => void> = {
  proof: f => { f.state.authorized = false; },
  profile: f => { f.ports.profileDir += '-changed'; },
  successor: f => { f.ports.exclusive = () => ({ ...f.proof }); },
  account: () => { commitVolatileAppSession('cloud', 'B', true); },
  database: f => { clearCurrentDbClient(f.client); setCurrentDbClient(f.client, 'A'); },
  lease: f => { f.ports.admission = () => ({ ...f.lease }); },
  cutover: f => { f.state.active = false; },
  document: f => { f.controllers.retireDocuments(); },
};

for (const [name, change] of Object.entries({ ...revoke,
  generation: (f: Fixture) => { f.state.generation++; }, hold: (f: Fixture) => f.hold(),
  file: (f: Fixture) => { fs.renameSync(f.file, f.file + '.old'); fs.writeFileSync(f.file, '{}'); },
})) {
  test('rejects ' + name + ' after fsync inside the lock', async t => {
    const f = await fixture(t);
    const w = await f.window();
    fs.writeFileSync(f.file, '{}');
    let changed = false;
    const sync = fs.fsyncSync;
    t.mock.method(fs, 'fsyncSync', (fd: number) => {
      sync(fd);
      if (!changed && f.leftovers().some(n => n.endsWith('.tmp'))) {
        changed = true;
        change(f);
      }
    });
    assert.notEqual((await w.call()).status, 200);
    assert.ok(changed);
    assert.equal(f.content(), '{}');
    assert.equal(f.state.commits, 0);
    assert.ok(!f.leftovers().some(n => n.endsWith('.tmp')));
  });
}

for (const [name, change] of Object.entries(revoke)) {
  test('rejects ' + name + ' at HTTP delivery after commit', async t => {
    const f = await fixture(t);
    const w = await f.window();
    f.state.onReply = () => change(f);
    const result = await w.call();
    assert.notEqual(result.status, 200);
    assert.equal(result.result, undefined);
    assert.deepEqual(JSON.parse(f.content()), { enabled: true });
    assert.equal(f.state.commits, 1);
  });
}

for (const legacy of [false, true]) {
  test('post-commit hold checks the original delivery lease, legacy=' + legacy, async t => {
    const f = await fixture(t, legacy);
    const w = await f.window();
    f.state.committed = f.hold;
    const result = await w.call();
    if (legacy) assert.notEqual(result.status, 200);
    else assert.deepEqual(result.result, receipt);
    assert.notEqual((await w.call(false)).status, 200);
    assert.equal(f.state.commits, 1);
    assert.deepEqual(JSON.parse(f.content()), { enabled: true });
  });
}

test('a changed profile directory rejects the pending writer', async t => {
  const f = await fixture(t);
  const w = await f.window();
  const moved = f.profile + '.old';
  f.state.entered = () => {
    if (process.platform === 'win32') {
      fs.mkdirSync(moved);
      f.ports.profileDir = moved;
    } else {
      fs.renameSync(f.profile, moved);
      fs.mkdirSync(f.profile);
    }
  };
  try {
    assert.notEqual((await w.call()).status, 200);
    assert.equal(fs.existsSync(f.file), false);
    assert.equal(fs.existsSync(path.join(moved, path.basename(f.file))), false);
    assert.equal(f.state.commits, 0);
  } finally {
    if (process.platform !== 'win32' && fs.existsSync(moved)) {
      fs.renameSync(f.profile, f.profile + '.replacement');
      fs.renameSync(moved, f.profile);
    }
  }
});

test('navigation while another writer holds the lock cancels without publishing', async t => {
  const f = await fixture(t);
  const w = await f.window();
  const entered = Promise.withResolvers<void>();
  f.state.entered = entered.resolve;
  await withCrossProcessLock(f.file + '.lock', { label: 'lsp-mode-settings' }, async status => {
    assert.ok(status.held);
    const pending = w.call();
    await entered.promise;
    assert.equal((await w.retire()).status, 200);
    assert.notEqual((await pending).status, 200);
    assert.equal(fs.existsSync(f.file), false);
    assert.equal(f.state.commits, 0);
  });
});

test('readback rejects a missing committed setting even when the default matches', async t => {
  const f = await fixture(t);
  const w = await f.window();
  f.state.committed = () => { fs.writeFileSync(f.file, '{}'); };
  assert.notEqual((await w.call(false)).status, 200);
  assert.equal(f.content(), '{}');
  assert.equal(f.state.commits, 1);
});
