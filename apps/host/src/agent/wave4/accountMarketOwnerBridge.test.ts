import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { accountVaultKey, parseAuthSessionRecord, serializeAuthSessionRecord, type AuthMembership, type AuthRegion } from '@cindy/auth-client';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp } from '../../../../desktop/src/main/appSessionState.js';
import { emptyAuthAccountVault, readAuthAccountVaultFromStore, writeAuthAccountVaultToStore, writePassportSessionToVaultCore, type AuthVaultStore } from '../../../../desktop/src/main/authAccountVaultCore.js';
import { AUTH_SESSION_KEY } from '../../../../desktop/src/main/authCredentialKeys.js';
import { writeResourceSessionToVault } from '../../../../desktop/src/main/authRefreshCommit.js';
import { ServerApiError } from '../../../../desktop/src/main/serverApiClient.js';
import { configureAppDataDir } from '../../../../desktop/src/main/userDataPath.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { createHostGhostManager } from '../../plugins-installed.js';
import { resolveHostRegion } from '../../profile-path.mjs';
import { configureHostOwner } from '../claude-auth.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { createAccountMarketOwnerBridge, type AccountMarketOwnerPorts } from './accountMarketOwnerBridge.js';

const expiresAt = '2099-01-01T00:00:00.000Z';
const pending = { status: 'pending', requestedAt: '2026-01-01T00:00:00.000Z', deleteAfter: expiresAt };
const serverRoot = 'https://market.example.invalid';

