import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer, request as send } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  accountVaultKey, decodeQrLoginUrl, parseAccountDeletionReceiptRecord, parseAuthSessionRecord,
  passportVaultKey, serializeAuthSessionRecord, type AuthFetch, type AuthMembership, type AuthRegion,
} from '@cindy/auth-client';
import {
  emptyAuthAccountVault, readAuthAccountVaultFromStore, writeAuthAccountVaultToStore,
  writePassportSessionToVaultCore, type AuthVaultStore,
} from '../../../../desktop/src/main/authAccountVaultCore.js';
import { writeResourceSessionToVault } from '../../../../desktop/src/main/authRefreshCommit.js';
import { ACCOUNT_DELETION_RECEIPT_KEY, AUTH_SESSION_KEY } from '../../../../desktop/src/main/authCredentialKeys.js';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp } from '../../../../desktop/src/main/appSessionState.js';
import { configureAppDataDir, configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { createAccountLifecycleFlows, type LifecycleFlowPorts } from './accountLifecycleFlows.js';

const refresh = '/api/auth/account/refresh';
const identities = '/api/me/identities';
const contacts = '/api/me/contact/change';
const oldCode = contacts + '/current/request-code';
const verify = contacts + '/current/verify';
const newCode = contacts + '/request-code';
const confirm = contacts + '/confirm';
const qr = '/api/auth/qr-login/handoffs';
const challenge = '/api/auth/account/deletion/challenge';
const remove = '/api/auth/account/deletion/confirm';
const status = '/api/auth/account/deletion/status';
const expiresAt = '2099-01-01T00:00:00.000Z';
const verifiedAt = '2026-01-01T00:00:00.000Z';
const pending = { status: 'pending', requestedAt: verifiedAt, deleteAfter: expiresAt };
const number = '13700006666';
const code = '123456';
type Channel = Parameters<ReturnType<typeof createAccountLifecycleFlows>['invoke']>[0];

function windowSource() {
  const connection = {};
  let generation = 1;
  let life = new AbortController();
  return {
    connection,
    document: () => ({ generation, signal: life.signal, connection, currentGeneration: () => generation }),
    navigate() {
      life.abort();
      ++generation;
      life = new AbortController();
    },
    retire() { life.abort(); },
  };
}

async function fixture(t: TestContext, realm: AuthRegion = 'cn') {
  const profileDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'm8-lifecycle-')));
  configureUserDataDir(profileDir);
  configureAppDataDir(profileDir);
  const a = windowSource();
  const b = windowSource();
  const windows = new WeakMap<HostIpcHandlerContext, ReturnType<typeof a.document>>();
  const state = {
    realm, lease: 1, hold: 1, writable: true, reads: 0, writes: 0, captures: 0, cleared: 0, reloads: 0,
    beforeAccess: () => {}, beforeLock: () => {}, afterPublish: () => {}, beforeClear: () => {},
    beforeClient: () => {}, beforeReply: (_route: string) => {}, afterWrite: (_key: string) => {},
    drop: new Set<string>(), refuse: new Map<string, { status: number; code: string }>(),
    badRegion: false, deletion: 'pending', attempts: 0, rotated: '',
  };
  const file = (key: string) => path.join(profileDir, key);
  const store: AuthVaultStore = {
    read(key) {
      ++state.reads;
      return fs.existsSync(file(key)) ? fs.readFileSync(file(key), 'utf8') : null;
    },
    write(key, data) {
      fs.writeFileSync(file(key) + '.stage', data, { mode: 0o600 });
      fs.renameSync(file(key) + '.stage', file(key));
      ++state.writes;
      state.afterWrite(key);
    },
    remove(key) {
      if (fs.existsSync(file(key))) {
        fs.unlinkSync(file(key));
        ++state.writes;
      }
    },
  };
  const access = randomUUID();
  const passport = (id: string) => 'passport-' + id;
  function login(id: string) {
    const vault = emptyAuthAccountVault();
    for (const member of ['A', 'B']) {
      const membership: AuthMembership = {
        id: member, passportId: passport(member), kind: 'personal', role: 'owner', displayName: member,
        email: null, orgId: null, orgName: null,
      };
      const refreshToken = randomUUID();
      writeResourceSessionToVault(vault, { accessToken: access, refreshToken, membership }, state.realm, passport(member),
        { markActive: id === member });
      writePassportSessionToVaultCore(vault, {
        realm: state.realm, passportId: passport(member), accountRefreshToken: randomUUID(), memberships: [membership],
      });
      if (id === member) store.write(AUTH_SESSION_KEY, serializeAuthSessionRecord(state.realm, refreshToken));
    }
    writeAuthAccountVaultToStore(store, vault);
    commitVolatileAppSession('cloud', id, true);
  }
  login('A');
  state.writes = 0;
  const routes: string[] = [];
  const errors: string[] = [];
  const accountTokens = new Set<string>();
  const tickets = new Set<string>();
  const handoffs = new Map<string, string>();
  const receipts = new Map<string, string>();
  const contact = { id: 'contact', type: realm === 'cn' ? 'phone' : 'email', value: '***', changeable: true, verifiedAt };
  const server = createServer(async (req, res) => {
    const route = req.url!;
    routes.push(route);
    let text = '';
    for await (const bytes of req) text += bytes;
    const data = JSON.parse(text || '{}');
    let result: unknown;
    const qrId = route.split('/').at(-2)!;
    const refusal = state.refuse.get(route);
    if (refusal) {
      state.refuse.delete(route);
      res.writeHead(refusal.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: refusal.code, message: 'refused' } }));
      return;
    }
    if (route.startsWith('/api/me/') && !accountTokens.has(req.headers.authorization?.slice(7) ?? '')) errors.push('account');
    if (route.startsWith('/api/auth/') && route !== status && route !== refresh &&
        req.headers.authorization !== 'Bearer ' + access) errors.push('resource');
    if (route === refresh) {
      const accountToken = randomUUID();
      accountTokens.add(accountToken);
      state.rotated = randomUUID();
      result = { accountToken, accountRefreshToken: state.rotated };
    } else if (route === identities) result = { contacts: [contact] };
    else if (route === oldCode) result = { status: 'sent', channel: realm === 'cn' ? 'sms' : 'email', maskedTarget: '***' };
    else if (route === verify) {
      const changeTicket = randomUUID();
      tickets.add(changeTicket);
      result = { changeTicket, type: contact.type, expiresAt };
    } else if (route === newCode || route === confirm) {
      if (!tickets.has(data.changeTicket)) errors.push('ticket');
      result = route === newCode ? { status: 'sent' } : { status: 'ok', contact };
    } else if (route === qr) {
      const handoffId = randomUUID();
      handoffs.set(handoffId, 'claimed');
      result = { handoffId, scanToken: randomUUID(), expiresAt, region: state.badRegion ? 'global' : realm };
    } else if (route === qr + '/' + qrId + '/state') {
      result = { status: handoffs.get(qrId), requester: { clientType: 'mobile', deviceName: 'test' }, expiresAt };
    } else if (route === qr + '/' + qrId + '/decision') {
      handoffs.set(qrId, data.approve ? 'approved' : 'denied');
      result = { status: handoffs.get(qrId) };
    } else if (route === challenge) {
      const challengeId = randomUUID();
      const receiptToken = randomUUID();
      receipts.set(challengeId, receiptToken);
      result = { challengeId, receiptToken, expiresAt, maskedTarget: '***', channel: 'sms' };
    } else if (route === remove) {
      if (receipts.get(data.challengeId) !== data.receiptToken || data.acknowledged !== true) errors.push('receipt');
      fs.writeFileSync(file('committed'), JSON.stringify(pending));
      result = pending;
    } else if (route === status) {
      if (![...receipts.values()].includes(data.receiptToken)) errors.push('query');
      result = { ...pending, status: state.deletion };
    } else errors.push('unknown route');
    state.beforeReply(route);
    if (state.drop.has(route)) { res.destroy(); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(result));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = 'http://127.0.0.1:' + address.port;
  const fetch: AuthFetch = (url, init) => new Promise((resolve, reject) => {
    assert.equal(new URL(url).origin, baseUrl);
    const request = send(url, { ...init, agent: false }, async response => {
      let data = '';
      for await (const chunk of response) data += chunk;
      resolve({ ok: response.statusCode === 200, status: response.statusCode!, json: async () => JSON.parse(data) });
    });
    request.on('error', reject);
    request.end(init?.body);
  });
  let tail = Promise.resolve();
  const ports: LifecycleFlowPorts = {
    profileDir, store,
    owner() {
      const { dataOwnerId: id, ownerGeneration: epoch } = getActiveDataOwnerPushStamp();
      return { id, epoch, realm: state.realm, passportId: id && passport(id) };
    },
    document: request => windows.get(request) ?? null,
    admission() {
      ++state.captures;
      const lease = state.lease;
      return { profile: profileDir, assertCurrent() { if (state.lease !== lease) throw new Error('lease retired'); } };
    },
    assertWritable() { if (!state.writable) throw new Error('not writable'); },
    profileHoldGeneration: () => state.hold,
    accessToken() { state.beforeAccess(); return access; },
    clientOptions(region) {
      state.beforeClient();
      assert.equal(region, realm);
      return { baseUrl, region, clientType: 'desktop', deviceId: 'desktop', fetch };
    },
    qrBaseUrl: region => region === 'cn' ? 'https://cindy.cn/app/login' : 'https://cindy.app/app/login',
    deviceName: () => 'fixture',
    async reloadProfile(_account, check) { check(); ++state.reloads; },
    async withVaultLock(work) {
      const turn = tail.then(async () => { state.beforeLock(); return work(); });
      tail = turn.then(() => {}, () => {});
      return turn;
    },
    commitSignOut(_account, clear) {
      ++state.attempts;
      state.beforeClear();
      clear();
      commitVolatileAppSession('signed-out');
      ++state.cleared;
      state.afterPublish();
    },
    consumeRestoredNotice: () => assert.fail('unexpected notice'),
    logWarn() {},
  };
  const flows = createAccountLifecycleFlows(ports);
  t.after(async () => {
    flows.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    fs.rmSync(profileDir, { recursive: true, force: true });
    assert.deepEqual(errors, []);
  });
  const count = (route: string) => routes.filter(value => value === route).length;
  let reply = () => false;
  function context(doc = a) {
    const request: HostIpcHandlerContext = {
      caller: 'local', owner: getActiveDataOwnerPushStamp(), signal: new AbortController().signal,
      nativeHostInstance: 'host', callerDocument: 'same-local-name',
      registerReplyCheck(check) { reply = check; },
    };
    windows.set(request, doc.document());
    return request;
  }
  const call = (channel: Channel, args: unknown[] = [], doc = a) => flows.invoke(channel, args, context(doc));
  const contactStep = (name: Extract<Channel, `auth:contact-change:${string}`>, args: unknown[] = []) => call(name, args);
  async function verified() {
    assert.partialDeepStrictEqual(await contactStep('auth:contact-change:request-current-code'), { success: true });
    assert.deepEqual(await contactStep('auth:contact-change:verify-current-code', [code]), { success: true, value: { type: contact.type } });
  }
  async function ready(value = number) {
    await verified();
    assert.deepEqual(await call('auth:contact-change:request-new-code', [value]), { success: true, value: null });
  }
  async function handoff() {
    const created = await call('auth:qr-handoff:create') as { success: boolean; handoffId: string; payload: string };
    assert.ok(created.success);
    return created;
  }
  async function deletion() {
    const result = await call('auth:account-deletion:request-challenge') as { success: boolean; value: { challengeId: string } };
    assert.ok(result.success);
    assert.ok(!Object.hasOwn(result.value, 'receiptToken'));
    return { challengeId: result.value.challengeId, code };
  }
  return { state, ports, a, b, store, count, context, flows, call, login, verified, ready, handoff, deletion, handoffs,
    reply: () => reply(), account: () => getActiveDataOwnerPushStamp().dataOwnerId, file };
}

