import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { serializeAuthSessionRecord, type AuthMembership, type AuthRegion } from '@cindy/auth-client';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp } from '../../../../desktop/src/main/appSessionState.js';
import { emptyAuthAccountVault, writeAuthAccountVaultToStore, writePassportSessionToVaultCore } from '../../../../desktop/src/main/authAccountVaultCore.js';
import { AUTH_SESSION_KEY, ACCOUNT_DELETION_RECEIPT_KEY } from '../../../../desktop/src/main/authCredentialKeys.js';
import { writeResourceSessionToVault } from '../../../../desktop/src/main/authRefreshCommit.js';
import { configureAppDataDir } from '../../../../desktop/src/main/userDataPath.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { resolveHostRegion } from '../../profile-path.mjs';
import { configureHostOwner } from '../claude-auth.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { ServerApiError } from '../../../../desktop/src/main/serverApiClient.js';
import { createHostGhostManager } from '../../plugins-installed.js';
import { createCredentialStore } from '../../credentials/store.mjs';
import type { DocumentRegistration } from '../../assembly/request-document.js';
import { createAccountRuntime, type AccountRuntimePorts } from './accountRuntime.js';

function temporaryCodec() {
  const aes = randomBytes(32);
  return {
    encrypt(value: string) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', aes, iv);
      return Buffer.concat([iv, cipher.update(value), cipher.final(), cipher.getAuthTag()]).toString('base64');
    },
    decrypt(value: string) {
      const bytes = Buffer.from(value, 'base64');
      const cipher = createDecipheriv('aes-256-gcm', aes, bytes.subarray(0, 12));
      cipher.setAuthTag(bytes.subarray(-16));
      return Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]).toString();
    },
  };
}

const expiresAt = '2099-01-01T00:00:00.000Z';
const pending = { status: 'pending', requestedAt: '2026-01-01T00:00:00.000Z', deleteAfter: expiresAt };
const serverRoot = 'https://market.example.invalid';

