import assert from 'node:assert/strict';
import childProcess, { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { connect, createServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import { chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { prepareMigrationRuntimeManifest } from '../../../desktop/src/main/localDb/migrationRunner.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { AdmissionError, enterLegacyWriter, isHostProfileAdopted, WRITER_ADMISSION_LEDGER_FILE, WRITER_ADMISSION_MARKER_FILE } from '@cindy/maker-core/handover-gate';
import { CLIENT_REGISTRY_DIRECTORY, CLIENT_REGISTRY_MIGRATION_LOCK, authenticateCutoverClient, attachAdoptedDesktop, authenticatedClientSingleton, cutoverScope, cutoverSocket, retireDesktopTransports, hasCutoverWitness } from '../../../desktop/src/main/host-cutover-launch.js';
import { createDesktopScanner, observeProfileSingleton } from './profile-coexistence.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { readWorktreeRuntimePaths } from '../../../desktop/src/main/worktree/runtimeLeases.js';
import { acquireDesktopStartupBarrier, captureSingletonLock } from './platform-startup-barrier.js';
import { openRebootWitness } from './reboot-witness.js';
import { bootNamed } from '../test-support/boot-identity.js';
import { prepareRetirementCutover } from './retirement-coordinator.js';
import { admitHostProfile } from './handover-admission.js';
import { createManagedHostStop } from '../assembly/windows-shutdown.js';
import { captureCutoverStartup, startHostProfileCutover, openProductionCutover, listenForCutoverClient, monitorOriginalRegistration } from './production-cutover.js';

test('only the current Host holding this physical profile authorizes the separate client singleton', async t => {
  const profile = realpathSync(mkdtempSync(join(tmpdir(), 'cutover-client-')));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const token = randomUUID();
  const tokenFile = join(profile, 'host-api-token');
  writeFileSync(tokenFile, token, { mode: 0o600 });
  const endpoint = { instanceId: randomUUID(), baseUrl: 'http://127.0.0.1:1234', pid: process.pid };
  let held = true;
  let barrierHeld = true;
  let released = 0;
  const close = await listenForCutoverClient({
    profile, assertCurrent() { assert.ok(held); }, release() { held = false; },
  }, endpoint, token, async directory => {
    assert.equal(directory, profile);
    return { signal: new AbortController().signal, assertCurrent() { assert.ok(barrierHeld); }, async release() { released++; } };
  });
  try {
    writeFileSync(join(profile, 'host-endpoint.json'), JSON.stringify(endpoint));
    const env: NodeJS.ProcessEnv = {};
    await attachAdoptedDesktop(profile, env);
    assert.equal(authenticatedClientSingleton(profile, env), join(profile, 'host-client-singleton'));
    assert.equal(env.CINDY_HOST_INSTANCE, endpoint.instanceId);
    assert.equal(env.CINDY_HOST_API, endpoint.baseUrl);
    assert.throws(() => authenticatedClientSingleton(tmpdir(), env));
    assert.throws(() => authenticatedClientSingleton(profile, {}));
    await assert.rejects(authenticateCutoverClient(profile, { ...endpoint, pid: endpoint.pid + 1 }));
    writeFileSync(tokenFile, randomUUID());
    await assert.rejects(authenticateCutoverClient(profile, endpoint));
    writeFileSync(tokenFile, token);
    barrierHeld = false;
    await assert.rejects(authenticateCutoverClient(profile, endpoint));
    barrierHeld = true;
    held = false;
    await assert.rejects(authenticateCutoverClient(profile, endpoint));
  } finally { await close(); }
  assert.equal(released, 1);
  await assert.rejects(authenticateCutoverClient(profile, endpoint));
});

test('vanished post-handshake profile and unreadable directory raise AdmissionError', async t => {
  const profile = realpathSync(mkdtempSync(join(tmpdir(), 'cutover-vanish-')));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const token = randomUUID();
  writeFileSync(join(profile, 'host-api-token'), token, { mode: 0o600 });
  const endpoint = { instanceId: randomUUID(), baseUrl: 'http://127.0.0.1:1234', pid: process.pid };
  const close = await listenForCutoverClient({
    profile, assertCurrent() {}, release() {},
  }, endpoint, token, async () => ({ signal: new AbortController().signal, assertCurrent() {}, async release() {} }));
  const env: NodeJS.ProcessEnv = {};
  try {
    writeFileSync(join(profile, 'host-endpoint.json'), JSON.stringify(endpoint));
    await attachAdoptedDesktop(profile, env);
  } finally { await close(); }
  rmSync(profile, { recursive: true, force: true });
  assert.throws(
    () => authenticatedClientSingleton(profile, env),
    (error: unknown) => error instanceof AdmissionError && error.code === 'HANDOVER_UNVERIFIED',
  );
  if (process.platform !== 'win32' && process.getuid?.() !== 0) {
    const locked = realpathSync(mkdtempSync(join(tmpdir(), 'cutover-eacces-')));
    t.after(() => {
      try { chmodSync(locked, 0o700); } catch {}
      rmSync(locked, { recursive: true, force: true });
    });
    chmodSync(locked, 0o000);
    assert.equal(isHostProfileAdopted(locked), true);
    await assert.rejects(
      attachAdoptedDesktop(locked, {}),
      (error: unknown) => error instanceof AdmissionError && error.code === 'HANDOVER_UNVERIFIED',
    );
  }
});

test('authenticated instance registration stays separate while a write to the original migration lock revokes the attachment', {
  timeout: 10_000,
}, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cutover-registration-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const lockName = 'cindy-local-v1.local-profile-migration.json.mutation-lock.sqlite';
  const staging = join(root, 'staging');
  mkdirSync(staging);
  writeFileSync(join(staging, lockName), '', { mode: 0o600 });
  const profile = join(root, 'profile');
  renameSync(staging, profile);
  const file = join(profile, lockName);
  const before = lstatSync(file, { bigint: true });
  const monitor = monitorOriginalRegistration(profile);
  t.after(() => monitor.close());
  const endpoint = { instanceId: randomUUID(), baseUrl: 'http://127.0.0.1:1234', pid: process.pid };
  const token = randomUUID();
  writeFileSync(join(profile, 'host-api-token'), token, { mode: 0o600 });
  writeFileSync(join(profile, 'host-endpoint.json'), JSON.stringify(endpoint));
  const revoked = Promise.withResolvers<void>();
  const close = await listenForCutoverClient({ profile, assertCurrent: monitor.assertCurrent, release() {} }, endpoint, token,
    async () => ({ signal: new AbortController().signal, assertCurrent() {}, async release() {} }), () => revoked.resolve());
  t.after(close);
  const env: NodeJS.ProcessEnv = {};
  await attachAdoptedDesktop(profile, env);
  const registration = authenticatedClientSingleton(profile, env);
  assert.equal(registration, join(profile, 'host-client-singleton'));
  writeFileSync(join(registration!, lockName), '');
  monitor.assertCurrent();
  const after = lstatSync(file, { bigint: true });
  assert.deepEqual([after.ino, after.ctimeNs], [before.ino, before.ctimeNs]);
  writeFileSync(file, '');
  assert.throws(monitor.assertCurrent, { code: 'WRITER_STILL_RUNNING' });
  await revoked.promise;
  await assert.rejects(authenticateCutoverClient(profile, endpoint));
});

test('only the connected singleton for this directory is exempt from writer admission', {
  skip: process.platform !== 'darwin', timeout: 10_000,
}, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cutover-writers-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const profile = join(root, 'profile');
  mkdirSync(profile);
  const child = () => spawn(process.execPath, ['-e', "process.send('ready');setInterval(() => {}, 10000)"],
    { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const keeper = child();
  const writer = child();
  const exits = [once(keeper, 'exit'), once(writer, 'exit')];
  try {
    await Promise.all([once(keeper, 'message'), once(writer, 'message')]);
    const pid = keeper.pid!;
    const lock = join(profile, 'SingletonLock');
    symlinkSync('fixture-' + pid, lock);
    const lifetime = new AbortController();
    observeProfileSingleton(profile, keeper, lifetime.signal, captureSingletonLock(profile, pid));
    configureAppDataDir(root);
    configureUserDataDir(profile);
    mkdirSync(join(profile, '.dev-instances'));
    assert.deepEqual(await readWorktreeRuntimePaths(), new Set());
    const scan = createDesktopScanner(profile);
    assert.deepEqual(await scan(), []);
    assert.deepEqual(await createDesktopScanner(profile, undefined, undefined, { includeClients: true, readOnly: true })(), [pid]);
    renameSync(profile, join(root, 'original'));
    mkdirSync(profile);
    symlinkSync('fixture-' + pid, lock);
    mkdirSync(join(profile, '.dev-instances'));
    assert.equal(await readWorktreeRuntimePaths(), null);
    assert.deepEqual(await scan(), [pid]);
    rmSync(profile, { recursive: true });
    renameSync(join(root, 'original'), profile);
    const record = join(profile, '.dev-instances', writer.pid + '.json');
    writeFileSync(record, JSON.stringify({ pid: writer.pid, userDataDir: profile }));
    const admit = () => admitHostProfile(profile, root, {
      target: profile, assertCurrent() {}, async verifyRetirement() {
        return { profile, inventory: 'complete', writerPids: [], telegram: 'unused', feishu: 'unused', discord: 'unused' };
      },
    });
    assert.equal(await readWorktreeRuntimePaths(), null);
    assert.deepEqual(await scan(), [writer.pid]);
    await assert.rejects(admit(), { code: 'WRITER_STILL_RUNNING' });
    rmSync(record);
    (await admit()).release();
    symlinkSync('fixture-' + pid, lock + '.replaced');
    renameSync(lock + '.replaced', lock);
    assert.equal(await readWorktreeRuntimePaths(), null);
    assert.deepEqual(await scan(), [pid]);
    observeProfileSingleton(profile, keeper, lifetime.signal, captureSingletonLock(profile, pid));
    keeper.disconnect();
    assert.equal(await readWorktreeRuntimePaths(), null);
    assert.deepEqual(await scan(), [pid]);
    await assert.rejects(admit(), { code: 'WRITER_STILL_RUNNING' });
  } finally {
    keeper.kill();
    writer.kill();
    await Promise.allSettled(exits);
  }
});

test('barrier loss closes attached connections immediately and shutdown waits for the helper', { timeout: 10_000 }, async t => {
  const profile = realpathSync(mkdtempSync(join(tmpdir(), 'cutover-loss-')));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const endpoint = { instanceId: randomUUID(), baseUrl: 'http://127.0.0.1:1234', pid: process.pid };
  const lifetime = new AbortController();
  let markExited!: () => void;
  const exited = new Promise<void>(resolve => { markExited = resolve; });
  let releases = 0;
  let revoked = 0;
  const close = await listenForCutoverClient({ profile, assertCurrent() {}, release() {} }, endpoint, randomUUID(),
    async () => ({ signal: lifetime.signal, assertCurrent() {}, release() { releases++; return exited; } }),
    () => { revoked++; });
  const socket = connect(cutoverSocket(cutoverScope(profile), endpoint.instanceId));
  try {
    await once(socket, 'connect');
    const disconnected = once(socket, 'close');
    lifetime.abort();
    assert.equal(revoked, 1);
    await disconnected;
    const completed = close();
    assert.equal(completed, close());
    let closed = false;
    void completed.then(() => { closed = true; });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(closed, false);
    markExited();
    await completed;
    assert.equal(releases, 1);
  } finally { socket.destroy(); markExited(); await close(); }
});

for (const trigger of ['assert', 'watch', 'child-error'] as const) {
  test('the startup barrier revokes and waits for exit on ' + trigger, {
    skip: process.platform !== 'darwin', timeout: 8000,
  }, async t => {
    const profile = realpathSync(mkdtempSync(join(tmpdir(), 'cutover-loss-')));
    t.after(() => rmSync(profile, { recursive: true, force: true }));
    const lock = join(profile, 'SingletonLock');
    let child!: ChildProcess;
    const barrier = await acquireDesktopStartupBarrier(profile, () => {
      child = spawn(process.execPath, ['-e', "process.send('acquired');setInterval(() => {}, 10000)"], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
      symlinkSync('fixture-' + child.pid, lock);
      return child;
    });
    const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
    const endpoint = { instanceId: randomUUID(), baseUrl: 'http://127.0.0.1:1234', pid: process.pid };
    let stops = 0;
    const close = await listenForCutoverClient({ profile, assertCurrent() {}, release() {} }, endpoint, randomUUID(),
      async () => barrier, () => { stops++; });
    const socket = connect(cutoverSocket(cutoverScope(profile), endpoint.instanceId));
    try {
      await once(socket, 'connect');
      const response = once(socket, 'data', { signal: AbortSignal.timeout(2000) });
      socket.write('GET / HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n\r\n');
      assert.match(String((await response)[0]), /^HTTP\/1\.1 403 /);
      const closed = once(socket, 'close', { signal: t.signal });
      void closed.catch(() => {});
      assert.ok(child.connected);
      if (trigger === 'child-error') child.emit('error', new Error('fixture IPC error'));
      else {
        symlinkSync('fixture-' + child.pid, lock + '.new');
        renameSync(lock + '.new', lock);
        if (trigger === 'assert') {
          assert.throws(barrier.assertCurrent, { code: 'HANDOVER_UNVERIFIED' });
          assert.equal(barrier.signal.aborted, true);
        }
      }
      if (trigger === 'watch' && !barrier.signal.aborted)
        await once(barrier.signal, 'abort', { signal: AbortSignal.timeout(2000) });
      assert.equal(barrier.signal.aborted, true);
      assert.equal(stops, 1);
      await closed;
      assert.throws(barrier.assertCurrent, { code: 'HANDOVER_UNVERIFIED' });
      assert.equal(stops, 1);
      let released = false;
      const draining = close().then(() => { released = true; });
      await new Promise<void>(resolve => setImmediate(resolve));
      assert.equal(child.exitCode, null);
      assert.equal(released, false);
      child.kill();
      await draining;
      assert.ok(child.exitCode !== null || child.signalCode !== null);
      assert.equal(stops, 1);
    } finally { socket.destroy(); child.kill(); await exited; await close(); }
  });
}

test('released log rotation preserves the reboot witness while version selection, foreign links and business writes block it', {
  skip: process.platform === 'win32', timeout: 10_000,
}, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cutover-writers-log-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const logDir = join(root, 'logs');
  mkdirSync(logDir);
  const today = new Date();
  const day = [today.getFullYear(), String(today.getMonth() + 1).padStart(2, '0'), String(today.getDate()).padStart(2, '0')].join('-');
  const target = 'main-' + day + '.log';
  const link = join(logDir, 'current.log');
  writeFileSync(join(logDir, target), 'fixture');
  symlinkSync(target, link);
  const witness = openRebootWitness(root);
  t.after(() => witness.close());
  const verify = async (boot: string) => (await prepareRetirementCutover({
    target: root, witness, readBoot: async () => ({ machine: 'fixture', boot: bootNamed(boot) }),
    barrier: { assertCurrent() {}, observedTreeExited: async () => false, assertRebootWindowCovered() {},
      writers: async () => ({ complete: true, pids: [] }),
      transports: async () => ({ telegram: 'closed', discord: 'closed', feishu: 'closed' }),
    },
  })).verifyRetirement(root);
  writeFileSync(join(logDir, 'maker.log'), 'old');
  await assert.rejects(verify('previous'), { code: 'WRITER_RESTART_REQUIRED' });
  await verify('next');
  symlinkSync(target, link + '.new');
  renameSync(link + '.new', link);
  rmSync(join(logDir, 'maker.log'));
  writeFileSync(join(logDir, target), 'new log');
  writeFileSync(join(logDir, 'agent-' + day + '.ndjson'), '{}');
  await verify('next');
  for (const invalid of ['main-9999-12-31.log', 'main-2026-02-30.log', 'agent-' + day + '.ndjson', 'main-' + day + '.log\n']) {
    writeFileSync(join(logDir, invalid), '');
    rmSync(link);
    symlinkSync(invalid, link);
    await assert.rejects(verify('next'), { code: 'HANDOVER_UNVERIFIED' });
    rmSync(join(logDir, invalid));
  }
  rmSync(link);
  symlinkSync(target, link);
  linkSync(join(logDir, target), join(root, 'alias'));
  await assert.rejects(verify('next'), { code: 'HANDOVER_UNVERIFIED' });
  rmSync(join(root, 'alias'));
  mkdirSync(join(root, 'cindy-versions'));
  for (const marker of ['selected.json', 'versions']) {
    const path = join(root, 'cindy-versions', marker);
    if (marker === 'versions') mkdirSync(path);
    else writeFileSync(path, '{"id":"original"}\n');
    await assert.rejects(verify('next'), { code: 'WRITER_RESTART_REQUIRED' });
    rmSync(path, { recursive: true });
  }
  mkdirSync(join(root, 'cindy-versions', 'launches'));
  const launchFile = join(root, 'cindy-versions', 'launches', randomUUID() + '.json');
  writeFileSync(launchFile, '{}');
  await assert.rejects(verify('next'), { code: 'WRITER_RESTART_REQUIRED' });
  const linkSource = join(root, 'cindy-versions', 'link-source.json');
  writeFileSync(linkSource, '{}');
  rmSync(launchFile);
  linkSync(linkSource, launchFile);
  await assert.rejects(verify('next'), { code: 'HANDOVER_UNVERIFIED' });
  rmSync(launchFile);
  symlinkSync(linkSource, join(root, 'cindy-versions', 'selected.json'));
  await assert.rejects(verify('next'), { code: 'HANDOVER_UNVERIFIED' });
  rmSync(join(root, 'cindy-versions', 'selected.json'));
  symlinkSync(join(root, 'cindy-versions', 'launches'), join(root, 'cindy-versions', 'versions'));
  await assert.rejects(verify('next'), { code: 'HANDOVER_UNVERIFIED' });
  rmSync(join(root, 'cindy-versions'), { recursive: true });
  const customId = randomUUID();
  const customFrameworks = join(root, 'cindy-versions', 'versions', customId, 'runtime', 'Cindy.app', 'Contents', 'Frameworks');
  mkdirSync(join(customFrameworks, 'A'), { recursive: true });
  symlinkSync('A', join(customFrameworks, 'Current'));
  writeFileSync(join(root, 'cindy-versions', 'versions', customId, 'version.json'), '{"id":"' + customId + '"}');
  writeFileSync(join(root, 'cindy-versions', 'selected.json'), '{"id":"original"}\n');
  await assert.rejects(verify('next'), { code: 'WRITER_RESTART_REQUIRED' });
  await verify('custom-next');
  rmSync(join(root, 'cindy-versions'), { recursive: true });
  await assert.rejects(verify('custom-next'), { code: 'WRITER_RESTART_REQUIRED' });
  await verify('after-custom-removed');
  writeFileSync(join(logDir, 'settings.json'), 'business');
  await assert.rejects(verify('after-custom-removed'), { code: 'WRITER_RESTART_REQUIRED' });
  await verify('later');
  mkdirSync(join(logDir, 'maker.log'));
  await assert.rejects(verify('later'), { code: 'HANDOVER_UNVERIFIED' });
  rmSync(join(logDir, 'maker.log'), { recursive: true });
  rmSync(link);
  symlinkSync('../' + target, link);
  await assert.rejects(verify('later'), { code: 'HANDOVER_UNVERIFIED' });
});

test('an attached client singleton stays outside the shutdown fingerprint while unknown registry state still counts', {
  skip: process.platform === 'win32', timeout: 10_000,
}, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'cutover-client-registry-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const clients = join(root, CLIENT_REGISTRY_DIRECTORY);
  const instances = join(clients, '.dev-instances');
  mkdirSync(instances, { recursive: true });
  const attach = (host: string) => {
    for (const name of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
      rmSync(join(clients, name), { force: true });
      symlinkSync(host + '-' + name, join(clients, name));
    }
    writeFileSync(join(instances, process.pid + '.json'), host);
    writeFileSync(join(clients, CLIENT_REGISTRY_MIGRATION_LOCK), host);
    writeFileSync(join(clients, CLIENT_REGISTRY_MIGRATION_LOCK + '-wal'), host);
  };
  attach('first');
  const witness = openRebootWitness(root);
  t.after(() => witness.close());
  const verify = async (boot: string) => (await prepareRetirementCutover({
    target: root, witness, readBoot: async () => ({ machine: 'fixture', boot: bootNamed(boot) }),
    barrier: { assertCurrent() {}, observedTreeExited: async () => false, assertRebootWindowCovered() {},
      writers: async () => ({ complete: true, pids: [] }),
      transports: async () => ({ telegram: 'closed', discord: 'closed', feishu: 'closed' }),
    },
  })).verifyRetirement(root);
  await assert.rejects(verify('previous'), { code: 'WRITER_RESTART_REQUIRED' });
  attach('restarted');
  rmSync(join(instances, process.pid + '.json'));
  await verify('next');
  writeFileSync(join(clients, 'settings.json'), 'business');
  await assert.rejects(verify('next'), { code: 'WRITER_RESTART_REQUIRED' });
  await verify('later');
  rmSync(join(clients, 'SingletonLock'));
  writeFileSync(join(clients, 'SingletonLock'), '');
  await assert.rejects(verify('later'), { code: 'HANDOVER_UNVERIFIED' });
  attach('restarted');
  mkdirSync(join(instances, 'nested'));
  await assert.rejects(verify('later'), { code: 'HANDOVER_UNVERIFIED' });
  rmSync(join(instances, 'nested'), { recursive: true });
  linkSync(join(clients, CLIENT_REGISTRY_MIGRATION_LOCK), join(root, 'lock-alias'));
  await assert.rejects(verify('later'), { code: 'HANDOVER_UNVERIFIED' });
  rmSync(join(root, 'lock-alias'));
  await verify('later');
});

test('a slow SQLite program still writes the Desktop close receipt, but only within the time to quit', {
  skip: process.platform !== 'darwin', timeout: 30_000,
}, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'slow-receipt-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const program = join(root, 'slow-sqlite3');
  type Run = (file: string, args: string[], options: { timeout: number }) => Promise<unknown>;
  const execFile = childProcess.execFile;
  const run: Run = Reflect.get(execFile, promisify.custom);
  const limits: number[] = [];
  const replaced: Run = (file, args, options) => {
    if (file !== '/usr/bin/sqlite3') return run(file, args, options);
    limits.push(options.timeout);
    return run(program, args, options);
  };
  Reflect.set(childProcess, 'execFile', Object.assign(() => assert.fail('unexpected program'), { [promisify.custom]: replaced }));
  syncBuiltinESMExports();
  t.after(() => { childProcess.execFile = execFile; syncBuiltinESMExports(); });
  let clock = 0;
  t.mock.method(performance, 'now', () => clock);
  const retire = (name: string, slow: string, closing = 0, checking = 0) => {
    const profile = join(root, name);
    mkdirSync(profile);
    writeFileSync(program, '#!/bin/sh\n' + slow, { mode: 0o700 });
    clock = 0;
    let closed = false;
    return retireDesktopTransports(profile, () => {
      if (closed) clock = closing + checking;
      return { dataOwnerId: 'local-v1', generation: 1 };
    }, () => true, async () => { clock = closing; closed = true; });
  };

  await retire('slow', 'sleep 4; exec /usr/bin/sqlite3 "$@"');
  assert.deepEqual(readdirSync(join(root, 'slow')), ['handover-reboot.sqlite']);

  for (const [name, closing, checking] of [['late', 8_000.5, 0], ['spent', 9_000, 4_000], ['overdue', 9_000, 5_000]] as const) {
    await assert.rejects(retire(name, 'exec sleep 20', closing, checking), { killed: true });
    assert.deepEqual(readdirSync(join(root, name)), []);
  }
  assert.deepEqual(limits, [10_000, 5_000, 1, 1]);
});

test('first admission consumes a scoped Desktop close receipt and a clean shutdown permits a new lease', {
  skip: process.platform !== 'darwin', timeout: 15_000,
}, async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'first-cutover-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 12, 12) });
  mkdirSync(join(root, 'logs'));
  writeFileSync(join(root, 'logs', 'main-2026-12-12.log'), '');
  symlinkSync('main-2026-12-12.log', join(root, 'logs', 'current.log'));
  const clientLock = join(root, CLIENT_REGISTRY_DIRECTORY, 'SingletonLock');
  mkdirSync(join(root, CLIENT_REGISTRY_DIRECTORY));
  symlinkSync('desktop-' + process.pid, clientLock);
  let generation = 1;
  const owner = () => ({ dataOwnerId: 'local-v1', generation });
  await assert.rejects(captureCutoverStartup(root, true), { code: 'HANDOVER_UNVERIFIED' });
  await assert.rejects(retireDesktopTransports(root, owner, () => true, async () => { throw Error('close failed'); }));
  await assert.rejects(retireDesktopTransports(root, owner, () => true, async () => { generation++; }), { code: 'HANDOVER_UNVERIFIED' });
  assert.equal(hasCutoverWitness(root), false);
  await retireDesktopTransports(root, owner, () => true, async () => {});
  const initial = (await captureCutoverStartup(root))!;
  assert.ok(!('linux' in initial));
  const witness = join(root, 'handover-reboot.sqlite');
  const foreign = join(root, 'other-file');
  linkSync(witness, foreign);
  await assert.rejects(captureCutoverStartup(root, true), { code: 'HANDOVER_UNVERIFIED' });
  rmSync(foreign);
  const unfinished = join(root, '.handover-' + initial.retired.id);
  linkSync(witness, unfinished);
  const reboot = { ...initial, boot: { ...initial.boot, boot: bootNamed('second') }, quietSinceBoot: true };
  const barrier = async () => ({ signal: new AbortController().signal, assertCurrent() {}, async release() {} });
  const open = async (s: typeof initial) => (await openProductionCutover(root, s, barrier, async () => new Map()))!;
  const prior = await open(initial);
  assert.equal(lstatSync(unfinished, { bigint: true, throwIfNoEntry: false }), undefined);
  try { await assert.rejects(admitHostProfile(root, root, prior.cutover), { code: 'WRITER_RESTART_REQUIRED' }); }
  finally { await prior.release(); }
  const changed = await open({ ...reboot, quietSinceBoot: false });
  try { await assert.rejects(admitHostProfile(root, root, changed.cutover), { code: 'WRITER_RESTART_REQUIRED' }); }
  finally { await changed.release(); }
  const first = await open(reboot);
  try {
    const occupancy = await admitHostProfile(root, root, first.cutover);
    try {
      occupancy.admission!.assertCurrent();
      await first.checkpoint();
      await first.finishClean(() => occupancy.release());
    } finally { occupancy.release(); }
  } finally { await first.release(); }
  t.mock.timers.setTime(new Date(2026, 11, 13, 12).getTime());
  rmSync(clientLock);
  symlinkSync('desktop-relaunched', clientLock);
  const startedAgain = async () => {
    const { registered, revision } = (await captureCutoverStartup(root)) as typeof initial;
    return { ...reboot, registered, revision };
  };
  const overnight = await open(await startedAgain());
  try {
    const occupancy = await admitHostProfile(root, root, overnight.cutover);
    try { occupancy.admission!.assertCurrent(); await overnight.checkpoint(); }
    finally { occupancy.release(); }
  } finally { await overnight.release(); }
  const next = await open({ ...await startedAgain(), boot: { ...reboot.boot, boot: bootNamed('third') } });
  try {
    const occupancy = await admitHostProfile(root, root, next.cutover);
    const lease = occupancy.admission!;
    try {
      lease.assertCurrent();
      writeFileSync(join(root, 'cindy-local-v1.local-profile-migration.json.mutation-lock.sqlite'), '');
      const effects: string[] = [];
      assert.throws(() => { lease.assertCurrent(); effects.push('write'); }, { code: 'WRITER_STILL_RUNNING' });
      assert.equal(next.signal.aborted, true);
      assert.deepEqual(effects, []);
    } finally { occupancy.release(); }
    assert.throws(() => lease.assertCurrent(), { code: 'HANDOVER_UNVERIFIED' });
  } finally { await next.release(); }
});

