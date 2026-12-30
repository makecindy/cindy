import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { serializeAuthSessionRecord, type AuthMembership, type AuthRegion } from '@cindy/auth-client';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, onAppSessionCommitted, setAppSessionCommitBoundaryHook } from '../../../../desktop/src/main/appSessionState.js';
import { emptyAuthAccountVault, readAuthAccountVaultFromStore, writeAuthAccountVaultToStore, writePassportSessionToVaultCore } from '../../../../desktop/src/main/authAccountVaultCore.js';
import { AUTH_SESSION_KEY, AUTH_ACCOUNT_VAULT_KEY, AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY, ACCOUNT_DELETION_RECEIPT_KEY, PERSISTED_AUTH_CREDENTIAL_KEYS, LEGACY_REFRESH_TOKEN_KEY } from '../../../../desktop/src/main/authCredentialKeys.js';
import { writeResourceSessionToVault } from '../../../../desktop/src/main/authRefreshCommit.js';
import { configureAppDataDir } from '../../../../desktop/src/main/userDataPath.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { resolveHostRegion } from '../../profile-path.mjs';
import { configureHostOwner } from '../claude-auth.mjs';
import { admitHostProfile } from '../handover-admission.js';
import Database from 'better-sqlite3';
import { fileURLToPath } from 'node:url';
import { createCredentialStore } from '../../credentials/store.mjs';
import type { DocumentRegistration } from '../../assembly/request-document.js';
import { createAccountDeletionCommit } from './accountDeletionCommit.js';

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
const serverRoot = 'https://auth.example.invalid';

