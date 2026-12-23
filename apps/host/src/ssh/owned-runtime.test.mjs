import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { readSshConfigDetailed } from '@cindy/maker-remote-ssh';
import { buildAgentProxyMarkerContent } from '../../../desktop/src/main/remote-ssh/agentProxyMarkerCore.ts';
import { sshHostPrefsPath } from '../../../desktop/src/main/remote-ssh/sshHostPrefsCore.ts';
import { createOwnedProxy } from './owned-proxy.ts';
import { createOwnedSshRuntime } from './owned-runtime.ts';

async function ownedProxyFixture(t, { live = () => false, stopDaemon = () => 0, writeMarker = () => 0, beforeStop = () => {}, stopGate, keepHostOnReload = false } = {}) {
  const profileDir = await mkdtemp(path.join(os.tmpdir(), 'owned-ssh-proxy-'));
  t.after(() => rm(profileDir, { recursive: true, force: true }));
  const cliHome = path.join(profileDir, 'cli-home');
  const previousHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = cliHome;
  t.after(() => {
    if (previousHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousHome;
  });
  const identity = { account: 'account-a', fingerprint: 'fixture', version: 'a'.repeat(64), available: true };
  let config = { id: 'fixture', hostname: 'fixture.invalid' };
  const agentProxy = { enabled: true, mode: 'tunnel', localHost: '127.0.0.1', localPort: 7890, remotePort: 17893 };
  const writePrefs = proxy => writeFile(sshHostPrefsPath(profileDir), JSON.stringify({ [config.id]: { agentProxy: proxy } }));
  await writePrefs(agentProxy);
  let configFiles;
  if (keepHostOnReload) {
    configFiles = { user: path.join(profileDir, 'ssh-config'), managed: path.join(profileDir, 'ssh-managed-config') };
    await writeFile(configFiles.user, 'Host fixture\n  HostName fixture.invalid\n  Port 22\n  User fixture-user\n');
    config = (await readSshConfigDetailed(configFiles.user, { managedConfigPath: configFiles.managed })).hosts[0];
  }
  let marker = buildAgentProxyMarkerContent('http://127.0.0.1:17893');
  const assertCurrent = () => {};
  const trace = [];
  const admissions = [];
  const statuses = [];
  const markerWrites = [];
  const warnings = [];
  const versionCommands = [];
  let status = 'disconnected';
  let epoch = 0;
  let onStatus;
  const host = {
    id: config.id,
    config,
    getStatus: () => status,
    snapshot: () => ({ config, status }),
    async captureReadyHostKey() {
      const captured = epoch;
      return { fingerprint: identity.fingerprint, assertCurrent() {
        if (epoch !== captured || status !== 'ready') throw new Error('SSH connection changed');
      } };
    },
    async exec(command, options) {
      if (options.label === 'kill-codex-daemon') { beforeStop(); await stopGate?.(); }
      options.beforeDispatch?.();
      if (options.label === 'codex-login-version') {
        versionCommands.push(command);
        return { stdout: identity.version, exitCode: 0 };
      }
      let exitCode = 0;
      if (options.label === 'write-agent-proxy-marker') {
        markerWrites.push(options.input.trim());
        exitCode = writeMarker(options.input.trim()) ?? 0;
        if (exitCode === 0) marker = options.input;
      }
      if (options.label === 'kill-codex-daemon') exitCode = stopDaemon() ?? 0;
      return { stdout: options.label === 'read-agent-proxy-marker' ? marker : '', stderr: '', exitCode };
    },
    async ensureRemoteForward({ admission }) {
      admission.assertCurrent();
      admissions.push(admission);
      trace.push('open');
      return { remotePort: agentProxy.remotePort, async close() { trace.push('close'); } };
    },
  };
  const pool = {
    get: () => host,
    ownerId: () => identity.account,
    assertReplyIdentity: assertCurrent,
    captureAdmission: () => assertCurrent,
    captureActionTarget: async () => assertCurrent,
    directory: {
      ...(configFiles ? { configFiles } : {}),
      list: () => [host.snapshot()],
      onStatus(listener) { onStatus = listener; return () => {}; },
      async hydrate(configs) { assert.deepEqual(configs.map(entry => entry.id), keepHostOnReload ? [config.id] : []); },
    },
  };
  const session = { id: 'live-session', remoteHostId: config.id, isTurnRunning: live };
  const start = () => createOwnedSshRuntime(pool, {
    profileDir, homeDir: profileDir, controlDisabled: () => false,
    maker: () => identity.available ? { listActiveSessions: () => [session] } : undefined, busy: () => false,
    publish(channel, payload) { if (channel === 'maker:remote-ssh:status-changed') statuses.push(payload); },
    logger: { warn(...args) { warnings.push(args); } },
  }, { profile: realpathSync.native(profileDir), assertCurrent }, new AbortController().signal);
  let runtime = start();
  t.after(() => runtime.close());
  return {
    agentProxy, trace, admissions, statuses, markerWrites, writePrefs,
    identity, config, profileDir, cliHome, versionCommands, warnings,
    list: () => runtime.list(),
    reload: () => runtime.reload(),
    afterTurnSettled: () => runtime.afterTurnSettled(),
    restartCodex: () => runtime.restartCodex(host, identity.version),
    async interrupt(reason) {
      status = reason;
      onStatus(host.snapshot());
      epoch++;
      await setImmediate();
    },
    async restartHost() {
      await runtime.close();
      runtime = start();
      await setImmediate();
    },
    async connect() {
      status = 'ready';
      onStatus(host.snapshot());
      await setImmediate();
    },
    async reconnect() {
      status = 'reconnecting';
      onStatus(host.snapshot());
      epoch++;
      await this.connect();
    },
  };
}

test('owned SSH proxy closes the old forward before rearming on a new connection', async t => {
  const fixture = await ownedProxyFixture(t);
  await fixture.connect();
  assert.deepEqual(fixture.trace, ['open']);
  assert.equal(fixture.statuses.at(-1).agentProxyTunnel?.phase, 'active');

  await fixture.reconnect();

  assert.deepEqual([...fixture.trace], ['open', 'close', 'open']);
  assert.equal(fixture.admissions[0].signal.aborted, true);
  fixture.admissions[1].assertCurrent();
  assert.equal(fixture.statuses.at(-1).agentProxyTunnel?.phase, 'active');
});

test('owned SSH proxy restores an unchanged forward after reconnect during a live turn and defers real drift', async t => {
  let live = false;
  const fixture = await ownedProxyFixture(t, { live: () => live });
  await fixture.connect();
  assert.deepEqual(fixture.trace, ['open']);

  live = true;
  await fixture.reconnect();

  assert.deepEqual([...fixture.trace], ['open', 'close', 'open']);
  fixture.admissions[1].assertCurrent();
  assert.equal(fixture.statuses.at(-1).agentProxyTunnel?.phase, 'active');

  await fixture.writePrefs({ ...fixture.agentProxy, localPort: 7891 });
  await fixture.reconnect();

  assert.deepEqual([...fixture.trace], ['open', 'close', 'open', 'close']);

  await fixture.afterTurnSettled();
  assert.deepEqual([...fixture.trace], ['open', 'close', 'open', 'close']);

  live = false;
  await Promise.all([fixture.afterTurnSettled(), fixture.afterTurnSettled()]);
  assert.deepEqual([...fixture.trace], ['open', 'close', 'open', 'close', 'open']);
  fixture.admissions[2].assertCurrent();
  assert.equal(fixture.statuses.at(-1).agentProxyTunnel?.phase, 'active');
});

test('owned SSH proxy rolls back its marker when stopping Codex throws', async t => {
  const fixture = await ownedProxyFixture(t, { stopDaemon() { throw new Error('remote stop timed out'); } });
  await fixture.writePrefs({ ...fixture.agentProxy, remotePort: 17894 });

  await fixture.connect();

  assert.deepEqual(fixture.markerWrites, [17894, 17893].map(port =>
    buildAgentProxyMarkerContent('http://127.0.0.1:' + port).trim()));
  assert.deepEqual(fixture.trace, []);
});

const proxyMarker = port => buildAgentProxyMarkerContent('http://127.0.0.1:' + port).trim();

test('owned SSH proxy keeps a deferred change when a new turn starts while the marker is written', async t => {
  let live = true;
  let stops = 0;
  let startTurnOnWrite = false;
  const fixture = await ownedProxyFixture(t, {
    live: () => live,
    stopDaemon() { stops++; },
    writeMarker() { if (startTurnOnWrite) { startTurnOnWrite = false; live = true; } },
  });
  await fixture.writePrefs({ ...fixture.agentProxy, remotePort: 17894 });
  await fixture.connect();
  assert.deepEqual(fixture.markerWrites, []);

  live = false;
  startTurnOnWrite = true;
  await fixture.afterTurnSettled();

  assert.equal(stops, 0);
  assert.deepEqual(fixture.markerWrites, [proxyMarker(17894), proxyMarker(17893)]);
  assert.deepEqual(fixture.trace, []);

  live = false;
  await fixture.afterTurnSettled();

  assert.equal(stops, 1);
  assert.equal(fixture.markerWrites.at(-1), proxyMarker(17894));
  assert.deepEqual(fixture.trace, ['open']);
});

test('owned SSH proxy retries a deferred change after a transient failure', async t => {
  let live = true;
  let failures = 1;
  const fixture = await ownedProxyFixture(t, {
    live: () => live,
    stopDaemon() { if (failures > 0) { failures--; throw new Error('remote stop timed out'); } },
  });
  await fixture.writePrefs({ ...fixture.agentProxy, remotePort: 17894 });
  await fixture.connect();

  live = false;
  await fixture.afterTurnSettled();
  assert.equal(fixture.markerWrites.at(-1), proxyMarker(17893));
  assert.deepEqual(fixture.trace, []);

  await fixture.afterTurnSettled();
  assert.equal(fixture.markerWrites.at(-1), proxyMarker(17894));
  assert.deepEqual(fixture.trace, ['open']);
});

for (const rollbackFails of [false, true]) {
  test('owned SSH proxy retries a nonzero daemon stop with rollback ' + (rollbackFails ? 'failure' : 'success'), async t => {
    let live = true;
    let stops = 0;
    const fixture = await ownedProxyFixture(t, {
      live: () => live,
      stopDaemon: () => ++stops === 1 ? 3 : 0,
      writeMarker: content => rollbackFails && content === proxyMarker(17893) ? 1 : 0,
    });
    await fixture.writePrefs({ ...fixture.agentProxy, remotePort: 17894 });
    await fixture.connect();

    live = false;
    await fixture.afterTurnSettled();
    assert.equal(stops, 1);
    assert.deepEqual(fixture.markerWrites, [proxyMarker(17894), proxyMarker(17893)]);
    assert.deepEqual(fixture.trace, []);

    await fixture.afterTurnSettled();
    assert.equal(stops, 2);
    assert.deepEqual(fixture.markerWrites, [17894, 17893, ...(rollbackFails ? [] : [17894])].map(proxyMarker));
    assert.deepEqual(fixture.trace, ['open']);
  });
}

test('owned SSH proxy rolls back and defers if a turn begins at stop dispatch', async t => {
  let live = true;
  let startAtDispatch = true;
  let stops = 0;
  const fixture = await ownedProxyFixture(t, {
    live: () => live,
    beforeStop() { if (startAtDispatch) { startAtDispatch = false; live = true; } },
    stopDaemon() { stops++; },
  });
  await fixture.writePrefs({ ...fixture.agentProxy, remotePort: 17894 });
  await fixture.connect();
  live = false;

  await fixture.afterTurnSettled();
  assert.equal(stops, 0);
  assert.deepEqual(fixture.markerWrites, [17894, 17893].map(proxyMarker));
  assert.deepEqual(fixture.trace, []);

  live = false;
  await fixture.afterTurnSettled();
  assert.equal(stops, 1);
  assert.deepEqual(fixture.trace, ['open']);
});

test('owned SSH proxy does not rebuild a live forward from env or installer while a marker change is pending', async t => {
  let live = false;
  let marker = proxyMarker(17893);
  let pref = { enabled: true, mode: 'tunnel', localHost: '127.0.0.1', localPort: 7890, remotePort: 17893 };
  const check = () => {};
  const trace = [];
  const host = {
    id: 'fixture', getStatus: () => 'ready',
    async exec(_command, options) {
      options.beforeDispatch();
      if (options.label === 'write-agent-proxy-marker') marker = options.input;
      if (options.label === 'kill-codex-daemon') trace.push('stop');
      return { stdout: marker, exitCode: 0 };
    },
    async ensureRemoteForward({ preferredRemotePort }) {
      trace.push(preferredRemotePort);
      return { async close() { trace.push('close'); } };
    },
  };
  const proxy = createOwnedProxy({
    warn() {},
    login: { read: () => null }, pref: () => pref, live: () => live, capture: async () => check, changed() {}, retirement: new AbortController().signal,
  });
  t.after(() => proxy.close());
  await proxy.reconcile(host, check);
  live = true;
  pref = { ...pref, remotePort: 17894 };
  assert.equal((await proxy.reconcile(host, check)).deferredForLiveTurn, true);

  assert.equal((await proxy.env(host, check)).HTTP_PROXY, 'http://127.0.0.1:17893');
  assert.equal((await proxy.installer(host, check)()).trim(), proxyMarker(17893));
  assert.deepEqual(trace, [17893]);

  live = false;
  await proxy.retryDeferred();
  assert.equal(marker.trim(), proxyMarker(17894));
  assert.deepEqual(trace, [17893, 'stop', 'close', 17894]);
});

test('owned SSH proxy processes the only settle event when it arrives during rollback', async t => {
  let live = true;
  let stops = 0;
  let settledDuringRollback;
  const fixture = await ownedProxyFixture(t, {
    live: () => live,
    stopDaemon: () => ++stops === 1 ? 3 : 0,
    writeMarker(content) {
      if (content === proxyMarker(17893)) settledDuringRollback = fixture.afterTurnSettled();
    },
  });
  await fixture.writePrefs({ ...fixture.agentProxy, remotePort: 17894 });
  await fixture.connect();
  live = false;

  await fixture.afterTurnSettled();
  assert.ok(settledDuringRollback);
  await settledDuringRollback;
  assert.equal(stops, 2);
  assert.deepEqual(fixture.markerWrites, [17894, 17893, 17894].map(proxyMarker));
  assert.deepEqual(fixture.trace, ['open']);
});

test('Codex login sync restarts the daemon at once without a live turn and merges syncs that are still queued', async t => {
  let stops = 0;
  let gate;
  let entered;
  const fixture = await ownedProxyFixture(t, {
    stopDaemon() { stops++; }, beforeStop() { entered?.resolve(); }, stopGate: () => gate?.promise,
  });
  await fixture.connect();
  assert.equal(stops, 0);

  assert.deepEqual(await fixture.restartCodex(), { ok: true });
  assert.equal(stops, 1);

  const burst = [fixture.restartCodex(), fixture.restartCodex(), fixture.restartCodex()];
  assert.deepEqual(await Promise.all(burst), [{ ok: true }, { ok: true }, { ok: true }]);
  assert.equal(stops, 2);

  gate = Promise.withResolvers();
  entered = Promise.withResolvers();
  const running = fixture.restartCodex();
  await entered.promise;
  const queued = [fixture.restartCodex(), fixture.restartCodex()];
  gate.resolve();
  assert.deepEqual(await running, { ok: true });
  assert.deepEqual(await Promise.all(queued), [{ ok: true }, { ok: true }]);
  assert.equal(stops, 4);
  assert.deepEqual(fixture.trace, ['open']);
});

test('Codex login sync never interrupts a live turn and restarts once after the turn settles', async t => {
  let live = false;
  let stops = 0;
  const fixture = await ownedProxyFixture(t, { live: () => live, stopDaemon() { stops++; } });
  await fixture.connect();
  live = true;

  for (let i = 0; i < 3; i++) assert.deepEqual(await fixture.restartCodex(), { ok: true, deferred: true });
  await fixture.afterTurnSettled();
  assert.equal(stops, 0);
  assert.equal(fixture.statuses.at(-1).agentProxyTunnel?.phase, 'active');

  live = false;
  await Promise.all([fixture.afterTurnSettled(), fixture.afterTurnSettled()]);
  assert.equal(stops, 1);
  await fixture.afterTurnSettled();
  assert.equal(stops, 1);
  assert.deepEqual(fixture.trace, ['open']);
});

test('Codex login sync reports a failed daemon stop and retries it after the next turn', async t => {
  let stops = 0;
  const fixture = await ownedProxyFixture(t, { stopDaemon: () => ++stops === 1 ? 3 : 0 });
  await fixture.connect();

  assert.deepEqual(await fixture.restartCodex(), { ok: false, reason: 'pkill_failed' });
  assert.equal(stops, 1);
  await fixture.afterTurnSettled();
  assert.equal(stops, 2);
  await fixture.afterTurnSettled();
  assert.equal(stops, 2);
});

for (const reason of ['failed', 'disconnected', 'Host restart']) {
  test('Codex login restart survives ' + reason + ' and repeated ready events', async t => {
    t.mock.timers.enable({ apis: ['Date'] });
    let live = false;
    let stops = 0;
    const f = await ownedProxyFixture(t, { live: () => live, stopDaemon() { stops++; } });
    await f.connect();
    live = true;
    assert.deepEqual(await f.restartCodex(), { ok: true, deferred: true });
    if (reason === 'Host restart') await f.restartHost();
    else await f.interrupt(reason);
    t.mock.timers.tick(300_000);
    await f.connect();
    await f.afterTurnSettled();
    assert.equal(stops, 0);
    const waiting = f.statuses.at(-1).codexRestartPending;
    live = false;
    await Promise.all([f.connect(), f.connect(), f.afterTurnSettled()]);
    assert.equal(stops, 1);
    assert.equal(waiting, true);
    assert.ok(!f.statuses.at(-1).codexRestartPending);
    await f.restartHost();
    await f.afterTurnSettled();
    assert.equal(stops, 1);
  });
}

test('failed Codex stop remains retryable across Host restarts', async t => {
  let attempts = 0;
  const f = await ownedProxyFixture(t, { stopDaemon: () => ++attempts === 1 ? 3 : 0 });
  await f.connect();
  assert.equal((await f.restartCodex()).ok, false);
  await f.restartHost();
  await f.afterTurnSettled();
  await f.connect();
  assert.equal(attempts, 2);
});

for (const field of ['account', 'fingerprint', 'hostname', 'version']) {
  test('a changed ' + field + ' cannot replay a deferred Codex restart', async t => {
    let live = true;
    let stops = 0;
    const f = await ownedProxyFixture(t, { live: () => live, stopDaemon() { stops++; } });
    await f.connect();
    await f.restartCodex();
    if (field === 'hostname') f.config.hostname = 'replacement.invalid';
    else f.identity[field] = 'b'.repeat(64);
    live = false;
    await f.afterTurnSettled();
    await f.restartHost();
    assert.equal(stops, 0);
    assert.ok(!f.statuses.at(-1).codexRestartPending);
  });
}

test('only the latest login survives and no login or identity is stored in the restart record', async t => {
  let live = true;
  let stops = 0;
  const f = await ownedProxyFixture(t, { live: () => live, stopDaemon() { stops++; } });
  await f.connect();
  await f.restartCodex();
  f.identity.version = 'b'.repeat(64);
  await f.restartCodex();
  const dir = path.join(f.profileDir, 'ssh-codex-restarts');
  const files = await readdir(dir);
  assert.equal(files.length, 1);
  const record = await readFile(path.join(dir, files[0]), 'utf8');
  assert.match(record, /^[a-f0-9]{64}:[a-f0-9]{64}$/);
  assert.ok(!record.includes(f.identity.version));
  await f.interrupt('failed');
  live = false;
  await Promise.all([f.connect(), f.connect()]);
  assert.equal(stops, 1);
  assert.deepEqual(await readdir(dir), []);
});

test('immediate and deferred Codex version checks use Bash regardless of the login shell', async t => {
  let live = false;
  let stops = 0;
  const f = await ownedProxyFixture(t, { live: () => live, stopDaemon() { stops++; } });
  await f.connect();
  await f.restartCodex();
  assert.equal(stops, 1);
  assert.ok(f.versionCommands.length);
  const immediate = f.versionCommands.length;
  live = true;
  assert.deepEqual(await f.restartCodex(), { ok: true, deferred: true });
  await f.interrupt('failed');
  live = false;
  await f.connect();
  await f.afterTurnSettled();
  assert.equal(stops, 2);
  assert.ok(f.versionCommands.length > immediate);
  for (const command of f.versionCommands) assert.match(command, /^bash -c '[\s\S]+'$/);
});

for (const change of ['unchanged', 'replaced', 'deleted', 'superseded by managed login']) {
  test('with an empty managed login a deferred restart tracks the CLI login when ' + change, async t => {
    let live = true;
    let stops = 0;
    const f = await ownedProxyFixture(t, { live: () => live, stopDaemon() { stops++; } });
    const managed = path.join(f.profileDir, 'codex-home', 'auth.json');
    const cli = path.join(f.cliHome, 'auth.json');
    await mkdir(path.dirname(managed));
    await mkdir(f.cliHome);
    await writeFile(managed, '');
    await writeFile(cli, 'initial fixture');
    await f.connect();
    assert.deepEqual(await f.restartCodex(), { ok: true, deferred: true });
    await f.interrupt('disconnected');
    if (change === 'replaced') await writeFile(cli, 'replacement fixture');
    if (change === 'deleted') await rm(cli);
    if (change === 'superseded by managed login') await writeFile(managed, 'managed fixture');
    await f.restartHost();
    live = false;
    await f.connect();
    await f.afterTurnSettled();
    assert.equal(stops, change === 'unchanged' ? 1 : 0);
    assert.ok(!f.statuses.at(-1).codexRestartPending);
  });
}

test('replacing the local login invalidates the pending remote restart', async t => {
  let live = true;
  let stops = 0;
  const f = await ownedProxyFixture(t, { live: () => live, stopDaemon() { stops++; } });
  const dir = path.join(f.profileDir, 'codex-home');
  await mkdir(dir);
  const file = path.join(dir, 'auth.json');
  await writeFile(file, 'initial fixture');
  await f.connect();
  await f.restartCodex();
  await writeFile(file, 'replacement fixture');
  live = false;
  await f.afterTurnSettled();
  assert.equal(stops, 0);
  assert.ok(!f.statuses.at(-1).codexRestartPending);
});

test('a turn beginning at recovered Codex stop dispatch still prevents interruption', async t => {
  let live = true;
  let stops = 0;
  let start = true;
  const f = await ownedProxyFixture(t, {
    live: () => live, stopDaemon() { stops++; },
    beforeStop() { if (start) { live = true; start = false; } },
  });
  await f.connect();
  await f.restartCodex();
  await f.interrupt('disconnected');
  live = false;
  await f.connect();
  assert.equal(stops, 0);
  live = false;
  await f.afterTurnSettled();
  assert.equal(stops, 1);
});

test('Host startup waits until the running task state is available', async t => {
  let stops = 0;
  const f = await ownedProxyFixture(t, { stopDaemon() { stops++; } });
  await f.connect();
  f.identity.available = false;
  assert.deepEqual(await f.restartCodex(), { ok: true, deferred: true });
  await f.restartHost();
  assert.equal(stops, 0);
  f.identity.available = true;
  await f.connect();
  assert.equal(stops, 1);
});

test('directory reload discards a removed alias even if it later returns with the same key', async t => {
  let live = true;
  let stops = 0;
  const f = await ownedProxyFixture(t, { live: () => live, stopDaemon() { stops++; } });
  await f.connect();
  await f.restartCodex();
  await f.interrupt('disconnected');
  const snapshot = await f.reload();
  assert.equal(snapshot.diagnostic, null);
  live = false;
  await f.connect();
  assert.equal(stops, 0);
  assert.ok(!f.statuses.at(-1).codexRestartPending);
});

test('deferred restart reports only controlled transitions and recovers after invalid remote versions', async t => {
  let live = true;
  const f = await ownedProxyFixture(t, { live: () => live });
  await f.connect();
  await f.restartCodex();
  const version = f.identity.version;
  live = false;
  for (let i = 1; i <= 2; i++) {
    f.identity.version = 'private-auth-response';
    await f.connect();
    await f.afterTurnSettled();
    assert.deepEqual(f.warnings.filter(([op]) => op === 'ssh.codex.restart.restore'), Array(i).fill([
      'ssh.codex.restart.restore', { stage: 'verify', code: 'LOGIN_VERIFY_FAILED' },
    ]));
    f.identity.version = version;
    await f.afterTurnSettled();
    live = true;
    await f.restartCodex();
    live = false;
  }
});

test('a transient restart record read failure keeps the deferred Codex restart queued for the next settle', async t => {
  let live = true;
  let stops = 0;
  const f = await ownedProxyFixture(t, { live: () => live, stopDaemon() { stops++; } });
  await f.connect();
  assert.deepEqual(await f.restartCodex(), { ok: true, deferred: true });
  const dir = path.join(f.profileDir, 'ssh-codex-restarts');
  const [name] = await readdir(dir);
  const file = path.join(dir, name);
  const record = await readFile(file, 'utf8');
  await rm(file);
  await mkdir(file);
  await f.restartHost();
  const readFailure = () => f.warnings.some(([operation, context]) =>
    operation === 'ssh.codex.restart.restore' && context.stage === 'read');
  for (let i = 0; i < 200 && !readFailure(); i++) await setImmediate();
  assert.ok(readFailure());
  assert.equal(stops, 0);
  await rm(file, { recursive: true });
  await writeFile(file, record);
  live = false;
  await f.afterTurnSettled();
  assert.equal(stops, 1);
  assert.ok(!f.statuses.at(-1).codexRestartPending);
  assert.deepEqual(await readdir(dir), []);
});

test('SSH hydration replays a pending Codex restart to a newly attached renderer window', async t => {
  let live = true;
  const f = await ownedProxyFixture(t, { live: () => live, keepHostOnReload: true });
  await f.connect();
  assert.deepEqual(await f.restartCodex(), { ok: true, deferred: true });
  const deferred = f.statuses.length;
  await f.list();
  assert.equal(f.statuses.length, deferred + 1);
  assert.equal(f.statuses.at(-1).codexRestartPending, true);
  const listed = f.statuses.length;
  await f.reload();
  assert.equal(f.statuses.length, listed + 1);
  assert.equal(f.statuses.at(-1).codexRestartPending, true);
  live = false;
  await f.afterTurnSettled();
  assert.ok(!f.statuses.at(-1).codexRestartPending);
  const settled = f.statuses.length;
  await f.list();
  await f.reload();
  assert.equal(f.statuses.length, settled);
});