test('a surviving reparented child of Cindy prevents the first lease until the child has really exited', {
  skip: process.platform !== 'darwin', timeout: 20_000,
}, async t => {
  const profile = realpathSync(mkdtempSync(join(tmpdir(), 'cutover-orphan-')));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  await retireDesktopTransports(profile, () => ({ dataOwnerId: 'local-v1', generation: 1 }), () => true, async () => {});
  const snapshot = (await captureCutoverStartup(profile, true))!;
  assert.ok(!('linux' in snapshot));
  const barrier = async () => ({ signal: new AbortController().signal, assertCurrent() {}, async release() {} });
  const earlier = (await openProductionCutover(profile, snapshot, barrier))!;
  try { await assert.rejects(admitHostProfile(profile, profile, earlier.cutover), { code: 'WRITER_RESTART_REQUIRED' }); }
  finally { await earlier.release(); }
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const connected = once(server, 'connection');
  const code = `const s = require('node:net').connect(${address.port}, '127.0.0.1', () => s.write(String(process.pid)))`;
  const parent = spawn(process.execPath, ['-e',
    "const c=require('node:child_process').spawn(process.execPath,['-e',process.argv[1]],{stdio:'ignore',argv0:process.argv[2]});c.unref()", code,
    '/Applications/Cindy.app/Contents/Resources/tools/node']);
  const exit = once(parent, 'exit');
  const [socket] = await connected;
  try {
    const [data] = await once(socket, 'data');
    const pid = Number(data.toString());
    await exit;
    snapshot.quietSinceBoot = true;
    snapshot.boot = { ...snapshot.boot, boot: bootNamed('second') };
    const inventory = async () => {
      const sample = (await captureCutoverStartup(profile, true))!;
      assert.ok(!('linux' in sample));
      const rows = sample.before;
      return new Map([...rows].filter(([id]) => id === pid));
    };
    assert.equal((await inventory()).get(pid)?.parent, 1);
    const cutover = (await openProductionCutover(profile, snapshot, barrier, inventory))!;
    try {
      await assert.rejects(admitHostProfile(profile, profile, cutover.cutover), { code: 'WRITER_RESTART_REQUIRED' });
      const ended = once(socket, 'close');
      socket.end();
      await ended;
      const occupancy = await admitHostProfile(profile, profile, cutover.cutover);
      try { occupancy.admission!.assertCurrent(); } finally { occupancy.release(); }
    } finally { await cutover.release(); }
  } finally { socket.destroy(); await new Promise<void>(done => server.close(() => done())); }
});

