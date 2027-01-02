import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { createSourceElectronTree } from '../test-support/source-electron-tree.mjs';

import { createCredentialStore, createPreparedLinuxCredentialStore, SafeStorageUnavailableError } from './store.mjs';
import { decryptOsCryptPayload, deriveLinuxOsCryptKey, encryptOsCryptPayload } from './oscrypt.mjs';

const TEST_SECRET = 'test-only-keyring-secret';
const testKey = () => deriveLinuxOsCryptKey(TEST_SECRET);

function tempProfile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-credentials-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('round-trips a v11 payload and rejects a foreign key', () => {
  const payload = encryptOsCryptPayload('token-value', testKey());
  assert.equal(decryptOsCryptPayload(payload, testKey()), 'token-value');
  assert.throws(() => decryptOsCryptPayload(payload, deriveLinuxOsCryptKey('other')));
  assert.throws(() => decryptOsCryptPayload(Buffer.from('v10abc').toString('base64'), testKey()), /prefix/);
});

test('writes the same base64 v11 layout Desktop uses, with owner-only permissions', async (t) => {
  const userDataDir = tempProfile(t);
  const store = await createPreparedLinuxCredentialStore({ userDataDir, keyPromise: Promise.resolve(testKey()) });
  store.write('session', 'secret-value');

  const file = path.join(userDataDir, 'safe-storage', 'session.enc');
  const raw = fs.readFileSync(file, 'utf8');
  assert.equal(Buffer.from(raw, 'base64').subarray(0, 3).toString('latin1'), 'v11');
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(store.read('session'), 'secret-value');
  assert.equal(store.read('missing'), null);

  store.remove('session');
  assert.equal(store.read('session'), null);
  store.remove('session');
});

test('replaces an existing record atomically instead of leaving a truncated file', async (t) => {
  const userDataDir = tempProfile(t);
  const store = await createPreparedLinuxCredentialStore({ userDataDir, keyPromise: Promise.resolve(testKey()) });
  store.write('session', 'first');
  store.write('session', 'second');
  assert.equal(store.read('session'), 'second');
  const leftovers = fs.readdirSync(path.join(userDataDir, 'safe-storage')).filter((f) => f.includes('.tmp-'));
  assert.deepEqual(leftovers, []);
});

test('missing Secret Service fails explicitly instead of degrading to plaintext', async (t) => {
  const userDataDir = tempProfile(t);
  await assert.rejects(
    createPreparedLinuxCredentialStore({
      userDataDir,
      keyPromise: Promise.reject(new Error('Secret Service is not available')),
    }),
    (error) => error instanceof SafeStorageUnavailableError && error.code === 'CREDENTIAL_STORE_UNAVAILABLE',
  );
  assert.equal(fs.existsSync(path.join(userDataDir, 'safe-storage', 'session.enc')), false);
});

test('payload produced here decodes with the measured Desktop parameters', () => {
  const key = testKey();
  assert.equal(key.length, 16);
  const payload = Buffer.from(encryptOsCryptPayload('x', key), 'base64');
  const decipher = crypto.createDecipheriv('aes-128-cbc', key, Buffer.alloc(16, ' '));
  assert.equal(
    Buffer.concat([decipher.update(payload.subarray(3)), decipher.final()]).toString('utf8'),
    'x',
  );
});

test('projects an adopted Desktop login without exposing the refresh token', async () => {
  const { projectAdoptedSession } = await import('./session.mjs');
  const { AUTH_SESSION_KEY } = await import('../../../desktop/src/main/authCredentialKeys.ts');

  const records = new Map([[AUTH_SESSION_KEY, JSON.stringify({ version: 1, realm: 'cn', refreshToken: 'r' })]]);
  const state = projectAdoptedSession({ read: (key) => records.get(key) ?? null });
  assert.deepEqual(state, { authenticated: true, realm: 'cn' });
  assert.equal(JSON.stringify(state).includes('refreshToken'), false);

  assert.deepEqual(projectAdoptedSession({ read: () => null }), { authenticated: false, realm: null });
  assert.deepEqual(
    projectAdoptedSession({ read: () => JSON.stringify({ version: 1, realm: 'global' }) }),
    { authenticated: false, realm: null },
  );
});