async function fixture(t: TestContext, legacy = false) {
  const tmp = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'deletion-')));
  const profile = path.join(tmp, 'CindyHost', resolveHostRegion());
  const importSource = path.join(tmp, 'empty');
  await fs.promises.mkdir(profile, { recursive: true });
  await fs.promises.mkdir(importSource);
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  if (process.platform === 'linux') process.env.CINDY_HOST_APP_DATA_DIR = tmp;
  const state = { held: false, hold: 0, live: true, suspended: false, detached: false, confirms: 0, writes: 0,
    realm: 'cn' as AuthRegion, async drain() {}, respond() {}, fault: '', restoreFailure: false };
  let cleanup = () => {};
  t.after(async () => {
    setAppSessionCommitBoundaryHook(null);
    cleanup();
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await fs.promises.rm(tmp, { recursive: true, force: true });
  });
  const file = path.join(profile, 'cindy-A.db');
  const db = new Database(file);
  db.pragma('user_version = 7');
  db.close();
  const occupancy = await admitHostProfile(profile, fileURLToPath(new URL('../../../../desktop/drizzle/', import.meta.url)), {
    target: profile, importSource, assertCurrent() { assert.ok(state.live); },
    async verifyRetirement(root) {
      return { profile: root, inventory: 'complete', telegram: 'unused', discord: 'unused', feishu: 'unused', writerPids: [] };
    },
  }, () => state.held);
  cleanup = occupancy.release;
  assert.ok(occupancy.admission);
  const real = occupancy.admission;
  let lease = legacy ? { profile: real.profile, assertCurrent: real.assertCurrent } : real;
  configureAppDataDir(tmp);
  configureHostOwner({ userDataDir: profile, ownerId: 'A' });
  const codec = temporaryCodec();
  const store = await createCredentialStore({ userDataDir: profile, codec });
  await fs.promises.writeFile(path.join(tmp, 'endpoint.json'), JSON.stringify({ authApiBaseUrl: serverRoot }));
  const membership: AuthMembership = {
    id: 'A', passportId: 'passport-A', kind: 'personal', role: 'owner', displayName: 'A', email: null, orgId: null, orgName: null,
  };
  const vault = emptyAuthAccountVault();
  const pair = { membership, accessToken: randomUUID(), refreshToken: randomUUID() };
  writePassportSessionToVaultCore(vault, {
    realm: 'cn', passportId: 'passport-A', accountRefreshToken: randomUUID(), memberships: [membership],
  });
  writeResourceSessionToVault(vault, pair, 'cn', 'passport-A', { markActive: true });
  writeAuthAccountVaultToStore(store, vault);
  store.write(AUTH_SESSION_KEY, serializeAuthSessionRecord('cn', pair.refreshToken));
  store.write(LEGACY_REFRESH_TOKEN_KEY, randomUUID());

  const docs = new WeakMap<HostIpcHandlerContext, DocumentRegistration>();
  const owner = () => {
    const { dataOwnerId: id, ownerGeneration: epoch } = getActiveDataOwnerPushStamp();
    return { id, epoch, realm: state.realm, passportId: id && 'passport-' + id };
  };
  const original = owner();
  const hold = () => { state.held = true; ++state.hold; };
  const session = createAccountDeletionCommit({
    configDir: tmp, profileDir: profile, buildRegion: 'cn', admission: () => lease,
    nativeInstance: 'host', deviceId: () => 'device', registeredDocument: ctx => docs.get(ctx) ?? null, owner,
    profileHoldGeneration: () => state.hold, assertWritable() { assert.ok(!state.held); },
    accessToken: () => state.detached ? '' : pair.accessToken, withRefreshFlight: (_, renew) => renew(), logWarn() {},
    store: {
      ...store,
      write(name, value, check) {
        ++state.writes;
        if (state.restoreFailure && name === LEGACY_REFRESH_TOKEN_KEY) throw Error('restore unavailable');
        store.write(name, value, check);
      },
      remove(name, check) {
        ++state.writes;
        if (state.fault === 'silent' && name === AUTH_SESSION_KEY) return;
        store.remove(name, check);
        if (state.fault === 'unlink' && name === AUTH_SESSION_KEY) throw Error('late unlink error');
      },
    },
    suspend() {
      assert.equal(state.suspended, false);
      state.suspended = true;
      return {
        drain: () => state.drain(),
        detach() {
          state.detached = true;
          if (state.fault === 'detach') throw Error('detach failed');
          if (state.fault === 'cycle') ++state.hold;
        },
        restore() { state.suspended = state.detached = false; },
      };
    },
    async authFetch(url) {
      const { origin, pathname } = new URL(url);
      assert.equal(origin, serverRoot);
      if (pathname.endsWith('/challenge')) return { ok: true, status: 200, json: async () => ({
        challengeId: randomUUID(), receiptToken: randomUUID(), channel: 'sms', maskedTarget: '***', expiresAt,
      }) };
      assert.ok(pathname.endsWith('/deletion/confirm'));
      state.confirms++;
      state.respond();
      return { ok: true, status: 200, json: async () => pending };
    },
  });
  cleanup = () => { session.close(); occupancy.release(); };
  const navigation = new AbortController();
  const registration = { owner: getActiveDataOwnerPushStamp(), connection: Symbol(), document: 'settings', signal: navigation.signal };
  function page() {
    const controller = new AbortController();
    const checks: (() => boolean)[] = [], finished: (() => void)[] = [];
    const ctx: HostIpcHandlerContext = {
      owner: registration.owner, signal: controller.signal, nativeHostInstance: 'host', caller: 'local',
      callerDocument: registration.document, assertCallerAuthorized() { assert.ok(state.live); },
      registerReplyCheck: check => checks.push(check), onReplyFinished: cb => finished.push(cb),
    };
    docs.set(ctx, registration);
    return { ctx, checks, finish: () => finished.forEach(cb => cb()), abort: () => controller.abort() };
  }
  const challenge = await session.requestChallenge(page().ctx) as { value: { challengeId: string } };
  const input = { challengeId: challenge.value.challengeId, code: '123456' };
  const request = page();
  const snapshot = async () => {
    const disk = await createCredentialStore({ userDataDir: profile, codec });
    return [...PERSISTED_AUTH_CREDENTIAL_KEYS, ACCOUNT_DELETION_RECEIPT_KEY].map(key => disk.read(key));
  };
  const before = await snapshot();
  state.writes = 0;
  return { session, owner, original, state, page, request, store, hold, file, profile, snapshot, before,
    confirm: (ctx = request.ctx) => session.confirm(ctx, input),
    navigate: () => navigation.abort(), replaceLease: () => { lease = { ...real }; }, release: occupancy.release,
    replaceDoc: () => docs.set(request.ctx, { ...registration, connection: Symbol() }) };
}

