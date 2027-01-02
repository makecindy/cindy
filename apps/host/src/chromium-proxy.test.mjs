import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import test, { mock } from 'node:test';
import { promisify } from 'node:util';
import ts from 'typescript';
import { startMemoryLog } from '../../desktop/src/main/process-monitor/memory-log.ts';
import { createHostServer } from './server.mjs';
import { resolveHostStartupOwner } from './auth/startup-owner.ts';
import { HostRefreshDeferredError, HostSessionMissingError } from './auth/refresh.mjs';
import { classifyHostStartFailureDetail, readTemporarySignInFailure } from './start-failure.ts';
import { createShutdownDrainRegistry } from './agent/shutdownDrainCore.ts';

import {
  ANSWER_WAIT_MS, ChromiumProxyUnavailableError, FIRST_BACKOFF_MS, PING_TIMEOUT_MS, START_TIMEOUT_MS, STOP_TIMEOUT_MS, WARMUP_WAIT_MS, createChromiumProxyHelper, helperEnv, helperUrl,
} from './chromium-proxy.ts';
import {
  getHostOutboundPathSnapshotFor, resolveHostOutboundProxy, startHostSystemProxySettings, useHostChromiumProxySession, useHostManualProxySettings, useHostSystemProxySettings,
} from './outbound-proxy.ts';

import { hostAuthFetch } from './auth-fetch.mjs';

const SERVE_STARTS_PROXY = 'proxyWarmup = startProxy();\n';
const PROXY_ENV_KEYS = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy'];
const savedEnv = Object.fromEntries(PROXY_ENV_KEYS.map(key => [key, process.env[key]]));
for (const key of PROXY_ENV_KEYS) delete process.env[key];
const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-chromium-proxy-'));
mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
test.after(() => {
  mock.timers.reset();
  useHostSystemProxySettings(null);
  for (const [key, value] of Object.entries(savedEnv)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  fs.rmSync(profileDir, { recursive: true, force: true });
});

function standIn(behaviour = {}) {
  const spawned = [];
  const spawnImpl = (binary, args, options) => {
    const child = new EventEmitter();
    child.pid = 4000 + spawned.length;
    child.args = args;
    child.options = options;
    child.signals = [];
    child.written = [];
    child.stdout = new PassThrough();
    child.send = value => child.stdout.write(`${JSON.stringify(value)}\n`);
    child.stdin = new Writable({
      write(chunk, _encoding, done) {
        for (const line of chunk.toString().split('\n').filter(Boolean)) {
          const message = JSON.parse(line);
          child.written.push(message);
          behaviour.onRequest?.(child, message);
        }
        done();
      },
      final(done) {
        child.stdinEnded = true;
        if (!behaviour.ignoreStdinEnd) queueMicrotask(() => child.exit());
        done();
      },
    });
    child.kill = (signal) => { child.signals.push(signal); return true; };
    child.exit = (code = null) => { if (!child.exited) { child.exited = true; child.emit('exit', code, null); } };
    spawned.push(child);
    behaviour.onSpawn?.(child);
    return child;
  };
  return { spawned, spawnImpl };
}

const ready = child => child.send({ ready: true, pid: child.pid });
const answer = result => (child, message) => { if (message.method === 'resolve') child.send({ id: message.id, result }); };
const helperFor = (spawnImpl) => createChromiumProxyHelper({ profileDir, spawnImpl, platform: 'darwin',
  assets: () => ({ binary: 'electron', script: 'worker.cjs' }) });

const ipcWorker = path.join(profileDir, 'ipc-worker.cjs');
fs.writeFileSync(ipcWorker, `
  const send = value => process.send(JSON.stringify(value));
  let first;
  process.on('disconnect', () => process.exit());
  process.on('message', line => {
    const request = JSON.parse(line);
    if (!first) { first = request; return; }
    send({ id: request.id, result: request.url });
    send({ id: first.id, result: first.url });
  });
  send({ ready: true, pid: process.pid });
`);
const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)); };

function track(promise) {
  const state = { settled: false, value: undefined, error: undefined };
  promise.then(value => { state.settled = true; state.value = value; }, error => { state.settled = true; state.error = error; });
  return state;
}

test('never an answer before the helper is ready: the resolution waits, within its limit, then gets Chromium\'s', async () => {
  const { spawned, spawnImpl } = standIn({ onRequest: answer('DIRECT') });
  const helper = helperFor(spawnImpl);
  const early = track(helper.resolveProxy('https://user:secret@api.example.test/v1?token=t#frag'));
  await settle();
  assert.equal(spawned.length, 1);
  assert.deepEqual(spawned[0].written, [], 'nothing is asked before ready');
  mock.timers.tick(ANSWER_WAIT_MS);
  await settle();
  assert.equal(early.settled, true);
  assert.equal(early.value, undefined, 'no answer before ready');
  assert.match(String(early.error?.message), /not ready yet/);

  ready(spawned[0]);
  await settle();
  spawned[0].written.length = 0;
  assert.equal(await helper.resolveProxy('https://user:secret@api.example.test/v1?token=t#frag'), 'DIRECT');
  assert.deepEqual(spawned[0].written, [{ id: 1, method: 'resolve', url: 'https://api.example.test/v1' }], 'no user info, query or fragment');
  assert.equal(helper.state(), 'ready');
});

test('the proxy helper client ignores unrelated stdout before ready and a reply', async () => {
  const noise = child => child.stdout.write('\r\nChromium startup output\r\n');
  const { spawnImpl } = standIn({
    onSpawn(child) { noise(child); ready(child); },
    onRequest(child, message) { noise(child); answer('PROXY 127.0.0.1:9')(child, message); },
  });
  const helper = helperFor(spawnImpl);
  try {
    assert.equal(await helper.resolveProxy('https://api.example.test/'), 'PROXY 127.0.0.1:9');
  } finally {
    await helper.close();
  }
});

