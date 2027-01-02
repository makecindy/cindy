import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import { publishHostEndpoint, requestHostRemote, readHostProcessStatus } from '../control.mjs';
import { createCredentialStore } from '../credentials/store.mjs';
import { openBootVault, readLinuxSystemCredential, verifyProfileKey } from './vault.ts';
import { parseServiceAction, prepareProfile, serviceIdentity, serviceStatus } from './cli.ts';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-boot-'));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  const account = { uid: process.getuid?.() || 501, username: 'fixture', homedir: dir };
  const id = serviceIdentity('linux', account, 'global', path.join(dir, 'bin'));
  return { dir, account, id };
}

test('only the packaged edition and an ordinary user can select a boot profile', t => {
  const { account, id } = fixture(t);
  const other = serviceIdentity('linux', account, 'cn', id.bin);
  assert.notEqual(id.profile, other.profile);
  for (const overrides of [{ uid: 0 }, { username: '-root' }, { username: 'a/b' }, { homedir: 'relative' }])
    assert.throws(() => serviceIdentity('linux', { ...account, ...overrides }, 'global', id.bin));
  assert.throws(() => serviceIdentity('darwin', account, '', id.bin));
  assert.throws(() => serviceIdentity('win32', account, 'cn', id.bin));
});

test('rejects handover, guest login and unrecognized service options', () => {
  for (const args of [[], ['serve', '--handover-to-host'], ['serve', '--managed-handover=a'],
    ['login', '--cloud-guest'], ['login', '--region=cn'], ['remote', 'ssh-key', 'add', 'x'],
    ['status', '--other'], ['enable'], ['providers', 'add']]) assert.throws(() => parseServiceAction(args));
  for (const args of [['login', '--no-open', '--method=apple'], ['login', '--org=test'], ['remote', 'enable'],
    ['remote', 'disable'], ['providers', 'list'], ['status'], ['serve'], ['open']])
    assert.equal(parseServiceAction(args), args[0]);
});

test('status never creates a directory, enrollment refuses open or linked profiles', {
  skip: process.platform === 'win32',
}, t => {
  const { id, dir } = fixture(t);
  id.uid = process.getuid();
  assert.equal(prepareProfile(id, false), false);
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.equal(prepareProfile(id, true), true);
  assert.equal(fs.statSync(id.profile).mode & 0o777, 0o700);
  assert.throws(() => prepareProfile({ ...id, uid: id.uid + 1 }, false));
  fs.chmodSync(id.profile, 0o755);
  assert.throws(() => prepareProfile(id, true));
  fs.rmdirSync(id.profile);
  fs.symlinkSync(dir, id.profile);
  assert.throws(() => prepareProfile(id, true));
  assert.throws(() => prepareProfile(id, false));
});

test('service credentials use a fresh nonce and bind authenticated data to user, OS, edition and key', t => {
  const { id } = fixture(t);
  const key = randomBytes(32);
  const raw = Buffer.from(key);
  const codec = openBootVault(id, () => raw);
  assert.ok(raw.every(byte => byte === 0));
  const text = 'fixture-' + randomUUID();
  const sealed = codec.encrypt(text);
  assert.notEqual(sealed, codec.encrypt(text));
  assert.equal(openBootVault(id, () => Buffer.from(key)).decrypt(sealed), text);
  for (const override of [{ uid: id.uid + 1 }, { platform: 'darwin' }, { username: 'other' }, { region: 'cn' }])
    assert.throws(() => openBootVault({ ...id, ...override }, () => Buffer.from(key)).decrypt(sealed));
  const changed = Buffer.from(sealed, 'base64');
  changed[changed.length - 1] ^= 1;
  assert.throws(() => codec.decrypt(changed.toString('base64')));
  assert.throws(() => codec.decrypt(''));
  assert.throws(() => openBootVault(id, () => randomBytes(16)));
  assert.throws(() => openBootVault(id, () => { throw new Error('locked'); }), /locked/);
});