test('T1 unrequested startup leaves a fresh profile available to Desktop and a request alone cannot adopt it', async t => {
  const profile = realpathSync.native(mkdtempSync(join(tmpdir(), 't1-gate-')));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  const file = join(profile, 'settings.json');
  await writeFile(file, '{"theme":"dark"}');
  const startup = await captureCutoverStartup(profile);
  assert.equal(startup, undefined);
  await assert.rejects(captureCutoverStartup(profile, true), { code: 'HANDOVER_UNVERIFIED' });
  const idle = await startHostProfileCutover(profile, startup, profile, () => false, () => assert.fail('unexpected service release'));
  try {
    assert.equal(idle.admission, null);
    assert.equal(idle.clientRegistry(profile), profile);
  } finally { await idle.closeAfterShutdown(idle.release); }
  assert.equal(isHostProfileAdopted(profile), false);
  enterLegacyWriter(profile).release();
  assert.equal(readFileSync(file, 'utf8'), '{"theme":"dark"}');
});

test('T1 Mac interruption after pending blocks downgrade and retries a single Desktop retirement without changing account bytes', {
  skip: process.platform !== 'darwin', timeout: 20_000,
}, async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 't1-resume-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const profile = join(root, 'profile');
  const drizzle = join(root, 'drizzle');
  mkdirSync(profile);
  mkdirSync(drizzle);
  await writeFile(join(drizzle, '0000_fixture.sql'), 'SELECT 1');
  const file = join(profile, 'cindy-owner.db');
  const db = new DatabaseSync(file);
  try {
    db.exec("CREATE TABLE migration_meta(key,value); INSERT INTO migration_meta VALUES('schema_version','0'); CREATE TABLE messages(text); INSERT INTO messages VALUES('retained')");
  } finally { db.close(); }
  prepareMigrationRuntimeManifest(file, drizzle, 0);
  const original = readFileSync(file);
  const state = () => {
    const ledger = new DatabaseSync(join(profile, WRITER_ADMISSION_LEDGER_FILE), { readOnly: true });
    try { return ledger.prepare('SELECT state FROM handover').all().map(row => row.state); }
    finally { ledger.close(); }
  };
  let closures = 0;
  await retireDesktopTransports(profile, () => ({ dataOwnerId: 'local-v1', generation: 7 }), () => true, async () => { closures++; });
  const snapshot = await captureCutoverStartup(profile, true);
  assert.ok(snapshot && !('linux' in snapshot));
  const inventory = new Map([[process.pid, snapshot.before.get(process.pid)!]]);
  const open = async (startup: typeof snapshot) => (await openProductionCutover(profile, startup, async () => {
    const lock = new AbortController();
    return { signal: lock.signal, assertCurrent: () => lock.signal.throwIfAborted(), async release() { lock.abort(); } };
  }, async () => inventory))!;
  const prior = await open(snapshot);
  try { await assert.rejects(admitHostProfile(profile, drizzle, prior.cutover), { code: 'WRITER_RESTART_REQUIRED' }); }
  finally { await prior.release(); }
  const boot = { ...snapshot.boot, boot: 'darwin:' + randomUUID() };
  const resume = async () => {
    const { registered, revision } = (await captureCutoverStartup(profile, true)) as typeof snapshot;
    return open({ ...snapshot, boot, quietSinceBoot: true, registered, revision });
  };
  const interrupted = await resume();
  try {
    await assert.rejects(admitHostProfile(profile, drizzle, interrupted.cutover, () => true), { code: 'WRITER_STILL_RUNNING' });
  } finally { await interrupted.release(); }
  assert.deepEqual(state(), ['pending']);
  const marker = join(profile, WRITER_ADMISSION_MARKER_FILE);
  const fence = readFileSync(marker);
  assert.throws(() => enterLegacyWriter(profile), { code: 'HOST_PROFILE_ADOPTED' });
  assert.throws(() => prepareMigrationRuntimeManifest(file, drizzle, 0), /HOST_PROFILE_ADOPTED/);
  await assert.rejects(admitHostProfile(profile, drizzle), { code: 'HANDOVER_UNVERIFIED' });
  assert.deepEqual(readFileSync(file), original);
  for (let attempt = 0; attempt < 2; attempt++) {
    const live = await resume();
    try {
      const occupancy = await admitHostProfile(profile, drizzle, live.cutover);
      try {
        occupancy.admission!.assertCurrent();
        await live.checkpoint();
        await live.finishClean(occupancy.release);
      } finally { occupancy.release(); }
    } finally { await live.release(); }
    assert.deepEqual(state(), ['host']);
    assert.deepEqual(readFileSync(marker), fence);
    assert.deepEqual(readFileSync(file), original);
    assert.equal(closures, 1);
  }
});