test('macOS and Windows retain Desktop keychain identity and pass secrets only on stdin', async (t) => {
  for (const platform of ['darwin', 'win32']) {
    const userDataDir = tempProfile(t);
    fs.writeFileSync(path.join(userDataDir, 'keychain-identity'), 'CindyDev\r\n');
    const calls = [];
    const store = await createCredentialStore({ userDataDir, platform, electronBinary: 'test-electron',
      run: (binary, args, options) => {
        calls.push({ binary, args, options });
        const { operation, value } = JSON.parse(options.input);
        return { status: 0, stdout: JSON.stringify({ value: operation === 'encrypt' ? `sealed:${value}` : value.slice(7) }) };
      },
    });
    store.write('synthetic', 'test-only-secret');
    assert.equal(store.read('synthetic'), 'test-only-secret');
    assert.equal(calls.length, 2);
    for (const { args, options } of calls) {
      assert.equal(options.env.CINDY_HOST_CREDENTIAL_APP, 'CindyDev');
      assert.equal(options.env.CINDY_HOST_DATA_DIR, userDataDir);
      assert.equal(JSON.stringify(args).includes('test-only-secret'), false);
      assert.equal(options.env.ELECTRON_RUN_AS_NODE, undefined);
      assert.equal(options.env.NODE_OPTIONS, undefined);
    }
    assert.throws(() => store.write('../outside', 'x'), /invalid credential key/);
  }
});

test('native codec rejects an incomplete identity and does not replace a record when encryption fails', async (t) => {
  const userDataDir = tempProfile(t);
  const options = { userDataDir, platform: 'win32', electronBinary: 'test-electron',
    run: () => ({ status: 1, stderr: 'test-only-secret', stdout: '' }),
  };
  fs.writeFileSync(path.join(userDataDir, 'keychain-identity'), 'Cindy');
  await assert.rejects(createCredentialStore(options), /CREDENTIAL_IDENTITY_UNAVAILABLE/);
  fs.writeFileSync(path.join(userDataDir, 'keychain-identity'), 'Cindy\n');
  const store = await createCredentialStore(options);
  const storageDir = path.join(userDataDir, 'safe-storage');
  fs.mkdirSync(storageDir);
  fs.writeFileSync(path.join(storageDir, 'synthetic.enc'), 'existing ciphertext');
  assert.throws(() => store.write('synthetic', 'replacement'), /^Error: CREDENTIAL_STORE_UNAVAILABLE$/);
  assert.equal(fs.readFileSync(path.join(storageDir, 'synthetic.enc'), 'utf8'), 'existing ciphertext');
  assert.deepEqual(fs.readdirSync(storageDir), ['synthetic.enc']);
});

test('native credentials resolve Electron only for encryption or decryption and report a missing binary', async t => {
  const tree = createSourceElectronTree(tempProfile(t));
  const { createCredentialStore } = await import(pathToFileURL(path.join(tree.host, 'src/credentials/store.mjs')));
  const userDataDir = tempProfile(t);
  const electron = fs.realpathSync(tree.electron);
  const marker = path.join(electron, 'path.txt');
  const binary = path.join(electron, 'dist', 'nested', 'electron');
  fs.writeFileSync(marker, 'nested/electron\n');
  const read = t.mock.method(fs, 'readFileSync');
  const store = await createCredentialStore({ platform: 'darwin', userDataDir, run(executable) {
    assert.equal(executable, binary);
    return { status: 0, stdout: '{"value":"synthetic-ciphertext"}' };
  } });
  assert.equal(store.read('absent'), null);
  assert.ok(!read.mock.calls.some(call => call.arguments[0] === marker));
  read.mock.restore();
  const dir = path.join(userDataDir, 'safe-storage');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'existing.enc'), 'synthetic-record');
  const unavailable = { code: 'CREDENTIAL_STORE_UNAVAILABLE', message: 'CREDENTIAL_STORE_UNAVAILABLE' };
  assert.throws(() => store.read('existing'), unavailable);
  assert.throws(() => store.write('existing', 'synthetic-replacement'), unavailable);
  assert.equal(fs.readFileSync(path.join(dir, 'existing.enc'), 'utf8'), 'synthetic-record');
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  fs.writeFileSync(binary, '');
  store.write('existing', 'synthetic-replacement');
  assert.equal(fs.readFileSync(path.join(dir, 'existing.enc'), 'utf8'), 'synthetic-ciphertext');
  assert.equal(fs.existsSync(path.join(electron, 'entry-ran')), false);
});

