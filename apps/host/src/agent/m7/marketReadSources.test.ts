import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { acquireHostAdmission, AdmissionError } from '@cindy/maker-core/handover-gate';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { marketCloneSlug } from '../../../../desktop/src/main/plugin-market/sources/index.js';
import { configureAppDataDir, configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../claude-auth.mjs';
import { HOST_IPC_CALLER_DOCUMENT_HEADER, hostIpcFingerprint, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { randomUUID } from 'node:crypto';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { createHostServer } from '../../server.mjs';
import { createEventHub } from '../../events.mjs';
import { createHostConfirmations } from '../../host-confirmations.js';
import { createHostIpcRoute } from '../../ipc-route.mjs';
import type { HostIpcBinding } from '../../ipc-bindings/index.js';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { bindMarketReadSources } from './marketReadSources.js';

type Source = { type: 'local'; path: string } | { type: 'git'; url: string; sparsePaths: string[] };

function writeMarketplace(dir: string, name: string, ids: string[]) {
  for (const id of ids) {
    const plugin = path.join(dir, 'plugins', id);
    fs.mkdirSync(plugin, { recursive: true });
    fs.writeFileSync(path.join(plugin, 'ghost.json'), JSON.stringify({
      schemaVersion: 2, id, name: `Plugin ${id}`, version: '1.0.0', entry: 'main.js', slots: ['notify'],
    }));
    fs.writeFileSync(path.join(plugin, 'main.js'), 'export {}');
  }
  const manifest = path.join(dir, '.agents', 'plugins');
  fs.mkdirSync(manifest, { recursive: true });
  fs.writeFileSync(path.join(manifest, 'marketplace.json'), JSON.stringify({
    name, plugins: ids.map(id => ({ name: id, source: `plugins/${id}` })),
  }));
}

function tree(root: string) {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { recursive: true, encoding: 'utf8' }).sort().map(name => {
    const file = path.join(root, name);
    const stat = fs.lstatSync(file, { bigint: true });
    return [name, String(stat.mtimeNs), String(stat.ino), stat.isFile() ? fs.readFileSync(file).toString('hex') : null];
  });
}

function seedOwnerMarket(root: string, directory: string, label: string) {
  const local = path.join(root, `${label}-local`);
  writeMarketplace(local, `${label}-local`, ['alpha', 'beta']);
  const git: Source = { type: 'git', url: `https://fixture.invalid/${label}.git`, sparsePaths: [] };
  const slot = path.join(directory, 'sources', marketCloneSlug(`${label}-git`, git));
  writeMarketplace(path.join(slot, 'versions', 'v1'), `${label}-git`, ['gamma']);
  fs.writeFileSync(path.join(slot, 'current'), 'v1');
  const configs = [
    { name: `${label}-local`, source: { type: 'local', path: local }, addedAt: '2026-01-01', lastSyncedAt: null, lastRevision: null },
    { name: `${label}-git`, source: git, addedAt: '2026-01-02', lastSyncedAt: '2026-01-03', lastRevision: 'abc' },
    { name: `${label}-gone`, source: { type: 'local', path: path.join(root, `${label}-missing`) }, addedAt: '2026-01-04',
      lastSyncedAt: null, lastRevision: null },
  ];
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'sources.v1.json.bak'), JSON.stringify({ schemaVersion: 1, sources: configs }));
  fs.mkdirSync(path.join(directory, 'source-id', 'v1'), { recursive: true });
  fs.writeFileSync(path.join(directory, 'source-id', 'v1', 'key'), 'damaged');
}