async function declined(request: Promise<unknown>) {
  const result = await request.catch(() => ({ success: false }));
  assert.partialDeepStrictEqual(result, { success: false });
}

test('distinct connections with identical document labels retain independent contact flows across IPC', async t => {
  const f = await fixture(t);
  const key = passportVaultKey('cn', 'passport-A');
  const previous = readAuthAccountVaultFromStore(f.store).passports[key]!.accountRefreshToken;
  assert.deepEqual(await f.call('auth:contact-change:get-availability'), { available: true, type: 'phone' });
  await f.verified();
  assert.equal(f.count(refresh), 1);
  assert.ok(previous !== readAuthAccountVaultFromStore(f.store).passports[key]!.accountRefreshToken);
  assert.equal(f.state.writes, 1);
  await f.call('auth:contact-change:cancel', [], f.b);
  await declined(f.call('auth:contact-change:request-new-code', [number], f.b));
  assert.equal(f.count(newCode), 0);
  assert.deepEqual(await f.call('auth:contact-change:request-new-code', [number]), { success: true, value: null });
  assert.equal(f.count(newCode), 1);
  assert.equal(f.state.captures, 6);
  await declined(f.call('auth:contact-change:confirm', [{ value: '13700007777', code }]));
  assert.equal(f.count(confirm), 0);
  const change = () => f.call('auth:contact-change:confirm', [{ value: number, code }]);
  assert.deepEqual(await change(), { success: true, value: { type: 'phone', maskedValue: '***' } });
  await declined(change());
  assert.equal(f.count(confirm), 1);
  assert.equal(f.reply(), true);
  f.a.navigate();
  assert.equal(f.reply(), false);
});

