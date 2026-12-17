import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { serializeAuthSessionRecord, type AuthMembership } from '@cindy/auth-client';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import type { HostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { WAVE4_ACCOUNT_SAFETY_IPC as entries } from '../../../../packages/maker-shared/src/hostIpcEntries/wave4AccountSafety.js';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.js';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { emptyAuthAccountVault, writeAuthAccountVaultToStore, writePassportSessionToVaultCore } from '../../../desktop/src/main/authAccountVaultCore.js';
import { ACCOUNT_DELETION_RECEIPT_KEY, AUTH_SESSION_KEY } from '../../../desktop/src/main/authCredentialKeys.js';
import { writeResourceSessionToVault } from '../../../desktop/src/main/authRefreshCommit.js';
import { contactChangeTypeForRealm } from '../../../desktop/src/main/accountLifecycleReadCore.js';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createWave4RuntimeOwners } from '../agent/wave4/runtimeOwners.js';
import { hostPackageRegion } from '../auth/region-policy.js';
import { createCredentialStore } from '../credentials/store.mjs';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostDocumentRegistry } from '../ipc/document-lifetime.js';
import type { HostIpcBinding, HostIpcHandlerContext } from '../ipc-bindings/index.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createHostReplyScopes } from './manifest.js';
import { batchAccount } from './wiring/services.js';
import { wireWave4AccountSafety, type Wave4AccountSafetyServices } from './wiring/wave4-account-safety.js';
import { wave4AccountSafetyFamily } from './wave4-account-safety.js';

const expiresAt = '2099-01-01T00:00:00.000Z';
const authRoot = 'https://auth.fixture.invalid';
const operations = ['auth:account-deletion:request-challenge', 'auth:contact-change:cancel', 'auth:contact-change:confirm',
  'auth:contact-change:request-current-code', 'auth:contact-change:request-new-code', 'auth:contact-change:verify-current-code',
  'auth:qr-handoff:create', 'auth:qr-handoff:decide', 'auth:qr-handoff:state'] as const;
const byChannel = new Map<string, HostIpcEntry>(entries.map(entry => [entry.channel, entry]));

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

function membership(id: string): AuthMembership {
  return { id, passportId: 'passport-' + id, kind: 'personal', role: 'owner', displayName: id, email: null, orgId: null, orgName: null };
}

