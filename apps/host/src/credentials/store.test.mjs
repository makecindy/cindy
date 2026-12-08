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
    (error) => error instanceof SafeStorageUnavailableError && error.code === 'CREDENTIAL_STORE_UNAVAILABLE'
      && /Unlock the system keyring/.test(error.message),
  );
  assert.equal(fs.existsSync(path.join(userDataDir, 'safe-storage', 'session.enc')), false);
});

function keyFile(dir, content, mode = 0o600) {
  const file = path.join(dir, 'credential.key');
  fs.writeFileSync(file, content);
  fs.chmodSync(file, mode);
  return file;
}

const posixModes = { skip: process.platform === 'win32' && 'credential key files rely on POSIX file permission bits' };

test('a credential key file holding the keyring secret reads and writes the same v11 records', posixModes, async (t) => {
  const userDataDir = tempProfile(t);
  const credentialKeyFile = keyFile(userDataDir, `  ${TEST_SECRET}\n`);
  const viaKeyring = await createPreparedLinuxCredentialStore({ userDataDir, keyPromise: Promise.resolve(testKey()) });
  const viaFile = await createPreparedLinuxCredentialStore({ userDataDir, credentialKeyFile });

  viaKeyring.write('session', 'from-keyring');
  assert.equal(viaFile.read('session'), 'from-keyring');
  viaFile.write('session', 'from-file');
  assert.equal(viaKeyring.read('session'), 'from-file');
});

test('an unusable credential key file fails with its cause, never falling back', posixModes, async (t) => {
  const userDataDir = tempProfile(t);
  const cases = [
    ['group or world readable', () => keyFile(userDataDir, TEST_SECRET, 0o644), /group or others/],
    ['missing', () => path.join(userDataDir, 'missing.key'), /ENOENT/],
    ['blank', () => keyFile(userDataDir, ' \n'), /is empty/],
    ['a directory', () => userDataDir, /not a regular file/],
  ];
  for (const [label, file, cause] of cases) {
    await assert.rejects(
      createPreparedLinuxCredentialStore({ userDataDir, credentialKeyFile: file() }),
      (error) => error instanceof SafeStorageUnavailableError && error.code === 'CREDENTIAL_STORE_UNAVAILABLE'
        && cause.test(error.message) && !/Unlock the system keyring/.test(error.message),
      label,
    );
  }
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