test('Linux systemd credentials accept read-only root or service-user ownership and reject writable or foreign paths', t => {
  const { id } = fixture(t);
  const key = randomBytes(32);
  const unitDir = '/run/credentials/cindy-host-global-' + id.uid + '.service';
  const expectedFile = path.join(unitDir, 'cindy-host-' + id.region + '-' + id.uid + '-' + id.username + '.key');
  const makeFs = (overrides = {}) => {
    const dirs = {
      '/run': { isDirectory: () => true, uid: 0, mode: 0o755 },
      '/run/credentials': { isDirectory: () => true, uid: 0, mode: 0o755 },
      [unitDir]: { isDirectory: () => true, uid: 0, mode: 0o500 },
      ...(overrides.dirs ?? {}),
    };
    const fileStat = { isFile: () => true, uid: 0, mode: 0o400, nlink: 1, size: 32, ...(overrides.file ?? {}) };
    let closed = false;
    return {
      isClosed: () => closed,
      ops: {
        lstat: target => dirs[target] ?? { isDirectory: () => false, uid: 0, mode: 0 },
        open: target => {
          assert.equal(target, expectedFile);
          return 7;
        },
        fstat: () => fileStat,
        read: () => Buffer.from(key),
        close: () => { closed = true; },
      },
    };
  };

  const rootOwned = makeFs();
  assert.deepEqual(readLinuxSystemCredential(id, unitDir, rootOwned.ops), key);
  assert.equal(rootOwned.isClosed(), true);

  const ramfsServiceOwned = makeFs({
    dirs: { [unitDir]: { isDirectory: () => true, uid: id.uid, mode: 0o500 } },
    file: { uid: id.uid, mode: 0o400 },
  });
  assert.deepEqual(readLinuxSystemCredential(id, unitDir, ramfsServiceOwned.ops), key);
  assert.equal(ramfsServiceOwned.isClosed(), true);

  for (const bad of [
    { file: { uid: id.uid + 99 } },
    { file: { uid: id.uid, mode: 0o600 } },
    { file: { uid: 0, mode: 0o444 } },
    { file: { nlink: 2 } },
    { file: { size: 16 } },
    { dirs: { [unitDir]: { isDirectory: () => true, uid: id.uid, mode: 0o700 } } },
    { dirs: { [unitDir]: { isDirectory: () => true, uid: id.uid + 99, mode: 0o500 } } },
    { dirs: { '/run/credentials': { isDirectory: () => true, uid: id.uid, mode: 0o755 } } },
    { dirs: { '/run/credentials': { isDirectory: () => true, uid: 0, mode: 0o777 } } },
  ]) {
    const mock = makeFs(bad);
    assert.throws(() => readLinuxSystemCredential(id, unitDir, mock.ops), /Unsafe system credential/);
  }
  assert.throws(() => readLinuxSystemCredential(id, '/tmp/fake.service', makeFs().ops), /cindy-boot/);
});

test('reboot opens encrypted records and refuses a missing or replaced profile key', async t => {
  const { id } = fixture(t);
  fs.mkdirSync(id.profile, { recursive: true, mode: 0o700 });
  const key = randomBytes(32);
  const open = () => openBootVault(id, () => Buffer.from(key));
  const fresh = open();
  assert.throws(() => verifyProfileKey(id.profile, fresh, false));
  verifyProfileKey(id.profile, fresh, true);
  const value = randomUUID();
  const userDataDir = id.profile;
  (await createCredentialStore({ userDataDir, codec: fresh })).write('test', value);
  const file = path.join(userDataDir, 'safe-storage', 'test.enc');
  assert.equal(fs.readFileSync(file, 'utf8').includes(value), false);
  verifyProfileKey(id.profile, open(), false);
  assert.equal((await createCredentialStore({ userDataDir, codec: open() })).read('test'), value);
  assert.throws(() => verifyProfileKey(id.profile, openBootVault(id, () => randomBytes(32)), true));
  await assert.rejects(createCredentialStore({ userDataDir }), /unattended/);
  fs.unlinkSync(path.join(userDataDir, '.service-key-check'));
  assert.throws(() => verifyProfileKey(id.profile, fresh, true));
});

test('registration, runtime and remote readiness are independent and status excludes controller details', async t => {
  const { id } = fixture(t);
  const ports = { bootRegistration: () => 'registered', readHostProcessStatus, requestHostRemote };
  assert.deepEqual(await serviceStatus(id, ports), {
    registration: 'registered', running: false, runtime: 'unavailable', ready: false,
  });
  fs.mkdirSync(id.profile, { recursive: true });
  const token = randomUUID();
  const instanceId = randomUUID();
  fs.writeFileSync(path.join(id.profile, 'host-api-token'), token, { mode: 0o600 });
  let runtime = 'blocked';
  let link = { enabled: true, status: 'online', controllers: ['private'] };
  const server = http.createServer((req, res) => {
    if (req.headers.authorization !== 'Bearer ' + token) return res.writeHead(403).end();
    if (req.url === '/health') return res.end(JSON.stringify({ instanceId, runtime: { state: runtime } }));
    if (req.url === '/control/remote' && link) return res.end(JSON.stringify(link));
    res.writeHead(503).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  publishHostEndpoint(id.profile, 'http://127.0.0.1:' + server.address().port, instanceId);
  const status = () => serviceStatus(id, ports);
  assert.equal((await status()).ready, false);
  runtime = 'ready';
  assert.deepEqual(await status(), { registration: 'registered', running: true, runtime: 'ready',
    remoteEnabled: true, link: 'online', issue: null, ready: true });
  assert.equal((await serviceStatus(id, { ...ports, bootRegistration: () => 'not-confirmed' })).ready, false);
  for (const state of [{ enabled: false, status: 'online' }, { enabled: true, status: 'connecting' },
    { enabled: true, status: 'online', issue: 'device-removed' }, null]) {
    link = state;
    assert.equal((await status()).ready, false);
  }
});