async function fixture(t: TestContext, legacy = false) {
  const tmp = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'wave4-owner-')));
  const profile = path.join(tmp, 'CindyHost', resolveHostRegion());
  const importSource = path.join(tmp, 'empty');
  await fs.promises.mkdir(profile, { recursive: true });
  await fs.promises.mkdir(importSource);
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  if (process.platform === 'linux') process.env.CINDY_HOST_APP_DATA_DIR = tmp;
  const state = {
    issued: '',
    held: false, hold: 0, live: true, writes: 0, calls: 0, published: 0, signOuts: 0, consumed: 0,
    restored: true, marketRevision: 'first', realm: 'cn' as AuthRegion, access: '',
    beforeReturn: async () => {}, afterClear: () => {}, beforeClear: () => {}, afterNotice: () => {},
    reloads: 0, beforeReload: () => {}, returnedOwner: '', afterRestore: () => {},
    snapshotOptions: [] as unknown[],
  };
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
  const lease = legacy ? { profile, assertCurrent: real.assertCurrent } : real;
  configureAppDataDir(tmp);
  configureHostOwner({ userDataDir: profile, ownerId: 'A' });
  const file = (key: string) => path.join(tmp, key);
  const store: AuthVaultStore = {
    read(key) { return fs.existsSync(file(key)) ? fs.readFileSync(file(key), 'utf8') : null; },
    write(key, value) {
      fs.writeFileSync(file(key) + '.tmp', value, { mode: 0o600 });
      fs.renameSync(file(key) + '.tmp', file(key));
      state.writes++;
    },
    remove(key) { fs.rmSync(file(key), { force: true }); state.writes++; },
  };
  function membership(id: string): AuthMembership {
    return { id, passportId: 'passport-' + id, kind: 'personal', role: 'owner', displayName: id, email: null, orgId: null, orgName: null };
  }
  function login(id: string, realm: AuthRegion = 'cn', keepSaved = false) {
    const vault = keepSaved ? readAuthAccountVaultFromStore(store) : emptyAuthAccountVault();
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
    state.writes = 0;
  }
  login('A');
  const documents = new WeakMap<HostIpcHandlerContext, ReturnType<AccountMarketOwnerPorts['document']>>();
  function caller() {
    const controller = new AbortController();
    const checks: (() => boolean)[] = [];
    let generation = 1, valid = true;
    const request: HostIpcHandlerContext = {
      caller: 'local', owner: getActiveDataOwnerPushStamp(), signal: controller.signal, nativeHostInstance: 'fixture',
      callerDocument: randomUUID(), registerReplyCheck: check => checks.push(check),
      assertCallerAuthorized() { assert.ok(valid); },
    };
    documents.set(request, { generation, currentGeneration: () => generation, connection: {}, signal: new AbortController().signal });
    return { request, navigate() { generation++; }, revoke() { valid = false; }, abort() { controller.abort(); },
      deliverable: () => checks.length > 0 && checks.every(check => check()) };
  }
  const notice = file('removed');
  await fs.promises.writeFile(notice, JSON.stringify({ count: 1, name: 'fixture' }));
  const service = {
    async snapshot(options?: unknown) {
      state.snapshotOptions.push(options);
      return { plugins: [] } as never;
    },
    consumeRemovalNotice() {
      if (!fs.existsSync(notice)) return null;
      const value = JSON.parse(fs.readFileSync(notice, 'utf8'));
      fs.unlinkSync(notice);
      state.consumed++;
      state.afterNotice();
      return value;
    },
  };
  const ports: AccountMarketOwnerPorts = {
    store, profileDir: profile, buildRegion: 'cn', admission: () => lease,
    owner() {
      const { dataOwnerId: id, ownerGeneration: epoch } = getActiveDataOwnerPushStamp();
      return { id, epoch, realm: state.realm, passportId: id && 'passport-' + id };
    },
    document: request => documents.get(request) ?? null,
    profileHoldGeneration: () => state.hold, assertWritable() { assert.ok(state.live); },
    accessToken: () => state.access, publishAccessToken(_account, value) { state.published++; state.access = value; },
    clientOptions(region) {
      return { region, clientType: 'desktop', baseUrl: serverRoot, deviceId: 'fixture', async fetch(url) {
        let data: unknown;
        const route = new URL(url).pathname;
        const contact = { id: 'fixture', type: 'email', value: '***', changeable: true, verifiedAt: pending.requestedAt };
        if (route === '/api/auth/refresh') {
          state.calls++;
          const id = ports.owner().id!;
          await state.beforeReturn();
          state.issued = randomUUID();
          data = { accessToken: randomUUID(), refreshToken: state.issued, membership: membership(state.returnedOwner || id) };
        } else if (route === '/api/auth/account/refresh') data = { accountToken: randomUUID(), accountRefreshToken: randomUUID() };
        else if (route === '/api/me/identities') data = { contacts: [contact] };
        else if (route === '/api/me/contact/change/current/verify') data = { changeTicket: randomUUID(), type: 'email', expiresAt };
        else if (route.endsWith('/request-code')) data = { status: 'sent', channel: 'email', maskedTarget: '***' };
        else if (route === '/api/me/contact/change/confirm') data = { status: 'ok', contact };
        else if (route === '/api/auth/account/deletion/challenge') {
          data = { challengeId: randomUUID(), receiptToken: randomUUID(), channel: 'sms', maskedTarget: '***', expiresAt };
        } else if (route === '/api/auth/account/deletion/confirm') data = pending;
        else assert.fail('unexpected auth operation');
        return { ok: true, status: 200, json: async () => data };
      } };
    },
    qrBaseUrl: () => serverRoot, deviceName: () => 'test', logWarn() {},
    async reloadProfile(_account, check) { state.beforeReload(); check(); state.reloads++; },
    commitSignOut(_account, clear) {
      state.beforeClear();
      clear();
      commitVolatileAppSession('signed-out');
      state.signOuts++;
      state.afterClear();
    },
    consumeRestoredNotice() {
      const value = state.restored;
      state.restored = false;
      state.afterRestore();
      return value;
    },
    market: () => ({ service, revision: state.marketRevision, serverRoot }),
  };
  const bridge = createAccountMarketOwnerBridge(ports);
  cleanup = () => { bridge.close(); occupancy.release(); };
  async function confirm() {
    const ctx = caller();
    const result = await bridge.invokeLifecycle('auth:account-deletion:request-challenge', [], ctx.request) as
      { success: boolean; value: { challengeId: string } };
    assert.ok(result.success);
    const confirmation = caller();
    const request = { ...confirmation.request, callerDocument: ctx.request.callerDocument };
    documents.set(request, documents.get(ctx.request)!);
    const check = () => bridge.invokeLifecycle('auth:account-deletion:confirm', [{ challengeId: result.value.challengeId, code: '123456' }], request);
    state.writes = 0;
    return { check, confirmation };
  }
  function pause() {
    const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
    state.beforeReturn = () => { started.resolve(); return resume.promise; };
    return { started: started.promise, resume: () => resume.resolve() };
  }
  return { tmp, profile, ports, state, caller, bridge, login, pause, confirm, release: occupancy.release,
    hold() { state.held = true; state.hold++; } };
}

