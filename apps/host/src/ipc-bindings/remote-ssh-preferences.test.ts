import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { once } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { HOST_IPC_ENTRIES, hostIpcPath } from '@cindy/maker-shared/host-ipc-registry';
import {
  CLOSED_REMOTE_SSH_PREFERENCES_IPC, SET_SSH_AUTO_CONNECT, UPDATE_SSH_PREFERENCES,
} from '../../../../packages/maker-shared/src/hostIpcEntries/remoteSsh.js';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { createHostIpcProxy } from '../../../desktop/src/main/host-ipc-proxy.js';
import { updateSshHostPrefsSync, readSshHostPrefsSnapshot } from '../../../desktop/src/main/remote-ssh/sshHostPrefsCore.js';
import { createClosedSshPreferencesRoute } from '../assembly/remote-ssh-preferences.js';
import { createHostServer } from '../server.mjs';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
import { sshDirectoryPaths } from '../ssh/directory-write-lease.js';
import { createHostSshPool } from '../ssh/pool.js';

const INSTANCE = 'fixture-host';
const TOKEN = 'synthetic-prefs-token';
const OWNER = { dataOwnerId: 'fixture-a', ownerGeneration: 0, canEnterApp: true };
const quiet = { warn() {}, info() {}, debug() {}, error() {} };
const legacyProxy = { enabled: true, mode: 'tunnel' as const, localHost: '127.0.0.1', localPort: 7890, remotePort: 17893 };

function latch() {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  return {
    entered: entered.promise,
    release: release.resolve,
    wait: async () => { entered.resolve(); await release.promise; },
  };
}

async function listen(server: ReturnType<typeof createServer>) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return address.port;
}