test('checkpoint re-checks assertCanPublish after inventory await before inserting clean_exit', {
  skip: process.platform !== 'darwin', timeout: 20_000,
}, async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'checkpoint-revoke-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const profile = join(root, 'profile');
  const drizzle = join(root, 'drizzle');
  mkdirSync(profile);
  mkdirSync(drizzle);
  await writeFile(join(drizzle, '0000_fixture.sql'), 'SELECT 1');
  await retireDesktopTransports(profile, () => ({ dataOwnerId: 'local-v1', generation: 1 }), () => true, async () => {});
  const snapshot = await captureCutoverStartup(profile, true);
  assert.ok(snapshot && !('linux' in snapshot));
  const inventory = new Map([[process.pid, snapshot.before.get(process.pid)!]]);
  let allowPublish = true;
  let inventoryCalls = 0;
  const open = async (startup: typeof snapshot) => (await openProductionCutover(profile, startup, async () => {
    const lock = new AbortController();
    return { signal: lock.signal, assertCurrent: () => lock.signal.throwIfAborted(), async release() { lock.abort(); } };
  }, async () => {
    inventoryCalls += 1;
    if (inventoryCalls > 1) allowPublish = false;
    return inventory;
  }))!;
  const prior = await open(snapshot);
  try { await assert.rejects(admitHostProfile(profile, drizzle, prior.cutover), { code: 'WRITER_RESTART_REQUIRED' }); }
  finally { await prior.release(); }
  const boot = { ...snapshot.boot, boot: 'darwin:' + randomUUID() };
  const live = await open({ ...snapshot, boot, quietSinceBoot: true, revision: String(lstatSync(profile, { bigint: true }).ctimeNs) });
  try {
    const occupancy = await admitHostProfile(profile, drizzle, live.cutover);
    try {
      occupancy.admission!.assertCurrent();
      await assert.rejects(
        () => live.checkpoint(() => {
          if (!allowPublish) throw new Error('SOURCE_LOST_MID_CHECKPOINT');
        }),
        /SOURCE_LOST_MID_CHECKPOINT/,
      );
    } finally { occupancy.release(); }
  } finally { await live.release(); }
  const rebootDb = new DatabaseSync(join(profile, 'handover-reboot.sqlite'), { readOnly: true });
  try {
    assert.equal(rebootDb.prepare('SELECT COUNT(*) AS n FROM clean_exit').get()?.n, 0);
  } finally { rebootDb.close(); }
});