async function fixture(context: TestContext) {
  const t = lifoCleanup(context);
  const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[]; seed: string } | undefined;
  trace?.first.splice(0);
  const root = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'account-safety-ops-')));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  const realm = hostPackageRegion();
  const profile = path.join(root, 'CindyHost', realm);
  const source = path.join(root, 'source');
  await fs.promises.mkdir(profile, { recursive: true });
  await fs.promises.mkdir(source);
  const prior = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => { if (prior === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR; else process.env.CINDY_HOST_APP_DATA_DIR = prior; });
  const endpoints = JSON.stringify({ authApiBaseUrl: authRoot, websiteUrl: 'https://web.fixture.invalid' });
  for (const name of ['endpoint.json', 'endpoint.global.json']) await fs.promises.writeFile(path.join(root, name), endpoints);
  const state = { held: false, hold: 0, current: true, projections: 0, decision: 'claimed', drop: '', deviceLink: false,
    hook: async (_route: string) => {} };
  const occupancy = await admitHostProfile(profile, root, { target: profile, importSource: source, assertCurrent() {},
    async verifyRetirement(path) { return { profile: path, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' }; },
  }, () => state.held);
  assert.ok(occupancy.admission);
  t.after(occupancy.release);
  const lease = occupancy.admission;
  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profile, ownerId: 'A' });
  const store = await createCredentialStore({ userDataDir: profile, codec: codec() });
  const vault = emptyAuthAccountVault();
  const pair = { membership: membership('A'), accessToken: randomUUID(), refreshToken: randomUUID() };
  writePassportSessionToVaultCore(vault, { realm, passportId: 'passport-A', accountRefreshToken: randomUUID(), memberships: [pair.membership] });
  writeResourceSessionToVault(vault, pair, realm, 'passport-A', { markActive: true });
  writeAuthAccountVaultToStore(store, vault);
  store.write(AUTH_SESSION_KEY, serializeAuthSessionRecord(realm, pair.refreshToken));
  commitVolatileAppSession('cloud', 'A', true);
  const readOwner = getActiveDataOwnerPushStamp;
  const authority = { readOwnerStamp: readOwner, isOwnerBoundaryPending: isAppSessionBoundaryPending,
    profileHoldGeneration: () => state.hold,
    assertWritable() { lease.assertCurrent(); if (state.held) throw new Error('[PRECONDITION_FAILED] held'); } };
  const services = {
    taskWriteAdmission: authority, layout: { configDir: root }, hostLog: { warn() {} },
    get account() { return { authenticated: readOwner().dataOwnerId === 'A', realm }; },
    accountUser: { id: 'A', passportId: 'passport-A' }, currentSessionToken: pair.accessToken,
  } as unknown as Parameters<typeof batchAccount>[0];
  const account = batchAccount(services, store, () => 'device', {
    withRefreshFlight: (_account, renew) => renew(),
    profile: { dispatchProjection: () => 1, publish: () => { state.projections++; return true; } },
  });
  const calls: string[] = [];
  const type = contactChangeTypeForRealm(realm);
  const value = type === 'phone' ? '13700006666' : 'next@fixture.invalid';
  const handoffId = 'h'.repeat(24);
  account.authFetch = async url => {
    const route = new URL(url).pathname;
    assert.equal(new URL(url).origin, authRoot);
    calls.push(route);
    await state.hook(route);
    const contact = { id: 'contact', type, value: '***', changeable: true, verifiedAt: '2026-01-01T00:00:00.000Z' };
    let data: unknown;
    if (route === '/api/auth/account/refresh') data = { accountToken: randomUUID(), accountRefreshToken: randomUUID() };
    else if (route === '/api/me') data = { passportId: 'passport-A', membership: membership('A'), identities: [membership('A')] };
    else if (route === '/api/me/identities') data = { contacts: [contact] };
    else if (route.endsWith('/current/verify')) data = { changeTicket: randomUUID(), type, expiresAt };
    else if (route.endsWith('/request-code')) data = { status: 'sent', channel: 'sms', maskedTarget: '***' };
    else if (route.endsWith('/change/confirm')) data = { status: 'ok', contact };
    else if (route.endsWith('/handoffs')) data = { handoffId, scanToken: randomUUID(), expiresAt, region: realm };
    else if (route.endsWith('/decision')) { state.decision = 'approved'; data = { status: 'approved' }; }
    else if (route.endsWith('/state')) data = { status: state.decision, expiresAt };
    else if (route.endsWith('/challenge')) data = { challengeId: randomUUID(), receiptToken: randomUUID(), channel: 'sms', maskedTarget: '***', expiresAt };
    else assert.fail('unexpected auth endpoint ' + route);
    if (state.drop && route.endsWith(state.drop)) throw new Error('response lost');
    return { ok: true, status: 200, json: async () => data } as Response;
  };
  const owners = createWave4RuntimeOwners({
    ...authority, profileDir: profile, instanceId: 'host', admission: () => occupancy.admission,
    heldReason: () => state.held ? 'held' : null,
    captureDocument: (req, guard) => confirmations.captureDocument(req, readOwner, guard),
    maker: () => null, orca: () => null,
  });
  const confirmations = owners.bindConfirmations(createHostConfirmations({ current: () => state.current }));
  t.after(confirmations.close);
  (await owners.beginStartup())({ current: () => state.current, rotate: () => assert.fail(), im: { official: () => null },
    batch: { realm: () => realm, account } });
  t.after(owners.retire);
  owners.registerOwnerPorts(readOwner(), lease, { commitSignedOut() { commitVolatileAppSession('signed-out'); } });
  const ports = wireWave4AccountSafety({ captureWave4: owners.capture } as unknown as Wave4AccountSafetyServices);
  const bindings: Record<string, HostIpcBinding> = wave4AccountSafetyFamily.bind(ports as never);
  const routed = Object.fromEntries(Object.entries(bindings).map(([channel, bind]) => [channel,
    (args: readonly unknown[], req: HostIpcHandlerContext) => state.deviceLink
      ? runDeviceLinkInvokeContext({ controllerDeviceId: 'phone', channel }, () => bind(args, req)) : bind(args, req)]));
  const captureReplyScope = createHostReplyScopes({ ownerId: () => readOwner().dataOwnerId,
    profileHoldGeneration: () => state.hold } as never, [wave4AccountSafetyFamily], []);
  const route = createHostIpcRoute({ entries, instanceId: 'host', readOwnerStamp: readOwner,
    assertWritable: authority.assertWritable, bindings: routed, captureReplyScope });
  const access = randomUUID();
  const http = createHostServer({ instanceId: 'host', token: access, ipcRoute: route, events: createEventHub(),
    readSessionOwnerStamp: readOwner, isOwnerReady: () => true,
    connectController(caller: string, send: unknown) {
      const connection = confirmations.connect(caller, send as never);
      return Object.assign(() => connection(), {
        registerDocument: (id: string, deliver: never) => connection.registerDocument(id, readOwner(), deliver),
      });
    },
  });
  await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
  t.after(async () => { http.closeAllConnections(); await new Promise(resolve => http.close(resolve)); });
  const baseUrl = 'http://127.0.0.1:' + (http.address() as { port: number }).port;
  const localFetch = globalThis.fetch;
  context.mock.method(globalThis, 'fetch', (url: string | URL, init?: RequestInit) => {
    assert.equal(new URL(String(url)).origin, baseUrl);
    return localFetch(url, init);
  });
  const owner = { ...readOwner() };
  const id = randomUUID(), ready = Promise.withResolvers<void>();
  let signal!: AbortSignal;
  const stream = startHostEventStream({ confirmations: true, open(query, s) {
    signal = s;
    return fetch(baseUrl + '/events' + query, { signal: s, headers: { authorization: 'Bearer ' + access,
      'x-cindy-host-instance': 'host', 'x-cindy-model-connection': id, 'x-cindy-host-owner': owner.dataOwnerId!,
      'x-cindy-host-owner-generation': String(owner.ownerGeneration) } });
  }, onState(s) { if (s.status === 'connected') ready.resolve(); }, onError: ready.reject, onEvent() {} });
  t.after(stream.stop);
  await ready.promise;
  const connection = { id, signal, instance: 'host', owner };
  let active: typeof connection | undefined = connection;
  const proxy = createHostIpcProxy({ baseUrl, token: access, instanceId: 'host', documentPolicy: route.documentPolicy,
    modelConnection: () => active, readOwner: () => ({ ...readOwner(), canEnterApp: true }), applyAuthState() {} });
  function window() {
    const navigation = new AbortController();
    const doc = { id: randomUUID(), signal: navigation.signal };
    return { doc, navigate: () => navigation.abort(),
      call: (channel: typeof operations[number], ...args: unknown[]) => proxy.invoke(byChannel.get(channel)!, args, doc) };
  }
  const checkDelays = () => {
    if (process.env.CINDY_TEST_SLOW_FS !== '1') return;
    assert.ok(trace && trace.first.some(ms => ms > 0));
    context.diagnostic('slow fs seed=' + trace!.seed + ' max observed ms=' + Math.max(...trace!.first));
  };
  return { state, calls, window, owners, bindings, store, lease, occupancy, handoffId, checkDelays, type, value, confirmations,
    dropStream() { active = undefined; }, restoreStream() { active = connection; } };
}