async function fixture(t: TestContext) {
  const root = fs.realpathSync.native(await fsp.mkdtemp(path.join(os.tmpdir(), 'cindy-ssh-pref-actions-')));
  const homeDir = path.join(root, 'home');
  const profileDir = path.join(root, 'profile');
  const paths = sshDirectoryPaths(profileDir, homeDir);
  await fsp.mkdir(path.dirname(paths.userConfig), { recursive: true });
  await fsp.mkdir(profileDir);
  let dials = 0;
  let prompts = 0;
  const endpoint = createServer(socket => { dials++; socket.destroy(); });
  const sshPort = await listen(endpoint);
  const config = (port: number) => [
    'Host one two', '  HostName 127.0.0.1', '  User fixture', `  Port ${port}`, '',
  ].join('\n');
  await fsp.writeFile(paths.userConfig, config(sshPort));
  await fsp.writeFile(paths.preferences, JSON.stringify({ one: { fixtureFuture: { keep: true } } }));
  updateSshHostPrefsSync(profileDir, { type: 'patch', hostId: 'one', patch: {
    displayName: 'Old label', autoConnect: false, agentProxy: legacyProxy,
  } }, quiet);
  updateSshHostPrefsSync(profileDir, { type: 'patch', hostId: 'two', patch: { autoConnect: true } }, quiet);

  let owner = OWNER;
  let database = { userId: OWNER.dataOwnerId };
  let holdGeneration = 0;
  let held = false;
  let authorization: object | null = {};
  let launchGeneration = 0;
  let onRequestAbort: (() => void) | undefined;
  let beforeReply: (() => Promise<void>) | undefined;
  let beforeNotification: (() => Promise<void>) | undefined;
  let loseReceipt = false;
  let untrusted = false;
  let commits = 0;
  let requests = 0;
  let readsInProxy = 0;
  let writesInProxy = 0;
  const proxyContext = new AsyncLocalStorage<boolean>();
  let lastStatus: number | undefined;
  const notifications: string[] = [];
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (file: fs.PathLike, flags: string | number, mode?: fs.Mode) => {
    if (proxyContext.getStore() && file === paths.preferences) readsInProxy++;
    return open(file, flags, mode);
  });
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    const result = rename(from, to);
    if (to === paths.preferences) {
      commits++;
      if (proxyContext.getStore()) writesInProxy++;
    }
    return result;
  });
  const identityPorts = {
    profileDir, owner: () => owner, db: () => database,
    isOwnerBoundaryPending: () => false,
    profileHold: () => held ? 'fixture holds profile' : null,
    holdGeneration: () => holdGeneration,
  };
  const pool = createHostSshPool({
    ...identityPorts, logger: quiet, configFiles: { user: paths.userConfig, managed: paths.managedConfig },
    async requestWindow() { prompts++; throw Error('a preference action must not request SSH authentication'); },
  });
  const assertWritable = () => {
    if (held) throw createIpcError('PRECONDITION_FAILED', 'Profile is held');
  };
  const { route, read } = createClosedSshPreferencesRoute(testAssemblyContext(), {
    ...identityPorts, pool, homeDir, authorization: () => authorization,
    captureLaunchFence() {
      const generation = launchGeneration;
      return { profileDirs: [], assertCurrent() {
        if (generation !== launchGeneration) throw createIpcError('PRECONDITION_FAILED', 'SSH writer lease changed');
      } };
    },
    async prepareNotification(id) {
      await beforeNotification?.();
      return () => { notifications.push(id); };
    },
  }, INSTANCE, assertWritable);
  const handlers = new Set<Promise<unknown>>();
  const server = createHostServer({
    token: TOKEN, instanceId: INSTANCE, probe: () => ({ runtime: { state: 'ready' } }), isOwnerReady: () => true,
    ipcRoute: { ...route, async handle(request: Parameters<typeof route.handle>[0]) {
      const pending = route.handle(request);
      handlers.add(pending);
      const onAbort = () => onRequestAbort?.();
      request.signal?.addEventListener('abort', onAbort, { once: true });
      const result = await pending.finally(() => {
        handlers.delete(pending);
        request.signal?.removeEventListener('abort', onAbort);
      });
      await beforeReply?.();
      return result;
    } },
  });
  const port = await listen(server);
  const active = new Set<Promise<unknown>>();
  const releaseLatches: (() => void)[] = [];
  t.after(async () => {
    releaseLatches.forEach(release => release());
    await Promise.allSettled(active);
    await Promise.allSettled(handlers);
    await pool.close();
    await Promise.all([
      new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }),
      new Promise<void>(resolve => endpoint.close(() => resolve())),
    ]);
    await fsp.rm(root, { recursive: true, force: true });
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  const proxy = createHostIpcProxy({
    baseUrl, instanceId: INSTANCE, token: TOKEN,
    readOwner: () => owner, applyAuthState() {},
    async fetch(input, init) {
      const isWrite = CLOSED_REMOTE_SSH_PREFERENCES_IPC.some(entry => new URL(input instanceof Request ? input.url : input).pathname === hostIpcPath(entry.channel));
      if (isWrite) requests++;
      const pending = fetch(input, untrusted ? { ...init, headers: { ...init?.headers, origin: baseUrl } } : init);
      const response = await pending;
      if (isWrite) lastStatus = response.status;
      if (isWrite && loseReceipt) {
        await response.arrayBuffer();
        throw new TypeError('fixture lost write receipt');
      }
      return response;
    },
  });
  function mutate(channel: string, input: object, document?: Parameters<typeof proxy.invoke>[2]) {
    const entry = CLOSED_REMOTE_SSH_PREFERENCES_IPC.find(item => item.channel === channel)!;
    const operation = proxyContext.run(true, () => proxy.invoke(entry, [{ id: 'one', ...input }], document));
    active.add(operation);
    void operation.then(() => active.delete(operation), () => active.delete(operation));
    return operation;
  }
  const makeLatch = () => {
    const gate = latch();
    releaseLatches.push(gate.release);
    return gate;
  };
  return {
    paths, read, notifications, mutate, makeLatch,
    onRequestAbort(hook: () => void) { onRequestAbort = hook; },
    drain: () => Promise.allSettled(handlers),
    setReplyHook(hook: () => Promise<void>) { beforeReply = hook; },
    setNotificationHook(hook: () => Promise<void>) { beforeNotification = hook; },
    changeHold(next: boolean) { held = next; holdGeneration++; },
    switchOwner(id: string) {
      owner = { ...owner, dataOwnerId: id, ownerGeneration: owner.ownerGeneration + 1 };
      database = { userId: id };
    },
    replaceDb() { database = { ...database }; },
    revokeAuthorization() { authorization = null; },
    revokeLease() { launchGeneration++; },
    editAlias() { fs.writeFileSync(paths.userConfig, config(sshPort === 65535 ? sshPort - 1 : sshPort + 1)); },
    dropReceipt() { loseReceipt = true; },
    browserCaller() { untrusted = true; },
    raw() { return fs.readFileSync(paths.preferences, 'utf8'); },
    desktopRead() { return readSshHostPrefsSnapshot(profileDir, quiet).prefs; },
    lastStatus: () => lastStatus,
    counts() { return { commits, requests, dials, prompts, readsInProxy, writesInProxy }; },
  };
}

