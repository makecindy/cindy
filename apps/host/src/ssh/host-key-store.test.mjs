import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createProfileHostKeyStore } from '../../../desktop/src/main/remote-ssh/profileHostKeyStore.ts';
import { createHostSshTrustStore } from './host-key-store.ts';

function hostStore(profileDir) {
  const state = {
    owner: { dataOwnerId: 'fixture', ownerGeneration: 1 },
    db: { userId: 'fixture' },
    hold: null,
    holdGeneration: 0,
  };
  const store = createHostSshTrustStore({
    profileDir,
    owner: () => state.owner,
    db: () => state.db,
    isOwnerBoundaryPending: () => false,
    profileHold: () => state.hold,
    holdGeneration: () => state.holdGeneration,
  });
  return { store, state };
}

function startWriter(t, mode, profile, pauseStage = '') {
  const child = fork(fileURLToPath(import.meta.url), ['write-fixture', mode, profile, pauseStage], {
    execArgv: ['--import', 'tsx', '--import', new URL('../loaders/register-raw.mjs', import.meta.url).href],
  });
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.connected) child.disconnect();
    await exited;
  });
  function send(operation, ...args) {
    const response = new Promise((resolve, reject) => {
      const onMessage = (reply) => {
        if (reply.paused) return;
        child.off('message', onMessage);
        child.off('exit', onExit);
        resolve(reply);
      };
      const onExit = (code) => {
        child.off('message', onMessage);
        reject(new Error(`SSH trust fixture exited with ${code}`));
      };
      child.on('message', onMessage);
      child.once('exit', onExit);
      child.send({ operation, args });
    });
    return response;
  }
  return Object.assign(send, { child, exited });
}

async function tempProfile(t) {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-ssh-trust-'));
  t.after(() => fs.rm(profile, { recursive: true, force: true }));
  return profile;
}