test('every mounted account operation serves the issuing native window over the real route', { timeout: 60000 }, async t => {
  const f = await fixture(t);
  assert.deepEqual(Object.keys(f.bindings).sort(), entries.map(entry => entry.channel).sort());
  const a = f.window();
  const created = await a.call('auth:qr-handoff:create') as { success: true; handoffId: string; payload: string };
  assert.equal(created.handoffId, f.handoffId);
  assert.ok(created.payload.startsWith('https://web.fixture.invalid/download/'));
  assert.deepEqual(await a.call('auth:qr-handoff:state', f.handoffId), { success: true, status: 'claimed', expiresAt });
  assert.deepEqual(await a.call('auth:qr-handoff:decide', f.handoffId, true), { success: true });
  assert.deepEqual(await a.call('auth:qr-handoff:state', f.handoffId), { success: true, status: 'approved', expiresAt });
  assert.deepEqual(await a.call('auth:contact-change:request-current-code'), { success: true, value: { channel: 'sms', maskedTarget: '***' } });
  assert.deepEqual(await a.call('auth:contact-change:verify-current-code', '123456'), { success: true, value: { type: f.type } });
  assert.deepEqual(await a.call('auth:contact-change:request-new-code', f.value), { success: true, value: null });
  assert.deepEqual(await a.call('auth:contact-change:confirm', { value: f.value, code: '123456' }),
    { success: true, value: { type: f.type, maskedValue: '***' } });
  assert.equal(f.state.projections, 1);
  assert.equal(await a.call('auth:contact-change:cancel'), undefined);
  const challenge = await a.call('auth:account-deletion:request-challenge') as { success: true; value: Record<string, string> };
  assert.deepEqual(Object.keys(challenge.value).sort(), ['challengeId', 'channel', 'expiresAt', 'maskedTarget']);
  assert.ok(f.store.read(ACCOUNT_DELETION_RECEIPT_KEY));
  assert.deepEqual(f.calls.filter(route => route.endsWith('/decision') || route.endsWith('/challenge') || route.endsWith('/change/confirm')).length, 3);
  f.checkDelays();
});