async function fixture(t: TestContext) {
  const tmp = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wave4-owner-')));
  const profile = path.join(tmp, 'CindyHost', resolveHostRegion());
  const importSource = path.join(tmp, 'empty');
  await fs.promises.mkdir(profile, { recursive: true });
  await fs.promises.mkdir(importSource);
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  if (process.platform === 'linux') process.env.CINDY_HOST_APP_DATA_DIR = tmp;
  const state = { held: false, live: true, hold: 0, published: 0, projections: 0, flights: 0,
    afterPublish() {}, async wait() {}, drop: '', decisions: 'claimed', realm: 'cn' as AuthRegion, access: '' };
  let cleanup = () => {};
  t.after(async () => {
    cleanup();
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await fs.promises.rm(tmp, { recursive: true, force: true });
  });
  const occupancy = await admitHostProfile(profile, tmp, {
    target: profile, importSource, assertCurrent() { assert.ok(state.live); },
    async verifyRetirement(root) {
      return { profile: root, inventory: 'complete', telegram: 'unused', discord: 'unused', feishu: 'unused', writerPids: [] };
    },
  }, () => state.held);
  assert.ok(occupancy.admission);
  const real = occupancy.admission;
  configureAppDataDir(tmp);
  configureHostOwner({ userDataDir: profile, ownerId: 'A' });
  const store = await createCredentialStore({ userDataDir: profile, codec: temporaryCodec() });
  const config = path.join(tmp, 'endpoint.json');
  const endpoints = { authApiBaseUrl: serverRoot, websiteUrl: 'https://web.example.invalid' };
  await fs.promises.writeFile(config, JSON.stringify(endpoints));
  function membership(id: string): AuthMembership {
    return { id, passportId: 'passport-' + id, kind: 'personal', role: 'owner', displayName: id, email: null, orgId: null, orgName: null };
  }
  function login(id: string, realm: AuthRegion = 'cn') {
    const vault = emptyAuthAccountVault();
    const pair = { membership: membership(id), accessToken: randomUUID(), refreshToken: randomUUID() };
    writePassportSessionToVaultCore(vault, {
      realm, passportId: pair.membership.passportId!, accountRefreshToken: randomUUID(), memberships: [pair.membership],
    });
    state.realm = realm;
    state.access = pair.accessToken;
    writeResourceSessionToVault(vault, pair, realm, pair.membership.passportId!, { markActive: true });
    writeAuthAccountVaultToStore(store, vault);
    store.write(AUTH_SESSION_KEY, serializeAuthSessionRecord(realm, pair.refreshToken));
    commitVolatileAppSession('cloud', id, true);
  }
  login('A');
  const documents = new WeakMap<HostIpcHandlerContext, DocumentRegistration>();
  const calls: string[] = [];
  const handoffId = randomUUID();
  const ports: AccountRuntimePorts = {
    configDir: tmp, profileDir: profile, buildRegion: 'cn', store, admission: () => real,
    nativeInstance: 'local-host', deviceId: () => 'device', deviceName: () => 'test',
    registeredDocument: ctx => documents.get(ctx) ?? null,
    signedOutDocument: ctx => documents.get(ctx) ?? null,
    owner() {
      const { dataOwnerId: id, ownerGeneration: epoch } = getActiveDataOwnerPushStamp();
      return { id, epoch, realm: state.realm, passportId: id && 'passport-' + id };
    },
    profileHoldGeneration: () => state.hold, assertWritable() { assert.ok(!state.held); },
    accessToken: () => state.access, publishAccessToken(_account, value) {
      state.access = value;
      state.published++;
      state.afterPublish();
    },
    withRefreshFlight(_account, renew) { state.flights++; return renew(); },
    profile: { dispatchProjection: () => 1, publish: () => { state.projections++; return true; } },
    commitSignedOut: () => { commitVolatileAppSession('signed-out'); },
    logWarn() {},
    async authFetch(url) {
      const route = new URL(url).pathname;
      calls.push(route);
      assert.equal(new URL(url).origin, serverRoot);
      const contact = { id: 'contact', type: 'phone', value: '***', changeable: true, verifiedAt: pending.requestedAt };
      let data: unknown;
      if (route === '/api/auth/refresh') {
        await state.wait();
        data = { accessToken: randomUUID(), refreshToken: randomUUID(), membership: membership('A') };
      } else if (route === '/api/auth/account/refresh') data = { accountToken: randomUUID(), accountRefreshToken: randomUUID() };
      else if (route === '/api/me') data = { passportId: 'passport-A', membership: membership('A'), identities: [membership('A')] };
      else if (route === '/api/me/identities') data = { contacts: [contact] };
      else if (route.endsWith('/current/verify')) data = { changeTicket: randomUUID(), type: contact.type, expiresAt };
      else if (route.endsWith('/request-code')) data = { status: 'sent', channel: 'sms', maskedTarget: '***' };
      else if (route.endsWith('/change/confirm')) data = { status: 'ok', contact };
      else if (route.endsWith('/handoffs')) data = { handoffId, scanToken: randomUUID(), expiresAt, region: 'cn' };
      else if (route.endsWith('/decision')) { state.decisions = 'approved'; data = {}; }
      else if (route.endsWith('/state')) data = { status: state.decisions, expiresAt };
      else if (route.endsWith('/challenge')) data = { challengeId: randomUUID(), receiptToken: randomUUID(), channel: 'sms', maskedTarget: '***', expiresAt };
      else if (route.includes('/deletion/')) data = pending;
      else assert.fail('unexpected endpoint');
      if (state.drop && route.endsWith(state.drop)) throw new Error('response lost');
      return { ok: true, status: 200, json: async () => data };
    },
  };
  const runtime = createAccountRuntime(ports);
  cleanup = () => { runtime.close(); occupancy.release(); };
  function page() {
    const controller = new AbortController();
    const registration = { signal: controller.signal, connection: Symbol(), owner: getActiveDataOwnerPushStamp(), document: 'settings' };
    const checks: Array<() => boolean> = [];
    function request(nativeHostInstance = 'local-host') {
      const ctx: HostIpcHandlerContext = { caller: 'local', nativeHostInstance, callerDocument: registration.document,
        owner: registration.owner, signal: new AbortController().signal, assertCallerAuthorized() {},
        registerReplyCheck: check => checks.push(check) };
      documents.set(ctx, registration);
      return ctx;
    }
    return { request, retire: () => controller.abort(), checks,
      call: (key: Parameters<typeof runtime.invoke>[0], ...args: unknown[]) => runtime.invoke(key, args, request()) };
  }
  return { runtime, ports, calls, page, login, state, store, config, endpoints,
    hold() { state.held = true; state.hold++; } };
}

test('a second 401 waiter keeps one rotation alive after the first window retires', async t => {
  const f = await fixture(t);
  const a = f.page(), b = f.page();
  const start = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  f.state.wait = () => { start.resolve(); return finish.promise; };
  const first = f.runtime.refreshAuthSession(a.request());
  await start.promise;
  const second = f.runtime.refreshAuthSession(b.request());
  a.retire();
  f.state.afterPublish = f.hold;
  finish.resolve();
  const results = await Promise.allSettled([first, second]);
  assert.deepEqual(results.map(r => r.status), ['rejected', 'fulfilled']);
  assert.deepEqual([f.calls.length, f.state.published, f.state.flights], [1, 1, 1]);
  assert.equal(a.checks[0]!(), false);
  assert.equal(b.checks[0]!(), true);
  f.login('B');
  assert.equal(b.checks[0]!(), false);
});