test('a clean exit before ready falls back immediately and retries only after backoff', async () => {
  const { spawned, spawnImpl } = standIn();
  const helper = helperFor(spawnImpl);
  try {
    const warmup = track(startHostSystemProxySettings({ platform: 'win32', makeHelper: () => helper }));
    const upstream = 'https://exit-before-ready.example.test/';
    const first = track(resolveHostOutboundProxy(upstream));
    spawned[0].exit(0);
    await settle();
    assert.equal(warmup.settled, true);
    assert.ifError(warmup.error);
    assert.equal(first.settled, true);
    assert.ifError(first.error);
    assert.equal(first.value, null);
    assert.equal(getHostOutboundPathSnapshotFor([upstream]).kind, 'unknown');
    assert.equal(helper.state(), 'backoff');

    mock.timers.tick(FIRST_BACKOFF_MS - 1);
    await assert.rejects(helper.resolveProxy(upstream), /restarting/);
    assert.equal(spawned.length, 1);
    mock.timers.tick(1);
    const retry = track(helper.resolveProxy(upstream));
    assert.equal(spawned.length, 2);
    spawned[1].exit(0);
    await settle();
    assert.match(retry.error?.message ?? '', /helper exited/);
    mock.timers.tick(FIRST_BACKOFF_MS);
    await assert.rejects(helper.resolveProxy(upstream), /restarting/);
    assert.equal(spawned.length, 2, 'a second early exit doubles the backoff');
  } finally {
    await helper.close();
  }
});

test('the Windows transport pairs out-of-order replies over Node IPC', { timeout: 5000 }, async t => {
  let child;
  const helper = createChromiumProxyHelper({ profileDir, platform: 'win32',
    spawnImpl: (binary, args, options) => { child = spawn(binary, args, { ...options, signal: AbortSignal.timeout(3500) }); return child; },
    assets: () => ({ binary: process.execPath, script: ipcWorker }) });
  t.after(() => helper.close());
  const first = 'https://ipc-first.example.test/path';
  const second = 'https://ipc-second.example.test/other';
  const replies = Promise.all([helper.resolveProxy(first), helper.resolveProxy(second)]);
  child.ref();
  assert.deepEqual(await replies, [first, second]);
});

test('the Windows IPC channel allows a short Host to exit after warmup or close', { timeout: 32_000 }, async () => {
  const source = `
    import { createChromiumProxyHelper } from ${JSON.stringify(new URL('./chromium-proxy.ts', import.meta.url).href)};
    const [script, profileDir, action] = process.argv.slice(1);
    const helper = createChromiumProxyHelper({ profileDir, platform: 'win32',
      assets: () => ({ binary: process.execPath, script }) });
    await helper.warmUp();
    if (helper.state() !== 'ready') throw new Error('fixture did not become ready');
    if (action === 'close') await helper.close();
    console.log(helper.state());
  `;
  const run = promisify(execFile);
  for (const [action, expected] of [['warmup', 'ready'], ['close', 'stopped']]) {
    const exit = new AbortController();
    const result = run(process.execPath, ['--import', 'tsx',
      '--import', new URL('./loaders/register-raw.mjs', import.meta.url).href,
      '--input-type=module', '-e', source, ipcWorker, profileDir, action],
    { signal: AbortSignal.any([AbortSignal.timeout(15_000), exit.signal]) });

    let exitDeadline;
    const abort = () => exit.abort(new Error(`${action}: the short Host reported its final state but did not exit`));
    result.child.stdout.once('data', () => {
      exitDeadline = AbortSignal.timeout(3500);
      exitDeadline.addEventListener('abort', abort, { once: true });
    });
    try {
      const { stdout } = await result;
      assert.equal(stdout.trim(), expected);
    } catch (error) {
      if (exit.signal.aborted) throw exit.signal.reason;
      throw error;
    } finally {
      exitDeadline?.removeEventListener('abort', abort);
    }
  }
});

test('started on demand: not with proxy environment variables, not for static macOS settings, at the first need on Windows', async () => {
  const { spawned, spawnImpl } = standIn({ onSpawn: ready, onRequest: answer('PROXY 10.9.9.9:8080') });
  const helper = helperFor(spawnImpl);
  assert.equal(spawned.length, 0, 'creating the helper starts nothing');

  useHostChromiumProxySession(helper);
  process.env.HTTPS_PROXY = 'http://127.0.0.1:3128';
  try {
    mock.timers.tick(40_000);
    assert.equal(await resolveHostOutboundProxy('https://env.example.test/'), 'http://127.0.0.1:3128');
  } finally { delete process.env.HTTPS_PROXY; }
  assert.equal(spawned.length, 0, 'proxy environment variables come first; no helper');

  const STATIC = '<dictionary> {\n  HTTPSEnable : 1\n  HTTPSProxy : 10.0.0.2\n  HTTPSPort : 3129\n}\n';
  useHostSystemProxySettings(async () => STATIC, helper);
  mock.timers.tick(40_000);
  assert.equal(await resolveHostOutboundProxy('https://static.example.test/'), 'http://10.0.0.2:3129');
  assert.equal(spawned.length, 0, 'static macOS settings: the 28b reading, no helper');

  for (const extra of ['  ProxyAutoConfigEnable : 1\n  ProxyAutoConfigURLString : http://pac.example.test/proxy.pac\n', '  ProxyAutoDiscoveryEnable : 1\n']) {
    useHostSystemProxySettings(async () => STATIC.replace('<dictionary> {\n', `<dictionary> {\n${extra}`), helper);
    mock.timers.tick(40_000);
    assert.equal(await resolveHostOutboundProxy(`https://dynamic-${spawned.length}.example.test/`), 'http://10.9.9.9:8080', extra);
  }
  assert.equal(spawned.length, 1, 'PAC and auto-discovery ask Chromium, through one helper');

  useHostChromiumProxySession(helper);
  mock.timers.tick(40_000);
  assert.equal(await resolveHostOutboundProxy('https://windows.example.test/'), 'http://10.9.9.9:8080');
  assert.equal(spawned.length, 1, 'the helper stays running');
  await helper.close();
});