test('caches repeated reads and decryptions per store instance and invalidates on write, remove, and external change', async (t) => {
  const userDataDir = tempProfile(t);
  fs.writeFileSync(path.join(userDataDir, 'keychain-identity'), 'Cindy\n');
  let decryptCalls = 0;
  let encryptCalls = 0;
  let failDecrypt = false;
  const run = (_binary, _args, options) => {
    const { operation, value } = JSON.parse(options.input);
    if (operation === 'encrypt') {
      encryptCalls += 1;
      return { status: 0, stdout: JSON.stringify({ value: `sealed:${encryptCalls}:${value}` }) };
    }
    decryptCalls += 1;
    if (failDecrypt) return { status: 1, stdout: '' };
    const separator = value.indexOf(':', 7);
    return { status: 0, stdout: JSON.stringify({ value: value.slice(separator + 1) }) };
  };
  const storeA = await createCredentialStore({ userDataDir, platform: 'win32', electronBinary: 'test-electron', run });
  const storeB = await createCredentialStore({ userDataDir, platform: 'win32', electronBinary: 'test-electron', run });

  storeA.write('provider_a', 'secret-v1');
  const fileA = path.join(userDataDir, 'safe-storage', 'provider_a.enc');
  const ciphertextV1 = fs.readFileSync(fileA, 'utf8');

  assert.equal(storeA.read('provider_a'), 'secret-v1');
  assert.equal(decryptCalls, 1);
  assert.equal(storeA.read('provider_a'), 'secret-v1');
  assert.equal(storeA.decrypt(ciphertextV1), 'secret-v1');
  assert.equal(decryptCalls, 1);

  assert.equal(storeB.read('provider_a'), 'secret-v1');
  assert.equal(decryptCalls, 2);
  assert.equal(storeB.read('provider_a'), 'secret-v1');
  assert.equal(decryptCalls, 2);

  assert.throws(() => storeA.write('provider_a', 'aborted', () => { throw new Error('commit_refused'); }), /commit_refused/);
  assert.equal(storeA.read('provider_a'), 'secret-v1');
  assert.equal(decryptCalls, 2);

  storeA.write('provider_a', 'secret-v2');
  const ciphertextV2 = fs.readFileSync(fileA, 'utf8');
  assert.equal(storeA.decrypt(ciphertextV2), 'secret-v2');
  assert.equal(decryptCalls, 3);
  assert.equal(storeA.read('provider_a'), 'secret-v2');
  assert.equal(decryptCalls, 3);
  assert.equal(storeA.decrypt(ciphertextV1), 'secret-v1');
  assert.equal(decryptCalls, 4);

  fs.writeFileSync(fileA, 'sealed:99:external-secret', 'utf8');
  assert.equal(storeA.read('provider_a'), 'external-secret');
  assert.equal(decryptCalls, 5);
  assert.equal(storeA.read('provider_a'), 'external-secret');
  assert.equal(decryptCalls, 5);

  fs.unlinkSync(fileA);
  assert.equal(storeA.read('provider_a'), null);

  storeA.write('provider_a', 'secret-v3');
  const ciphertextV3 = fs.readFileSync(fileA, 'utf8');
  failDecrypt = true;
  assert.throws(() => storeA.read('provider_a'), /CREDENTIAL_STORE_UNAVAILABLE/);
  assert.equal(decryptCalls, 6);
  failDecrypt = false;
  assert.equal(storeA.read('provider_a'), 'secret-v3');
  assert.equal(decryptCalls, 7);

  assert.throws(() => storeA.remove('provider_a', () => { throw new Error('remove_refused'); }), /remove_refused/);
  assert.equal(storeA.read('provider_a'), 'secret-v3');
  assert.equal(decryptCalls, 7);

  storeA.remove('provider_a');
  assert.equal(storeA.read('provider_a'), null);
  assert.equal(storeA.decrypt(ciphertextV3), 'secret-v3');
  assert.equal(decryptCalls, 8);
});

