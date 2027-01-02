import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { on, once } from 'node:events';
import fs, { mkdtempSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { HOST_IPC_CALLER_DOCUMENT_HEADER, HOST_IPC_CONTRACT_HEADER, hostIpcFingerprint, hostIpcPath } from '@cindy/maker-shared/host-ipc-registry';
import { LOCAL_AGENT_IPC } from '../../../../packages/maker-shared/src/hostIpcEntries/localAgent.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { withSecurityBoundaryLock } from '../../../desktop/src/main/device-link/crossProcessLock.js';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { retireDesktopTransports } from '../../../desktop/src/main/host-cutover-launch.js';
import { readHostEndpoint, readHostProcessStatus, requestHostStop } from '../control.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { readHostProcessEvents } from '../test-support/host-cutover-process.ts';
import { admitHostProfile } from './handover-admission.js';
import { captureCutoverStartup, openProductionCutover } from './production-cutover.js';

const OWNER_ID = 'shared-skills-shutdown-owner';
const hostDir = fileURLToPath(new URL('../../', import.meta.url));
const darwinOnly = { skip: process.platform !== 'darwin', timeout: 180_000 };

interface HostProfile {
  readonly root: string;
  readonly appData: string;
  readonly profile: string;
  readonly endpoints: string;
  readonly home: string;
  readonly events: string;
  readonly t: ReturnType<typeof lifoCleanup>;
}

function hostLogs(profile: string): string {
  const dir = path.join(profile, 'logs');
  if (!fs.existsSync(dir)) return '';
  return readHostLogs(dir, fs.readdirSync(dir));
}

function readHostLogs(dir: string, names: string[]): string {
  return names
    .filter(name => !/^\.current\.log\.\d+\.tmp$/.test(name) && !name.startsWith('.main-log-reserve-'))
    .map(file => path.join(dir, file))
    .filter(file => fs.lstatSync(file).isFile())
    .map(file => fs.readFileSync(file, 'utf8')).join('\n');
}

test('Host logs tolerate a published rotation pointer but still surface missing log files', async context => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-log-rotation-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const dir = path.join(root, 'logs');
  await mkdir(dir);
  const log = path.join(dir, 'host.log');
  const temporary = path.join(dir, `.current.log.${process.pid}.tmp`);
  await writeFile(log, 'prepare shared global skills failed');
  if (process.platform === 'win32') {
    const target = path.join(root, 'target');
    await mkdir(target);
    fs.symlinkSync(target, temporary, 'junction');
  } else {
    fs.symlinkSync(log, temporary);
  }
  const snapshot = fs.readdirSync(dir);
  fs.renameSync(temporary, path.join(dir, 'current.log'));
  assert.equal(readHostLogs(dir, snapshot), 'prepare shared global skills failed');
  assert.equal(hostLogs(root), 'prepare shared global skills failed');
  await rm(log);
  assert.throws(() => readHostLogs(dir, ['host.log']), { code: 'ENOENT' });
});

function excerpt(profile: string): string {
  return hostLogs(profile)
    .replace(/Bearer\s+[A-Za-z0-9._~+/-]+/gi, 'Bearer [redacted]')
    .replace(/(?:token|secret|password)["']?\s*[:=]\s*["']?[^\s,"'}]+/gi, '[redacted]')
    .slice(-8_000);
}

function builtInLinks(profile: string): Map<string, { ino: bigint; target: string }> {
  const dir = path.join(profile, 'managed-agent-skills', 'cindy', 'skills');
  const links = new Map<string, { ino: bigint; target: string }>();
  if (!fs.existsSync(dir)) return links;
  for (const name of fs.readdirSync(dir)) {
    const entry = path.join(dir, name);
    const stat = fs.lstatSync(entry, { bigint: true });
    if (stat.isSymbolicLink()) links.set(name, { ino: stat.ino, target: fs.readlinkSync(entry) });
  }
  return links;
}