test('two market 401s share one credential rotation and retry with the committed session', async t => {
  const { bridge, state, profile, caller } = await fixture(t);
  const manager = createHostGhostManager({ userDataDir: profile, ownerId: 'A' });
  const old = state.access, pluginId = 'c' + 'a'.repeat(24), shareId = 's'.repeat(32);
  let starts = 0, retries = 0;
  const both = Promise.withResolvers<void>();
  const sharing = bridge.registerShare({
    manager: () => manager, version: '1.0.0', tempRoot: profile, packaged: false,
    endpoints: () => ({ share: serverRoot, plugin: serverRoot, membership: 'A', realm: 'cn', region: 'cn' }),
    async request<T>(_route: string, init: Parameters<Parameters<typeof bridge.registerShare>[0]['request']>[1]) {
      init.beforeDispatch!();
      if (init.token === old) {
        if (++starts === 2) both.resolve();
        await both.promise;
        throw new ServerApiError('TOKEN_EXPIRED', 401, 'expired');
      }
      assert.ok(init.token && init.token === state.access);
      retries++;
      return { schemaVersion: 1, kind: 'plugin', shareId, includeAttribution: true, url: serverRoot + '/s/' + shareId,
        imageSvg: '<svg />', plugin: { schemaVersion: 1, pluginId, name: 'Example', description: null, author: null,
          version: '1.0.0', publishedAt: '2026-10-15T00:00:00.000Z' } } as T;
    },
  }, { document: 'market', caller: 1, signal: new AbortController().signal, assertCurrent() {} });
  try {
    const share = () => sharing['plugin-market:prepare-share']({ ...caller().request, callerDocument: 'market' },
      pluginId, { includeAttribution: true });
    await Promise.all([share(), share()]);
    assert.deepEqual([starts, state.calls, state.published, retries], [2, 1, 1, 2]);
  } finally { await sharing.close(); manager.disposeNotificationIndex(); }
});

test('joined refresh checks every original document, abort signal and authority before returning', async t => {
  const { bridge, state, caller, ports, pause } = await fixture(t);
  const gate = pause();
  const old = ports.store.read(AUTH_SESSION_KEY);
  const first = bridge.refreshAuthSession(caller().request);
  await gate.started;
  const waiters = [caller(), caller(), caller()];
  const joined = waiters.map(w => bridge.refreshAuthSession(w.request));
  waiters[0].navigate(); waiters[1].abort(); waiters[2].revoke();
  gate.resume();
  assert.deepEqual((await Promise.allSettled([first, ...joined])).map(r => r.status),
    ['fulfilled', 'rejected', 'rejected', 'rejected']);
  assert.equal(state.calls, 1);
  assert.equal(state.published, 1);
  const vault = readAuthAccountVaultFromStore(ports.store);
  const session = ports.store.read(AUTH_SESSION_KEY);
  assert.ok(session && old !== session && parseAuthSessionRecord(session)?.refreshToken === vault.resources[vault.activeAccountKey!].refreshToken);
});