test('the first login reaches the PAC proxy after a three-second cold start', async t => {
  const seen = [];
  const proxy = createServer((req, res) => {
    seen.push([req.method, req.url]);
    res.end('via PAC');
  });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { proxy.closeAllConnections(); proxy.close(resolve); }));
  const { spawnImpl, spawned } = standIn({
    onRequest: answer(`PROXY 127.0.0.1:${proxy.address().port}`),
  });
  const helper = helperFor(spawnImpl);
  t.after(() => helper.close());
  const url = 'http://cold-auth.example.test/v1/session/refresh';
  const startup = track(startHostSystemProxySettings({ platform: 'darwin', makeHelper: () => helper,
    readSettings: async () => '<dictionary> {\n  ProxyAutoConfigEnable : 1\n  ProxyAutoConfigURLString : http://pac.example.test/proxy.pac\n}\n',
  }));
  await settle();
  assert.equal(spawned.length, 1, 'start before any network request');
  mock.timers.tick(2999);
  await settle();
  assert.equal(startup.settled, false, 'startup must wait for the cold PAC');
  assert.deepEqual(spawned[0].written, []);
  mock.timers.tick(1);
  ready(spawned[0]);
  await settle();
  assert.equal(startup.settled, true);
  assert.ifError(startup.error);
  const response = await hostAuthFetch(url, { method: 'POST' });
  assert.equal(await response.text(), 'via PAC');
  assert.deepEqual(seen, [['POST', url]]);
});

function launchPreparation(args, ports) {
  const source = fs.readFileSync(new URL('./main.ts', import.meta.url), 'utf8');
  const preparation = source.slice(source.indexOf('const command ='), source.indexOf("if (command === 'providers') {"));
  const body = ts.transpileModule(preparation, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const values = { process: { argv: ['node', 'main.ts', ...args] }, console, warmHostSystemCaInBackground: async () => false, ...ports };
  new Function(...Object.keys(values), body)(...Object.values(values));
}

test('no way of starting Host for a profile starts the helper before its checks, and only login and pi start it at once', () => {
  const phases = ['coordinate', 'preflight', 'start', 'check', 'one-added-later'].map(phase => ['serve', `--managed-handover=${phase}`]);
  for (const args of [[], ['serve'], ['serve', '--handover-to-host'], ...phases, ['login'], ['pi'], ['status']]) {
    const calls = [];
    launchPreparation(args, {
      startHostSystemProxySettings: async () => { calls.push('helper'); },
      useHostManualProxySettings: () => { calls.push('manual settings'); },
    });
    const expected = args.length === 0 || args[0] === 'serve' ? ['manual settings'] : args[0] === 'status' ? [] : ['helper'];
    assert.deepEqual(calls, expected, args.join(' '));
  }
});

test('macOS uses its manual proxy settings until the helper is started, then what the helper finds', async t => {
  const { spawned, spawnImpl } = standIn({ onRequest: answer('PROXY 127.0.0.1:3130') });
  const helper = helperFor(spawnImpl);
  t.after(() => helper.close());
  const readSettings = async () => '<dictionary> {\n  HTTPSEnable : 1\n  HTTPSProxy : 127.0.0.1\n  HTTPSPort : 3129\n  ProxyAutoDiscoveryEnable : 1\n}\n';
  useHostManualProxySettings('darwin', readSettings);
  assert.equal(await resolveHostOutboundProxy('https://before-the-checks.example.test/'), 'http://127.0.0.1:3129');
  assert.equal(spawned.length, 0);
  const started = track(startHostSystemProxySettings({ platform: 'darwin', readSettings, makeHelper: () => helper }));
  await settle();
  ready(spawned[0]);
  await settle();
  assert.equal(started.settled, true);
  assert.equal(await resolveHostOutboundProxy('https://after-the-checks.example.test/'), 'http://127.0.0.1:3130');
});

function launchServe(t, {
  startHostSystemProxySettings,
  resolveAccountUser,
  warn,
  warmHostSystemCaInBackground = () => Promise.resolve(false),
  ...more
}) {
  const server = createHostServer({ token: 'fixture-token' });
  const listen = server.listen.bind(server);
  server.listen = (port, host, onListening) => listen(port, host, () => setImmediate(() => {
    if (server.listening) onListening();
  }));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));

  const source = fs.readFileSync(new URL('./main.ts', import.meta.url), 'utf8');
  const preparation = source.slice(source.indexOf('const command ='), source.indexOf("if (command === 'providers') {"));
  const listener = source.slice(source.indexOf("server.on('error'"), source.indexOf('let shuttingDown ='));
  const ports = {
    server, PORT: 0, profileDir, instanceId: 'fixture', account: {}, runtime: {}, shuttingDown: false,
    profileOccupancy: { admission: null }, apiToken: 'fixture-token', listenForCutoverClient: async () => () => {},
    migrationProgress: { finish() {} },
    process: { argv: ['node', 'main.ts', 'serve'], env: {}, stdout: { write() {} }, memoryUsage: process.memoryUsage },
    createLogger: () => ({ info() {}, warn }),
    startHostProcessPriority: () => ({ stop() {} }),
    startMemoryLog(options) {
      const stop = startMemoryLog(options);
      t.after(stop);
      return stop;
    },
    console: { log() {}, warn, error() {} }, resolveHostRegion() {}, publishHostEndpoint() {}, resolveHostDataDir: () => profileDir,
    ownerBackgroundDrain: createShutdownDrainRegistry(),
    resolveHostMacLoginSession: async () => '',
    cleanExpiredSessionImageTransfers: async () => undefined,
    resolveHostAppDataDir: () => profileDir,
    discoverHostOwner: () => ({}), readAdoptedSessionState: async () => ({ authenticated: true, realm: 'global' }),
    resolveHostStartupOwner, createDesktopScanner: () => async () => [],
    localModeCutover: null, localAdmission: null, hasLocalModeTransition: () => false, readsLocalStartup: () => false,
    configureUserDataDir() {}, configureAppDataDir() {},
    reconcileHostSkillProjectionOwner: async () => undefined,
    warnIfNoAgentBinaries() {}, harnessBinaries: { status: () => ({}) },
    startHostSystemProxySettings, useHostManualProxySettings, resolveAccountUser,
    warmHostSystemCaInBackground,
    unattended: undefined, hostRemoteDesktop: undefined, stop() {},
    disposeOwnerRuntime() {}, commitVolatileAppSession() {}, classifyHostStartFailure() {}, classifyHostStartFailureDetail() {},
    isHostProfileHeldSync: () => false, ...more,
  };
  const body = ts.transpileModule(`return async () => {
    let startup, removeEndpoint;
    ${preparation}
    ${SERVE_STARTS_PROXY}
    ${listener}
    return () => startup;
  }`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const launch = new Function(...Object.keys(ports), body)(...Object.values(ports));
  return { server, listening: launch() };
}