if (process.argv[2] === 'write-fixture') {
  const [, , , mode, profile, pauseStage] = process.argv;
  const store = mode === 'desktop' ? createProfileHostKeyStore(profile) : hostStore(profile).store;
  const lock = path.join(profile, 'remote-ssh-known-hosts.lock');
  let resumed = false;
  const pause = async (file) => {
    if (resumed) return;
    await new Promise(resolve => {
      const onContinue = (message) => {
        if (message.operation !== 'continue') return;
        process.off('message', onContinue);
        resolve();
      };
      process.on('message', onContinue);
      process.send({ paused: file });
    });
    resumed = true;
  };
  if (pauseStage === 'publication') {
    const open = fs.open.bind(fs);
    fs.open = async (file, ...args) => {
      const handle = await open(file, ...args);
      if (file === lock || String(file).startsWith(`${lock}.candidate-`)) {
        const writeFile = handle.writeFile.bind(handle);
        handle.writeFile = async (...writeArgs) => { await pause(file); return writeFile(...writeArgs); };
      }
      return handle;
    };
  } else if (pauseStage === 'admitted') {
    const readFile = fs.readFile.bind(fs);
    fs.readFile = async (file, ...args) => {
      if (file === store.filePath) await pause(lock);
      return readFile(file, ...args);
    };
  }
  process.on('message', async ({ operation, args }) => {
    if (operation === 'continue') return;
    try {
      let value;
      if (operation === 'get') value = await store.get(...args);
      if (operation === 'set') await store.set(...args);
      if (operation === 'pin') value = await store.pin(...args);
      process.send({ ok: true, value });
    } catch (error) {
      process.send({ ok: false, code: error.code, message: error.message });
    }
  });
} else {
  const waitForPause = async (writer) => {
    const [message] = await once(writer.child, 'message');
    assert.equal(typeof message.paused, 'string');
    return message.paused;
  };
  const makeStale = (file) => {
    const stale = new Date(Date.now() - 60_000);
    return fs.utimes(file, stale, stale);
  };

  // Integration: pause before serializing the first lock record, age its inode
  // and admit a second writer. Resuming the first cannot bypass that lock.
  test('a paused publisher cannot enter while a successor owns the trust lock', { timeout: 30_000 }, async (t) => {
    const profile = await tempProfile(t);
    const first = startWriter(t, 'desktop', profile, 'publication');
    const second = startWriter(t, 'host', profile, 'admitted');
    const firstPaused = waitForPause(first);
    const abandonedAttempt = first('set', 'first.fixture:22', 'SHA256:first');
    await makeStale(await firstPaused);
    const secondPaused = waitForPause(second);
    const winner = second('set', 'second.fixture:22', 'SHA256:second');
    await secondPaused;
    first.child.send({ operation: 'continue' });
    const firstResult = await abandonedAttempt;
    second.child.send({ operation: 'continue' });
    assert.equal((await winner).ok, true);
    assert.deepEqual(firstResult, { ok: false, message: 'SSH host key store lock unavailable' });
    assert.equal((await first('set', 'first.fixture:22', 'SHA256:first')).ok, true);
    const { filePath } = createProfileHostKeyStore(profile);
    assert.deepEqual(JSON.parse(await fs.readFile(filePath, 'utf8')), {
      'second.fixture:22': 'SHA256:second', 'first.fixture:22': 'SHA256:first',
    });
  });

  test('recovers a stale trust lock after its admitted writer is killed', { timeout: 30_000 }, async (t) => {
    const profile = await tempProfile(t);
    const first = startWriter(t, 'desktop', profile, 'admitted');
    const entered = waitForPause(first);
    const abandonedAttempt = first('set', 'abandoned.fixture:22', 'SHA256:abandoned').catch(() => null);
    const lock = await entered;
    first.child.kill('SIGKILL');
    await first.exited;
    await abandonedAttempt;
    await makeStale(lock);
    const { store } = hostStore(profile);
    await store.set('winner.fixture:22', 'SHA256:winner');
    assert.deepEqual(JSON.parse(await fs.readFile(store.filePath, 'utf8')), { 'winner.fixture:22': 'SHA256:winner' });
    await assert.rejects(fs.access(lock), { code: 'ENOENT' });
  });

  // Integration: run both launchers' real trust writers as independent processes.
  // Minimal failure: warm two readers, then land two unrelated writes.
  test('Desktop and Host merge warm snapshots, reject stale pins and read legacy JSON', { timeout: 15_000 }, async (t) => {
    const profile = await tempProfile(t);
    const { filePath } = createProfileHostKeyStore(profile);
    await fs.mkdir(path.dirname(filePath));
    const existing = { 'legacy.fixture:22': 'SHA256:legacy', 'cindy-device-fixture': 'SHA256:original' };
    await fs.writeFile(filePath, JSON.stringify(existing));

    const desktop = startWriter(t, 'desktop', profile);
    const host = startWriter(t, 'host', profile);
    const [desktopRead, hostRead] = await Promise.all([
      desktop('get', 'legacy.fixture:22'),
      host('get', 'cindy-device-fixture'),
    ]);
    assert.deepEqual(desktopRead, { ok: true, value: existing['legacy.fixture:22'] });
    assert.deepEqual(hostRead, { ok: true, value: existing['cindy-device-fixture'] });
    assert.equal((await desktop('set', 'desktop.fixture:22', 'SHA256:desktop')).ok, true);
    assert.equal((await host('set', 'host.fixture:22', 'SHA256:host')).ok, true);
    const committed = {
      ...existing, 'desktop.fixture:22': 'SHA256:desktop', 'host.fixture:22': 'SHA256:host',
    };
    assert.deepEqual(JSON.parse(await fs.readFile(filePath, 'utf8')), committed);
    assert.deepEqual(await host('set', 'desktop.fixture:22', 'SHA256:other'), {
      ok: false, code: 'SSH_HOST_KEY_CONFLICT',
      message: 'Host key details changed. Reconnect and review the current fingerprints.',
    });

    const alias = 'cindy-device-fixture';
    assert.deepEqual(await desktop('pin', alias, 'SHA256:rotated', existing[alias]), { ok: true, value: true });
    assert.equal((await host('pin', alias, 'SHA256:stale', existing[alias])).code, 'SSH_HOST_KEY_CONFLICT');
    const contendingKey = 'contended.fixture:22';
    const fingerprints = ['SHA256:desktop-race', 'SHA256:host-race'];
    const results = await Promise.all([
      desktop('set', contendingKey, fingerprints[0]),
      host('set', contendingKey, fingerprints[1]),
    ]);
    assert.deepEqual(results.map(result => result.ok ? 'committed' : result.code).sort(), [
      'SSH_HOST_KEY_CONFLICT', 'committed',
    ]);
    assert.deepEqual(JSON.parse(await fs.readFile(filePath, 'utf8')), {
      ...committed, [alias]: 'SHA256:rotated', [contendingKey]: fingerprints[results.findIndex(result => result.ok)],
    });
  });

  for (const [boundary, code, change] of [
    ['hold', 'PRECONDITION_FAILED', state => { state.hold = 'Test profile hold'; state.holdGeneration += 1; }],
    ['hold and release', 'PRECONDITION_FAILED', state => { state.holdGeneration += 2; }],
    ['owner', 'OWNER_CHANGED', state => { state.owner = { dataOwnerId: 'other', ownerGeneration: 2 }; }],
    ['database', 'OWNER_CHANGED', state => { state.db = { ...state.db }; }],
  ]) {
    // Runner, real lock + disk: change runtime identity after the lock-held read.
    // The first write must leave neither a trust directory nor the file behind.
    test(`blocks the first trust write when ${boundary} changes inside the lock`, async (t) => {
      const profile = await tempProfile(t);
      const { state, store } = hostStore(profile);
      const readFile = fs.readFile.bind(fs);
      let switched = false;
      t.mock.method(fs, 'readFile', async (file, ...args) => {
        if (file !== store.filePath) return readFile(file, ...args);
        await fs.access(path.join(profile, 'remote-ssh-known-hosts.lock'));
        switched = true;
        change(state);
        return readFile(file, ...args);
      });
      await assert.rejects(store.set('test.fixture:22', 'SHA256:fixture'), { code });
      assert.equal(switched, true);
      assert.deepEqual(await fs.readdir(profile), []);
    });
  }

  test('an already held profile refuses before acquiring the file lock', async (t) => {
    const profile = await tempProfile(t);
    const { state, store } = hostStore(profile);
    state.hold = 'Test profile hold';
    const open = t.mock.method(fs, 'open');
    await assert.rejects(store.set('test.fixture:22', 'SHA256:fixture'), { code: 'PRECONDITION_FAILED' });
    assert.equal(open.mock.callCount(), 0);
    assert.deepEqual(await fs.readdir(profile), []);
  });

  test('a hold at staging fsync leaves a first-write profile empty', async (t) => {
    const profile = await tempProfile(t);
    const { state, store } = hostStore(profile);
    const sync = fsSync.fsyncSync.bind(fsSync);
    t.mock.method(fsSync, 'fsyncSync', (descriptor) => {
      sync(descriptor);
      state.hold = 'Test profile hold';
    });
    await assert.rejects(store.set('test.fixture:22', 'SHA256:fixture'), { code: 'PRECONDITION_FAILED' });
    assert.deepEqual(await fs.readdir(profile), []);
  });
}