for (const transition of ['switch', 'realm', 'generation'] as const) {
  test('refresh never transfers authority across ' + transition, async t => {
    const { bridge, state, caller, pause, login, ports } = await fixture(t);
    const gate = pause();
    const first = bridge.refreshAuthSession(caller().request);
    await gate.started;
    const joined = bridge.refreshAuthSession(caller().request);
    login(transition === 'switch' ? 'B' : 'A', transition === 'realm' ? 'global' : 'cn');
    const next = bridge.refreshAuthSession(caller().request);
    gate.resume();
    const result = await Promise.allSettled([first, joined, next]);
    assert.deepEqual(result.map(r => r.status), ['rejected', 'rejected', 'fulfilled']);
    assert.equal(state.calls, 2);
    assert.equal(state.published, 1);
    const vault = readAuthAccountVaultFromStore(ports.store);
    assert.deepEqual(Object.keys(vault.resources), [vault.activeAccountKey]);
    assert.ok(vault.resources[vault.activeAccountKey!].refreshToken === state.issued);
  });
}

for (const edge of ['hold', 'release', 'navigate', 'foreign response'] as const) {
  test('refresh retired before commit by ' + edge + ' saves only its own rotated credential', async t => {
    const f = await fixture(t);
    const before = f.ports.store.read(AUTH_SESSION_KEY);
    const ctx = f.caller();
    const gate = f.pause();
    const task = f.bridge.refreshAuthSession(ctx.request);
    await gate.started;
    if (edge === 'hold') f.hold();
    if (edge === 'release') f.release();
    if (edge === 'navigate') ctx.navigate();
    if (edge === 'foreign response') f.state.returnedOwner = 'B';
    gate.resume();
    await assert.rejects(task, error => !String(error).includes(f.state.issued));
    assert.equal(f.state.published, 0);
    if (edge === 'foreign response') {
      assert.equal(f.state.writes, 0);
      assert.ok(f.ports.store.read(AUTH_SESSION_KEY) === before);
      return;
    }
    const vault = readAuthAccountVaultFromStore(f.ports.store);
    assert.ok(vault.resources[accountVaultKey('cn', 'A')].refreshToken === f.state.issued);
    assert.ok(parseAuthSessionRecord(f.ports.store.read(AUTH_SESSION_KEY))?.refreshToken === f.state.issued);
  });
}

test('refresh finishing after an account switch updates only the account it renewed', async t => {
  const f = await fixture(t);
  const gate = f.pause();
  const task = f.bridge.refreshAuthSession(f.caller().request);
  await gate.started;
  f.login('B', 'cn', true);
  const session = f.ports.store.read(AUTH_SESSION_KEY);
  const access = f.state.access;
  const next = readAuthAccountVaultFromStore(f.ports.store).resources[accountVaultKey('cn', 'B')];
  gate.resume();
  await assert.rejects(task);
  const vault = readAuthAccountVaultFromStore(f.ports.store);
  assert.ok(vault.resources[accountVaultKey('cn', 'A')].refreshToken === f.state.issued);
  assert.equal(vault.activeAccountKey, accountVaultKey('cn', 'B'));
  assert.deepEqual(vault.resources[accountVaultKey('cn', 'B')], next);
  assert.ok(f.ports.store.read(AUTH_SESSION_KEY) === session && f.state.access === access);
});

test('real sign-out commit is fenced immediately before clearing credentials', async t => {
  const f = await fixture(t);
  const { check } = await f.confirm();
  f.hold();
  await assert.rejects(async () => check());
  assert.equal(f.state.writes, 0);
  f.state.held = false;
  f.state.beforeClear = f.hold;
  assert.deepEqual(await check(), { success: true, value: pending });
  assert.deepEqual([f.state.writes, f.state.signOuts], [0, 0]);
  assert.ok(f.ports.store.read(AUTH_SESSION_KEY));
});

test('confirmed sign-out delivers across hold only to its exact signed-out generation', async t => {
  const f = await fixture(t);
  const { check, confirmation } = await f.confirm();
  f.state.afterClear = f.hold;
  assert.deepEqual(await check(), { success: true, value: pending });
  assert.equal(f.state.signOuts, 1);
  assert.equal(confirmation.deliverable(), true);
  assert.equal(f.ports.store.read(AUTH_SESSION_KEY), null);
  assert.equal(readAuthAccountVaultFromStore(f.ports.store).activeAccountKey, null);
  f.login('B');
  assert.equal(confirmation.deliverable(), false);
  await assert.rejects(async () => check());
  assert.equal(f.state.signOuts, 1);
});

