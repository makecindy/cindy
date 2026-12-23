import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { serializeAuthSessionRecord, type AuthMembership, type AuthRegion } from '@cindy/auth-client';
import { AdmissionError } from '@cindy/maker-core/handover-gate';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_CALLER_DOCUMENT_HEADER, hostIpcFingerprint, type HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import {
  commitVolatileAppSession, getActiveAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, onAppSessionCommitted,
} from '../../../../desktop/src/main/appSessionState.js';
import { emptyAuthAccountVault, writeAuthAccountVaultToStore, writePassportSessionToVaultCore } from '../../../../desktop/src/main/authAccountVaultCore.js';
import { AUTH_SESSION_KEY, PERSISTED_AUTH_CREDENTIAL_KEYS } from '../../../../desktop/src/main/authCredentialKeys.js';
import { writeResourceSessionToVault } from '../../../../desktop/src/main/authRefreshCommit.js';
import { configureAppDataDir } from '../../../../desktop/src/main/userDataPath.js';
import type { DocumentRegistration } from '../../assembly/request-document.js';
import { createCredentialStore } from '../../credentials/store.mjs';
import { createEventHub } from '../../events.mjs';
import { createHostConfirmations } from '../../host-confirmations.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { createHostIpcRoute } from '../../ipc-route.mjs';
import { resolveHostRegion } from '../../profile-path.mjs';
import { createHostServer } from '../../server.mjs';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { configureHostOwner } from '../claude-auth.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { createRestoredNoticeOwner, type RestoredNoticePorts } from './restoredNoticeOwner.js';

const channel = 'auth:account-deletion:consume-restored-notice';
const entry = { channel, documentScope: 'connection', sender: 'trusted-app-renderer', contractVersion: 1, audience: ['local'],
  access: 'write', params: [], result: { type: 'boolean' } } as const satisfies HostIpcEntry;