test('evicts direct decrypt cache entries on write and remove for pre-existing records never read by the store', async (t) => {
  const userDataDir = tempProfile(t);
  fs.writeFileSync(path.join(userDataDir, 'keychain-identity'), 'Cindy\n');
  const storageDir = path.join(userDataDir, 'safe-storage');
  fs.mkdirSync(storageDir, { recursive: true });
  const writeTarget = path.join(storageDir, 'preexisting_write.enc');
  const removeTarget = path.join(storageDir, 'preexisting_remove.enc');
  const untouchedTarget = path.join(storageDir, 'preexisting_other.enc');
  fs.writeFileSync(writeTarget, 'sealed:1:old-write-secret', 'utf8');
  fs.writeFileSync(removeTarget, 'sealed:2:old-remove-secret', 'utf8');
  fs.writeFileSync(untouchedTarget, 'sealed:3:other-secret', 'utf8');

  let decryptCalls = 0;
  let encryptCalls = 10;
  const store = await createCredentialStore({
    userDataDir,
    platform: 'win32',
    electronBinary: 'test-electron',
    run: (_binary, _args, options) => {
      const { operation, value } = JSON.parse(options.input);
      if (operation === 'encrypt') {
        encryptCalls += 1;
        return { status: 0, stdout: JSON.stringify({ value: `sealed:${encryptCalls}:${value}` }) };
      }
      decryptCalls += 1;
      const separator = value.indexOf(':', 7);
      return { status: 0, stdout: JSON.stringify({ value: value.slice(separator + 1) }) };
    },
  });

  const writeCiphertext = fs.readFileSync(writeTarget, 'utf8');
  const removeCiphertext = fs.readFileSync(removeTarget, 'utf8');
  const untouchedCiphertext = fs.readFileSync(untouchedTarget, 'utf8');

  assert.equal(store.decrypt(writeCiphertext), 'old-write-secret');
  assert.equal(store.decrypt(removeCiphertext), 'old-remove-secret');
  assert.equal(store.decrypt(untouchedCiphertext), 'other-secret');
  assert.equal(decryptCalls, 3);
  assert.equal(store.decrypt(writeCiphertext), 'old-write-secret');
  assert.equal(store.decrypt(removeCiphertext), 'old-remove-secret');
  assert.equal(decryptCalls, 3);

  assert.throws(() => store.write('preexisting_write', 'aborted', () => { throw new Error('commit_refused'); }), /commit_refused/);
  assert.equal(store.decrypt(writeCiphertext), 'old-write-secret');
  assert.equal(decryptCalls, 3);

  store.write('preexisting_write', 'new-write-secret');
  assert.equal(store.decrypt(untouchedCiphertext), 'other-secret');
  assert.equal(decryptCalls, 3);
  assert.equal(store.decrypt(writeCiphertext), 'old-write-secret');
  assert.equal(decryptCalls, 4);

  assert.throws(() => store.remove('preexisting_remove', () => { throw new Error('remove_refused'); }), /remove_refused/);
  assert.equal(store.decrypt(removeCiphertext), 'old-remove-secret');
  assert.equal(decryptCalls, 4);

  store.remove('preexisting_remove');
  assert.equal(store.decrypt(untouchedCiphertext), 'other-secret');
  assert.equal(decryptCalls, 4);
  assert.equal(store.decrypt(removeCiphertext), 'old-remove-secret');
  assert.equal(decryptCalls, 5);
});

