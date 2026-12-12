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
import { createHostSshAdmission } from '../ssh/host-key-store.js';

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
  let locationChecks = 0;
  let connection = {};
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
    ...identityPorts, pool, homeDir, accountInfo: () => ({ homedir: homeDir }), authorization: () => authorization,
    captureLaunchFence() {
      locationChecks++;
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
    paths, read, notifications, mutate, makeLatch, lockDir: path.join(homeDir, '.cindy', '.locks'),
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
    replaceConnection() { connection = {}; },
    async captureProxyApply(signal: AbortSignal) {
      const assertAdmission = createHostSshAdmission(identityPorts)();
      const grant = authorization;
      const admittedConnection = connection;
      const assertTarget = await pool.capturePreferenceTarget('one');
      const { prefs, revision } = readSshHostPrefsSnapshot(profileDir, quiet, true);
      return <T>(accept: (proxy: NonNullable<typeof prefs.one>['agentProxy']) => T) => {
        signal.throwIfAborted();
        assertAdmission();
        assertTarget();
        if (!grant || authorization !== grant || connection !== admittedConnection
          || readSshHostPrefsSnapshot(profileDir, quiet, true).revision !== revision) {
          throw createIpcError('PRECONDITION_FAILED', 'Proxy application is stale');
        }
        return accept(prefs.one?.agentProxy);
      };
    },
    locationChecks: () => locationChecks,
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
  assert.equal(f.locationChecks(), 1);
  assert.equal(fs.existsSync(f.lockDir), false);
  assert.deepEqual(await f.mutate(UPDATE_SSH_PREFERENCES, { displayName: 'New label' }), {
    displayName: 'New label', autoConnect: false, agentProxy: legacyProxy,
  });
  assert.equal(f.locationChecks(), 2);
  assert.deepEqual(await fsp.readdir(f.lockDir), []);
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

for (const include of ['*.conf', 'conf.d/*.conf', 'conf.d/sites.conf']) {
  test(`SSH preferences: all three saves work with Include ${include}`, { timeout: 15_000 }, async t => {
    const f = await fixture(t);
    const dir = path.dirname(f.paths.userConfig);
    const site = path.join(dir, include.startsWith('conf.d/') ? 'conf.d/sites.conf' : 'sites.conf');
    await fsp.mkdir(path.dirname(site), { recursive: true });
    const content = await fsp.readFile(f.paths.userConfig, 'utf8');
    await fsp.writeFile(site, content);
    await fsp.writeFile(f.paths.userConfig, `Include ${include}\n`);
    assert.equal((await f.read('one')).displayName, 'Old label');
    const sshWrites: string[] = [];
    const link = fsp.link;
    t.mock.method(fsp, 'link', async (source: fs.PathLike, target: fs.PathLike) => {
      for (const file of [source, target]) {
        if (String(file).startsWith(dir + path.sep)) sshWrites.push(String(file));
      }
      return link(source, target);
    });
    const proxy = { enabled: true, mode: 'env', proxyUrl: 'http://127.0.0.1:8080' };
    const results = [];
    for (const [channel, payload] of [
      [UPDATE_SSH_PREFERENCES, { displayName: 'Included One' }],
      [SET_SSH_AUTO_CONNECT, { autoConnect: true }],
      [UPDATE_SSH_PREFERENCES, { agentProxy: proxy }],
    ] as const) {
      try { await f.mutate(channel, payload); results.push('ok'); }
      catch (error) { results.push((error as { code?: unknown }).code); }
    }
    assert.deepEqual(results, ['ok', 'ok', 'ok']);
    assert.deepEqual(await f.read('one'), { displayName: 'Included One', autoConnect: true, agentProxy: proxy });
    assert.deepEqual(sshWrites, []);
    assert.equal(await fsp.readFile(site, 'utf8'), content);
    assert.deepEqual(f.notifications, ['one', 'one', 'one']);
    assert.deepEqual(f.counts(), { commits: 3, requests: 3, dials: 0, prompts: 0, readsInProxy: 0, writesInProxy: 0 });
  });
}

for (const matches of [true, false]) {
  test(`SSH preferences: an added ${matches ? 'matching' : 'unmatched'} file during commit`, { timeout: 15_000 }, async t => {
    const f = await fixture(t);
    const content = await fsp.readFile(f.paths.userConfig, 'utf8');
    const dir = path.dirname(f.paths.userConfig);
    await fsp.writeFile(path.join(dir, 'sites.conf'), content);
    await fsp.writeFile(f.paths.userConfig, 'Include *.conf\n');
    const gate = f.makeLatch();
    const link = fsp.link;
    t.mock.method(fsp, 'link', async (source: fs.PathLike, target: fs.PathLike) => {
      if (target === `${f.paths.preferences}.lock`) await gate.wait();
      return link(source, target);
    });
    const pending = f.mutate(SET_SSH_AUTO_CONNECT, { autoConnect: true });
    const settled = Promise.allSettled([pending]);
    await Promise.race([gate.entered, settled.then(() => assert.fail('save settled before preference lock'))]);
    await fsp.writeFile(path.join(dir, matches ? 'earlier.conf' : 'notes.txt'), 'Host unrelated\n  HostName 127.0.0.1\n');
    gate.release();
    const [result] = await settled;
    if (matches) {
      assert.ok(result?.status === 'rejected');
      assert.equal(result.reason.code, 'PRECONDITION_FAILED');
    } else {
      assert.deepEqual(result, { status: 'fulfilled', value: { ok: true, autoConnect: true } });
    }
    assert.equal(f.counts().commits, matches ? 0 : 1);
    assert.deepEqual(f.notifications, matches ? [] : ['one']);
  });
}

for (const boundary of ['unchanged', 'hold', 'owner', 'db', 'authorization'] as const) {
  test(`SSH preferences: ${boundary} before HTTP writes an admitted missing-alias error`, { timeout: 15_000 }, async t => {
    const f = await fixture(t);
    const gate = f.makeLatch();
    f.setReplyHook(gate.wait);
    const pending = f.mutate(SET_SSH_AUTO_CONNECT, { id: 'missing', autoConnect: true });
    const keepBusinessError = boundary === 'unchanged' || boundary === 'hold';
    const checked = assert.rejects(pending, { code: keepBusinessError ? 'SSH_HOST_NOT_FOUND' : 'OWNER_CHANGED' });
    await gate.entered;
    if (boundary === 'hold') f.changeHold(true);
    if (boundary === 'owner') boundaries.owner(f);
    if (boundary === 'db') f.replaceDb();
    if (boundary === 'authorization') f.revokeAuthorization();
    gate.release();
    await checked;
    assert.equal(f.lastStatus(), keepBusinessError ? 500 : 409);
    assert.equal(f.counts().commits, 0);
    assert.deepEqual(f.notifications, []);
  });
}

test('SSH preferences: Desktop-compatible long names and proxy URLs can be saved and edited', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const displayName = '名'.repeat(513);
  const base = 'http://127.0.0.1:8888/';
  const proxyUrl = base.padEnd(4097, 'x');
  const agentProxy = { enabled: true, mode: 'env', proxyUrl };
  const outcomes = [];
  for (const payload of [{ displayName }, { agentProxy }]) {
    try { await f.mutate(UPDATE_SSH_PREFERENCES, payload); outcomes.push('ok'); }
    catch (error) { outcomes.push((error as { code?: unknown }).code); }
  }
  assert.deepEqual(outcomes, ['ok', 'ok']);
  assert.deepEqual(f.desktopRead().one, { displayName, autoConnect: false, agentProxy });
  const editedName = displayName + '更新';
  assert.deepEqual(await f.mutate(UPDATE_SSH_PREFERENCES, { displayName: editedName }), {
    displayName: editedName, autoConnect: false, agentProxy,
  });
  assert.equal(f.counts().commits, 3);
  assert.equal(f.counts().dials, 0);
});