function codec() {
  const key = randomBytes(32);
  return {
    encrypt(value: string) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      return Buffer.concat([iv, cipher.update(value), cipher.final(), cipher.getAuthTag()]).toString('base64');
    },
    decrypt(value: string) {
      const bytes = Buffer.from(value, 'base64');
      const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
      cipher.setAuthTag(bytes.subarray(-16));
      return Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]).toString();
    },
  };
}

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const tmp = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'restored-notice-')));
  t.after(() => fs.promises.rm(tmp, { recursive: true, force: true }));
  const profile = path.join(tmp, 'CindyHost', resolveHostRegion());
  const importSource = path.join(tmp, 'empty');
  await fs.promises.mkdir(profile, { recursive: true });
  await fs.promises.mkdir(importSource);
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = tmp;
  t.after(() => {
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
  });
  const db = new Database(path.join(profile, 'cindy-A.db'));
  db.pragma('user_version = 7');
  db.close();
  const state = { held: false, hold: 0, live: true, writable: true, realm: 'cn' as AuthRegion, passport: '', native: 'host-a',
    onChange: (_restored: boolean) => {} };
  const occupancy = await admitHostProfile(profile, fileURLToPath(new URL('../../../../desktop/drizzle/', import.meta.url)), {
    target: profile, importSource, assertCurrent() { assert.ok(state.live); },
    async verifyRetirement(root) {
      return { profile: root, inventory: 'complete', telegram: 'unused', discord: 'unused', feishu: 'unused', writerPids: [] };
    },
  }, () => state.held);
  t.after(occupancy.release);
  const lease = occupancy.admission;
  assert.ok(lease);
  configureAppDataDir(tmp);
  configureHostOwner({ userDataDir: profile, ownerId: 'A' });
  const store = await createCredentialStore({ userDataDir: profile, codec: codec() });
  function login(id: string) {
    const membership: AuthMembership = { id, passportId: 'passport-' + id, kind: 'personal', role: 'owner', displayName: id,
      email: null, orgId: null, orgName: null };
    const vault = emptyAuthAccountVault();
    const pair = { membership, accessToken: randomUUID(), refreshToken: randomUUID() };
    writePassportSessionToVaultCore(vault, { realm: state.realm, passportId: membership.passportId!, accountRefreshToken: randomUUID(),
      memberships: [membership] });
    writeResourceSessionToVault(vault, pair, state.realm, membership.passportId!, { markActive: true });
    writeAuthAccountVaultToStore(store, vault);
    store.write(AUTH_SESSION_KEY, serializeAuthSessionRecord(state.realm, pair.refreshToken));
    commitVolatileAppSession('cloud', id, true);
  }
  login('A');
  const events: boolean[] = [];
  const ports: RestoredNoticePorts = {
    owner() {
      const { dataOwnerId: id, ownerGeneration: epoch } = getActiveDataOwnerPushStamp();
      return { id, epoch, realm: state.realm, passportId: id && (state.passport || 'passport-' + id) };
    },
    mode: () => getActiveAppSession().mode,
    admission: () => lease, profileHoldGeneration: () => state.hold,
    assertWritable() { if (!state.writable) throw new AdmissionError('WRITER_STILL_RUNNING'); },
    watch: onAppSessionCommitted,
    onStateChange(restored) { events.push(restored); state.onChange(restored); },
  };
  const notice = createRestoredNoticeOwner(ports);
  t.after(() => notice.dispose());
  const registrations = new WeakMap<HostIpcHandlerContext, DocumentRegistration>();
  const documents = new WeakMap<DocumentRegistration, { generation: number; signal: AbortSignal; connection: object;
    currentGeneration(): number }>();
  let generation = 0;
  const bound = notice.bindBridge({
    store, profileDir: profile, buildRegion: 'cn', accessToken: () => '', logWarn() {},
    clientOptions: () => assert.fail('no network'),
    document(ctx) {
      const registration = ctx.nativeHostInstance === 'host-a' ? registrations.get(ctx) : undefined;
      if (!registration || registration.signal.aborted || registration.document !== ctx.callerDocument) return null;
      let doc = documents.get(registration);
      if (!doc) {
        const id = ++generation;
        doc = { signal: registration.signal, connection: registration, generation: id,
          currentGeneration: () => registration.signal.aborted ? -1 : id };
        documents.set(registration, doc);
      }
      return doc;
    },
  });
  const confirmations = createHostConfirmations({ current: () => true });
  t.after(() => confirmations.close());
  const route = createHostIpcRoute({
    instanceId: 'host-a', entries: [entry], readOwnerStamp: getActiveDataOwnerPushStamp,
    isOwnerBoundaryPending: isAppSessionBoundaryPending, assertWritable: () => lease.assertDeliveryCurrent(),
    bindings: { [channel](args: readonly unknown[], ctx: HostIpcHandlerContext) {
      const scope = confirmations.captureDocument(ctx, getActiveDataOwnerPushStamp, { assertCurrent: () => lease.assertDeliveryCurrent() });
      assert.ok(scope);
      const native = Object.freeze({ ...ctx, nativeHostInstance: state.native });
      registrations.set(native, scope.registration);
      return bound.binding(args, native);
    } },
  });
  const token = randomUUID();
  const server = createHostServer({
    instanceId: 'host-a', token, events: createEventHub(), readSessionOwnerStamp: getActiveDataOwnerPushStamp, isOwnerReady: () => true,
    connectController(caller: string, send: () => boolean) {
      const close = confirmations.connect(caller, send);
      const register = close.registerDocument;
      return Object.assign(close, { registerDocument: (doc: string, deliver: () => boolean) =>
        register(doc, getActiveDataOwnerPushStamp(), deliver) });
    },
    ipcRoute: route,
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>(resolve => server.close(() => resolve()));
  });
  const url = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port;
  async function window() {
    const id = randomUUID(), owner = getActiveDataOwnerPushStamp(), doc: string = randomUUID();
    const headers = { authorization: 'Bearer ' + token, 'x-cindy-host-instance': 'host-a', 'x-cindy-model-connection': id,
      'x-cindy-host-owner': owner.dataOwnerId!, 'x-cindy-host-owner-generation': String(owner.ownerGeneration) };
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({ confirmations: true, open: (query, signal) => fetch(url + '/events' + query, { headers, signal }),
      onState(next) { if (next.status === 'connected') ready.resolve(); }, onError: ready.reject, onEvent() {} });
    t.after(() => stream.stop());
    await ready.promise;
    const post = (target: string, body: object, document = doc, extra: Record<string, string> = {}) =>
      fetch(url + '/api/ipc/' + encodeURIComponent(target), { method: 'POST', body: JSON.stringify({ ...body, owner }), headers: {
        ...headers, 'content-type': 'application/json', [HOST_IPC_CALLER_DOCUMENT_HEADER]: document,
        'x-cindy-ipc-contract': hostIpcFingerprint(entry), ...extra } });
    const opened = await post('internal:document-lifetime', { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    const ticket = (await opened.json()).result as string;
    return {
      doc, ticket,
      async consume(from?: { doc: string; ticket: string }, extra?: Record<string, string>) {
        const response = await post(channel, { args: [], documentTicket: from?.ticket ?? ticket }, from?.doc ?? doc, extra);
        return { status: response.status, result: (await response.json()).result as unknown };
      },
      async retire() { assert.equal((await post('internal:document-lifetime', { operation: 'retire', ticket })).status, 200); },
    };
  }
  function account() {
    const owner = ports.owner();
    return { id: owner.id!, epoch: owner.epoch, realm: owner.realm, passportId: owner.passportId! };
  }
  function restore(id = 'B') {
    const attempt = notice.startLogin();
    attempt.accept({ status: 'select_account', accountDeletionRestored: true });
    login(id);
    assert.equal(attempt.commit(account(), { status: 'ok' }), true);
  }
  const snapshot = () => [...PERSISTED_AUTH_CREDENTIAL_KEYS].map(key => store.read(key));
  return { notice, bound, state, events, login, account, restore, window, snapshot, lease, release: occupancy.release,
    hold() { state.held = true; state.hold++; } };
}

const ok = { status: 200, result: true };

test('a restored login settles into the live owner and one window consumes it exactly once', async t => {
  const f = await fixture(t);
  const attempt = f.notice.startLogin();
  attempt.accept({ status: 'select_account', accountDeletionRestored: true });
  assert.equal(f.notice.readAuthStateProjection(), false);
  f.login('B');
  assert.equal(attempt.commit(f.account(), { status: 'ok' }), true);
  assert.deepEqual(f.events, [true]);
  const [first, second] = [await f.window(), await f.window()];
  const before = f.snapshot();
  assert.deepEqual(await first.consume(), ok);
  assert.deepEqual(await second.consume(), { status: 200, result: false });
  assert.equal(f.notice.readAuthStateProjection(), false);
  assert.deepEqual(f.events, [true, false]);
  assert.deepEqual(f.snapshot(), before);
});

test('two windows racing for the vault lock receive one true', async t => {
  const f = await fixture(t);
  f.restore();
  const windows = [await f.window(), await f.window(), await f.window()];
  const results = await Promise.all(windows.map(window => window.consume()));
  assert.deepEqual(results.map(result => result.result).sort(), [false, false, true]);
  assert.deepEqual(f.events, [true, false]);
});

test('a staged restoration dies with a cancelled, superseded or failed login', async t => {
  const f = await fixture(t);
  const cancelled = f.notice.startLogin();
  cancelled.accept({ status: 'select_account', accountDeletionRestored: true });
  cancelled.cancel();
  assert.throws(() => cancelled.commit(f.account(), { status: 'ok' }), /superseded/);
  const old = f.notice.startLogin();
  old.accept({ status: 'select_account', accountDeletionRestored: true });
  const newer = f.notice.startLogin();
  assert.throws(() => old.accept({ status: 'ok', accountDeletionRestored: true }), /superseded/);
  assert.throws(() => old.commit(f.account(), { status: 'ok' }), /superseded/);
  assert.equal(newer.commit(f.account(), { status: 'ok' }), false);
  const failed = f.notice.startLogin();
  failed.accept({ status: 'select_account', accountDeletionRestored: true });
  assert.throws(() => failed.commit({ ...f.account(), epoch: f.account().epoch + 1 }, { status: 'ok' }), /changed/);
  assert.throws(() => failed.commit(f.account(), { status: 'ok' }), /superseded/);
  const held = f.notice.startLogin();
  held.accept({ status: 'select_account', accountDeletionRestored: true });
  f.hold();
  assert.throws(() => held.commit(f.account(), { status: 'ok' }));
  f.state.held = false;
  assert.equal(f.notice.startLogin().commit(f.account(), { status: 'ok' }), false);
  assert.deepEqual(f.events, []);
  assert.deepEqual(await (await f.window()).consume(), { status: 200, result: false });
});

test('a later settlement without restoration clears the residual marker', async t => {
  const f = await fixture(t);
  f.restore();
  assert.equal(f.notice.startLogin().commit(f.account(), { status: 'ok', accountDeletionRestored: false }), false);
  assert.deepEqual(f.events, [true, false]);
  assert.deepEqual(await (await f.window()).consume(), { status: 200, result: false });
});

const transitions: Record<string, (f: Awaited<ReturnType<typeof fixture>>) => (() => void) | void> = {
  'sign-out': () => { commitVolatileAppSession('signed-out'); },
  'local mode': () => { commitVolatileAppSession('local'); },
  'account switch': f => { f.login('C'); },
  'epoch advance': () => { commitVolatileAppSession('cloud', 'B', true); },
  realm: f => { f.state.realm = 'global'; return () => { f.state.realm = 'cn'; }; },
  passport: f => { f.state.passport = 'passport-other'; return () => { f.state.passport = ''; }; },
  lease: f => { f.release(); },
  dispose: f => { f.notice.dispose(); },
};

for (const [name, apply] of Object.entries(transitions)) {
  test(`the projection turns false after ${name} and never revives`, async t => {
    const f = await fixture(t);
    f.restore();
    assert.equal(f.notice.readAuthStateProjection(), true);
    const undo = apply(f);
    assert.equal(f.notice.readAuthStateProjection(), false);
    undo?.();
    assert.equal(f.notice.readAuthStateProjection(), false);
    assert.deepEqual(f.events, [true, false]);
  });
}

test('rejected callers throw and leave the live marker untouched', async t => {
  const f = await fixture(t);
  f.restore();
  const first = await f.window(), second = await f.window();
  const refused = async (attempt: () => Promise<{ status: number }>) => {
    assert.notEqual((await attempt()).status, 200);
    assert.equal(f.notice.readAuthStateProjection(), true);
  };
  await refused(() => first.consume(undefined, { 'x-cindy-host-instance': 'host-b' }));
  await refused(() => second.consume(first));
  f.state.native = 'host-b';
  await refused(() => first.consume());
  f.state.native = 'host-a';
  f.hold();
  await refused(() => first.consume());
  f.state.held = false;
  f.state.writable = false;
  await refused(() => first.consume());
  f.state.writable = true;
  await second.retire();
  await refused(() => second.consume());
  const account = f.account();
  f.hold();
  assert.throws(() => f.notice.consumeForAccount(account), /WRITER_STILL_RUNNING/);
  f.state.held = false;
  f.state.writable = false;
  assert.throws(() => f.notice.consumeForAccount(account), /WRITER_STILL_RUNNING/);
  f.state.writable = true;
  assert.equal(f.notice.readAuthStateProjection(), true);
  for (const wrong of [{ id: 'C' }, { epoch: account.epoch - 1 }, { realm: 'global' as AuthRegion }, { passportId: 'passport-C' }])
    assert.throws(() => f.notice.consumeForAccount({ ...account, ...wrong }), /changed/);
  await assert.rejects(f.bound.consumeRestoredNotice({ caller: 'local', owner: getActiveDataOwnerPushStamp(),
    signal: new AbortController().signal, callerDocument: first.doc }), /changed/);
  assert.throws(() => f.bound.binding([1], {} as HostIpcHandlerContext), /INVALID_PARAMS/);
  assert.deepEqual(f.events, [true]);
  assert.deepEqual(await first.consume(), ok);
  assert.deepEqual(f.events, [true, false]);
});

test('after the locked consumption a same-account hold still delivers the receipt', async t => {
  const f = await fixture(t);
  f.restore();
  const window = await f.window();
  f.state.onChange = restored => { if (!restored) f.hold(); };
  assert.deepEqual(await window.consume(), ok);
  assert.equal(f.state.held, true);
  f.state.held = false;
  assert.deepEqual(await window.consume(), { status: 200, result: false });
});

const late: Record<string, (f: Awaited<ReturnType<typeof fixture>>, window: { retire(): Promise<void> }) => void> = {
  'account switch': () => { commitVolatileAppSession('cloud', 'C', true); },
  'epoch advance': () => { commitVolatileAppSession('cloud', 'B', true); },
  'lease release': f => { f.release(); },
  navigation: (_, window) => { void window.retire(); },
};

for (const [name, apply] of Object.entries(late)) {
  test(`after the locked consumption ${name} refuses the receipt and never replays it`, async t => {
    const f = await fixture(t);
    f.restore();
    const window = await f.window();
    f.state.onChange = restored => { if (!restored) apply(f, window); };
    const result = await window.consume();
    assert.notDeepEqual(result, ok);
    assert.equal(f.notice.readAuthStateProjection(), false);
    assert.deepEqual(f.events, [true, false]);
    assert.equal(f.notice.consumeForAccount(f.account()), false);
  });
}