test('serve answers health before the cold PAC is ready and sends its first login through the proxy', async t => {
  const seen = [];
  const proxy = createServer((req, res) => { seen.push(req.url); res.end('via PAC'); });
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { proxy.closeAllConnections(); proxy.close(resolve); }));
  const { spawned, spawnImpl } = standIn({ onRequest: answer(`PROXY 127.0.0.1:${proxy.address().port}`) });
  const helper = helperFor(spawnImpl);
  t.after(() => helper.close());
  const loginUrl = 'http://listen-first.example.test/v1/session/refresh';
  let loginStarted = false;
  let caWarmupCalls = 0;
  const { server, listening } = launchServe(t, {
    startHostSystemProxySettings: () => startHostSystemProxySettings({ platform: 'win32', makeHelper: () => helper }),
    warmHostSystemCaInBackground: () => {
      caWarmupCalls += 1;
      return new Promise(() => {});
    },
    resolveAccountUser: async () => {
      loginStarted = true;
      const response = await hostAuthFetch(loginUrl, { method: 'POST' });
      await response.text();
      return null;
    },
  });
  await settle();
  assert.equal(caWarmupCalls, 1, 'serve must start system CA warmup once');
  assert.ok(server.listening, 'serve must listen while proxy and system CA warmups are still pending');
  const startup = await listening;
  const health = await fetch(`http://127.0.0.1:${server.address().port}/health`);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).service, 'cindy-host');
  mock.timers.tick(2999);
  await settle();
  assert.equal(loginStarted, false);
  assert.deepEqual(spawned[0].written, [], 'no proxy resolution for login yet');
  assert.deepEqual(seen, []);
  mock.timers.tick(1);
  ready(spawned[0]);
  await startup();
  assert.deepEqual(seen, [loginUrl]);
});

test('serve keeps listening and continues startup after proxy warmup rejects', async t => {
  const warnings = [];
  let loginRoute;
  let caWarmupCalls = 0;
  const { server, listening } = launchServe(t, {
    startHostSystemProxySettings: () => startHostSystemProxySettings({
      platform: 'darwin',
      makeHelper: () => { throw new TypeError('private profile path'); },
      readSettings: async () => '<dictionary> {\n  HTTPSEnable : 1\n  HTTPSProxy : 127.0.0.1\n  HTTPSPort : 3129\n}\n',
    }),
    warmHostSystemCaInBackground: () => {
      caWarmupCalls += 1;
      return Promise.resolve(false);
    },
    resolveAccountUser: async () => {
      loginRoute = await resolveHostOutboundProxy('https://warmup-error.example.test/');
      return null;
    },
    warn: (...args) => warnings.push(args),
  });
  const startup = await listening;
  await settle();
  assert.equal(caWarmupCalls, 1);
  assert.ok(server.listening);
  await startup();
  assert.equal(loginRoute, 'http://127.0.0.1:3129', 'startup reached login using the static fallback');
  assert.deepEqual(warnings, [['[host] system proxy warmup failed:', 'TypeError']]);
});

test('serve answers health and continues startup when system CA warmup rejects', async t => {
  const warnings = [];
  let caWarmupCalls = 0;
  let loginReached = false;
  const { server, listening } = launchServe(t, {
    startHostSystemProxySettings: async () => undefined,
    warmHostSystemCaInBackground: () => {
      caWarmupCalls += 1;
      return Promise.reject(new TypeError('ca warmup failed'));
    },
    resolveAccountUser: async () => {
      loginReached = true;
      return null;
    },
    warn: (...args) => warnings.push(args),
  });
  const startup = await listening;
  await settle();
  assert.equal(caWarmupCalls, 1);
  assert.ok(server.listening);
  const health = await fetch(`http://127.0.0.1:${server.address().port}/health`);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).service, 'cindy-host');
  await startup();
  assert.equal(loginReached, true);
  assert.deepEqual(warnings, [['[host] system CA warmup failed:', 'TypeError']]);
});

test('remote desktop loses its permission when the sign-in is known to be gone, and keeps it when that is not known', async t => {
  const start = async (resolveAccountUser, isHostProfileHeldSync = () => false) => {
    const calls = [];
    const { listening } = launchServe(t, {
      startHostSystemProxySettings: async () => undefined, resolveAccountUser, warn() {}, isHostProfileHeldSync,
      hostRemoteDesktop: { start: async () => { calls.push('start'); }, revoke: async () => { calls.push('revoke'); } },
      retireRemoteDaemon: async () => undefined, startupRetry: { isRunning: () => false },
      retryStartWhenReachable() {}, classifyHostStartFailureDetail, readTemporarySignInFailure,
    });
    const startup = await listening;
    await settle();
    await startup();
    return calls;
  };
  const ended = async () => { throw new HostSessionMissingError(); };
  assert.deepEqual(await start(async () => null), ['revoke']);
  assert.deepEqual(await start(ended), ['revoke']);
  assert.deepEqual(await start(async () => { throw new HostRefreshDeferredError('offline', { networkFailure: true }); }), ['start']);
  assert.deepEqual(await start(async () => { throw new HostRefreshDeferredError('busy', { status: 503 }); }), ['start']);
  assert.deepEqual(await start(async () => { throw new Error('unexpected'); }), ['start']);
  assert.deepEqual(await start(ended, () => true), ['start'], 'a desktop that holds the profile looks after its own permission');
});

test('startup continues at the warmup deadline with the first route unknown', async t => {
  const { spawnImpl, spawned } = standIn();
  const helper = helperFor(spawnImpl);
  t.after(() => helper.close());
  const startup = track(startHostSystemProxySettings({ platform: 'win32', makeHelper: () => helper }));
  await settle();
  assert.equal(spawned.length, 1);
  mock.timers.tick(WARMUP_WAIT_MS - 1);
  await settle();
  assert.equal(startup.settled, false);
  mock.timers.tick(1);
  await settle();
  assert.equal(startup.settled, true, 'startup continued at its own deadline');
  assert.ifError(startup.error);
  const upstream = 'https://auth-timeout.example.test';
  const first = track(resolveHostOutboundProxy(upstream));
  await settle();
  mock.timers.tick(ANSWER_WAIT_MS);
  await settle();
  assert.equal(first.settled, true);
  assert.equal(first.value, null);
  assert.equal(getHostOutboundPathSnapshotFor([upstream]).kind, 'unknown');
  assert.equal(helper.state(), 'starting', 'a slow PAC can still finish within the independent start watchdog');
});