test('global contact confirmation reloads the original membership only once', async t => {
  const f = await fixture(t, 'global');
  const value = 'new@example.invalid';
  assert.deepEqual(await f.call('auth:contact-change:get-availability'), { available: true, type: 'email' });
  await f.ready(value);
  assert.partialDeepStrictEqual(await f.call('auth:contact-change:confirm', [{ value, code }]), { success: true });
  assert.equal(f.state.reloads, 1);
  assert.equal(f.count(confirm), 1);
});

test('native context, live document registration and original realm are required even for availability', async t => {
  const f = await fixture(t);
  const channel = 'auth:contact-change:get-availability';
  await assert.rejects(f.flows.invoke(channel, [], { ...f.context() }));
  const request = f.context();
  const result = f.flows.invoke(channel, [], request);
  f.state.realm = 'global';
  await assert.rejects(result);
  assert.equal(f.reply(), false);
  assert.equal(f.state.writes, 0);
  f.flows.close();
  await assert.rejects(f.call(channel));
});

for (const reason of ['navigation', 'retirement', 'cancel', 'account', 'realm', 'same owner reopened']) {
  test('contact verification is invalidated by ' + reason, async t => {
    const f = await fixture(t);
    await f.verified();
    if (reason === 'navigation') f.a.navigate();
    if (reason === 'retirement') f.a.retire();
    if (reason === 'cancel') await f.call('auth:contact-change:cancel');
    if (reason === 'account') f.login('B');
    if (reason === 'realm') f.state.realm = 'global';
    if (reason === 'same owner reopened') { f.login('B'); f.login('A'); }
    await declined(f.call('auth:contact-change:request-new-code', [number]));
    assert.equal(f.count(newCode), 0);
  });
}