async function routeFor(t: TestContext, entry: HostIpcEntry, binding: HostIpcBinding) {
  const route = createHostIpcRoute({
    instanceId: 'host-a', entries: [entry], bindings: { [entry.channel]: binding },
    readOwnerStamp: () => getActiveDataOwnerPushStamp(), isOwnerBoundaryPending: isAppSessionBoundaryPending,
  });
  const confirmations = createHostConfirmations({ current: () => true });
  const token = randomUUID(), id = randomUUID(), owner = getActiveDataOwnerPushStamp();
  let beforeSend = async () => {};
  let requestSignal: AbortSignal | undefined;
  const server = createHostServer({ instanceId: 'host-a', token, events: createEventHub(),
    readSessionOwnerStamp: getActiveDataOwnerPushStamp, isOwnerReady: () => true,
    connectController(caller: string, send: () => boolean) {
      const close = confirmations.connect(caller, send);
      const register = close.registerDocument;
      return Object.assign(close, { registerDocument: (doc: string, deliver: () => boolean) => register(doc, owner, deliver) });
    },
    ipcRoute: { ...route, async handle(request: Parameters<typeof route.handle>[0]) {
      const response = await route.handle(requestSignal && request.channel === entry.channel
        ? { ...request, signal: AbortSignal.any([request.signal, requestSignal]) } : request);
      if (request.channel !== entry.channel || !response.prepareReply) return response;
      const finalize = await response.prepareReply();
      return { ...response, prepareReply: async () => { await beforeSend(); return finalize; } };
    } },
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;
  const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': 'host-a', 'x-cindy-model-connection': id,
    'x-cindy-host-owner': owner.dataOwnerId!, 'x-cindy-host-owner-generation': String(owner.ownerGeneration) };
  const post = async (channel: string, doc: string, body: object) => fetch(url + '/api/ipc/' + encodeURIComponent(channel), {
    method: 'POST', headers: { ...headers, 'content-type': 'application/json', [HOST_IPC_CALLER_DOCUMENT_HEADER]: doc,
      'x-cindy-ipc-contract': hostIpcFingerprint(entry) }, body: JSON.stringify({ ...body, owner }),
  });
  const ready = Promise.withResolvers<void>();
  t.after(() => { confirmations.close(); server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  assert.equal((await post(entry.channel, 'missing', { args: [] })).status, 403);
  const stream = startHostEventStream({ confirmations: true,
    open: (query, signal) => fetch(url + '/events' + query, { headers, signal }),
    onState(state) { if (state.status === 'connected') ready.resolve(); }, onError: ready.reject, onEvent() {} });
  t.after(() => stream.stop());
  await ready.promise;
  return async (args: unknown[], perturb: (request: { abort(): void; revokeDocument(): void }) => void) => {
    const doc = randomUUID();
    const opened = await post('internal:document-lifetime', doc, { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    const ticket = (await opened.json()).result;
    assert.equal(typeof ticket, 'string');
    const target = route.authenticatedDocument(id, doc, owner);
    assert.ok(target);
    const cancel = new AbortController();
    requestSignal = cancel.signal;
    beforeSend = async () => {
      let retire: Promise<Response> | undefined;
      perturb({ abort: () => cancel.abort(), revokeDocument: () => { retire = post('internal:document-lifetime', doc, { operation: 'retire', ticket }); } });
      if (retire) assert.equal((await retire).status, 200);
    };
    const response = await post(entry.channel, doc, { args, documentTicket: ticket });
    return { status: response.status, body: await response.json() };
  };
}

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'market-read-source-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  fs.mkdirSync(profile);
  fs.mkdirSync(path.join(root, 'app-data'));
  configureUserDataDir(profile);
  configureAppDataDir(path.join(root, 'app-data'));
  configureHostOwner({ userDataDir: profile, ownerId: 'synthetic-a' });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  const directoryA = ownerScopedUserDataPath('plugin-market');
  seedOwnerMarket(root, directoryA, 'a');
  let hold: string | null = null;
  let holdGeneration = 0;
  let holdReads = 0;
  let onHoldRead: ((read: number) => void) | undefined;
  const occupancy = await acquireHostAdmission(profile, {
    assertWritable() { if (hold) throw new AdmissionError('WRITER_STILL_RUNNING'); },
    verifyRetirement: async () => {}, fenceDatabases: async () => {},
  }, true);
  t.after(() => occupancy.release());
  const lease = occupancy.admission!;
  const source = bindMarketReadSources(() => ({
    sessionControl: { profile: lease.profile, current: () => lease },
    holdGeneration: () => { onHoldRead?.(++holdReads); return holdGeneration; },
    readOwner: () => isAppSessionBoundaryPending() ? null : getActiveDataOwnerPushStamp(),
  }));
  const replies: Array<() => boolean> = [];
  const list = (callerDocument = 'doc-1', signal = new AbortController().signal) =>
    source['plugin-market:list-sources']([], {
      owner: getActiveDataOwnerPushStamp(), signal, ...(callerDocument ? { callerDocument } : {}),
      registerReplyCheck: check => { replies.push(check); },
    });
  return {
    source, root, profile, directoryA, list, replies,
    snapshot: () => tree(profile).concat(tree(path.join(root, 'a-local'))),
    observeHoldReads(hook: (read: number) => void) { holdReads = 0; onHoldRead = hook; return () => { onHoldRead = undefined; return holdReads; }; },
    advanceHold() { holdGeneration++; },
    setHold(value: string | null) { hold = value; },
    switchAccount() {
      configureHostOwner({ userDataDir: profile, ownerId: 'synthetic-b' });
      const directoryB = ownerScopedUserDataPath('plugin-market');
      if (!fs.existsSync(directoryB)) seedOwnerMarket(root, directoryB, 'b');
      return () => configureHostOwner({ userDataDir: profile, ownerId: 'synthetic-a' });
    },
  };
}

test('lists owner sources from a backup-only cold store without repairing, rotating or writing anything', async t => {
  const f = await fixture(t);
  const before = f.snapshot();
  const listed = await f.list();
  assert.deepEqual(f.snapshot(), before);
  assert.equal(fs.existsSync(path.join(f.directoryA, 'sources.v1.json')), false);
  assert.equal(fs.readFileSync(path.join(f.directoryA, 'source-id', 'v1', 'key'), 'utf8'), 'damaged');
  assert.deepEqual(listed.map(entry => [entry.name, entry.status, entry.pluginCount, entry.errorCode]), [
    ['a-local', 'ok', 2, null],
    ['a-git', 'ok', 1, null],
    ['a-gone', 'error', 0, 'MARKET_SOURCE_INVALID'],
  ]);
  assert.equal(f.replies.length, 1);
  assert.equal(f.replies[0]!(), true);
});

test('refuses without a caller document, a live profile lease or a live signal and writes nothing', async t => {
  const f = await fixture(t);
  const before = f.snapshot();
  await assert.rejects(f.list(''), /Market document is unavailable/);
  f.setHold('Desktop is using this profile');
  await assert.rejects(f.list(), Error);
  f.setHold(null);
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(f.list('doc-1', aborted.signal), { name: 'AbortError' });
  assert.deepEqual(f.snapshot(), before);
  assert.equal(f.replies.length, 0);
});

test('refuses a caller whose owner stamp is no longer the active account', async t => {
  const f = await fixture(t);
  const stamp = getActiveDataOwnerPushStamp();
  const restore = f.switchAccount();
  t.after(restore);
  const before = f.snapshot();
  const source = bindMarketReadSources(() => ({
    sessionControl: undefined, holdGeneration: () => 0,
    readOwner: () => getActiveDataOwnerPushStamp(),
  }));
  await assert.rejects(source['plugin-market:list-sources']([], {
    owner: stamp, signal: new AbortController().signal, callerDocument: 'doc-1',
  }), /Active account changed/);
  assert.deepEqual(f.snapshot(), before);
});

test('a profile hold advancing at any point of the read refuses the listing and keeps the store untouched', async t => {
  const f = await fixture(t);
  const stop = f.observeHoldReads(() => {});
  await f.list();
  const total = stop();
  assert.ok(total >= 4, `expected several hold checks, saw ${total}`);
  const before = f.snapshot();
  for (let at = 2; at <= total; at++) {
    const done = f.observeHoldReads(read => { if (read === at) f.advanceHold(); });
    await assert.rejects(f.list(), /Profile ownership changed/, `hold advance before check ${at}`);
    done();
  }
  assert.deepEqual(f.snapshot(), before);
});

test('a completed listing still delivers after a hold-only advance but not after an account switch or lease loss', async t => {
  const f = await fixture(t);
  await f.list();
  f.advanceHold();
  assert.equal(f.replies.at(-1)!(), true);
  await f.list();
  f.setHold('Desktop is using this profile');
  assert.equal(f.replies.at(-1)!(), false);
  f.setHold(null);
  assert.equal(f.replies.at(-1)!(), true);
  const first = await f.list();
  const restore = f.switchAccount();
  t.after(restore);
  assert.equal(f.replies.at(-1)!(), false);
  const second = await f.list();
  assert.deepEqual(first.map(entry => entry.name), ['a-local', 'a-git', 'a-gone']);
  assert.deepEqual(second.map(entry => entry.name), ['b-local', 'b-git', 'b-gone']);
  assert.equal(f.replies.at(-1)!(), true);
});

test('an account switch during the read refuses the listing instead of returning the earlier owner sources', async t => {
  const f = await fixture(t);
  let restore: (() => void) | undefined;
  const done = f.observeHoldReads(read => { if (read === 3) restore = f.switchAccount(); });
  await assert.rejects(f.list(), /Active account changed/);
  done();
  restore?.();
});

test('the Host route withholds a finished plugin-market:list-sources reply when the request is aborted or the caller document is revoked before the final reply', async t => {
  const f = await fixture(t);
  const send = await routeFor(t, { channel: 'plugin-market:list-sources', contractVersion: 1, audience: ['local'], access: 'read', sender: 'trusted-app-renderer', params: [], result: { type: 'json' } } as const satisfies HostIpcEntry, f.source['plugin-market:list-sources']);
  const delivered = await send([], () => {});
  assert.equal(delivered.status, 200);
  assert.deepEqual((delivered.body as { result: Array<{ name: string }> }).result.map(entry => entry.name), ['a-local', 'a-git', 'a-gone']);
  const afterHold = await send([], () => f.advanceHold());
  assert.equal(afterHold.status, 200);
  for (const [label, perturb] of [
    ['abort', (request: { abort(): void }) => request.abort()],
    ['revoked document', (request: { revokeDocument(): void }) => request.revokeDocument()],
    ['lease loss', () => f.setHold('Desktop is using this profile')],
  ] as const) {
    const withheld = await send([], perturb as (request: { abort(): void; revokeDocument(): void }) => void);
    f.setHold(null);
    assert.notEqual(withheld.status, 200, label);
    assert.equal(withheld.body.ok, false, label);
  }
  const switched = await send([], () => { t.after(f.switchAccount()); });
  assert.equal(switched.status, 409);
  assert.deepEqual(switched.body, { ok: false, error: { code: 'owner_scope_changed', message: 'Active account changed' } });
});
