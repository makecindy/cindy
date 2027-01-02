import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { AUTH_SESSION_KEY } from '../../../desktop/src/main/authCredentialKeys.js';
import { adoptDesktopCredentialKey, macCodec } from './desktop-key.js';
import { readAdoptedSessionState } from './session.mjs';
import { createCredentialStore } from './store.mjs';

const desktopKey = () => Buffer.from('ad47d040c184e403f3afc7b04054ec52', 'hex');
const sealedByDesktop = 'djEw5UOX/M23xFDYn8EFy7ARG6CfehRel7Y41OzuuK8VqU0=';
const unavailable = { code: 'CREDENTIAL_STORE_UNAVAILABLE' };

function profile(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-desktop-key-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'safe-storage'));
  return dir;
}

test('reads and writes the format the Mac desktop already uses', async () => {
  const codec = macCodec(desktopKey());
  assert.equal(codec.decrypt(sealedByDesktop), '合成登录 token');
  assert.equal(codec.encrypt('合成登录 token'), sealedByDesktop);
  assert.equal(await codec.decryptSnapshot(await codec.encryptSnapshot('数据'.repeat(300_000))), '数据'.repeat(300_000));
  assert.equal(codec.encrypt(''), '');
  assert.equal(codec.decrypt(''), '');
});

test('reports unreadable records instead of returning damaged text', () => {
  const codec = macCodec(desktopKey());
  for (const value of ['cGxhaW4=', Buffer.from('v11' + '0'.repeat(16)).toString('base64'), 'djEw', sealedByDesktop.slice(0, 20)])
    assert.throws(() => codec.decrypt(value), unavailable);
  for (let i = 0; i < 600; i++) {
    const other = Buffer.from(desktopKey());
    other.writeUInt16BE(i, 0);
    assert.throws(() => macCodec(other).decrypt(sealedByDesktop), unavailable);
  }
});

test('the managed Host uses the received key for its own profile and keeps a sign-in it cannot read', async t => {
  const userDataDir = profile(t);
  const received = desktopKey();
  adoptDesktopCredentialKey(userDataDir, received);
  assert.ok(received.every(byte => byte === 0));
  assert.throws(() => adoptDesktopCredentialKey(userDataDir, desktopKey()), /already received/);

  const file = path.join(userDataDir, 'safe-storage', 'synthetic.enc');
  fs.writeFileSync(file, sealedByDesktop);
  const options = { userDataDir, platform: 'darwin', electronBinary: '/must-not-run' };
  const store = await createCredentialStore(options);
  assert.equal(store.read('synthetic'), '合成登录 token');
  assert.equal(await store.readSnapshot('synthetic'), '合成登录 token');
  store.write('synthetic', '新登录');
  assert.equal(macCodec(desktopKey()).decrypt(fs.readFileSync(file, 'utf8')), '新登录');

  const foreign = macCodec(Buffer.alloc(16, 7)).encrypt(JSON.stringify({ version: 1 }));
  const session = path.join(userDataDir, 'safe-storage', AUTH_SESSION_KEY + '.enc');
  fs.writeFileSync(session, foreign);
  await assert.rejects(readAdoptedSessionState(options), { code: 'CREDENTIAL_STORE_UNDECRYPTABLE' });
  assert.equal(fs.readFileSync(session, 'utf8'), foreign);
  await assert.rejects(createCredentialStore({ ...options, userDataDir: profile(t) }), unavailable);
});