test('SSH preferences: the sealed channels are absent from the production offer', () => {
  for (const entry of CLOSED_REMOTE_SSH_PREFERENCES_IPC) {
    assert.equal(HOST_IPC_ENTRIES.some(production => production.channel === entry.channel), false, entry.channel);
  }
});

test('SSH preferences: older writer, cold Host read, single-field edits and older reader share the format', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const bytes = f.raw();
  assert.deepEqual(await f.read('one'), { displayName: 'Old label', autoConnect: false, agentProxy: legacyProxy });
  assert.equal(f.raw(), bytes);
  assert.deepEqual(await f.mutate(UPDATE_SSH_PREFERENCES, { displayName: 'New label' }), {
    displayName: 'New label', autoConnect: false, agentProxy: legacyProxy,
  });
  assert.deepEqual(f.desktopRead().one, { displayName: 'New label', autoConnect: false, agentProxy: legacyProxy });
  assert.deepEqual(await f.mutate(SET_SSH_AUTO_CONNECT, { autoConnect: true }), { ok: true, autoConnect: true });
  const env = { enabled: true, mode: 'env', proxyUrl: 'http://127.0.0.1:8888' };
  assert.deepEqual(await f.mutate(UPDATE_SSH_PREFERENCES, { agentProxy: env }), {
    displayName: 'New label', autoConnect: true, agentProxy: env,
  });
  assert.deepEqual(await f.mutate(UPDATE_SSH_PREFERENCES, { agentProxy: null }), {
    displayName: 'New label', autoConnect: true,
  });
  assert.deepEqual(f.desktopRead().two, { autoConnect: true });
  assert.deepEqual(JSON.parse(f.raw()).one.fixtureFuture, { keep: true });
  assert.deepEqual(f.notifications, ['one', 'one', 'one', 'one']);
  assert.deepEqual(f.counts(), { commits: 4, requests: 4, dials: 0, prompts: 0, readsInProxy: 0, writesInProxy: 0 });
});

test('SSH preferences: invalid inputs, hold, and an untrusted caller write nothing', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const bytes = f.raw();
  for (const input of [
    {}, { displayName: 'X', hostname: '127.0.0.1' }, { agentProxy: { enabled: true, mode: 'env', proxyUrl: 'http://user@127.0.0.1:7890' } },
    { agentProxy: { ...legacyProxy, remotePort: 22 } }, { agentProxy: { ...legacyProxy, localPort: 65536 } },
  ]) {
    await assert.rejects(f.mutate(UPDATE_SSH_PREFERENCES, input), { code: 'INVALID_PARAMS' });
  }
  await assert.rejects(f.mutate(SET_SSH_AUTO_CONNECT, { id: 'missing', autoConnect: true }), { code: 'SSH_HOST_NOT_FOUND' });
  f.changeHold(true);
  await assert.rejects(f.mutate(SET_SSH_AUTO_CONNECT, { autoConnect: true }), { code: 'PRECONDITION_FAILED' });
  f.changeHold(false);
  f.browserCaller();
  await assert.rejects(f.mutate(SET_SSH_AUTO_CONNECT, { autoConnect: true }), { code: 'PERMISSION_DENIED' });
  assert.equal(f.raw(), bytes);
  assert.deepEqual(f.notifications, []);
  assert.equal(f.counts().commits, 0);
  assert.equal(f.counts().dials, 0);
});