test('SSH preferences: a live turn defers the substitute application until fresh admission', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const turn = f.makeLatch();
  const oldProxy = { enabled: true, mode: 'env', proxyUrl: 'http://127.0.0.1:8081' };
  const newProxy = { ...oldProxy, proxyUrl: 'http://127.0.0.1:8082' };
  const signal = new AbortController().signal;
  await f.mutate(UPDATE_SSH_PREFERENCES, { agentProxy: oldProxy });
  const delayed = await f.captureProxyApply(signal);
  const accepted: unknown[] = [];
  const waiting = turn.wait().then(() => delayed(proxy => accepted.push(proxy)));
  const rejected = assert.rejects(waiting, { code: 'PRECONDITION_FAILED' });
  await turn.entered;
  assert.equal(accepted.length, 0);
  f.changeHold(true);
  f.changeHold(false);
  f.replaceConnection();
  await f.mutate(UPDATE_SSH_PREFERENCES, { agentProxy: newProxy });
  turn.release();
  await rejected;
  assert.equal(accepted.length, 0);
  const fresh = await f.captureProxyApply(signal);
  fresh(proxy => accepted.push(proxy));
  await f.drain();
  assert.deepEqual(accepted, [newProxy]);
  assert.deepEqual(f.notifications, ['one', 'one']);
  assert.deepEqual(f.counts(), { commits: 2, requests: 2, dials: 0, prompts: 0, readsInProxy: 0, writesInProxy: 0 });
});