test('flows stay in the original window and a deletion request is single in flight', { timeout: 60000 }, async t => {
  const f = await fixture(t);
  const a = f.window(), b = f.window();
  await a.call('auth:qr-handoff:create');
  await assert.rejects(b.call('auth:qr-handoff:state', f.handoffId));
  assert.deepEqual(await a.call('auth:contact-change:request-current-code'), { success: true, value: { channel: 'sms', maskedTarget: '***' } });
  await a.call('auth:contact-change:verify-current-code', '123456');
  assert.partialDeepStrictEqual(await b.call('auth:contact-change:request-new-code', f.value),
    { success: false, code: 'CONTACT_CHANGE_TICKET_INVALID' });
  assert.equal(f.calls.filter(route => route.endsWith('/request-code')).length, 1);
  const gate = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  f.state.hook = async route => { if (route.endsWith('/challenge')) { entered.resolve(); await gate.promise; } };
  const first = a.call('auth:account-deletion:request-challenge');
  await entered.promise;
  assert.deepEqual(await b.call('auth:account-deletion:request-challenge'), { success: false, code: 'ACCOUNT_DELETION_BUSY' });
  gate.resolve();
  assert.partialDeepStrictEqual(await first, { success: true });
  assert.equal(f.calls.filter(route => route.endsWith('/challenge')).length, 1);
  f.checkDelays();
});

test('no stream, Device Link and signed-out callers are refused before any auth dispatch', { timeout: 60000 }, async t => {
  const f = await fixture(t);
  const a = f.window();
  f.dropStream();
  for (const channel of operations) await assert.rejects(a.call(channel, ...(channel === 'auth:qr-handoff:decide' ? [f.handoffId, true]
    : channel === 'auth:qr-handoff:state' ? [f.handoffId] : channel === 'auth:contact-change:verify-current-code' ? ['123456']
    : channel === 'auth:contact-change:request-new-code' ? [f.value] : channel === 'auth:contact-change:confirm'
    ? [{ value: f.value, code: '123456' }] : [])));
  f.restoreStream();
  f.state.deviceLink = true;
  await assert.rejects(a.call('auth:qr-handoff:create'));
  await assert.rejects(a.call('auth:contact-change:request-current-code'));
  f.state.deviceLink = false;
  const owner = getActiveDataOwnerPushStamp();
  const forged: HostIpcHandlerContext = { caller: 'local', nativeHostInstance: 'host', callerDocument: a.doc.id, owner,
    signal: new AbortController().signal, assertCallerAuthorized() {}, registerReplyCheck() {}, onReplyFinished() {} };
  for (const channel of operations) await assert.rejects(async () => f.bindings[channel]!([], forged));
  assert.deepEqual(f.calls, []);
  assert.partialDeepStrictEqual(await a.call('auth:qr-handoff:create'), { success: true });
  assert.deepEqual(f.calls, ['/api/auth/qr-login/handoffs']);
  commitVolatileAppSession('signed-out');
  await assert.rejects(a.call('auth:qr-handoff:create'), /authorization|account|owner|changed/i);
  assert.equal(f.calls.length, 1);
  f.checkDelays();
});