const boundaries = {
  hold(f: Awaited<ReturnType<typeof fixture>>) { f.changeHold(true); f.changeHold(false); },
  owner(f: Awaited<ReturnType<typeof fixture>>) { f.switchOwner('fixture-b'); f.switchOwner('fixture-a'); },
  lease(f: Awaited<ReturnType<typeof fixture>>) { f.revokeLease(); },
  alias(f: Awaited<ReturnType<typeof fixture>>) { f.editAlias(); },
};

for (const [boundary, change] of Object.entries(boundaries)) {
  for (const stage of ['lock publication', 'staged file'] as const) {
    test(`SSH preferences: ${boundary} change during ${stage} refuses the write`, { timeout: 15_000 }, async t => {
      const f = await fixture(t);
      const bytes = f.raw();
      const gate = f.makeLatch();
      let triggered = false;
      let operation;
      if (stage === 'lock publication') {
        const link = fsp.link;
        t.mock.method(fsp, 'link', async (source: fs.PathLike, target: fs.PathLike) => {
          if (!triggered && target === `${f.paths.preferences}.lock`) {
            triggered = true;
            await gate.wait();
          }
          return link(source, target);
        });
        operation = f.mutate(SET_SSH_AUTO_CONNECT, { autoConnect: true });
        const settled = operation.then(() => assert.fail('save settled before lock publication'), error => { throw error; });
        await Promise.race([gate.entered, settled]);
        change(f);
        gate.release();
      } else {
        const chmod = fs.chmodSync;
        t.mock.method(fs, 'chmodSync', (file: fs.PathLike, mode: fs.Mode) => {
          if (!triggered && String(file).startsWith(path.join(path.dirname(f.paths.preferences), '.cindy-')) && String(file).endsWith('.tmp')) {
            triggered = true;
            change(f);
          }
          chmod(file, mode);
        });
        operation = f.mutate(SET_SSH_AUTO_CONNECT, { autoConnect: true });
      }
      await assert.rejects(operation, { code: boundary === 'owner' ? 'OWNER_CHANGED' : 'PRECONDITION_FAILED' });
      assert.equal(triggered, true);
      assert.equal(f.raw(), bytes);
      assert.deepEqual(f.notifications, []);
      assert.equal(f.counts().commits, 0);
      assert.equal(f.counts().dials, 0);
    });
  }
}

for (const boundary of ['hold', 'hold cycle', 'owner', 'db', 'authorization'] as const) {
  test(`SSH preferences: ${boundary} after commit settles at the HTTP write boundary`, { timeout: 15_000 }, async t => {
    const f = await fixture(t);
    const gate = f.makeLatch();
    f.setReplyHook(gate.wait);
    const pending = f.mutate(SET_SSH_AUTO_CONNECT, { autoConnect: true });
    const result = Promise.allSettled([pending]);
    await gate.entered;
    assert.equal(f.desktopRead().one?.autoConnect, true);
    if (boundary === 'hold') f.changeHold(true);
    if (boundary === 'hold cycle') boundaries.hold(f);
    if (boundary === 'owner') boundaries.owner(f);
    if (boundary === 'db') f.replaceDb();
    if (boundary === 'authorization') f.revokeAuthorization();
    gate.release();
    const [settled] = await result;
    if (boundary.startsWith('hold')) {
      assert.deepEqual(settled, { status: 'fulfilled', value: { ok: true, autoConnect: true } });
    } else {
      assert.ok(settled?.status === 'rejected');
      assert.equal(settled.reason.code, 'OWNER_CHANGED');
      assert.equal(f.lastStatus(), 409);
    }
    assert.equal(f.counts().commits, 1);
    assert.deepEqual(f.notifications, ['one']);
    assert.equal(f.counts().dials, 0);
  });
}