test('only the confirming request activates the receipt after synchronous retirement despite a post-commit hold', async t => {
  const f = await fixture(t);
  const stop = onAppSessionCommitted(f.hold);
  t.after(stop);
  const { result, receipt } = await f.confirm();
  assert.deepEqual(result, { success: true, value: pending });
  assert.deepEqual(f.owner(), { realm: 'cn', id: null, passportId: null, epoch: f.original.epoch + 1 });
  assert.ok(f.state.detached && f.state.held);
  assert.ok(receipt);
  assert.throws(() => receipt.activate(f.page().ctx));
  const check = receipt.activate(f.request.ctx);
  assert.throws(() => receipt.activate(f.request.ctx));
  check();
  assert.ok(f.request.checks.length && f.request.checks.every(fn => fn()));
  assert.equal(f.store.read(AUTH_SESSION_KEY), null);
  assert.equal(f.store.read(LEGACY_REFRESH_TOKEN_KEY), null);
  const saved = readAuthAccountVaultFromStore(f.store);
  assert.equal(saved.activeAccountKey, null);
  assert.deepEqual(saved.resources, {});
  assert.equal((await f.snapshot()).at(-1), f.before.at(-1));
  const db = new Database(f.file, { readonly: true });
  try { assert.equal(db.pragma('user_version', { simple: true }), 7); } finally { db.close(); }
  f.request.finish();
  assert.throws(check);
});

test('only one confirmation can prepare, including same-window retries', async t => {
  const f = await fixture(t);
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  f.state.drain = () => { entered.resolve(); return release.promise; };
  const first = f.confirm();
  await entered.promise;
  try {
    await assert.rejects(f.confirm());
    await assert.rejects(f.confirm(f.page().ctx));
    assert.equal(f.state.confirms, 0);
  } finally { release.resolve(); }
  assert.ok((await first).receipt);
  assert.equal(f.state.confirms, 1);
});

for (const reason of ['logout', 'account', 'epoch', 'realm', 'lease', 'release', 'hold', 'cycle', 'navigation', 'document', 'abort']) {
  test('no local settlement after ' + reason + ' during remote confirmation', async t => {
    const f = await fixture(t);
    f.state.respond = () => {
      if (reason === 'logout') commitVolatileAppSession('signed-out');
      if (reason === 'account') commitVolatileAppSession('cloud', 'B');
      if (reason === 'epoch') commitVolatileAppSession('cloud', 'A', true);
      if (reason === 'realm') f.state.realm = 'global';
      if (reason === 'lease') f.replaceLease();
      if (reason === 'release') f.release();
      if (reason === 'hold' || reason === 'cycle') f.hold();
      if (reason === 'cycle') f.state.held = false;
      if (reason === 'navigation') f.navigate();
      if (reason === 'document') f.replaceDoc();
      if (reason === 'abort') f.request.abort();
    };
    await assert.rejects(f.confirm());
    assert.equal(f.state.confirms, 1);
    assert.equal(f.state.writes, 0);
    assert.deepEqual(await f.snapshot(), f.before);
  });
}

for (const fault of ['drain', 'silent', 'unlink', 'detach', 'cycle', 'session']) {
  test('restore original credentials and retry without duplicating remote deletion after ' + fault, async t => {
    const f = await fixture(t);
    f.state.fault = fault;
    if (fault === 'drain') f.state.drain = async () => { throw Error('drain failed'); };
    if (fault === 'session') setAppSessionCommitBoundaryHook(() => { throw Error('session failed'); });
    await assert.rejects(f.confirm());
    assert.deepEqual(f.owner(), f.original);
    assert.deepEqual(await f.snapshot(), f.before);
    assert.ok(!f.state.detached && !f.state.suspended);
    f.state.fault = '';
    f.state.drain = async () => {};
    setAppSessionCommitBoundaryHook(null);
    assert.ok((await f.confirm(f.page().ctx)).receipt);
    assert.equal(f.state.confirms, 1);
  });
}

test('failed compensation fences the profile until recovery under the original lease', async t => {
  const f = await fixture(t);
  f.state.fault = 'unlink';
  f.state.restoreFailure = true;
  await assert.rejects(f.confirm());
  assert.ok(f.state.suspended);
  await assert.rejects(f.confirm(f.page().ctx));
  f.state.restoreFailure = false;
  const partial = await f.snapshot();
  const writes = f.state.writes;
  f.state.realm = 'global';
  await assert.rejects(f.session.recover());
  assert.equal(f.state.writes, writes);
  assert.deepEqual(await f.snapshot(), partial);
  assert.ok(f.state.suspended);
  f.state.realm = 'cn';
  await assert.rejects(f.session.requestChallenge(f.page().ctx));
  await assert.rejects(f.confirm(f.page().ctx));
  await f.session.recover();
  assert.deepEqual(await f.snapshot(), f.before);
  assert.ok(!f.state.suspended);
});