test('two windows consume one original removal notice and a replacement installation rejects queued work', async t => {
  const f = await fixture(t);
  const consume = () => f.bridge.ownerMarket(f.caller().request).consumeRemovalNotice();
  const stale = consume();
  f.state.marketRevision = 'replacement';
  await assert.rejects(stale);
  assert.equal(f.state.consumed, 0);
  const pair = await Promise.all([consume(), consume()]);
  assert.deepEqual(pair, [{ count: 1, name: 'fixture' }, null]);
  assert.equal(f.state.consumed, 1);
});

test('owner market snapshots stay discovery-only whatever the caller asks', async t => {
  const f = await fixture(t);
  const market = f.bridge.ownerMarket(f.caller().request);
  await market.snapshot();
  await market.snapshot({ discoveryOnly: false, trigger: 'foreground' });
  assert.deepEqual(f.state.snapshotOptions, [{ discoveryOnly: true }, { discoveryOnly: true, trigger: 'foreground' }]);
});

for (const edge of ['hold', 'legacy', 'switch', 'release', 'navigate'] as const) {
  test('removal notice checks delivery after ' + edge + ' without replay', async t => {
    const f = await fixture(t, edge === 'legacy');
    const ctx = f.caller();
    f.state.afterNotice = edge === 'navigate' ? ctx.navigate : edge === 'release' ? f.release :
      edge === 'switch' ? () => f.login('B') : f.hold;
    const result = f.bridge.ownerMarket(ctx.request).consumeRemovalNotice();
    if (edge === 'hold') assert.equal((await result)?.count, 1);
    else await assert.rejects(result);
    assert.equal(ctx.deliverable(), edge === 'hold');
    assert.equal(f.state.consumed, 1);
  });
}

test('restored notice uses the vault writer and a retired waiter cannot consume it', async t => {
  const f = await fixture(t);
  const old = f.caller();
  const queued = f.bridge.consumeRestoredNotice(old.request);
  old.navigate();
  await assert.rejects(queued);
  assert.ok(f.state.restored);
  f.state.afterRestore = f.hold;
  assert.equal(await f.bridge.consumeRestoredNotice(f.caller().request), true);
  f.state.held = false;
  assert.equal(await f.bridge.consumeRestoredNotice(f.caller().request), false);
  assert.deepEqual(await f.bridge.listSources(f.caller().request), []);
});

for (const paused of [false, true]) {
  test('contact change rechecks authority before profile publication, paused=' + paused, async t => {
    const f = await fixture(t);
    f.login('A', 'global');
    const { request } = f.caller();
    const invoke = f.bridge.invokeLifecycle;
    const code = '123456', value = 'address@example.invalid';
    assert.partialDeepStrictEqual(await invoke('auth:contact-change:request-current-code', [], request), { success: true });
    assert.partialDeepStrictEqual(await invoke('auth:contact-change:verify-current-code', [code], request), { success: true });
    assert.partialDeepStrictEqual(await invoke('auth:contact-change:request-new-code', [value], request), { success: true });
    if (paused) f.state.beforeReload = f.hold;
    assert.partialDeepStrictEqual(await invoke('auth:contact-change:confirm', [{ value, code }], request), { success: true });
    assert.equal(f.state.reloads, paused ? 0 : 1);
  });
}

test('a hold cycle or retired account in the market queue cannot remove a notice', async t => {
  const f = await fixture(t);
  const consume = () => f.bridge.ownerMarket(f.caller().request).consumeRemovalNotice();
  const first = consume();
  f.hold();
  f.state.held = false;
  await assert.rejects(first);
  const second = consume();
  f.login('B');
  await assert.rejects(second);
  assert.equal(f.state.consumed, 0);
});