for (const reason of ['hold', 'lease', 'account', 'retired']) {
  test('contact and deletion sends stop before transport on ' + reason, async t => {
    const f = await fixture(t);
    const revoke = () => {
      if (reason === 'hold') ++f.state.hold;
      if (reason === 'lease') ++f.state.lease;
      if (reason === 'account') f.login('B');
      if (reason === 'retired') f.a.retire();
    };
    f.state.beforeClient = revoke;
    await declined(f.call('auth:contact-change:request-current-code'));
    assert.equal(f.count(oldCode), 0);
    assert.equal(f.count(refresh), 0);
    f.state.beforeClient = () => {};
    f.state.beforeAccess = reason === 'retired' ? () => f.b.retire() : revoke;
    await declined(f.call('auth:account-deletion:request-challenge', [], f.b));
    assert.equal(f.count(challenge), 0);
  });

  test('a verified contact change cannot commit after ' + reason, async t => {
    const f = await fixture(t);
    await f.ready();
    f.state.beforeClient = () => {
      if (reason === 'hold') ++f.state.hold;
      if (reason === 'lease') ++f.state.lease;
      if (reason === 'account') f.login('B');
      if (reason === 'retired') f.a.retire();
    };
    await declined(f.call('auth:contact-change:confirm', [{ value: number, code }]));
    assert.equal(f.count(confirm), 0);
  });
}

for (const reason of ['hold', 'lease', 'navigation', 'switch']) {
  test('a rotated account credential is saved to its own account but not used after ' + reason, async t => {
    const f = await fixture(t);
    const expected = readAuthAccountVaultFromStore(f.store);
    const next = accountVaultKey('cn', 'B');
    f.state.beforeReply = route => {
      if (route !== refresh) return;
      if (reason === 'hold') ++f.state.hold;
      if (reason === 'lease') ++f.state.lease;
      if (reason === 'navigation') f.a.navigate();
      if (reason === 'switch') {
        expected.activeAccountKey = next;
        writeAuthAccountVaultToStore(f.store, expected);
        f.store.write(AUTH_SESSION_KEY, serializeAuthSessionRecord('cn', expected.resources[next].refreshToken));
        commitVolatileAppSession('cloud', 'B', true);
      }
    };
    await declined(f.call('auth:contact-change:request-current-code'));
    f.state.beforeReply = () => {};
    await f.ports.withVaultLock(async () => {});
    assert.equal(f.count(refresh), 1);
    assert.equal(f.count(oldCode), 0);
    expected.passports[passportVaultKey('cn', 'passport-A')].accountRefreshToken = f.state.rotated;
    assert.deepEqual(readAuthAccountVaultFromStore(f.store), expected);
  });
}

test('a rotated account credential does not restore an account signed out meanwhile', async t => {
  const f = await fixture(t);
  const key = passportVaultKey('cn', 'passport-A');
  f.state.beforeReply = route => {
    if (route !== refresh) return;
    const vault = readAuthAccountVaultFromStore(f.store);
    delete vault.passports[key];
    writeAuthAccountVaultToStore(f.store, vault);
  };
  await declined(f.call('auth:contact-change:request-current-code'));
  assert.equal(readAuthAccountVaultFromStore(f.store).passports[key], undefined);
  assert.equal(f.count(oldCode), 0);
});

test('hold during verification cannot establish a new ticket', async t => {
  const f = await fixture(t);
  await f.call('auth:contact-change:request-current-code');
  f.state.beforeReply = route => { if (route === verify) ++f.state.hold; };
  await declined(f.call('auth:contact-change:verify-current-code', [code]));
  await declined(f.call('auth:contact-change:request-new-code', [number]));
  assert.equal(f.count(newCode), 0);
});

for (const reason of ['hold', 'lease', 'account', 'navigation']) {
  test('confirmed email change delivers only to its original identity after ' + reason, async t => {
    const f = await fixture(t, 'global');
    const value = 'new@example.invalid';
    await f.ready(value);
    f.state.beforeReply = route => {
      if (route !== confirm) return;
      if (reason === 'hold') ++f.state.hold;
      if (reason === 'lease') ++f.state.lease;
      if (reason === 'account') f.login('B');
      if (reason === 'navigation') f.a.navigate();
    };
    const answer = f.call('auth:contact-change:confirm', [{ value, code }]);
    if (reason === 'hold') assert.deepEqual(await answer, { success: true, value: { type: 'email', maskedValue: '***' } });
    else await assert.rejects(answer);
    assert.equal(f.reply(), reason === 'hold');
    assert.equal(f.count(confirm), 1);
    assert.equal(f.state.reloads, 0);
  });
}