test('a hold before the write has no side effect; after commit the receipt survives hold and is never replayed', { timeout: 60000 }, async t => {
  const f = await fixture(t);
  const a = f.window();
  await a.call('auth:qr-handoff:create');
  const before = f.calls.length;
  f.state.held = true;
  f.state.hold++;
  await assert.rejects(a.call('auth:qr-handoff:decide', f.handoffId, true));
  await assert.rejects(a.call('auth:account-deletion:request-challenge'));
  assert.equal(f.calls.length, before);
  assert.equal(f.store.read(ACCOUNT_DELETION_RECEIPT_KEY), null);
  f.state.held = false;
  f.state.hook = async route => { if (route.endsWith('/decision')) { f.state.held = true; f.state.hold++; } };
  assert.deepEqual(await a.call('auth:qr-handoff:decide', f.handoffId, true), { success: true });
  f.state.hook = async () => {};
  f.state.held = false;
  const b = f.window();
  await b.call('auth:contact-change:request-current-code');
  await b.call('auth:contact-change:verify-current-code', '123456');
  await b.call('auth:contact-change:request-new-code', f.value);
  f.state.drop = '/change/confirm';
  for (let i = 0; i < 2; i++)
    assert.partialDeepStrictEqual(await b.call('auth:contact-change:confirm', { value: f.value, code: '123456' }), { success: false });
  f.state.drop = '';
  assert.equal(f.calls.filter(route => route.endsWith('/change/confirm')).length, 1);
  const c = f.window();
  await c.call('auth:contact-change:request-current-code');
  await c.call('auth:contact-change:verify-current-code', '123456');
  await c.call('auth:contact-change:request-new-code', f.value);
  f.state.hook = async route => { if (route.endsWith('/change/confirm')) { f.state.held = true; f.state.hold++; } };
  f.state.drop = '/change/confirm';
  assert.deepEqual(await c.call('auth:contact-change:confirm', { value: f.value, code: '123456' }), { success: false, code: 'NETWORK_ERROR' });
  f.state.hook = async () => {};
  f.state.drop = '';
  f.state.held = false;
  assert.deepEqual(await c.call('auth:contact-change:confirm', { value: f.value, code: '123456' }), { success: false, code: 'CONTACT_CHANGE_TICKET_INVALID' });
  assert.equal(f.calls.filter(route => route.endsWith('/change/confirm')).length, 2);
  assert.equal(f.calls.filter(route => route.endsWith('/decision')).length, 1);
  f.checkDelays();
});

for (const loss of ['account switch', 'owner generation', 'lost lease', 'retired document', 'navigation', 'runtime retirement'] as const) {
  test('an in-flight operation is not delivered after ' + loss, { timeout: 60000 }, async t => {
    const f = await fixture(t);
    const a = f.window();
    const entered = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
    f.state.hook = async route => { if (route.endsWith('/handoffs')) { entered.resolve(); await gate.promise; } };
    const pending = a.call('auth:qr-handoff:create');
    pending.catch(() => {});
    await entered.promise;
    if (loss === 'account switch') commitVolatileAppSession('cloud', 'B', true);
    else if (loss === 'owner generation') commitVolatileAppSession('cloud', 'A', true);
    else if (loss === 'lost lease') f.occupancy.release();
    else if (loss === 'retired document') f.confirmations.retireDocuments();
    else if (loss === 'navigation') a.navigate();
    const retiring = loss === 'runtime retirement' ? f.owners.retire() : undefined;
    let retired = false;
    void retiring?.then(() => { retired = true; }, () => { retired = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(retired, false);
    gate.resolve();
    await retiring;
    await assert.rejects(pending);
    assert.equal(f.calls.filter(route => route.endsWith('/handoffs')).length, 1);
    f.state.hook = async () => {};
    await assert.rejects(a.call('auth:qr-handoff:create'));
    assert.equal(f.calls.filter(route => route.endsWith('/handoffs')).length, 1);
    f.checkDelays();
  });
}