test('external logout cannot discard pending credential compensation', async t => {
  const f = await fixture(t);
  f.state.fault = 'unlink';
  f.state.restoreFailure = true;
  await assert.rejects(f.confirm());
  const writes = f.state.writes;
  f.state.restoreFailure = false;
  commitVolatileAppSession('signed-out');
  await assert.rejects(f.session.recover());
  assert.equal(f.state.writes, writes);
  assert.ok(f.state.suspended);
});

test('a missing session fails before suspension or dispatch', async t => {
  const f = await fixture(t);
  f.store.remove(AUTH_SESSION_KEY);
  await assert.rejects(f.confirm());
  assert.equal(f.state.confirms, 0);
  assert.equal(f.state.writes, 0);
  assert.ok(!f.state.suspended);
});

test('credentials changed during drain cannot authorize dispatch or be overwritten', async t => {
  const f = await fixture(t);
  f.state.drain = async () => f.store.write(LEGACY_REFRESH_TOKEN_KEY, 'replacement');
  await assert.rejects(f.confirm());
  assert.equal(f.state.confirms, 0);
  assert.equal(f.state.writes, 0);
  assert.equal(f.store.read(LEGACY_REFRESH_TOKEN_KEY), 'replacement');
});

test('a successor credential written during confirmation survives the original cleanup', async t => {
  const f = await fixture(t);
  f.state.respond = () => f.store.write(LEGACY_REFRESH_TOKEN_KEY, 'new-login');
  await assert.rejects(f.confirm());
  assert.equal(f.state.confirms, 1);
  assert.equal(f.state.writes, 0);
  assert.equal(f.store.read(LEGACY_REFRESH_TOKEN_KEY), 'new-login');
  assert.deepEqual(f.owner(), f.original);
});

test('legacy admission keeps strict delivery after commit', async t => {
  const f = await fixture(t, true);
  const stop = onAppSessionCommitted(f.hold);
  t.after(stop);
  await assert.rejects(f.confirm());
  assert.equal(f.owner().id, null);
});

for (const reason of ['account', 'realm', 'lease', 'release', 'navigation', 'document', 'abort', 'close']) {
  test('receipt cannot outlive ' + reason, async t => {
    const f = await fixture(t);
    const check = (await f.confirm()).receipt!.activate(f.request.ctx);
    check();
    if (reason === 'account') commitVolatileAppSession('cloud', 'B');
    if (reason === 'realm') f.state.realm = 'global';
    if (reason === 'lease') f.replaceLease();
    if (reason === 'release') f.release();
    if (reason === 'navigation') f.navigate();
    if (reason === 'document') f.replaceDoc();
    if (reason === 'abort') f.request.abort();
    if (reason === 'close') f.session.close();
    assert.throws(check);
  });
}

test('committed account deletion removes both .enc.bak and unreadable login backups from safe-storage', async t => {
  const f = await fixture(t);
  const safeStorageDir = path.join(f.profile, 'safe-storage');
  const backupPath = f.store.writeRawBackup(AUTH_SESSION_KEY, 'stale-unreadable-ciphertext');
  const vaultUnreadable = f.store.writeRawBackup(AUTH_ACCOUNT_VAULT_KEY, 'stale-unreadable-vault');
  const tombUnreadable = f.store.writeRawBackup(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY, 'stale-unreadable-tombstones');
  fs.copyFileSync(
    path.join(safeStorageDir, `${AUTH_SESSION_KEY}.enc`),
    path.join(safeStorageDir, `${AUTH_SESSION_KEY}.enc.bak`),
  );
  fs.copyFileSync(
    path.join(safeStorageDir, `${AUTH_ACCOUNT_VAULT_KEY}.enc`),
    path.join(safeStorageDir, `${AUTH_ACCOUNT_VAULT_KEY}.enc.bak`),
  );
  fs.writeFileSync(
    path.join(safeStorageDir, `${AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY}.enc.bak`),
    f.store.encrypt(JSON.stringify({ version: 1, accountKeys: [] })),
    { mode: 0o600 },
  );
  assert.equal(fs.existsSync(backupPath), true);
  assert.equal(fs.existsSync(vaultUnreadable), true);
  assert.equal(fs.existsSync(tombUnreadable), true);
  await f.confirm();
  const remainingBaks = fs.readdirSync(safeStorageDir).filter(name => name.endsWith('.bak'));
  assert.deepEqual(remainingBaks, []);
});