test('macOS managed host stop writes clean_exit revision even though finishClean intentionally releases the startup barrier', {
  skip: process.platform !== 'darwin', timeout: 20_000,
}, async t => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'macos-managed-clean-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const profile = join(root, 'profile');
  const drizzle = join(root, 'drizzle');
  mkdirSync(profile);
  mkdirSync(drizzle);
  await writeFile(join(drizzle, '0000_fixture.sql'), 'SELECT 1');
  await retireDesktopTransports(profile, () => ({ dataOwnerId: 'local-v1', generation: 1 }), () => true, async () => {});
  const snapshot = await captureCutoverStartup(profile, true);
  assert.ok(snapshot && !('linux' in snapshot));
  const inventory = new Map([[process.pid, snapshot.before.get(process.pid)!]]);
  const open = async (startup: typeof snapshot) => (await openProductionCutover(profile, startup, async () => {
    const lock = new AbortController();
    return { signal: lock.signal, assertCurrent: () => lock.signal.throwIfAborted(), async release() { lock.abort(); } };
  }, async () => inventory))!;
  const prior = await open(snapshot);
  try { await assert.rejects(admitHostProfile(profile, drizzle, prior.cutover), { code: 'WRITER_RESTART_REQUIRED' }); }
  finally { await prior.release(); }
  const boot = { ...snapshot.boot, boot: 'darwin:' + randomUUID() };
  const live = await open({ ...snapshot, boot, quietSinceBoot: true, revision: String(lstatSync(profile, { bigint: true }).ctimeNs) });
  const occupancy = await admitHostProfile(profile, drizzle, live.cutover);
  const errors: unknown[] = [];
  const stop = createManagedHostStop({
    profileOccupancy: {
      signal: live.signal,
      async finishCleanShutdown(removeEndpoint, assertCanPublish, onIntentionalBarrierRelease) {
        removeEndpoint?.();
        assertCanPublish?.();
        await live.checkpoint(assertCanPublish);
        await live.finishClean(() => occupancy.release(), assertCanPublish, onIntentionalBarrierRelease);
      },
      async closeAfterShutdown(release) {
        try { await live.release(); } finally { release(); }
      },
    },
    removeEndpoint() {},
    releaseService() {},
    async drain() {},
    onError(error) { errors.push(error); },
  });
  await stop.attachment.requestStop();
  assert.deepEqual(errors, []);
  const rebootDb = new DatabaseSync(join(profile, 'handover-reboot.sqlite'), { readOnly: true });
  try {
    const row = rebootDb.prepare('SELECT revision FROM clean_exit WHERE id=1').get() as { revision?: string | null } | undefined;
    assert.equal(typeof row?.revision, 'string');
    assert.ok((row?.revision?.length ?? 0) > 0);
  } finally { rebootDb.close(); }
});