test('SSH preferences: accepted substitute application with a lost receipt is queried without replay', { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const proxy = { enabled: true, mode: 'env', proxyUrl: 'http://127.0.0.1:8081' };
  const receipt = f.makeLatch();
  await f.mutate(UPDATE_SSH_PREFERENCES, { agentProxy: proxy });
  const admit = await f.captureProxyApply(new AbortController().signal);
  let installed: unknown;
  let canObserveApplication = false;
  let queries = 0;
  const queryApplication = async () => {
    queries++;
    return canObserveApplication ? { status: 'APPLIED', proxy: installed } : { status: 'RESULT_UNKNOWN' };
  };
  let dispatches = 0;
  let queued: (() => Promise<void>) | undefined = () => admit(async current => {
    dispatches++;
    installed = current;
    await receipt.wait();
    throw createIpcError('RESULT_UNKNOWN', 'Fixture lost the application receipt');
  });
  const resume = async () => {
    const pending = queued;
    queued = undefined;
    await pending?.();
  };
  const result = assert.rejects(resume(), { code: 'RESULT_UNKNOWN' });
  await receipt.entered;
  assert.equal(dispatches, 1);
  receipt.release();
  await result;
  for (const [event, apply, expected] of [
    ['window reopens', () => {}, { status: 'RESULT_UNKNOWN' }],
    ['connection reopens', () => f.replaceConnection(), { status: 'RESULT_UNKNOWN' }],
    ['hold lifts', () => { f.changeHold(true); f.changeHold(false); }, { status: 'RESULT_UNKNOWN' }],
    ['turn ends', () => { canObserveApplication = true; }, { status: 'APPLIED', proxy }],
    ['next message sends', () => {}, { status: 'APPLIED', proxy }],
  ] as const) {
    apply();
    await resume();
    assert.deepEqual((await f.read('one')).agentProxy, proxy, event);
    assert.deepEqual(await queryApplication(), expected, event);
    assert.equal(dispatches, 1, event);
  }
  assert.equal(queries, 5);
  await f.drain();
  assert.deepEqual(f.notifications, ['one']);
  assert.deepEqual(f.counts(), { commits: 1, requests: 1, dials: 0, prompts: 0, readsInProxy: 0, writesInProxy: 0 });
});
test('SSH preferences: repeated shared Include rules within the supported file budget allow a preference edit', { timeout: 30_000 }, async t => {
  const f = await fixture(t);
  const dir = path.dirname(f.paths.userConfig);
  const original = await fsp.readFile(f.paths.userConfig, 'utf8');
  const groups = path.join(dir, 'conf.d');
  const common = path.join(dir, 'defaults');
  await fsp.mkdir(groups);
  await fsp.mkdir(common);
  const names = Array.from({ length: 8 }, (_, i) => `pref-${i}.conf`);
  await Promise.all(names.map(name => fsp.writeFile(path.join(common, name), '\n')));
  await Promise.all(Array.from({ length: 32 }, (_, i) => {
    const prefix = i % 2 ? './defaults/' : 'defaults/';
    const directive = `Include ${names.map(name => prefix + name).join(' ')}\n`;
    return fsp.writeFile(path.join(groups, `group-${i}.conf`), directive);
  }));
  await fsp.writeFile(f.paths.userConfig, 'Include conf.d/*.conf\n' + original);
  const read = await f.read('one').then(value => value.displayName, error => error.code);
  const edit = await f.mutate(UPDATE_SSH_PREFERENCES, { displayName: 'Current label' }).then(() => 'ok', error => error.code);
  assert.deepEqual({ read, edit }, { read: 'Old label', edit: 'ok' });
  assert.equal(f.counts().commits, 1);
  assert.deepEqual(f.notifications, ['one']);
  assert.equal((await f.read('one')).displayName, 'Current label');
});