test('only the creating document can inspect or decide a QR handoff', async t => {
  const f = await fixture(t);
  const { handoffId: id, payload } = await f.handoff();
  assert.equal(decodeQrLoginUrl(payload)?.id, id);
  assert.equal(decodeQrLoginUrl(payload)?.region, 'cn');
  await assert.rejects(f.call('auth:qr-handoff:state', [id], f.b));
  await assert.rejects(f.call('auth:qr-handoff:decide', [id, true], f.b));
  assert.equal(f.count(qr + '/' + id + '/state'), 0);
  assert.equal(f.count(qr + '/' + id + '/decision'), 0);
  assert.partialDeepStrictEqual(await f.call('auth:qr-handoff:state', [id]),
    { success: true, status: 'claimed', requester: { clientType: 'mobile' } });
  const old = f.context();
  f.a.navigate();
  await assert.rejects(f.flows.invoke('auth:qr-handoff:state', [id], old));
  await assert.rejects(f.call('auth:qr-handoff:state', [id]));
  await assert.rejects(f.call('auth:qr-handoff:decide', [id, true]));
  assert.equal(f.count(qr + '/' + id + '/state'), 1);
  assert.equal(f.count(qr + '/' + id + '/decision'), 0);
});

test('a different realm cannot supply a QR payload', async t => {
  const f = await fixture(t);
  f.state.badRegion = true;
  await declined(f.call('auth:qr-handoff:create'));
  assert.equal(f.count(qr), 1);
  const id = [...f.handoffs.keys()][0]!;
  await assert.rejects(f.call('auth:qr-handoff:state', [id]));
});

for (const approve of [true, false]) {
  test('lost QR decision response is reconciled without repeating ' + approve, async t => {
    const f = await fixture(t);
    const { handoffId: id } = await f.handoff();
    const decision = qr + '/' + id + '/decision';
    const query = qr + '/' + id + '/state';
    f.state.drop.add(decision);
    const run = () => f.call('auth:qr-handoff:decide', [id, approve]);
    assert.deepEqual(await Promise.all([run(), run()]), [{ success: true }, { success: true }]);
    assert.deepEqual(await run(), { success: true });
    await declined(f.call('auth:qr-handoff:decide', [id, !approve]));
    assert.equal(f.count(decision), 1);
    assert.equal(f.count(query), 1);
    assert.equal(f.handoffs.get(id), approve ? 'approved' : 'denied');
  });
}

test('an unknown QR outcome checks state on retry instead of submitting again', async t => {
  const f = await fixture(t);
  const { handoffId: id } = await f.handoff();
  const decision = qr + '/' + id + '/decision';
  const query = qr + '/' + id + '/state';
  f.state.drop.add(decision);
  f.state.drop.add(query);
  const run = () => f.call('auth:qr-handoff:decide', [id, true]);
  await declined(run());
  f.state.drop.clear();
  assert.deepEqual(await run(), { success: true });
  assert.equal(f.count(decision), 1);
  assert.equal(f.count(query), 2);
});

for (const refusal of [{ status: 429, code: 'RATE_LIMITED' }, { status: 401, code: 'UNAUTHENTICATED' }]) {
  test('a QR decision refused with ' + refusal.code + ' can be submitted again', async t => {
    const f = await fixture(t);
    const { handoffId: id } = await f.handoff();
    const decision = qr + '/' + id + '/decision';
    f.state.refuse.set(decision, refusal);
    await declined(f.call('auth:qr-handoff:decide', [id, true]));
    assert.equal(f.handoffs.get(id), 'claimed');
    assert.deepEqual(await f.call('auth:qr-handoff:decide', [id, true]), { success: true });
    assert.equal(f.count(decision), 2);
    assert.equal(f.count(qr + '/' + id + '/state'), 0);
    assert.equal(f.handoffs.get(id), 'approved');
  });
}

test('same-account hold after QR decision preserves the committed result', async t => {
  const f = await fixture(t);
  const { handoffId: id } = await f.handoff();
  f.state.beforeReply = route => { if (route.endsWith('/decision')) ++f.state.hold; };
  assert.deepEqual(await f.call('auth:qr-handoff:decide', [id, false]), { success: true });
  assert.equal(f.reply(), true);
  assert.equal(f.count(qr + '/' + id + '/decision'), 1);
});