async function createHostProfile(context: TestContext, label: string, stableProjection: boolean, reusedPid?: number): Promise<HostProfile> {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(mkdtempSync(path.join(os.tmpdir(), `cindy-shared-skills-${label}-`)));
  const appData = path.join(root, 'app-data');
  const profile = path.join(appData, 'CindyHost', 'cn');
  const endpoints = path.join(root, 'endpoints');
  const home = path.join(root, 'home');
  const events = path.join(root, 'events');
  const prepared = Promise.withResolvers<void>();
  t.after(async () => {
    await prepared.promise;
    await rm(root, { recursive: true, force: true });
  });
  await Promise.all([profile, endpoints, home, events, path.join(profile, '.dev-instances')].map(dir => mkdir(dir, { recursive: true })));
  const endpointConfig = JSON.stringify({
    authApiBaseUrl: 'https://fixture.invalid',
    modelAccessApiBaseUrl: 'https://fixture.invalid',
    deviceLinkApiBaseUrl: 'https://fixture.invalid',
  });
  await writeFile(path.join(endpoints, 'endpoint.json'), endpointConfig);
  await writeFile(path.join(endpoints, 'endpoint.cn.json'), endpointConfig);
  const ownerRoot = ownerScopedPath(profile, OWNER_ID);
  await mkdir(ownerRoot, { recursive: true });
  await writeFile(path.join(ownerRoot, 'model-disable-prefs.json'), JSON.stringify({ disabledProviders: { xd: true } }));

  if (stableProjection) {
    const seed = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', `
      const { configureUserDataDir } = await import('../desktop/src/main/userDataPath.ts');
      configureUserDataDir(${JSON.stringify(profile)});
      const boundary = await import('../desktop/src/main/authBoundaryQuarantine.ts');
      await boundary.withGhostSkillProjectionOwnerCommit({
        previousOwnerId: null, nextOwnerId: ${JSON.stringify(OWNER_ID)}, prepareTransition: async () => {}, commit: () => undefined,
      });
    `], { cwd: hostDir, stdio: ['ignore', 'inherit', 'inherit'], env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home } });
    assert.deepEqual(await once(seed, 'exit'), [0, null]);
  }

  if (reusedPid) await writeFile(path.join(profile, '.dev-instances', `${reusedPid}.json`), JSON.stringify({
    schemaVersion: 1, instanceId: 'force-quit', pid: reusedPid, startedAtMs: 1_700_000_000_000, updatedAtMs: 1_700_000_000_000,
    rootDir: '/Applications/Cindy.app/Contents/Resources/app.asar', state: 'ready', userDataDir: profile,
  }));
  await retireDesktopTransports(profile, () => ({ dataOwnerId: OWNER_ID, generation: 1 }), () => true, async () => {});
  const initial = await captureCutoverStartup(profile, true);
  assert.ok(initial && !('linux' in initial) && !('windows' in initial));
  const barrier = async () => ({ signal: new AbortController().signal, assertCurrent() {}, async release() {} });
  const seeded = await openProductionCutover(profile, initial, barrier, async () => new Map());
  assert.ok(seeded?.cutover);
  try {
    await assert.rejects(admitHostProfile(profile, hostRuntimeLayout().drizzleDir, seeded.cutover), { code: 'WRITER_RESTART_REQUIRED' });
  } finally {
    await seeded.release();
  }
  prepared.resolve();
  return { root, appData, profile, endpoints, home, events, t };
}

interface SpawnedHost {
  readonly child: ChildProcess;
  readonly pid: number;
  readonly exited: Promise<readonly [number | null, NodeJS.Signals | null]>;
  output(): string;
  stopClean(label: string, afterAck?: () => Promise<void>): Promise<{ stopAckMs: number; exitMs: number }>;
}

async function spawnRefusedHost(env: HostProfile, label: string): Promise<{ pid: number; code: number | null }> {
  const host = launchHost(env, label, {});
  const [code] = await host.exited;
  assert.notEqual(code, 0, `Host (${label}) must not start over an unretired writer\n${host.output()}`);
  assert.match(host.output(), /WRITER_RESTART_REQUIRED/);
  assert.notEqual(readHostEndpoint(env.profile)?.pid, host.child.pid);
  return { pid: host.child.pid!, code };
}

async function spawnHost(context: TestContext, env: HostProfile, label: string, extraEnv: Record<string, string> = {}): Promise<SpawnedHost> {
  const { profile } = env;
  const { child, exited, output } = launchHost(env, label, extraEnv);
  const stdout = child.stdout!;
  const lines = createInterface({ input: stdout });
  try {
    for await (const [line] of on(lines, 'line', { signal: context.signal, close: ['close'] })) {
      if (line.startsWith('cindy-host listening on ')) break;
    }
  } finally {
    lines.close();
    stdout.resume();
  }
  const publishedPid = readHostEndpoint(profile)?.pid;
  if (publishedPid !== child.pid) {
    assert.equal(publishedPid, child.pid, `Host (${label}) did not publish its endpoint\n${output()}${excerpt(profile)}`);
  }
  while (true) {
    if (child.exitCode !== null || child.signalCode !== null) {
      assert.fail(`Host (${label}) exited early\n${output()}${excerpt(profile)}`);
    }
    const status = await readHostProcessStatus(profile);
    const runtime = 'runtime' in status ? status.runtime : undefined;
    if (runtime?.state === 'ready') break;
    assert.ok(!['blocked', 'error'].includes(runtime?.state), JSON.stringify(runtime));
    // real-wait: wait for the real Host child startup state to become ready.
    await delay(50, undefined, { signal: context.signal });
  }

  return {
    child,
    pid: child.pid!,
    exited,
    output,
    async stopClean(stopLabel, afterAck) {
      const requested = performance.now();
      await requestHostStop(profile);
      const acked = performance.now();
      await afterAck?.();
      const [code, signal] = await exited;
      const done = performance.now();
      const timing = { stopAckMs: Math.round(acked - requested), exitMs: Math.round(done - requested) };
      if (code !== 0) assert.equal(code, 0, `Host (${stopLabel}) exited with code=${code} signal=${signal} ${JSON.stringify(timing)}\n${output()}${excerpt(profile)}`);
      return timing;
    },
  };
}

function launchHost(env: HostProfile, label: string, extraEnv: Record<string, string>) {
  const { profile, appData, endpoints, home, events, t } = env;
  const slowFs = process.env.CINDY_TEST_SLOW_FS === '1';
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(path|systemroot|tmpdir|tmp|temp|lang|lc_all|lc_ctype|tsx_disable_cache|cindy_test_slow_fs.*)$/i.test(key)));
  const child = spawn(process.execPath, [
    '--require', './src/test-support/exit-on-test-disconnect.cjs',
    '--import', 'tsx',
    ...(slowFs ? ['--import', './src/loaders/test-slow-fs.ts'] : []),
    '--import', './src/loaders/register-raw.mjs',
    '--import', './src/test-support/host-cutover-process.ts',
    'src/main.ts', 'serve', '--handover-to-host',
  ], {
    cwd: hostDir,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: {
      ...inherited,
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: path.join(home, 'config'),
      XDG_CACHE_HOME: path.join(home, 'cache'),
      XDG_DATA_HOME: path.join(home, 'data'),
      CINDY_HOST_DATA_DIR: profile,
      CINDY_HOST_APP_DATA_DIR: appData,
      CINDY_HOST_ENDPOINT_DIR: endpoints,
      CINDY_HOST_PROCESS_EVENTS_DIR: events,
      CINDY_HOST_OWNER: OWNER_ID,
      CINDY_HOST_PORT: '0',
      CINDY_HOST_REGION: 'cn',
      XDT_DEVICE_ID_OVERRIDE: `fixture-shared-skills-${label}`,
      XDT_DISABLE_MODELS_FETCH: '1',
      GIT_NO_LAZY_FETCH: '1',
      ...extraEnv,
    },
  });
  const exited = once(child, 'exit').then(([code, signal]) => [code as number | null, signal as NodeJS.Signals | null] as const);
  exited.catch(() => {});
  t.after(async () => {
    // real-wait: bound shutdown of the real Host child during test cleanup.
    const hardStop = setTimeout(() => child.kill('SIGKILL'), 10_000);
    try {
      if (child.exitCode === null && child.signalCode === null) {
        if (readHostEndpoint(profile)?.pid === child.pid) await requestHostStop(profile).catch(() => child.kill('SIGTERM'));
        else child.kill('SIGTERM');
      }
    } finally {
      try { await exited; } finally { clearTimeout(hardStop); }
    }
  });
  let output = '';
  const stdout = child.stdout;
  const stderr = child.stderr;
  assert.ok(stdout && stderr);
  for (const stream of [stdout, stderr]) stream.on('data', chunk => { output = (output + chunk.toString()).slice(-12_000); });

  return { child, exited, output: () => output };
}

async function waitFor(context: TestContext, host: SpawnedHost, profile: string, label: string, ready: () => boolean) {
  const deadline = performance.now() + 90_000;
  while (!ready()) {
    assert.ok(host.child.exitCode === null, host.output());
    if (performance.now() >= deadline) assert.fail(`${label} never happened\n${host.output()}${excerpt(profile)}`);
    // real-wait: wait for the real Host child to reach an observable shared Skill preparation state.
    await delay(20, undefined, { signal: context.signal });
  }
}

function assertIsolated(env: HostProfile, pids: readonly number[]) {
  const events = readHostProcessEvents(env.events);
  const expectedSeed = process.env.CINDY_TEST_SLOW_FS === '1' ? Number(process.env.CINDY_TEST_SLOW_FS_SEED) : null;
  const boots = events.filter(event => event.type === 'process_boot');
  assert.deepEqual(boots.map(event => event.pid), [...pids], 'every Host child loads the fixture boundary exactly once');
  assert.ok(boots.every(event => event.slowFsSeed === expectedSeed), `slow fs must reach every Host child: ${JSON.stringify(boots)}`);
  const blocked = events.filter(event => String(event.type).startsWith('blocked_'));
  assert.deepEqual([...new Set(blocked.map(event => `${event.type}:${event.host ?? event.origin}`))].filter(entry => entry !== 'blocked_connect:fixture.invalid'), [],
    'the Host child only reaches the synthetic endpoint, and the fixture refuses it before any socket opens');
}

function hostEvents(env: HostProfile, pid: number, type: string): Array<Record<string, unknown>> {
  return readHostProcessEvents(env.events).filter(event => event.pid === pid && event.type === type);
}

function companionEntriesTouchedSince(profile: string, since: number): string[] {
  const bots = path.join(ownerScopedPath(profile, OWNER_ID), 'bots');
  if (!fs.existsSync(bots)) return [];
  return fs.readdirSync(bots, { recursive: true }).map(String).filter(entry => {
    const stat = fs.lstatSync(path.join(bots, entry));
    return stat.birthtimeMs >= since || (!stat.isDirectory() && stat.mtimeMs >= since);
  });
}

function companionOffered(profile: string): boolean {
  const bots = path.join(ownerScopedPath(profile, OWNER_ID), 'bots');
  return fs.existsSync(path.join(bots, '.initial-companion')) && !fs.existsSync(path.join(bots, '.initial-companion.lock'));
}

function companionSettled(profile: string): boolean {
  const bots = path.join(ownerScopedPath(profile, OWNER_ID), 'bots');
  return fs.existsSync(path.join(bots, 'cindy-default', 'project-gitignore.json')) && !fs.existsSync(path.join(bots, '.initial-companion.lock'));
}

const STAND_IN_HELPER = `
  const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
  require('node:fs').writeFileSync(require('node:path').join(process.env.CINDY_PROXY_WORKER_PROFILE, 'Local State'), String(process.pid));
  require('node:readline').createInterface({ input: process.stdin }).on('close', () => process.exit(0))
    .on('line', line => { const { id, method } = JSON.parse(line); send({ id, result: method === 'ping' ? 'pong' : 'DIRECT' }); });
  send({ ready: true, pid: process.pid });
`;

async function proxyHelper(env: HostProfile): Promise<string> {
  if (process.env.CINDY_TEST_REAL_PROXY_HELPER) return process.env.CINDY_TEST_REAL_PROXY_HELPER;
  const binary = path.join(env.root, 'Electron.app', 'Contents', 'MacOS', 'Electron');
  const script = path.join(env.root, 'proxy-helper-stand-in.cjs');
  await mkdir(path.dirname(binary), { recursive: true });
  fs.symlinkSync(process.execPath, binary);
  await writeFile(script, STAND_IN_HELPER);
  return JSON.stringify({ binary, script });
}

test('with proxy auto-configuration on, the helper starts only after the takeover checks and works; quitting while it runs stops it first, so reopening needs no restart', darwinOnly, async context => {
  const env = await createHostProfile(context, 'proxy-helper', false);
  const helper = await proxyHelper(env);
  const pids: number[] = [];
  const bootedAt = String(fs.lstatSync(env.profile, { bigint: true }).ctimeNs + 1n);
  for (const start of ['takeover', 'reopen']) {
    const host = await spawnHost(context, env, `proxy-helper-${start}`, { CINDY_HOST_TEST_PROXY_HELPER: helper, CINDY_HOST_TEST_BOOTED_AT_NS: bootedAt });
    pids.push(host.pid);
    let state: unknown;
    while (state !== 'ready') {
      const status = await readHostProcessStatus(env.profile);
      state = 'outboundProxy' in status ? (status.outboundProxy as { helper?: unknown }).helper : undefined;
      assert.ok(host.child.exitCode === null, host.output());
      // real-wait: wait for the real helper process of the real Host child to answer.
      if (state !== 'ready') await delay(50, undefined, { signal: context.signal });
    }
    assert.notDeepEqual(fs.readdirSync(path.join(env.profile, 'proxy-helper')), [], start);
    await waitFor(context, host, env.profile, 'initial companion setup', () => companionSettled(env.profile));
    await host.stopClean(start);
    const checks = hostEvents(env, host.pid, 'process_check');
    assert.ok(checks.length > 0, start);
    assert.deepEqual(checks.filter(check => check.desktop !== 0), [], `${start}: no check, before the start or while quitting, may find the helper running`);
    const store = new DatabaseSync(path.join(env.profile, 'handover-reboot.sqlite'), { readOnly: true });
    try { assert.ok(store.prepare('SELECT revision FROM clean_exit WHERE id=1').get()?.revision, `${start}: the normal exit is on record`); }
    finally { store.close(); }
  }
  assertIsolated(env, pids);
});

for (const owner of [OWNER_ID, '']) test(`opening a window ${owner ? 'signed in' : 'in local mode'} leaves the registration of a force-quit Cindy alone when another program now has its process number, and the Host keeps running`, darwinOnly, async context => {
  const other = spawn(process.execPath, ['--eval', 'setInterval(() => {}, 1_000)'], { stdio: 'ignore' });
  context.after(() => other.kill());
  const env = await createHostProfile(context, 'window', false, other.pid);
  const registrations = path.join(env.profile, '.dev-instances');
  const host = await spawnHost(context, env, 'window');
  await waitFor(context, host, env.profile, 'initial companion setup', () => companionSettled(env.profile));
  const windowData = path.join(env.root, 'window');
  await mkdir(windowData);
  const window = spawn(process.execPath, ['--import', 'tsx', 'src/test-support/attached-window.ts', env.profile, windowData, owner],
    { cwd: hostDir, stdio: ['ignore', 'pipe', 'inherit'], env: { PATH: process.env.PATH, HOME: env.home, TMPDIR: process.env.TMPDIR } });
  let answers = '';
  window.stdout.on('data', chunk => { answers += chunk; });
  assert.deepEqual(await once(window, 'close'), [0, null]);
  assert.deepEqual(fs.readdirSync(registrations), [`${other.pid}.json`]);
  await host.stopClean('window');
  assert.equal(answers, owner ? '[true,false]' : '');
  assertIsolated(env, [host.pid]);
});

test('a Host without a built-in Skill projection shuts down cleanly and its successor is admitted', darwinOnly, async context => {
  const env = await createHostProfile(context, 'none', false);
  const task = '00000000-0000-4000-8000-000000000001';
  const h1 = await spawnHost(context, env, 'none-h1', { CINDY_HOST_TEST_TASK_LOG: task });
  await waitFor(context, h1, env.profile, 'initial companion setup', () => companionSettled(env.profile));
  const stop1 = await h1.stopClean('none-h1');
  const logs = path.join(env.profile, 'logs');
  const written = (dir: string, match: RegExp) => fs.readdirSync(dir).filter(name => match.test(name)).map(name => fs.readFileSync(path.join(dir, name), 'utf8')).join('');
  const taskLog = written(path.join(logs, 'sessions', task), /./);
  assert.match(taskLog, /"running"/);
  assert.doesNotMatch(taskLog, /process exited/, 'the task log is final before the closing check');
  assert.match(written(logs, /^agent-/), /process exited/);
  const reserves = () => fs.readdirSync(logs).filter(name => name.startsWith('.main-log-reserve-'));
  assert.deepEqual(reserves(), []);
  const leftByForceQuitWindow = '.main-log-reserve-999999999-0-left';
  await writeFile(path.join(logs, leftByForceQuitWindow), '{"2027-01-02":4096}');
  assert.equal(builtInLinks(env.profile).size, 0);
  const h2 = await spawnHost(context, env, 'none-h2');
  await waitFor(context, h2, env.profile, 'successor companion check', () => companionSettled(env.profile));
  assert.equal(reserves().includes(leftByForceQuitWindow), false);
  const stop2 = await h2.stopClean('none-h2');
  assert.deepEqual(reserves(), []);
  assertIsolated(env, [h1.pid, h2.pid]);
  context.diagnostic(JSON.stringify({ h1: { pid: h1.pid, ...stop1 }, h2: { pid: h2.pid, ...stop2 } }));
});

test('a Host that prepared its built-in Skill links shuts down cleanly and the successor restarts on the same links', darwinOnly, async context => {
  const env = await createHostProfile(context, 'prepared', true);
  const projectionLock = path.join(env.profile, 'ghost-skill-projection-boundary.json.lock');
  const sharedRoot = path.join(env.appData, 'Cindy', 'shared-system-skills');
  const h1 = await spawnHost(context, env, 'prepared-h1');
  await waitFor(context, h1, env.profile, 'built-in Skill links', () =>
    builtInLinks(env.profile).size >= 4 && !fs.existsSync(projectionLock) && companionSettled(env.profile));
  const prepared = builtInLinks(env.profile);
  for (const [name, link] of prepared) assert.equal(link.target, path.join(sharedRoot, '.active', name));
  const stop1 = await h1.stopClean('prepared-h1');

  const h2 = await spawnHost(context, env, 'prepared-h2');
  assert.notEqual(h2.pid, h1.pid);
  await waitFor(context, h2, env.profile, 'successor companion check', () => companionSettled(env.profile));
  const stop2 = await h2.stopClean('prepared-h2');
  assert.deepEqual(builtInLinks(env.profile), prepared, 'the successor keeps the committed links untouched');
  assert.doesNotMatch(hostLogs(env.profile), /cindy-host shutdown failed/);
  assertIsolated(env, [h1.pid, h2.pid]);
  context.diagnostic(JSON.stringify({ links: prepared.size, h1: { pid: h1.pid, ...stop1 }, h2: { pid: h2.pid, ...stop2 } }));
});

test('a Host stopped while shared Skill preparation holds the projection lock drains it before the shutdown scan', darwinOnly, async context => {
  const env = await createHostProfile(context, 'held', true);
  const rootsLock = path.join(env.home, '.cindy', 'ghost-skill-projection-boundary.json.lock');
  const projectionLock = path.join(env.profile, 'ghost-skill-projection-boundary.json.lock');
  await mkdir(path.dirname(rootsLock), { recursive: true });
  const releaseRoots = Promise.withResolvers<void>();
  const rootsHeld = Promise.withResolvers<void>();
  const holding = withSecurityBoundaryLock(rootsLock, { label: 'shared-skill-roots-fixture', waitMs: 1_000 }, async status => {
    assert.equal(status.held, true);
    rootsHeld.resolve();
    await releaseRoots.promise;
  });
  env.t.after(async () => {
    releaseRoots.resolve();
    await holding.catch(() => {});
  });
  await rootsHeld.promise;

  const stopWhileHeld = async (label: string) => {
    const host = await spawnHost(context, env, label);
    await waitFor(context, host, env.profile, `${label} holding the profile projection lock`, () =>
      fs.existsSync(projectionLock) && companionSettled(env.profile));
    const stop = await host.stopClean(label);
    assert.equal(fs.existsSync(projectionLock), false, `Host (${label}) exited with the profile projection lock still held`);
    return { pid: host.pid, ...stop };
  };
  const h1 = await stopWhileHeld('held-h1');
  const h2 = await stopWhileHeld('held-h2');
  assert.notEqual(h2.pid, h1.pid);
  assert.equal(hostLogs(env.profile).match(/prepare shared global skills failed/g)?.length, 2);
  assert.equal(builtInLinks(env.profile).size, 0);
  releaseRoots.resolve();
  await holding;
  assertIsolated(env, [h1.pid, h2.pid]);
  context.diagnostic(JSON.stringify({ h1, h2 }));
});

async function stopDuringCompanionPreparation(context: TestContext, label: string, stableProjection: boolean) {
  const env = await createHostProfile(context, label, stableProjection);
  const gate = path.join(env.root, 'companion-gate');
  const projectionLock = path.join(env.profile, 'ghost-skill-projection-boundary.json.lock');
  const bots = path.join(ownerScopedPath(env.profile, OWNER_ID), 'bots');
  const h1 = await spawnHost(context, env, `${label}-h1`, { CINDY_HOST_TEST_COMPANION_GATE: gate });
  await waitFor(context, h1, env.profile, 'default companion preparation reaching its workspace', () =>
    hostEvents(env, h1.pid, 'companion_gate_waiting').length === 1
      && (!stableProjection || (builtInLinks(env.profile).size >= 4 && !fs.existsSync(projectionLock))));
  const links = builtInLinks(env.profile);
  assert.equal(links.size, stableProjection ? 4 : 0);
  assert.ok(fs.existsSync(path.join(bots, '.initial-companion.lock')), 'the first Host is inside default companion preparation');
  const stop1 = await h1.stopClean(`${label}-h1`, () => writeFile(gate, ''));
  const [released] = hostEvents(env, h1.pid, 'companion_gate_released');
  assert.ok(released, 'shutdown waited for the in-flight preparation instead of exiting under it');
  assert.deepEqual(companionEntriesTouchedSince(env.profile, Number(released.at)), [], 'no companion entry was written after the stop was acknowledged');
  assert.equal(fs.existsSync(path.join(bots, 'cindy-default', 'workspace')), false);
  assert.equal(fs.existsSync(path.join(bots, '.initial-companion.lock')), false);

  const h2 = await spawnHost(context, env, `${label}-h2`);
  await waitFor(context, h2, env.profile, 'successor default companion offer', () => companionOffered(env.profile));
  const stop2 = await h2.stopClean(`${label}-h2`);
  assert.deepEqual(builtInLinks(env.profile), links);
  assert.doesNotMatch(hostLogs(env.profile), /cindy-host shutdown failed/);
  assertIsolated(env, [h1.pid, h2.pid]);
  context.diagnostic(JSON.stringify({ links: links.size, h1: { pid: h1.pid, ...stop1 }, h2: { pid: h2.pid, ...stop2 } }));
}

test('a Host stopped mid default companion preparation without Skill links waits for it and the successor completes the default companion offer', darwinOnly, async context => {
  await stopDuringCompanionPreparation(context, 'companion-none', false);
});

test('a Host stopped mid default companion preparation with prepared Skill links waits for it and the successor completes the default companion offer', darwinOnly, async context => {
  await stopDuringCompanionPreparation(context, 'companion-prepared', true);
});

test('a Host killed while holding the default companion lock leaves its successor refused instead of admitted', darwinOnly, async context => {
  const env = await createHostProfile(context, 'companion-killed', false);
  const gate = path.join(env.root, 'companion-gate');
  const bots = path.join(ownerScopedPath(env.profile, OWNER_ID), 'bots');
  const h1 = await spawnHost(context, env, 'companion-killed-h1', { CINDY_HOST_TEST_COMPANION_GATE: gate });
  await waitFor(context, h1, env.profile, 'default companion preparation reaching its workspace', () =>
    hostEvents(env, h1.pid, 'companion_gate_waiting').length === 1);
  assert.ok(fs.existsSync(path.join(bots, '.initial-companion.lock')));
  h1.child.kill('SIGKILL');
  assert.deepEqual(await once(h1.child, 'exit'), [null, 'SIGKILL']);
  const h2 = await spawnRefusedHost(env, 'companion-killed-h2');
  assert.equal(fs.existsSync(path.join(bots, 'cindy-default', 'workspace')), false);
  assert.equal(fs.existsSync(path.join(bots, '.initial-companion')), false);
  assertIsolated(env, [h1.pid, h2.pid]);
  context.diagnostic(JSON.stringify({ h1: { pid: h1.pid, signal: 'SIGKILL' }, h2 }));
});

async function openLocalAgent(context: TestContext, env: HostProfile, host: SpawnedHost) {
  const endpoint = readHostEndpoint(env.profile)!;
  const token = fs.readFileSync(path.join(env.profile, 'host-api-token'), 'utf8').trim();
  const auth = { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-cindy-host-instance': endpoint.instanceId };
  const post = (route: string, headers: Record<string, string>, body: unknown) =>
    fetch(endpoint.baseUrl + route, { method: 'POST', headers: { ...auth, ...headers }, body: JSON.stringify(body) });
  const { dataOwnerId, ownerGeneration } = await (await post('/api/auth/state', {}, null)).json() as { dataOwnerId: string; ownerGeneration: number };
  const owner = { dataOwnerId, ownerGeneration };
  const window = { 'x-cindy-model-connection': randomUUID(), 'x-cindy-host-owner': dataOwnerId, 'x-cindy-host-owner-generation': String(ownerGeneration) };
  const connected = Promise.withResolvers<void>();
  const stream = startHostEventStream({
    confirmations: true,
    onEvent() {},
    onError: connected.reject,
    onState(next) { if (next.status === 'connected') connected.resolve(); },
    open: (query, signal) => fetch(`${endpoint.baseUrl}/events${query}`, { headers: { ...auth, ...window }, signal }),
  });
  env.t.after(() => stream.stop());
  await connected.promise;
  const page = { ...window, [HOST_IPC_CALLER_DOCUMENT_HEADER]: randomUUID() };
  const opened = await post(hostIpcPath(DOCUMENT_LIFETIME_CONTROL), page, { owner, operation: 'open', born: Date.now() });
  const { result: documentTicket } = await opened.json() as { result: string };
  const connections = LOCAL_AGENT_IPC.find(entry => entry.channel === 'local-agent:connections')!;
  await post(hostIpcPath(connections.channel), { ...page, [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(connections) }, { args: [], owner, documentTicket });
  await waitFor(context, host, env.profile, 'the local agent service', () => fs.existsSync(path.join(env.profile, 'local-agent', 'discovery.json')));
}

function normalExitRecorded(profile: string): boolean {
  const store = new DatabaseSync(path.join(profile, 'handover-reboot.sqlite'), { readOnly: true });
  try { return store.prepare('SELECT 1 FROM clean_exit WHERE id=1 AND fingerprint IS NOT NULL AND revision IS NOT NULL').get() !== undefined; }
  finally { store.close(); }
}

test('a Host whose local agent closes slowly records its normal exit only after the service left the profile, so it reopens twice on one boot', darwinOnly, async context => {
  const env = await createHostProfile(context, 'local-agent-slow', false);
  const bootedAt = String(fs.lstatSync(env.profile, { bigint: true }).ctimeNs + 1n);
  const pids: number[] = [];
  for (const start of ['takeover', 'reopen', 'reopen-again']) {
    const host = await spawnHost(context, env, `local-agent-slow-${start}`, { CINDY_HOST_TEST_LOCAL_AGENT_CLOSE: 'slow', CINDY_HOST_TEST_BOOTED_AT_NS: bootedAt });
    pids.push(host.pid);
    await waitFor(context, host, env.profile, 'initial companion setup', () => companionSettled(env.profile));
    await openLocalAgent(context, env, host);
    await host.stopClean(start);
    assert.equal(hostEvents(env, host.pid, 'local_agent_closing').length, 1, start);
    assert.deepEqual(fs.readdirSync(path.join(env.profile, 'local-agent')), [], start);
    assert.equal(normalExitRecorded(env.profile), true, start);
  }
  assertIsolated(env, pids);
});

for (const [close, code] of [['fail', 'LOCAL_AGENT_CLOSE_FAILED'], ['stuck', 'HOST_EXIT_WRITES_TIMED_OUT']] as const) {
  test(`a Host whose local agent close is ${close === 'fail' ? 'refused' : 'stuck'} still quits, and leaves no normal exit on record`, darwinOnly, async context => {
    const env = await createHostProfile(context, `local-agent-${close}`, false);
    const host = await spawnHost(context, env, `local-agent-${close}`, { CINDY_HOST_TEST_LOCAL_AGENT_CLOSE: close });
    await waitFor(context, host, env.profile, 'initial companion setup', () => companionSettled(env.profile));
    await openLocalAgent(context, env, host);
    const asked = performance.now();
    host.child.kill('SIGTERM');
    assert.deepEqual(await host.exited, [1, null], host.output());
    context.diagnostic(JSON.stringify({ exitMs: Math.round(performance.now() - asked) }));
    assert.match(hostLogs(env.profile), new RegExp(`profile writers left open at exit.*local-agent.*${code}`));
    assert.match(hostLogs(env.profile), /cindy-host shutdown failed/);
    assert.equal(readHostEndpoint(env.profile), null);
    assert.equal(normalExitRecorded(env.profile), false);
    const next = await spawnRefusedHost(env, `local-agent-${close}-next`);
    assertIsolated(env, [host.pid, next.pid]);
  });
}

test('a Host stopped right after a task was deleted waits for each kind of task files to go before it records its normal exit', darwinOnly, async context => {
  const env = await createHostProfile(context, 'task-deleted', false);
  const bootedAt = String(fs.lstatSync(env.profile, { bigint: true }).ctimeNs + 1n);
  const pids: number[] = [];
  for (const [slow, folder] of [
    ['turn-change-sets', path.join(env.profile, 'turn-change-sets')],
    ['telegram', path.join(ownerScopedPath(env.profile, OWNER_ID), 'im-attachments', 'telegram', 'sessions')],
    ['none', env.root],
  ]) {
    const host = await spawnHost(context, env, `task-deleted-${slow}`, { CINDY_HOST_TEST_BOOTED_AT_NS: bootedAt, CINDY_HOST_TEST_SLOW_REMOVAL: slow });
    pids.push(host.pid);
    await waitFor(context, host, env.profile, 'initial companion setup', () => companionSettled(env.profile));
    if (slow !== 'none') {
      const task = randomUUID();
      const tasks = new DatabaseSync(path.join(env.profile, `cindy-${OWNER_ID}.db`), { timeout: 5_000 });
      try { tasks.prepare("INSERT INTO sessions (id, title, created_at, updated_at) VALUES (?, 'Task', 1, 1)").run(task); }
      finally { tasks.close(); }
      const files = path.join(folder, task);
      await mkdir(files, { recursive: true });
      await writeFile(path.join(files, 'kept.json'), '{}');
      const endpoint = readHostEndpoint(env.profile)!;
      const token = fs.readFileSync(path.join(env.profile, 'host-api-token'), 'utf8').trim();
      const deleted = await fetch(`${endpoint.baseUrl}/api/sessions/delete`, {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ sessionId: task }),
      });
      assert.deepEqual(await deleted.json(), { deleted: true, sessionId: task });
      await waitFor(context, host, env.profile, `${slow} removal`, () => hostEvents(env, host.pid, 'task_removal_waiting').length === 1);
      assert.equal(fs.existsSync(files), true, `${slow}: the removal is still running when the stop arrives`);
      await host.stopClean(slow);
      assert.equal(fs.existsSync(files), false, slow);
    } else await host.stopClean(slow);
    assert.equal(normalExitRecorded(env.profile), true, slow);
  }
  assertIsolated(env, pids);
});

test('a background Pi subtask that ignores the stop is ended with the Host, so reopening needs no restart', darwinOnly, async context => {
  const env = await createHostProfile(context, 'pi-subtask', false);
  const task = '00000000-0000-4000-8000-000000000002';
  const runs = path.join(env.profile, 'pi-agent-home', 'runtime', 'pi-subagent-runs', task);
  const read = (...name: string[]) => {
    try { return fs.readFileSync(path.join(runs, fs.readdirSync(runs)[0]!, ...name), 'utf8'); } catch { return ''; }
  };
  const pi = () => Number(read('sessions', 'session.jsonl').split('\n')[0]);
  const h1 = await spawnHost(context, env, 'pi-subtask-h1', { CINDY_HOST_TEST_PI_BACKGROUND_RUN: task });
  await waitFor(context, h1, env.profile, 'background Pi subtask', () => {
    assert.deepEqual(hostEvents(env, h1.pid, 'pi_run_failed'), []);
    return pi() > 0 && /"state":"running"/.test(read('status.json')) && companionSettled(env.profile);
  });
  const subtask = pi();
  const runner = JSON.parse(read('status.json')).runnerPid as number;
  env.t.after(() => { for (const pid of [runner, subtask]) try { process.kill(pid, 'SIGKILL'); } catch {} });
  process.kill(runner, 'SIGSTOP');
  const stop1 = await h1.stopClean('pi-subtask-h1');
  for (const pid of [runner, subtask]) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  assert.match(read('status.json'), /"state":"failed"/);

  const h2 = await spawnHost(context, env, 'pi-subtask-h2');
  const stop2 = await h2.stopClean('pi-subtask-h2');
  assertIsolated(env, [h1.pid, h2.pid]);
  context.diagnostic(JSON.stringify({ h1: { pid: h1.pid, ...stop1 }, h2: { pid: h2.pid, ...stop2 } }));
});