test('SSH preferences: a queued notification does not cross an owner transition', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const gate = f.makeLatch();
  f.setNotificationHook(gate.wait);
  const pending = f.mutate(UPDATE_SSH_PREFERENCES, { displayName: 'Committed' });
  const rejected = assert.rejects(pending, { code: 'OWNER_CHANGED' });
  await gate.entered;
  assert.equal(f.desktopRead().one?.displayName, 'Committed');
  boundaries.owner(f);
  gate.release();
  await rejected;
  assert.deepEqual(f.notifications, []);
  assert.equal(f.counts().commits, 1);
  assert.equal(f.counts().dials, 0);
});

test('SSH preferences: notification failure leaves a successful save and receipt', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  f.setNotificationHook(async () => { throw Error('fixture notice unavailable'); });
  assert.deepEqual(await f.mutate(SET_SSH_AUTO_CONNECT, { autoConnect: true }), { ok: true, autoConnect: true });
  assert.equal((await f.read('one')).autoConnect, true);
  assert.equal(f.counts().commits, 1);
  assert.deepEqual(f.notifications, []);
});

test('SSH preferences: a lost receipt is unknown and readback is read-only', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  f.dropReceipt();
  await assert.rejects(f.mutate(UPDATE_SSH_PREFERENCES, { displayName: 'Saved once' }), { code: 'RESULT_UNKNOWN' });
  assert.equal((await f.read('one')).displayName, 'Saved once');
  assert.deepEqual(f.notifications, ['one']);
  assert.deepEqual(f.counts(), { commits: 1, requests: 1, dials: 0, prompts: 0, readsInProxy: 0, writesInProxy: 0 });
});

test('SSH preferences: another save while the preference lock is pending is preserved', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const gate = f.makeLatch();
  const link = fsp.link;
  t.mock.method(fsp, 'link', async (source: fs.PathLike, target: fs.PathLike) => {
    if (target === `${f.paths.preferences}.lock`) await gate.wait();
    return link(source, target);
  });
  const pending = f.mutate(SET_SSH_AUTO_CONNECT, { autoConnect: true });
  const checked = assert.rejects(pending, { code: 'PRECONDITION_FAILED' });
  await gate.entered;
  const external = JSON.parse(f.raw());
  external.two.displayName = 'Saved independently';
  fs.writeFileSync(f.paths.preferences, JSON.stringify(external));
  gate.release();
  await checked;
  assert.equal(f.desktopRead().two?.displayName, 'Saved independently');
  assert.equal(f.desktopRead().one?.autoConnect, false);
  assert.deepEqual(f.notifications, []);
  assert.equal(f.counts().commits, 0);
});

test('SSH preferences: cancellation while the preference lock is pending refuses commit', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const bytes = f.raw();
  const gate = f.makeLatch();
  const link = fsp.link;
  t.mock.method(fsp, 'link', async (source: fs.PathLike, target: fs.PathLike) => {
    if (target === `${f.paths.preferences}.lock`) await gate.wait();
    return link(source, target);
  });
  const controller = new AbortController();
  const pending = f.mutate(SET_SSH_AUTO_CONNECT, { autoConnect: true }, { id: 'fixture-window', signal: controller.signal });
  const checked = assert.rejects(pending, { code: 'RESULT_UNKNOWN' });
  const serverAborted = f.makeLatch();
  f.onRequestAbort(serverAborted.wait);
  await gate.entered;
  controller.abort();
  await serverAborted.entered;
  gate.release();
  await checked;
  await f.drain();
  assert.equal(f.raw(), bytes);
  assert.equal(f.counts().commits, 0);
  assert.deepEqual(f.notifications, []);
});