test('deletion receipt is held by its issuing document and replaces any older challenge', async t => {
  const f = await fixture(t);
  const input = await f.deletion();
  const stored = parseAccountDeletionReceiptRecord(f.store.read(ACCOUNT_DELETION_RECEIPT_KEY));
  assert.ok(stored?.version === 2);
  assert.equal(stored.authIdentity, 'passport-A');
  assert.equal(stored.realm, 'cn');
  const run = 'auth:account-deletion:confirm';
  await declined(f.call(run, [input], f.b));
  await declined(f.call(run, [{ ...input, challengeId: 'different' }]));
  await declined(f.call(run, [{ ...input, code: 'x' }]));
  const next = await f.deletion();
  await declined(f.call(run, [input]));
  f.a.navigate();
  await declined(f.call(run, [next]));
  assert.equal(f.count(remove), 0);
  assert.equal(f.state.cleared, 0);
});

test('receipt lock revalidates the challenge after the network response', async t => {
  const f = await fixture(t);
  f.state.beforeLock = () => { ++f.state.hold; };
  await declined(f.call('auth:account-deletion:request-challenge'));
  assert.equal(f.count(challenge), 1);
  assert.equal(f.store.read(ACCOUNT_DELETION_RECEIPT_KEY), null);
  assert.equal(f.state.writes, 0);
});

test('a hold after publishing the challenge preserves its masked receipt', async t => {
  const f = await fixture(t);
  f.state.afterWrite = key => { if (key === ACCOUNT_DELETION_RECEIPT_KEY) ++f.state.hold; };
  await f.deletion();
  assert.equal(f.state.writes, 1);
  assert.equal(f.reply(), true);
});

for (const lost of ['none', 'confirmation', 'local sign-out']) {
  test('deletion signs out once and preserves the other vault account when response loss is ' + lost, async t => {
    const f = await fixture(t);
    const owner = f.ports.owner();
    const input = await f.deletion();
    const other = accountVaultKey('cn', 'B');
    const before = readAuthAccountVaultFromStore(f.store).resources[other]!;
    if (lost === 'confirmation') f.state.drop.add(remove);
    if (lost === 'local sign-out') f.state.afterPublish = () => { throw new Error('ack lost'); };
    const run = () => f.call('auth:account-deletion:confirm', [input]);
    const result = { success: true, value: pending };
    assert.deepEqual(await Promise.all([run(), run()]), [result, result]);
    assert.equal(f.count(remove), 1);
    assert.equal(f.count(status), Number(lost === 'confirmation'));
    assert.equal(f.state.cleared, 1);
    assert.equal(f.account(), null);
    assert.equal(f.ports.owner().epoch, owner.epoch + 1);
    assert.equal(f.reply(), true);
    assert.equal(f.store.read(AUTH_SESSION_KEY), null);
    assert.ok(f.store.read(ACCOUNT_DELETION_RECEIPT_KEY));
    assert.deepEqual(JSON.parse(fs.readFileSync(f.file('committed'), 'utf8')), pending);
    const after = readAuthAccountVaultFromStore(f.store);
    assert.equal(after.activeAccountKey, null);
    assert.ok(!after.resources[accountVaultKey('cn', 'A')]);
    assert.ok(!after.passports[passportVaultKey('cn', 'passport-A')]);
    assert.ok(after.resources[other]?.refreshToken === before.refreshToken);
    assert.ok(after.passports[passportVaultKey('cn', 'passport-B')]);
    await assert.rejects(run());
    assert.equal(f.count(remove), 1);
    f.login('B');
    assert.equal(f.reply(), false);
  });
}

test('confirmation and reconciliation both lost leave a query-only retry and no early cleanup', async t => {
  const f = await fixture(t);
  const input = await f.deletion();
  const run = () => f.call('auth:account-deletion:confirm', [input]);
  f.state.drop.add(remove);
  f.state.drop.add(status);
  await declined(run());
  assert.equal(f.account(), 'A');
  assert.equal(f.state.cleared, 0);
  assert.equal(f.count(remove), 1);
  assert.equal(f.count(status), 1);
  f.state.drop.clear();
  assert.deepEqual(await run(), { success: true, value: pending });
  assert.equal(f.count(remove), 1);
  assert.equal(f.count(status), 2);
  assert.equal(f.state.cleared, 1);
});

test('a cancelled deletion status cannot authorize local sign-out', async t => {
  const f = await fixture(t);
  const input = await f.deletion();
  f.state.drop.add(remove);
  f.state.deletion = 'cancelled';
  await declined(f.call('auth:account-deletion:confirm', [input]));
  assert.equal(f.count(remove), 1);
  assert.equal(f.count(status), 1);
  assert.equal(f.account(), 'A');
  assert.equal(f.state.cleared, 0);
});

test('a confirmed cancellation releases the deletion reservation without resubmitting', async t => {
  const f = await fixture(t);
  const input = await f.deletion();
  f.state.drop.add(remove);
  f.state.deletion = 'cancelled';
  await declined(f.call('auth:account-deletion:confirm', [input]));
  f.state.drop.clear();
  await declined(f.call('auth:account-deletion:confirm', [input]));
  assert.equal(f.count(remove), 1);
  assert.equal(f.count(status), 1);
  assert.partialDeepStrictEqual(await f.call('auth:account-deletion:request-challenge', [], f.b), { success: true });
  assert.partialDeepStrictEqual(await f.call('auth:account-deletion:request-challenge'), { success: true });
  assert.equal(f.count(challenge), 3);
  assert.equal(f.account(), 'A');
  assert.equal(f.state.cleared, 0);
});