test('reads and snapshots fall back to .enc.bak only on primary ENOENT, writes clear stale .bak, and remove clears .bak before .enc', async (t) => {
  const userDataDir = tempProfile(t);
  const store = await createPreparedLinuxCredentialStore({ userDataDir, keyPromise: Promise.resolve(testKey()) });
  const storageDir = path.join(userDataDir, 'safe-storage');
  const primaryFile = path.join(storageDir, 'cindy_auth_session_v1.enc');
  const backupFile = `${primaryFile}.bak`;

  store.write('cindy_auth_session_v1', 'session-from-bak');
  fs.renameSync(primaryFile, backupFile);
  assert.equal(fs.existsSync(primaryFile), false);
  assert.equal(fs.existsSync(backupFile), true);

  assert.equal(store.read('cindy_auth_session_v1'), 'session-from-bak');
  assert.equal(await store.readSnapshot('cindy_auth_session_v1'), 'session-from-bak');
  const backupStat = fs.statSync(backupFile, { bigint: true });
  const backupRev = `bak:${[backupStat.dev, backupStat.ino, backupStat.size, backupStat.mtimeNs, backupStat.ctimeNs].join(':')}`;
  assert.equal(store.revision('cindy_auth_session_v1'), backupRev);

  const replacedBak = encryptOsCryptPayload('session-from-bak-v2', testKey());
  fs.writeFileSync(backupFile, replacedBak, { mode: 0o600 });
  const replacedRev = store.revision('cindy_auth_session_v1');
  assert.equal(typeof replacedRev, 'string');
  assert.equal(replacedRev?.startsWith('bak:'), true);
  assert.notEqual(replacedRev, backupRev);
  assert.equal(store.read('cindy_auth_session_v1'), 'session-from-bak-v2');

  fs.rmSync(backupFile);
  assert.equal(store.revision('cindy_auth_session_v1'), null);
  assert.equal(store.read('cindy_auth_session_v1'), null);
  fs.writeFileSync(backupFile, replacedBak, { mode: 0o600 });
  const restoredBakRev = store.revision('cindy_auth_session_v1');
  assert.equal(restoredBakRev?.startsWith('bak:'), true);
  assert.equal(store.read('cindy_auth_session_v1'), 'session-from-bak-v2');

  fs.writeFileSync(primaryFile, 'corrupted-not-valid-base64-ciphertext', { mode: 0o600 });
  assert.throws(() => store.read('cindy_auth_session_v1'));
  await assert.rejects(() => store.readSnapshot('cindy_auth_session_v1'));

  fs.rmSync(primaryFile);
  fs.mkdirSync(primaryFile);
  assert.throws(() => store.read('cindy_auth_session_v1'), { code: 'EISDIR' });
  await assert.rejects(() => store.readSnapshot('cindy_auth_session_v1'), { code: 'EISDIR' });
  fs.rmdirSync(primaryFile);

  store.write('cindy_auth_session_v1', 'session-fresh');
  assert.equal(fs.existsSync(primaryFile), true);
  assert.equal(fs.existsSync(backupFile), false);
  assert.equal(store.read('cindy_auth_session_v1'), 'session-fresh');
  const primaryStat = fs.statSync(primaryFile, { bigint: true });
  const primaryRev = [primaryStat.dev, primaryStat.ino, primaryStat.size, primaryStat.mtimeNs, primaryStat.ctimeNs].join(':');
  assert.equal(store.revision('cindy_auth_session_v1'), primaryRev);
  assert.notEqual(primaryRev, restoredBakRev);

  const watched = [];
  const unwatched = [];
  const watchMock = t.mock.method(fs, 'watchFile', (target) => { watched.push(String(target)); });
  const unwatchMock = t.mock.method(fs, 'unwatchFile', (target) => { unwatched.push(String(target)); });
  const stopObserve = store.observeSnapshot('cindy_auth_session_v1', () => {});
  assert.deepEqual(watched, [primaryFile, backupFile]);
  stopObserve();
  assert.deepEqual(unwatched, [primaryFile, backupFile]);
  watchMock.mock.restore();
  unwatchMock.mock.restore();

  fs.renameSync(primaryFile, backupFile);
  let writeChecks = 0;
  assert.throws(() => store.write('cindy_auth_session_v1', 'session-hold-before-bak-clean', () => {
    writeChecks += 1;
    if (writeChecks === 3) throw new Error('hold_before_bak_delete');
  }), /hold_before_bak_delete/);
  assert.equal(fs.existsSync(primaryFile), true);
  assert.equal(fs.existsSync(backupFile), true);
  assert.equal(store.read('cindy_auth_session_v1'), 'session-hold-before-bak-clean');

  fs.copyFileSync(primaryFile, backupFile);
  let commitChecks = 0;
  assert.throws(() => store.remove('cindy_auth_session_v1', () => {
    commitChecks += 1;
    if (commitChecks === 3) throw new Error('hold_between_bak_and_primary');
  }), /hold_between_bak_and_primary/);
  assert.equal(fs.existsSync(backupFile), false);
  assert.equal(fs.existsSync(primaryFile), true);

  fs.copyFileSync(primaryFile, backupFile);
  store.remove('cindy_auth_session_v1');
  assert.equal(fs.existsSync(primaryFile), false);
  assert.equal(fs.existsSync(backupFile), false);
  assert.equal(store.read('cindy_auth_session_v1'), null);
  assert.equal(await store.readSnapshot('cindy_auth_session_v1'), null);
  assert.equal(store.revision('cindy_auth_session_v1'), null);
});