test('a lost deletion confirmation reconciles once and a new signed-out registration owns the receipt', async t => {
  const f = await fixture(t);
  const a = f.page();
  const challenge = await a.call('auth:account-deletion:request-challenge') as { value: { challengeId: string } };
  f.state.drop = '/deletion/confirm';
  const result = await a.call('auth:account-deletion:confirm', { challengeId: challenge.value.challengeId, code: '123456' });
  assert.partialDeepStrictEqual(result, { success: true });
  assert.equal(f.calls.filter(s => s.endsWith('/confirm')).length, 1);
  assert.equal(f.ports.owner().id, null);
  const b = f.page();
  const status = 'auth:account-deletion:get-status';
  await assert.rejects(a.call(status));
  const foreign = b.request('foreign');
  await assert.rejects(f.runtime.invoke(status, [], foreign));
  await assert.rejects(f.runtime.invoke(status, [], { ...b.request() }));
  assert.deepEqual(await b.call(status), { success: true, value: pending });
  await b.call('auth:account-deletion:clear-receipt');
  assert.equal(f.store.read(ACCOUNT_DELETION_RECEIPT_KEY), null);
});

test('a lost QR decision is queried once and cannot be borrowed by a second window', async t => {
  const f = await fixture(t);
  const a = f.page();
  const created = await a.call('auth:qr-handoff:create') as { handoffId: string; payload: string };
  assert.ok(created.payload.startsWith(f.endpoints.websiteUrl + '/download/'));
  await assert.rejects(f.page().call('auth:qr-handoff:state', created.handoffId));
  f.state.drop = '/decision';
  for (let i = 0; i < 2; i++)
    assert.deepEqual(await a.call('auth:qr-handoff:decide', created.handoffId, true), { success: true });
  assert.equal(f.calls.filter(s => s.endsWith('/decision')).length, 1);
  assert.ok(f.calls.some(s => s.endsWith('/state')));
});

test('lost contact confirmation refreshes the original projection and invalidates the ticket', async t => {
  const f = await fixture(t);
  const { call } = f.page();
  const value = '13700006666', code = '123456';
  assert.partialDeepStrictEqual(await call('auth:contact-change:request-current-code'), { success: true });
  assert.partialDeepStrictEqual(await call('auth:contact-change:verify-current-code', code), { success: true });
  assert.partialDeepStrictEqual(await call('auth:contact-change:request-new-code', value), { success: true });
  f.state.drop = '/change/confirm';
  for (let i = 0; i < 2; i++)
    assert.partialDeepStrictEqual(await call('auth:contact-change:confirm', { value, code }), { success: false });
  assert.equal(f.calls.filter(s => s.endsWith('/change/confirm')).length, 1);
  assert.equal(f.state.projections, 1);
});

test('unavailable market and untrusted QR base fail before dispatch', async t => {
  const f = await fixture(t);
  assert.throws(() => f.runtime.ownerMarket(f.page().request()), /UNSUPPORTED_CAPABILITY/);
  fs.writeFileSync(f.config, JSON.stringify({ ...f.endpoints, websiteUrl: 'http://fixture.invalid' }));
  await assert.rejects(f.page().call('auth:qr-handoff:create'));
  assert.equal(f.calls.length, 0);
});

test('two market 401 responses retry only for the surviving document after one rotation', async t => {
  const { runtime, ports, page, state } = await fixture(t);
  const manager = createHostGhostManager({ userDataDir: ports.profileDir, ownerId: 'A' });
  const initial = state.access;
  const shareId = 's'.repeat(32), pluginId = 'c' + 'a'.repeat(24);
  const first = new AbortController();
  const retries: number[] = [];
  const start = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  state.wait = () => { start.resolve(); return finish.promise; };
  const register = (caller: number, signal: AbortSignal) => runtime.registerShare({
    manager: () => manager, version: '1.0.0', tempRoot: ports.profileDir, packaged: false,
    endpoints: () => ({ share: serverRoot, plugin: serverRoot, membership: 'A', realm: 'cn', region: 'cn' }),
    async request<T>(_route: string, init: Parameters<Parameters<typeof runtime.registerShare>[0]['request']>[1]) {
      init.beforeDispatch!();
      if (init.token === initial) throw new ServerApiError('TOKEN_EXPIRED', 401, 'expired');
      assert.ok(init.token === state.access);
      retries.push(caller);
      return { schemaVersion: 1, kind: 'plugin', shareId, includeAttribution: true, url: serverRoot + '/s/' + shareId,
        imageSvg: '<svg />', plugin: { schemaVersion: 1, pluginId, name: 'Example', description: null, author: null,
          version: '1.0.0', publishedAt: '2026-10-15T00:00:00.000Z' } } as T;
    },
  }, { document: 'settings', caller, signal, assertCurrent: () => signal.throwIfAborted() });
  const a = register(1, first.signal), b = register(2, new AbortController().signal);
  try {
    const share = (binding: typeof a) => binding['plugin-market:prepare-share'](page().request(), pluginId, { includeAttribution: true });
    const one = share(a);
    await start.promise;
    const two = share(b);
    await new Promise<void>(resolve => setImmediate(resolve));
    first.abort();
    finish.resolve();
    const results = await Promise.allSettled([one, two]);
    assert.deepEqual(results.map(row => row.status), ['rejected', 'fulfilled']);
    assert.deepEqual(retries, [2]);
    assert.deepEqual([state.flights, state.published], [1, 1]);
  } finally { await a.close(); await b.close(); manager.disposeNotificationIndex(); }
});