for (const when of ['after confirmation', 'before cleanup', 'after sign-out']) {
  test('the successor session is never cleared when switching ' + when, async t => {
    const f = await fixture(t);
    const input = await f.deletion();
    const change = () => { f.login('B'); };
    if (when === 'after confirmation') f.state.beforeReply = route => { if (route === remove) change(); };
    if (when === 'before cleanup') f.state.beforeClear = change;
    if (when === 'after sign-out') f.state.afterPublish = change;
    await assert.rejects(f.call('auth:account-deletion:confirm', [input]));
    assert.equal(f.count(remove), 1);
    assert.equal(f.account(), 'B');
    assert.equal(f.reply(), false);
    const vault = readAuthAccountVaultFromStore(f.store);
    const key = accountVaultKey('cn', 'B');
    assert.equal(vault.activeAccountKey, key);
    assert.ok(vault.resources[key]?.refreshToken === parseAuthSessionRecord(f.store.read(AUTH_SESSION_KEY))?.refreshToken);
    assert.equal(f.state.cleared, Number(when === 'after sign-out'));
    await declined(f.call('auth:account-deletion:confirm', [input]));
    assert.equal(f.count(remove), 1);
  });
}

for (const reason of ['hold', 'lease', 'navigation', 'realm', 'generation']) {
  test('sign-out delivery recognizes only the exact intended transition after ' + reason, async t => {
    const f = await fixture(t);
    const input = await f.deletion();
    f.state.afterPublish = () => {
      if (reason === 'hold') ++f.state.hold;
      if (reason === 'lease') ++f.state.lease;
      if (reason === 'navigation') f.a.navigate();
      if (reason === 'realm') f.state.realm = 'global';
      if (reason === 'generation') commitVolatileAppSession('signed-out', null, true);
    };
    const result = f.call('auth:account-deletion:confirm', [input]);
    if (reason === 'hold') assert.deepEqual(await result, { success: true, value: pending });
    else await assert.rejects(result);
    assert.equal(f.reply(), reason === 'hold');
    assert.equal(f.count(remove), 1);
    assert.equal(f.state.cleared, 1);
  });
}

test('hold after remote confirmation delivers success without reusing write admission for local cleanup', async t => {
  const f = await fixture(t);
  const input = await f.deletion();
  f.state.beforeReply = route => { if (route === remove) ++f.state.hold; };
  const run = () => f.call('auth:account-deletion:confirm', [input]);
  assert.deepEqual(await run(), { success: true, value: pending });
  assert.equal(f.account(), 'A');
  assert.equal(f.state.cleared, 0);
  assert.equal(f.reply(), true);
  assert.deepEqual(await run(), { success: true, value: pending });
  assert.equal(f.account(), null);
  assert.equal(f.state.cleared, 1);
  assert.equal(f.count(remove), 1);
});

test('a committed new-code send keeps its result under a hold-only change', async t => {
  const f = await fixture(t);
  await f.verified();
  f.state.beforeReply = route => { if (route === newCode) ++f.state.hold; };
  const result = await f.call('auth:contact-change:request-new-code', [number]);
  assert.deepEqual(result, { success: true, value: null });
  assert.equal(f.count(newCode), 1);
  assert.partialDeepStrictEqual(await f.call('auth:contact-change:confirm', [{ value: number, code }]), { success: true });
  assert.equal(f.count(confirm), 1);
});

test('another document cannot replace the only receipt while deletion awaits its response', async t => {
  const f = await fixture(t);
  const input = await f.deletion();
  let second: Promise<unknown> | undefined;
  f.state.beforeReply = route => {
    if (route === remove) second = declined(f.call('auth:account-deletion:request-challenge', [], f.b));
  };
  await f.call('auth:account-deletion:confirm', [input]);
  assert.ok(second);
  await second;
  assert.equal(f.count(challenge), 1);
  assert.equal(f.state.cleared, 1);
});

test('another document cannot replace a sent receipt that still awaits reconciliation', async t => {
  const f = await fixture(t);
  const input = await f.deletion();
  const saved = f.store.read(ACCOUNT_DELETION_RECEIPT_KEY);
  f.state.drop.add(remove);
  f.state.drop.add(status);
  await declined(f.call('auth:account-deletion:confirm', [input]));
  f.state.drop.clear();
  assert.partialDeepStrictEqual(await f.call('auth:account-deletion:request-challenge', [], f.b),
    { success: false, code: 'ACCOUNT_DELETION_PENDING' });
  assert.equal(f.count(challenge), 1);
  assert.equal(f.store.read(ACCOUNT_DELETION_RECEIPT_KEY), saved);
  assert.deepEqual(await f.call('auth:account-deletion:confirm', [input]), { success: true, value: pending });
  assert.equal(f.count(remove), 1);
  assert.equal(f.state.cleared, 1);
});