test('startup skips the helper for proxy variables or static macOS settings', async t => {
  const { spawnImpl, spawned } = standIn();
  const helper = helperFor(spawnImpl);
  t.after(() => helper.close());
  let reads = 0;
  const ports = { makeHelper: () => helper, readSettings: async () => { reads++; return '<dictionary> {\n}\n'; } };
  process.env.HTTPS_PROXY = 'http://127.0.0.1:9';
  try {
    for (const platform of ['win32', 'darwin']) await startHostSystemProxySettings({ ...ports, platform });
  } finally { delete process.env.HTTPS_PROXY; }
  assert.equal(reads, 0);
  await startHostSystemProxySettings({ ...ports, platform: 'darwin' });
  assert.equal(reads, 1);
  assert.equal(spawned.length, 0);
});

test('every wait is bounded: a helper that never gets ready is stopped and started again after a growing backoff', async () => {
  const { spawned, spawnImpl } = standIn();
  const helper = helperFor(spawnImpl);
  const first = track(helper.resolveProxy('https://slow.example.test/'));
  await settle();
  mock.timers.tick(ANSWER_WAIT_MS - 1);
  await settle();
  assert.equal(first.settled, false);
  mock.timers.tick(1);
  await settle();
  assert.equal(first.settled, true, 'settled at the limit');
  assert.ok(first.error, 'rejected, so the caller falls back');

  mock.timers.tick(START_TIMEOUT_MS);
  await settle();
  assert.equal(spawned[0].stdinEnded, true, 'stopped by its handle');
  assert.equal(helper.state(), 'backoff');
  await assert.rejects(helper.resolveProxy('https://slow.example.test/'), /restarting/);
  assert.equal(spawned.length, 1, 'no start during the backoff');

  mock.timers.tick(FIRST_BACKOFF_MS);
  const second = track(helper.resolveProxy('https://slow.example.test/'));
  await settle();
  assert.equal(spawned.length, 2, 'started again after the backoff');
  mock.timers.tick(START_TIMEOUT_MS);
  await settle();
  assert.equal(second.settled, true);
  mock.timers.tick(FIRST_BACKOFF_MS);
  await assert.rejects(helper.resolveProxy('https://slow.example.test/'), /restarting/, 'the backoff doubled');
  await helper.close();
});

test('while the helper has no answer: macOS falls back to the static reading, Windows goes direct and is recorded unknown', async () => {
  const { spawned, spawnImpl } = standIn({ onSpawn: ready, onRequest: answer('PROXY 10.9.9.9:8080') });
  const helper = helperFor(spawnImpl);
  useHostChromiumProxySession(helper);
  mock.timers.tick(40_000);
  assert.equal(await resolveHostOutboundProxy('https://before-crash.example.test/'), 'http://10.9.9.9:8080');
  spawned[0].exit();
  await settle();
  assert.equal(helper.state(), 'backoff');

  assert.equal(await resolveHostOutboundProxy('https://windows-crash.example.test/'), null);
  const { at: _at, ...snapshot } = getHostOutboundPathSnapshotFor(['https://windows-crash.example.test']);
  assert.deepEqual(snapshot, { source: 'system', kind: 'unknown', reason: 'resolve_failed', upstream: 'https://windows-crash.example.test' });

  useHostSystemProxySettings(async () => '<dictionary> {\n  ProxyAutoDiscoveryEnable : 1\n  HTTPSEnable : 1\n  HTTPSProxy : 10.0.0.2\n  HTTPSPort : 3129\n}\n', helper);
  assert.equal(await resolveHostOutboundProxy('https://mac-crash.example.test/'), 'http://10.0.0.2:3129');
  await helper.close();
});

test('closed by its handle: stdin first, then SIGTERM, then SIGKILL; nothing starts afterwards', async () => {
  const { spawned, spawnImpl } = standIn({ onSpawn: ready, onRequest: answer('DIRECT'), ignoreStdinEnd: true });
  const helper = helperFor(spawnImpl);
  await helper.resolveProxy('https://close.example.test/');
  const closing = helper.close();
  assert.equal(spawned[0].stdinEnded, true);
  mock.timers.tick(500);
  assert.deepEqual(spawned[0].signals, ['SIGTERM']);
  mock.timers.tick(1000);
  assert.deepEqual(spawned[0].signals, ['SIGTERM', 'SIGKILL']);
  spawned[0].exit();
  await closing;
  await assert.rejects(helper.resolveProxy('https://close.example.test/'), /stopped/);
  assert.equal(spawned.length, 1);
});