test('write preserves sole .enc.bak on EPERM, rechecks assertCommit on rename retry, and cleans failed temp writes', async (t) => {
  const userDataDir = tempProfile(t);
  const store = await createPreparedLinuxCredentialStore({ userDataDir, keyPromise: Promise.resolve(testKey()) });
  const storageDir = path.join(userDataDir, 'safe-storage');
  const primaryFile = path.join(storageDir, 'cindy_auth_session_v1.enc');
  const backupFile = `${primaryFile}.bak`;

  store.write('cindy_auth_session_v1', 'sole-backup-secret');
  fs.renameSync(primaryFile, backupFile);
  const realRenameSync = fs.renameSync;
  const epermMock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (String(to) === primaryFile) {
      throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    }
    return realRenameSync(from, to);
  });
  assert.throws(() => store.write('cindy_auth_session_v1', 'replacement-secret'), { code: 'EPERM' });
  epermMock.mock.restore();
  assert.equal(fs.existsSync(backupFile), true);
  assert.equal(store.read('cindy_auth_session_v1'), 'sole-backup-secret');
  assert.deepEqual(fs.readdirSync(storageDir).filter((name) => name.includes('.tmp-')), []);

  store.write('cindy_auth_session_v1', 'before-retry-hold');
  let retryFailedOnce = false;
  let heldDuringRetry = false;
  const ebusyMock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (!retryFailedOnce && String(to) === primaryFile) {
      retryFailedOnce = true;
      heldDuringRetry = true;
      throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
    }
    return realRenameSync(from, to);
  });
  assert.throws(() => store.write('cindy_auth_session_v1', 'after-retry-hold', () => {
    if (heldDuringRetry) throw new Error('held_before_retry');
  }), /held_before_retry/);
  ebusyMock.mock.restore();
  assert.equal(store.read('cindy_auth_session_v1'), 'before-retry-hold');
  assert.deepEqual(fs.readdirSync(storageDir).filter((name) => name.includes('.tmp-')), []);

  const realWriteFileSync = fs.writeFileSync;
  const enospcMock = t.mock.method(fs, 'writeFileSync', (target, data, options) => {
    if (String(target).includes('.tmp-')) {
      realWriteFileSync(target, 'partial-ciphertext', options);
      throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
    }
    return realWriteFileSync(target, data, options);
  });
  assert.throws(() => store.write('cindy_auth_session_v1', 'never-written'), { code: 'ENOSPC' });
  enospcMock.mock.restore();
  assert.deepEqual(fs.readdirSync(storageDir).filter((name) => name.includes('.tmp-')), []);
  assert.equal(store.read('cindy_auth_session_v1'), 'before-retry-hold');
});

test('readDetailed reads .enc.bak when primary is absent and restoreRawCiphertext uses EPERM swap recovery', async (t) => {
  const userDataDir = tempProfile(t);
  const store = await createPreparedLinuxCredentialStore({ userDataDir, keyPromise: Promise.resolve(testKey()) });
  const storageDir = path.join(userDataDir, 'safe-storage');
  const primaryFile = path.join(storageDir, 'cindy_auth_session_v1.enc');
  const backupFile = `${primaryFile}.bak`;

  assert.deepEqual(store.readDetailed('cindy_auth_session_v1'), { status: 'absent' });

  store.write('cindy_auth_session_v1', 'from-backup-detailed');
  const bakCiphertext = fs.readFileSync(primaryFile, 'utf8');
  fs.renameSync(primaryFile, backupFile);

  const okRead = store.readDetailed('cindy_auth_session_v1');
  assert.equal(okRead.status, 'ok');
  assert.equal(okRead.value, 'from-backup-detailed');
  assert.equal(okRead.rawCiphertext, bakCiphertext);
  assert.equal(store.revision('cindy_auth_session_v1')?.startsWith('bak:'), true);

  fs.writeFileSync(backupFile, 'corrupt-bak-ciphertext', { mode: 0o600 });
  const corruptRead = store.readDetailed('cindy_auth_session_v1');
  assert.equal(corruptRead.status, 'decrypt-failed');
  assert.equal(corruptRead.ciphertext, 'corrupt-bak-ciphertext');

  store.remove('cindy_auth_session_v1');
  assert.equal(fs.existsSync(primaryFile), false);
  assert.equal(fs.existsSync(backupFile), false);
  assert.deepEqual(store.readDetailed('cindy_auth_session_v1'), { status: 'absent' });

  store.write('cindy_auth_session_v1', 'current-value');
  const realRenameSync = fs.renameSync;
  let injectedEperm = false;
  let sawBackupSwap = false;
  const swapMock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (!injectedEperm && String(from).includes('.tmp-') && String(to) === primaryFile) {
      injectedEperm = true;
      throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    }
    if (String(from) === primaryFile && String(to) === backupFile) {
      sawBackupSwap = true;
    }
    return realRenameSync(from, to);
  });
  store.restoreRawCiphertext('cindy_auth_session_v1', bakCiphertext);
  swapMock.mock.restore();
  assert.equal(sawBackupSwap, true);
  assert.equal(fs.existsSync(backupFile), false);
  assert.equal(store.read('cindy_auth_session_v1'), 'from-backup-detailed');
});
