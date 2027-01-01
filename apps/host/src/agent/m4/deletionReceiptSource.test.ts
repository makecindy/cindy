import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AdmissionError } from '@cindy/maker-core/handover-gate';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { ACCOUNT_DELETION_RECEIPT_KEY as key } from '../../../../desktop/src/main/authCredentialKeys.js';
import { AUTH_ACCOUNT_VAULT_LOCK_FILE } from '../../../../desktop/src/main/authRefreshCommit.js';
import { hostAccountVaultLock } from '../../auth/refresh.mjs';
import { createCredentialStore } from '../../credentials/store.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { createDeletionReceiptSource } from './deletionReceiptSource.js';

const receipt = { version: 2, realm: 'cn', authIdentity: 'passport', receiptToken: 'synthetic' };
const status = { status: 'pending', requestedAt: '2026-01-01T00:00:00.000Z', deleteAfter: '2026-02-01T00:00:00.000Z' };
const empty = { success: true, value: null };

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

async function fixture(t: TestContext, raw: string | null = JSON.stringify(receipt), legacy = false) {
  const data = fs.mkdtempSync(join(tmpdir(), 'receipt-source-'));
  const profile = join(data, 'CindyHost', process.env.CINDY_HOST_REGION || 'global');
  const importSource = join(data, 'source');
  const original = process.env.CINDY_HOST_APP_DATA_DIR;
  if (process.platform === 'linux') process.env.CINDY_HOST_APP_DATA_DIR = data;
  const server = createServer();
  let release: (() => void) | undefined;
  t.after(async () => {
    if (server.listening) {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
    release?.();
    if (original === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = original;
    fs.rmSync(data, { recursive: true, force: true });
  });
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(importSource);
  const file = join(profile, 'safe-storage', key + '.enc');
  const lock = hostAccountVaultLock(profile);
  const codec = temporaryCodec();
  const open = () => createCredentialStore({ userDataDir: profile, codec });
  const writer = await open();
  if (raw !== null) await lock(() => writer.write(key, raw));
  const store = await open();
  const owner = { id: 'member' as string | null, passportId: 'passport' as string | null, epoch: 1, realm: 'cn' as const };
  const request = new AbortController();
  const page = new AbortController();
  const state = {
    held: false, hold: 0, cutover: true, authorized: true, generation: 7, connection: {},
    beforeRemove() {}, afterRemove() {}, onRequest() {}, onOptions() {},
  };
  let split = false;
  const occupancy = await admitHostProfile(profile, '', {
    target: profile, importSource,
    assertCurrent() { if (!state.cutover) throw new AdmissionError('HANDOVER_UNVERIFIED'); },
    verifyRetirement: async root => ({
      profile: root, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused',
    }),
  }, () => split && state.held);
  release = occupancy.release;
  const inner = occupancy.admission!;
  split = 'assertDeliveryCurrent' in inner;
  const current = split ? inner : {
    profile: inner.profile, assertDeliveryCurrent: inner.assertCurrent,
    assertCurrent() {
      inner.assertCurrent();
      if (state.held) throw new AdmissionError('WRITER_STILL_RUNNING');
    },
  };
  const lease = legacy ? { profile: current.profile, assertCurrent: current.assertCurrent } : current;
  const calls: unknown[] = [];
  const realms: string[] = [];
  server.on('request', async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    calls.push([req.method, req.url, JSON.parse(body)]);
    state.onRequest();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ...status, receiptToken: 'never-return' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const lockFile = join(fs.realpathSync.native(profile), AUTH_ACCOUNT_VAULT_LOCK_FILE);
  const source = createDeletionReceiptSource({
    profileDir: profile, legacyRealm: 'global',
    store: {
      ...store,
      remove(record, check) {
        assert.ok(fs.existsSync(lockFile));
        state.beforeRemove();
        store.remove(record, check);
        state.afterRemove();
      },
    },
    currentLease: () => lease,
    owner: () => owner,
    assertWritable() { if (!state.authorized) throw new Error('Authorization revoked'); },
    profileHoldGeneration: () => state.hold,
    document: () => ({
      connection: state.connection, signal: page.signal, generation: 7, currentGeneration: () => state.generation,
    }),
    async clientOptions(region) {
      realms.push(region);
      state.onOptions();
      return { baseUrl: 'http://127.0.0.1:' + address.port, region, clientType: 'desktop', deviceId: 'test', fetch };
    },
  });
  let reply = () => false;
  function caller(): HostIpcHandlerContext {
    return {
      caller: 'local', callerDocument: 'original', nativeHostInstance: 'instance', signal: request.signal,
      owner: { dataOwnerId: owner.id, ownerGeneration: owner.epoch },
      assertCallerAuthorized() { if (!state.authorized) throw new Error('Authorization revoked'); },
      registerReplyCheck(check) { reply = check; },
    };
  }
  return {
    file, lock, writer, profile, state, owner, calls, realms, lockFile, caller, source,
    read: () => source['auth:account-deletion:get-status'](caller()), clear: () => source['auth:account-deletion:clear-receipt'](caller()),
    bytes: () => fs.readFileSync(file), reply: () => reply(),
    signOut() { owner.id = owner.passportId = null; owner.epoch++; },
    invalidate: {
      hold() { state.held = true; state.hold++; },
      release: occupancy.release,
      cutover() { state.cutover = false; },
      owner() { owner.epoch++; },
      identity() { owner.passportId = 'replacement'; },
      connection() { state.connection = {}; },
      navigation() { state.generation++; },
      document() { page.abort(); },
      authorization() { state.authorized = false; },
      abort() { request.abort(); },
    },
  };
}

test('cold absent receipt leaves the vault absent', async t => {
  const f = await fixture(t, null);
  assert.deepEqual(await f.read(), empty);
  await f.clear();
  assert.equal(fs.existsSync(join(f.profile, 'safe-storage')), false);
  assert.deepEqual(f.realms, []);
});

for (const [name, raw, realm] of [
  ['legacy', 'synthetic', 'global'],
  ['v1', JSON.stringify({ version: 1, realm: 'cn', receiptToken: 'synthetic' }), 'cn'],
  ['v2', JSON.stringify(receipt), 'cn'],
] as const) {
  test('restart without a challenge resolves and clears ' + name, async t => {
    const f = await fixture(t, raw);
    const before = f.bytes();
    assert.ok(!before.includes('synthetic'));
    if (name !== 'v2') {
      assert.deepEqual(await f.read(), empty);
      await f.clear();
      assert.deepEqual(f.bytes(), before);
      f.signOut();
    }
    assert.deepEqual(await f.read(), { success: true, value: status });
    assert.deepEqual(f.realms, [realm]);
    assert.deepEqual(f.calls, [['POST', '/api/auth/account/deletion/status', { receiptToken: 'synthetic' }]]);
    assert.deepEqual(f.bytes(), before);
    await f.clear();
    assert.equal(fs.existsSync(f.file), false);
    assert.deepEqual(await f.read(), empty);
    assert.equal(f.calls.length, 1);
  });
}

test('signed out restart reads the original realm from the backup and clears it', async t => {
  const f = await fixture(t, JSON.stringify({ ...receipt, realm: 'global' }));
  fs.renameSync(f.file, f.file + '.bak');
  f.signOut();
  assert.deepEqual(await f.read(), { success: true, value: status });
  assert.deepEqual(f.realms, ['global']);
  assert.equal(fs.existsSync(f.file), false);
  await f.clear();
  assert.equal(fs.existsSync(f.file + '.bak'), false);
});

test('wrong realm, passport and malformed data cannot query or clear', async t => {
  const f = await fixture(t);
  for (const raw of [JSON.stringify({ ...receipt, realm: 'global' }), JSON.stringify({ ...receipt, authIdentity: 'B' }), '{']) {
    await f.lock(() => f.writer.write(key, raw));
    const before = f.bytes();
    assert.deepEqual(await f.read(), empty);
    await f.clear();
    assert.deepEqual(f.bytes(), before);
  }
  assert.deepEqual(f.realms, []);
  assert.deepEqual(f.calls, []);
});

test('a successor saved while waiting for the same vault lock remains byte identical', async t => {
  const f = await fixture(t);
  const open = fsp.open;
  let busy!: () => void;
  t.mock.method(fsp, 'open', async (...args: Parameters<typeof open>) => {
    try { return await open(...args); }
    catch (error) {
      if (args[0] === f.lockFile && ['EEXIST', 'EBUSY', 'EPERM'].includes((error as NodeJS.ErrnoException).code!)) busy();
      throw error;
    }
  });
  for (const next of [receipt, { ...receipt, receiptToken: 'next' }, { ...receipt, authIdentity: 'other' }]) {
    let pending!: Promise<void>;
    let saved!: Buffer;
    await f.lock(async () => {
      const attempt = new Promise<void>(resolve => { busy = resolve; });
      pending = f.clear();
      await Promise.race([attempt, pending.then(() => assert.fail('did not wait for vault'))]);
      f.writer.write(key, JSON.stringify(next));
      saved = f.bytes();
    });
    await pending;
    assert.deepEqual(f.bytes(), saved);
  }
});

test('an unreadable primary cannot resurrect or remove a prior backup', async t => {
  const f = await fixture(t);
  const backup = f.bytes();
  fs.renameSync(f.file, f.file + '.bak');
  fs.writeFileSync(f.file, 'invalid');
  assert.deepEqual(await f.read(), empty);
  await f.clear();
  assert.deepEqual(f.calls, []);
  assert.deepEqual(fs.readFileSync(f.file + '.bak'), backup);
  assert.equal(f.bytes().toString(), 'invalid');
});

test('the final store guard preserves a replacement even after the locked read', async t => {
  const f = await fixture(t);
  let successor!: Buffer;
  f.state.beforeRemove = () => {
    f.writer.write(key, JSON.stringify({ ...receipt, receiptToken: 'replacement' }));
    successor = f.bytes();
  };
  await assert.rejects(f.clear());
  assert.deepEqual(f.bytes(), successor);
});

test('a busy vault stops retrying when hold advances', async t => {
  const f = await fixture(t);
  const before = f.bytes();
  const open = fsp.open;
  let attempts = 0;
  await f.lock(async () => {
    t.mock.method(fsp, 'open', async (...args: Parameters<typeof open>) => {
      if (args[0] === f.lockFile) {
        attempts++;
        f.invalidate.hold();
      }
      return open(...args);
    });
    await assert.rejects(f.clear(), { code: 'WRITER_STILL_RUNNING' });
  });
  assert.equal(attempts, 1);
  assert.deepEqual(f.bytes(), before);
});

for (const reason of ['navigation', 'abort', 'identity', 'authorization', 'release'] as const) {
  test('no dispatch after endpoint resolution with ' + reason, async t => {
    const f = await fixture(t);
    f.state.onOptions = f.invalidate[reason];
    await assert.rejects(f.read());
    assert.deepEqual(f.calls, []);
  });
}

test('the final store guard checks hold generation before unlink', async t => {
  const f = await fixture(t);
  const before = f.bytes();
  f.state.beforeRemove = () => { f.state.hold++; };
  await assert.rejects(f.clear());
  assert.deepEqual(f.bytes(), before);
});

test('pre-dispatch hold, receipt replacement and owner changes send no request', async t => {
  const f = await fixture(t);
  f.state.onOptions = () => { f.state.held = true; };
  assert.equal((await f.read()).success, false);
  f.state.held = false;
  f.state.onOptions = () => f.writer.write(key, JSON.stringify(receipt));
  assert.equal((await f.read()).success, false);
  f.state.onOptions = f.invalidate.owner;
  await assert.rejects(f.read());
  assert.deepEqual(f.calls, []);
});

test('missing local authority and stale document prevent reads and clears', async t => {
  const f = await fixture(t);
  const before = f.bytes();
  for (const context of [{ ...f.caller(), callerDocument: undefined }, { ...f.caller(), assertCallerAuthorized: undefined }]) {
    await assert.rejects(f.source['auth:account-deletion:get-status'](context));
    await assert.rejects(f.source['auth:account-deletion:clear-receipt'](context));
  }
  f.invalidate.navigation();
  await assert.rejects(f.read());
  await assert.rejects(f.clear());
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.bytes(), before);
});

for (const operation of ['read', 'clear'] as const) {
  for (const reason of ['hold', 'release', 'cutover', 'owner', 'identity', 'connection', 'navigation',
    'document', 'authorization', 'abort'] as const) {
    test(operation + ' completion with ' + reason, async t => {
      const f = await fixture(t);
      if (operation === 'read') f.state.onRequest = f.invalidate[reason];
      else f.state.afterRemove = f.invalidate[reason];
      if (reason === 'hold') {
        assert.deepEqual(await f[operation](), operation === 'read' ? { success: true, value: status } : undefined);
        assert.ok(f.reply());
        await assert.rejects(f[operation]());
      } else {
        await assert.rejects(f[operation]());
        assert.equal(f.reply(), false);
      }
      assert.equal(fs.existsSync(f.file), operation === 'read');
    });
  }

  test(operation + ' uses the strict fallback on legacy leases', async t => {
    const f = await fixture(t, JSON.stringify(receipt), true);
    if (operation === 'read') f.state.onRequest = f.invalidate.hold;
    else f.state.afterRemove = f.invalidate.hold;
    await assert.rejects(f[operation]());
    assert.equal(f.reply(), false);
  });

  test(operation + ' reply rejects a replaced admission ledger', async t => {
    const f = await fixture(t);
    await f[operation]();
    assert.ok(f.reply());
    const file = join(f.profile, 'writer-admission.sqlite');
    try { fs.renameSync(file, file + '.old'); }
    catch (error) {
      if (process.platform !== 'win32' || !['EPERM', 'EBUSY', 'EACCES'].includes((error as NodeJS.ErrnoException).code!)) throw error;
      f.invalidate.release();
      assert.equal(f.reply(), false);
      return;
    }
    fs.writeFileSync(file, 'replacement');
    assert.equal(f.reply(), false);
  });
}