test('close finishes at its deadline when the worker emits neither exit nor error', async () => {
  const { spawned, spawnImpl } = standIn({ onSpawn: ready, ignoreStdinEnd: true });
  const helper = helperFor(spawnImpl);
  await helper.warmUp();
  const closing = track(helper.close());
  mock.timers.tick(STOP_TIMEOUT_MS - 1);
  await settle();
  assert.deepEqual(spawned[0].signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(closing.settled, false);
  mock.timers.tick(1);
  await settle();
  assert.equal(closing.settled, true);
  assert.ifError(closing.error);
  await assert.rejects(helper.resolveProxy('https://closed.example.test/'), /stopped/);
  assert.equal(spawned.length, 1);
});

test('the helper\'s environment and command line carry nothing of the Host\'s configuration', () => {
  const env = helperEnv('/tmp/profile/proxy-helper', {
    OPENAI_API_KEY: 'fixture-key', GH_TOKEN: 'fixture-token', HTTPS_PROXY: 'http://user:pass@proxy.test',
    PATH: '/bin', XDT_OFFICIAL_SHARED_PROFILE: '/should/not/leak', CINDY_HOST_DATA_DIR: '/leak', cindy_lower: 'leak',
    CINDY_PROXY_WORKER_TEST_CONFIG: '{"mode":"direct"}', NODE_OPTIONS: '--inspect', ELECTRON_RUN_AS_NODE: '1',
  });
  assert.deepEqual(env, { PATH: '/bin', CINDY_PROXY_WORKER_PROFILE: '/tmp/profile/proxy-helper' });
  assert.equal(helperUrl('wss://a:b@relay.example.test:8443/socket?key=k'), 'wss://relay.example.test:8443/socket');
});

function win32StandIn(behaviour = {}) {
  const spawned = [];
  const spawnImpl = (binary, args, options) => {
    const child = new EventEmitter();
    child.pid = 5000 + spawned.length;
    child.args = args;
    child.options = options;
    child.connected = true;
    child.signals = [];
    child.sent = [];
    child.disconnects = 0;
    child.refs = 0;
    child.unrefs = 0;
    child.channel = { unref() { child.channelUnrefed = true; } };
    child.ref = () => { child.refs += 1; return child; };
    child.unref = () => { child.unrefs += 1; return child; };
    child.send = (line, done) => {
      const parsed = JSON.parse(line);
      child.sent.push(parsed);
      if (behaviour.onSend) return behaviour.onSend(child, parsed, done);
      done?.(null);
      return true;
    };
    child.disconnect = () => {
      child.disconnects += 1;
      child.connected = false;
      if (behaviour.onDisconnect) {
        behaviour.onDisconnect(child);
        return;
      }
      if (!behaviour.ignoreDisconnect) queueMicrotask(() => child.emit('disconnect'));
    };
    child.kill = (signal) => {
      child.signals.push(signal);
      if (behaviour.onKill) return behaviour.onKill(child, signal);
      return true;
    };
    child.ready = () => child.emit('message', JSON.stringify({ ready: true, pid: child.pid }));
    child.reply = (id, result) => child.emit('message', JSON.stringify({ id, result }));
    child.exit = (code = null) => {
      if (!child.exited) {
        child.exited = true;
        child.connected = false;
        child.emit('exit', code, null);
      }
    };
    spawned.push(child);
    behaviour.onSpawn?.(child);
    return child;
  };
  return { spawned, spawnImpl };
}

test('Windows close waits for an in-flight start-timeout teardown and survives throwing disconnect or kill', async () => {
  const { spawned, spawnImpl } = win32StandIn({
    ignoreDisconnect: true,
    onDisconnect() { throw new Error('EPIPE'); },
    onKill(_child, signal) { if (signal === 'SIGTERM') throw new Error('EPERM'); return true; },
  });
  const helper = createChromiumProxyHelper({
    profileDir, platform: 'win32', spawnImpl,
    assets: () => ({ binary: 'electron', script: 'worker.cjs' }),
  });
  const warm = track(helper.warmUp());
  await settle();
  assert.equal(spawned.length, 1);

  mock.timers.tick(START_TIMEOUT_MS);
  await settle();
  assert.equal(helper.state(), 'backoff');
  assert.equal(spawned[0].disconnects, 1);
  assert.equal(warm.settled, true);

  const closing = track(helper.close());
  await settle();
  assert.equal(closing.settled, false, 'close must wait for the timed-out worker teardown');
  assert.ok(spawned[0].refs >= 1);

  mock.timers.tick(500);
  await settle();
  assert.deepEqual(spawned[0].signals, ['SIGTERM']);
  assert.equal(closing.settled, false);

  mock.timers.tick(1000);
  await settle();
  assert.deepEqual(spawned[0].signals, ['SIGTERM', 'SIGKILL']);
  spawned[0].exit(0);
  await settle();
  assert.equal(closing.settled, true);
  assert.ifError(closing.error);
});

test('Windows close immediately aborts hung warmup and in-flight requests without dispatching stale work', async () => {
  const { spawned, spawnImpl } = win32StandIn({ ignoreDisconnect: true });
  const helper = createChromiumProxyHelper({
    profileDir, platform: 'win32', spawnImpl,
    assets: () => ({ binary: 'electron', script: 'worker.cjs' }),
  });

  const warm = track(helper.warmUp());
  const waitingReady = track(helper.resolveProxy('https://waiting-ready.example.test/'));
  await settle();
  assert.equal(warm.settled, false);
  assert.equal(waitingReady.settled, false);

  const closing = track(helper.close());
  await settle();
  assert.equal(warm.settled, true, 'warmUp settles immediately when closed');
  assert.ifError(warm.error);
  assert.equal(waitingReady.settled, true, 'pending ready waiter rejects immediately when closed');
  assert.ok(waitingReady.error instanceof ChromiumProxyUnavailableError);
  assert.match(waitingReady.error.message, /stopped/);
  assert.deepEqual(spawned[0].sent, []);

  mock.timers.tick(STOP_TIMEOUT_MS);
  await settle();
  assert.equal(closing.settled, true);
  assert.ifError(closing.error);

  const readyRig = win32StandIn({ ignoreDisconnect: true, onSend() {} });
  const readyHelper = createChromiumProxyHelper({
    profileDir, platform: 'win32', spawnImpl: readyRig.spawnImpl,
    assets: () => ({ binary: 'electron', script: 'worker.cjs' }),
  });
  const readyWarm = readyHelper.warmUp();
  readyRig.spawned[0].ready();
  await readyWarm;

  const inflight = track(readyHelper.resolveProxy('https://inflight-close.example.test/'));
  await settle();
  assert.equal(inflight.settled, false);

  const closingReady = track(readyHelper.close());
  await settle();
  assert.equal(inflight.settled, true, 'in-flight request rejects immediately when closed');
  assert.ok(inflight.error instanceof ChromiumProxyUnavailableError);
  assert.match(inflight.error.message, /stopped/);

  mock.timers.tick(STOP_TIMEOUT_MS);
  await settle();
  assert.equal(closingReady.settled, true);
  assert.ifError(closingReady.error);
});

test('Windows IPC fails fast when channel is disconnected or send throws synchronously without leaking timers', async () => {
  const { spawned, spawnImpl } = win32StandIn({
    ignoreDisconnect: true,
    onSend(_child, _message, _done) {
      throw new Error('ERR_IPC_CHANNEL_CLOSED');
    },
  });
  const helper = createChromiumProxyHelper({
    profileDir, platform: 'win32', spawnImpl,
    assets: () => ({ binary: 'electron', script: 'worker.cjs' }),
  });
  const warm = helper.warmUp();
  spawned[0].ready();
  await warm;

  const first = track(helper.resolveProxy('https://sync-throw.example.test/'));
  await settle();
  assert.equal(first.settled, true);
  assert.ok(first.error instanceof ChromiumProxyUnavailableError);
  assert.match(first.error.message, /write failed/);
  assert.equal(helper.state(), 'backoff');
  assert.equal(spawned[0].sent.length, 1);

  spawned[0].exit(0);
  mock.timers.tick(FIRST_BACKOFF_MS);
  await settle();

  let disconnectedSendCalls = 0;
  const disconnectedRig = win32StandIn({
    ignoreDisconnect: true,
    onSend() { disconnectedSendCalls += 1; },
  });
  const disconnectedHelper = createChromiumProxyHelper({
    profileDir, platform: 'win32',
    assets: () => ({ binary: 'electron', script: 'worker.cjs' }),
    spawnImpl: disconnectedRig.spawnImpl,
  });
  const warmDisconnected = disconnectedHelper.warmUp();
  disconnectedRig.spawned[0].ready();
  await warmDisconnected;
  disconnectedRig.spawned[0].connected = false;

  const disconnected = track(disconnectedHelper.resolveProxy('https://disconnected.example.test/'));
  await settle();
  assert.equal(disconnected.settled, true);
  assert.ok(disconnected.error instanceof ChromiumProxyUnavailableError);
  assert.match(disconnected.error.message, /write failed/);
  assert.equal(disconnectedSendCalls, 0);
  assert.equal(disconnectedHelper.state(), 'backoff');

  disconnectedRig.spawned[0].exit(0);
  await helper.close();
  await disconnectedHelper.close();
});

test('Windows concurrent request timeouts coalesce into a single ping and stop probing on close', async () => {
  const { spawned, spawnImpl } = win32StandIn({
    ignoreDisconnect: true,
    onSend() {},
  });
  const helper = createChromiumProxyHelper({
    profileDir, platform: 'win32', spawnImpl,
    assets: () => ({ binary: 'electron', script: 'worker.cjs' }),
  });
  const warm = helper.warmUp();
  spawned[0].ready();
  await warm;

  const reqA = track(helper.resolveProxy('https://timeout-a.example.test/'));
  const reqB = track(helper.resolveProxy('https://timeout-b.example.test/'));
  await settle();
  mock.timers.tick(ANSWER_WAIT_MS);
  await settle();
  assert.equal(reqA.settled, true);
  assert.equal(reqB.settled, true);
  assert.match(reqA.error?.message ?? '', /no answer in time/);
  assert.match(reqB.error?.message ?? '', /no answer in time/);

  const pings = spawned[0].sent.filter(item => item.method === 'ping');
  assert.equal(pings.length, 1, 'concurrent timeouts must coalesce into one health ping');

  const closing = track(helper.close());
  mock.timers.tick(PING_TIMEOUT_MS);
  await settle();
  assert.equal(closing.settled, true);
  assert.equal(helper.state(), 'stopped');
  assert.equal(spawned[0].sent.filter(item => item.method === 'ping').length, 1);
});

test('Windows close keeps teardown alive and releases child ref when kill emits a non-exit error', async () => {
  const { spawned, spawnImpl } = win32StandIn({
    ignoreDisconnect: true,
    onKill(child, signal) {
      if (signal === 'SIGTERM' || signal === 'SIGKILL') {
        child.emit('error', Object.assign(new Error(`kill ${signal} EPERM`), { code: 'EPERM' }));
      }
      return true;
    },
  });
  const helper = createChromiumProxyHelper({
    profileDir, platform: 'win32', spawnImpl,
    assets: () => ({ binary: 'electron', script: 'worker.cjs' }),
  });
  const warm = track(helper.warmUp());
  await settle();
  const initialUnrefs = spawned[0].unrefs;

  mock.timers.tick(START_TIMEOUT_MS);
  await settle();
  assert.equal(warm.settled, true);

  const closing = track(helper.close());
  await settle();
  assert.equal(closing.settled, false);
  assert.ok(spawned[0].refs >= 1);

  mock.timers.tick(500);
  await settle();
  assert.deepEqual(spawned[0].signals, ['SIGTERM']);
  assert.equal(closing.settled, false, 'non-exit error must not settle teardown before SIGKILL/deadline');

  mock.timers.tick(1000);
  await settle();
  assert.deepEqual(spawned[0].signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(closing.settled, false);

  mock.timers.tick(STOP_TIMEOUT_MS - 1500);
  await settle();
  assert.equal(closing.settled, true);
  assert.ifError(closing.error);
  assert.ok(spawned[0].unrefs > initialUnrefs, 'close must release child ref before returning');
});

test('Windows IPC write exceptions preserve throttled sanitized diagnostics without leaking raw messages', async () => {
  const warnings = [];
  let mode = 'sync-throw';
  const { spawned, spawnImpl } = win32StandIn({
    ignoreDisconnect: true,
    onSend(_child, _message, done) {
      if (mode === 'sync-throw') {
        throw Object.assign(new Error('sensitive https://user:secret@proxy.internal/token'), {
          code: 'ERR_IPC_CHANNEL_CLOSED',
        });
      }
      queueMicrotask(() => done?.(Object.assign(new Error('raw pipe secret detail'), { code: 'EPIPE' })));
      return true;
    },
  });
  const helper = createChromiumProxyHelper({
    profileDir, platform: 'win32', spawnImpl,
    assets: () => ({ binary: 'electron', script: 'worker.cjs' }),
    logger: { warn(message, context) { warnings.push({ message, context }); } },
  });

  const warm1 = helper.warmUp();
  spawned[0].ready();
  await warm1;

  const first = track(helper.resolveProxy('https://diag-sync.example.test/'));
  await settle();
  assert.equal(first.settled, true);
  assert.ok(first.error instanceof ChromiumProxyUnavailableError);
  assert.match(first.error.message, /write failed/);
  assert.doesNotMatch(first.error.message, /secret|proxy\.internal/);
  assert.equal(warnings.length, 1);
  assert.deepEqual(warnings[0].context, {
    reason: 'write failed',
    phase: 'write-sync',
    code: 'ERR_IPC_CHANNEL_CLOSED',
  });
  assert.doesNotMatch(JSON.stringify(warnings[0]), /secret|proxy\.internal/);

  spawned[0].exit(0);
  mock.timers.tick(FIRST_BACKOFF_MS);
  await settle();

  mode = 'async-callback';
  const secondA = track(helper.resolveProxy('https://diag-cb-a.example.test/'));
  const secondB = track(helper.resolveProxy('https://diag-cb-b.example.test/'));
  await settle();
  spawned[1].ready();
  await settle();
  assert.equal(secondA.settled, true);
  assert.equal(secondB.settled, true);
  assert.match(secondA.error?.message ?? '', /write failed/);
  assert.match(secondB.error?.message ?? '', /write failed/);
  assert.equal(warnings.length, 2, 'concurrent write errors in one outage must stay throttled to one warning');
  assert.deepEqual(warnings[1].context, {
    reason: 'write failed',
    phase: 'write-callback',
    code: 'EPIPE',
  });
  assert.doesNotMatch(JSON.stringify(warnings[1]), /secret/);

  spawned[1].exit(0);
  await helper.close();
});

test('Windows teardown logs a single throttled sanitized diagnostic when disconnect or kill throws', async () => {
  const warnings = [];
  const { spawned, spawnImpl } = win32StandIn({
    ignoreDisconnect: true,
    onDisconnect() {
      throw Object.assign(new Error('disconnect secret https://user:pw@proxy.internal/x'), { code: 'EPIPE' });
    },
    onKill(child, signal) {
      if (signal === 'SIGTERM') {
        throw Object.assign(new Error('sigterm secret token'), { code: 'EPERM' });
      }
      if (signal === 'SIGKILL') child.exit(0);
      return true;
    },
  });
  const helper = createChromiumProxyHelper({
    profileDir, platform: 'win32', spawnImpl,
    assets: () => ({ binary: 'electron', script: 'worker.cjs' }),
    logger: { warn(message, context) { warnings.push({ message, context }); } },
  });

  const warm = helper.warmUp();
  spawned[0].ready();
  await warm;

  const closing = track(helper.close());
  mock.timers.tick(1500);
  await settle();
  assert.equal(closing.settled, true);
  assert.ifError(closing.error);
  assert.equal(warnings.length, 1, 'multiple teardown throws must stay throttled to one warning');
  assert.deepEqual(warnings[0].context, { phase: 'transport-close', code: 'EPIPE' });
  assert.doesNotMatch(JSON.stringify(warnings[0]), /secret|proxy\.internal/);

  const timeoutWarnings = [];
  const timeoutRig = win32StandIn({
    ignoreDisconnect: true,
    onKill(_child, signal) {
      if (signal === 'SIGTERM') {
        throw Object.assign(new Error('sigterm secret detail'), { code: 'EPERM' });
      }
      return true;
    },
  });
  const timeoutHelper = createChromiumProxyHelper({
    profileDir, platform: 'win32', spawnImpl: timeoutRig.spawnImpl,
    assets: () => ({ binary: 'electron', script: 'worker.cjs' }),
    logger: { warn(message, context) { timeoutWarnings.push({ message, context }); } },
  });

  const warm2 = timeoutHelper.warmUp();
  timeoutRig.spawned[0].ready();
  await warm2;

  const closingTimeout = track(timeoutHelper.close());
  mock.timers.tick(STOP_TIMEOUT_MS);
  await settle();
  assert.equal(closingTimeout.settled, true);
  assert.ifError(closingTimeout.error);
  assert.equal(timeoutWarnings.length, 2);
  assert.deepEqual(timeoutWarnings[0].context, { phase: 'kill-sigterm', code: 'EPERM' });
  assert.deepEqual(timeoutWarnings[1].context, { phase: 'kill-sigterm', code: 'EPERM' });
  assert.doesNotMatch(JSON.stringify(timeoutWarnings), /secret/);
});

test('retiring Windows worker errors use teardown diagnostics without consuming the active worker warning slot', async () => {
  const warnings = [];
  let failActiveWrite = false;
  const { spawned, spawnImpl } = win32StandIn({
    ignoreDisconnect: true,
    onSend(child, _message, done) {
      if (child === spawned[0] || failActiveWrite) {
        throw Object.assign(new Error('ipc closed secret'), { code: 'ERR_IPC_CHANNEL_CLOSED' });
      }
      done?.(null);
      return true;
    },
    onKill(child, signal) {
      if (child === spawned[0] && signal === 'SIGKILL') {
        child.emit('error', Object.assign(new Error('kill SIGKILL EPERM'), { code: 'EPERM' }));
      }
      return true;
    },
  });
  const helper = createChromiumProxyHelper({
    profileDir, platform: 'win32', spawnImpl,
    assets: () => ({ binary: 'electron', script: 'worker.cjs' }),
    logger: { warn(message, context) { warnings.push({ message, context }); } },
  });

  const warm = helper.warmUp();
  spawned[0].ready();
  await warm;

  const firstFail = track(helper.resolveProxy('https://retire-first.example.test/'));
  await settle();
  assert.equal(firstFail.settled, true);
  assert.equal(helper.state(), 'backoff');
  assert.equal(warnings.length, 1);

  mock.timers.tick(FIRST_BACKOFF_MS);
  await settle();
  const activeReq = track(helper.resolveProxy('https://retire-active.example.test/'));
  await settle();
  assert.equal(spawned.length, 2);
  spawned[1].ready();
  await settle();
  spawned[1].reply(spawned[1].sent[0].id, 'DIRECT');
  await settle();
  assert.equal(activeReq.value, 'DIRECT');
  assert.equal(helper.state(), 'ready');

  mock.timers.tick(500);
  await settle();
  assert.equal(warnings.length, 2);
  assert.match(warnings[1].message, /teardown error/);
  assert.deepEqual(warnings[1].context, { phase: 'child-error', code: 'EPERM' });

  failActiveWrite = true;
  const secondFail = track(helper.resolveProxy('https://retire-second.example.test/'));
  await settle();
  assert.equal(secondFail.settled, true);
  assert.equal(warnings.length, 3, 'retiring worker error must not consume replacement worker diagnostic slot');
  assert.match(warnings[2].message, /unavailable/);
  assert.deepEqual(warnings[2].context, {
    reason: 'write failed',
    phase: 'write-sync',
    code: 'ERR_IPC_CHANNEL_CLOSED',
  });

  spawned[0].exit(0);
  spawned[1].exit(0);
  await helper.close();
});
