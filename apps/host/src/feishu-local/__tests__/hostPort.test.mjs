import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.ts';
import { createFeishuLocalHostPort } from '../hostPort.ts';

function archive(text) {
  return JSON.stringify({ v: 1, files: [{ rel: 'auth.json', data: Buffer.from(text, 'utf8').toString('base64') }] });
}

function fakeSpawn() {
  return (_binary, argv, _options) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => true;
    setImmediate(() => {
      const payload = argv.includes('--version')
        ? '1.0.57'
        : JSON.stringify({ identities: { user: {
          available: true,
          tokenStatus: 'valid',
          scope: 'sheets:spreadsheet drive:drive',
          userName: 'Recovered User',
        } } });
      child.stdout.emit('data', Buffer.from(payload));
      child.emit('close', 0);
    });
    return child;
  };
}

test('launches resolved Windows shim entrypoints with the Node Host runtime', async (t) => {
  const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-feishu-local-host-shim-'));
  t.after(() => fs.rm(profileDir, { recursive: true, force: true }));
  const homeDir = path.join(profileDir, 'home');
  const npmDir = path.join(homeDir, 'AppData', 'Roaming', 'npm');
  const jsEntry = path.join(npmDir, 'node_modules', 'lark-cli', 'bin', 'lark-cli.js');
  await fs.mkdir(path.dirname(jsEntry), { recursive: true });
  await fs.writeFile(jsEntry, 'fixture');
  await fs.writeFile(path.join(npmDir, 'lark-cli.cmd'),
    '"%dp0%\\node_modules\\lark-cli\\bin\\lark-cli.js" %*\n', { mode: 0o755 });
  const previousHome = process.env.HOME;
  process.env.HOME = homeDir;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  });
  const calls = [];
  const spawnFn = (_binary, argv, options) => {
    calls.push({ binary: _binary, argv, options });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => true;
    setImmediate(() => {
      child.stdout.emit('data', Buffer.from('1.0.57'));
      child.emit('close', 0);
    });
    return child;
  };
  const port = createFeishuLocalHostPort({
    profileDir,
    ownerId: 'owner-a',
    platform: 'win32',
    current: () => true,
    ownerScope: () => 'owner-a:1',
    t: key => key,
    spawnFn,
    createStore: () => Promise.resolve({ read: () => null, write: () => {}, remove: () => {} }),
  });
  const result = await port.runCli({ argv: ['--version'], withCredential: false });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].binary, process.execPath);
  assert.deepEqual(calls[0].argv, [jsEntry, '--version']);
  assert.equal(calls[0].options.shell, false);
});

test('retries a transient credential store failure and reuses a successful store', async (t) => {
  const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-feishu-local-host-port-'));
  t.after(() => fs.rm(profileDir, { recursive: true, force: true }));
  const binaryDir = path.join(profileDir, 'managed-tools', 'lark-cli', 'current');
  await fs.mkdir(binaryDir, { recursive: true });
  await fs.writeFile(path.join(binaryDir, process.platform === 'win32' ? 'lark-cli.exe' : 'lark-cli'), '', { mode: 0o755 });

  const profile = archive('fixture-archive');
  const calls = [];
  const store = { read: () => profile, write: () => {}, remove: () => {} };
  const port = createFeishuLocalHostPort({
    profileDir,
    ownerId: 'owner-a',
    current: () => true,
    ownerScope: () => 'owner-a:1',
    t: key => key,
    spawnFn: fakeSpawn(),
    createStore: (options) => {
      calls.push(options);
      return calls.length === 1
        ? Promise.reject(new Error('keyring temporarily unavailable'))
        : Promise.resolve(store);
    },
  });

  const failed = await port.readAuth();
  assert.equal(failed.reason_code, 'SETUP_REQUIRED');
  const recovered = await port.readAuth();
  assert.equal(recovered.state, 'ready');
  assert.equal(recovered.identity_alias, 'Recovered User');
  assert.deepEqual(recovered.scopes, ['sheets:spreadsheet', 'drive:drive']);
  assert.equal((await port.readAuth()).state, 'ready');
  assert.equal(calls.length, 2);
  for (const options of calls) {
    assert.equal(options.userDataDir, ownerScopedPath(profileDir, 'owner-a', 'feishu-local-cli'));
    assert.equal(options.identityUserDir, profileDir);
  }
});

test('passes the configured Linux keyring identity to the Feishu store', async (t) => {
  const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-feishu-local-host-keyring-'));
  t.after(() => fs.rm(profileDir, { recursive: true, force: true }));
  const binaryDir = path.join(profileDir, 'managed-tools', 'lark-cli', 'current');
  await fs.mkdir(binaryDir, { recursive: true });
  await fs.writeFile(path.join(binaryDir, process.platform === 'win32' ? 'lark-cli.exe' : 'lark-cli'), '', { mode: 0o755 });
  const previous = process.env.CINDY_HOST_KEYRING_APPLICATION;
  process.env.CINDY_HOST_KEYRING_APPLICATION = '  CindyDev  ';
  t.after(() => {
    if (previous === undefined) delete process.env.CINDY_HOST_KEYRING_APPLICATION;
    else process.env.CINDY_HOST_KEYRING_APPLICATION = previous;
  });
  const calls = [];
  const store = { read: () => null, write: () => {}, remove: () => {} };
  const port = createFeishuLocalHostPort({
    profileDir,
    ownerId: 'owner-a',
    platform: 'linux',
    current: () => true,
    ownerScope: () => 'owner-a:1',
    t: key => key,
    spawnFn: fakeSpawn(),
    createStore: (options) => {
      calls.push(options);
      return Promise.resolve(store);
    },
  });
  await port.readAuth();
  const explicitPort = createFeishuLocalHostPort({
    profileDir,
    ownerId: 'owner-a',
    platform: 'linux',
    keyringApplication: '  ExplicitHost  ',
    current: () => true,
    ownerScope: () => 'owner-a:1',
    t: key => key,
    spawnFn: fakeSpawn(),
    createStore: (options) => {
      calls.push(options);
      return Promise.resolve(store);
    },
  });
  await explicitPort.readAuth();
  assert.equal(calls.length, 2);
  assert.equal(calls[0].keyringApplication, 'CindyDev');
  assert.equal(calls[1].keyringApplication, 'ExplicitHost');
});