test('a sent receipt stays reserved after its document retires until cancellation is confirmed', async t => {
  const f = await fixture(t);
  const input = await f.deletion();
  const saved = f.store.read(ACCOUNT_DELETION_RECEIPT_KEY);
  f.state.drop.add(remove);
  f.state.drop.add(status);
  await declined(f.call('auth:account-deletion:confirm', [input]));
  f.a.retire();
  assert.partialDeepStrictEqual(await f.call('auth:account-deletion:request-challenge', [], f.b),
    { success: false, code: 'ACCOUNT_DELETION_PENDING' });
  f.state.drop.clear();
  assert.partialDeepStrictEqual(await f.call('auth:account-deletion:request-challenge', [], f.b),
    { success: false, code: 'ACCOUNT_DELETION_PENDING' });
  assert.equal(f.count(challenge), 1);
  assert.equal(f.store.read(ACCOUNT_DELETION_RECEIPT_KEY), saved);
  f.state.deletion = 'cancelled';
  assert.partialDeepStrictEqual(await f.call('auth:account-deletion:request-challenge', [], f.b), { success: true });
  assert.equal(f.count(challenge), 2);
  assert.notEqual(f.store.read(ACCOUNT_DELETION_RECEIPT_KEY), saved);
  assert.equal(f.count(remove), 1);
  assert.equal(f.state.cleared, 0);
});

test('another account cannot replace a sent receipt that still awaits reconciliation', async t => {
  const f = await fixture(t);
  const input = await f.deletion();
  const saved = f.store.read(ACCOUNT_DELETION_RECEIPT_KEY);
  f.state.drop.add(remove);
  f.state.drop.add(status);
  await declined(f.call('auth:account-deletion:confirm', [input]));
  f.state.drop.clear();
  f.login('B');
  assert.partialDeepStrictEqual(await f.call('auth:account-deletion:request-challenge'),
    { success: false, code: 'ACCOUNT_DELETION_PENDING' });
  assert.equal(f.count(challenge), 1);
  assert.equal(f.store.read(ACCOUNT_DELETION_RECEIPT_KEY), saved);
  f.state.deletion = 'cancelled';
  assert.partialDeepStrictEqual(await f.call('auth:account-deletion:request-challenge'), { success: true });
  assert.partialDeepStrictEqual(parseAccountDeletionReceiptRecord(f.store.read(ACCOUNT_DELETION_RECEIPT_KEY)),
    { version: 2, authIdentity: 'passport-B' });
  assert.equal(f.count(remove), 1);
});

test('a confirmed deletion leaves the next account free to request a challenge', async t => {
  const f = await fixture(t);
  const input = await f.deletion();
  assert.partialDeepStrictEqual(await f.call('auth:account-deletion:confirm', [input]), { success: true });
  f.login('B');
  assert.partialDeepStrictEqual(await f.call('auth:account-deletion:request-challenge'), { success: true });
  assert.equal(f.count(challenge), 2);
  assert.equal(f.count(status), 0);
});

test('a refused confirmation releases the receipt for another document', async t => {
  const f = await fixture(t);
  const input = await f.deletion();
  f.state.refuse.set(remove, { status: 400, code: 'INVALID_CODE' });
  await declined(f.call('auth:account-deletion:confirm', [input]));
  assert.partialDeepStrictEqual(await f.call('auth:account-deletion:request-challenge', [], f.b), { success: true });
  assert.equal(f.count(challenge), 2);
  assert.equal(f.count(remove), 1);
  assert.equal(f.state.cleared, 0);
});

test('early profile retirement cannot submit a QR decision', async t => {
  const f = await fixture(t);
  const { handoffId } = await f.handoff();
  f.state.beforeAccess = () => { ++f.state.lease; };
  await assert.rejects(f.call('auth:qr-handoff:decide', [handoffId, true]));
  assert.equal(f.count(qr + '/' + handoffId + '/decision'), 0);
});

test('deletion confirmation checks the original write grant before submitting', async t => {
  const f = await fixture(t);
  const input = await f.deletion();
  f.state.beforeAccess = () => { ++f.state.hold; };
  await declined(f.call('auth:account-deletion:confirm', [input]));
  assert.equal(f.count(remove), 0);
  assert.equal(f.state.attempts, 0);
});

test('unexpected sign-out after a rejected confirmation cannot look like intended cleanup', async t => {
  const f = await fixture(t);
  const input = await f.deletion();
  f.state.beforeReply = route => {
    if (route === remove) commitVolatileAppSession('signed-out');
  };
  await assert.rejects(f.call('auth:account-deletion:confirm', [input]));
  assert.equal(f.state.cleared, 0);
  assert.equal(f.reply(), false);
});
