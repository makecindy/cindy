import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { on, once } from 'node:events';
import fs, { mkdtempSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { withSecurityBoundaryLock } from '../../../desktop/src/main/device-link/crossProcessLock.js';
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
  return fs.readdirSync(dir).map(file => path.join(dir, file))
    .filter(file => !fs.lstatSync(file).isSymbolicLink())
    .map(file => fs.readFileSync(file, 'utf8')).join('\n');
}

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

async function createHostProfile(context: TestContext, label: string, stableProjection: boolean): Promise<HostProfile> {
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
  output(): string;
  stopClean(label: string): Promise<{ stopAckMs: number; exitMs: number }>;
}

async function spawnHost(context: TestContext, env: HostProfile, label: string): Promise<SpawnedHost> {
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

  const lines = createInterface({ input: stdout });
  try {
    for await (const [line] of on(lines, 'line', { signal: context.signal, close: ['close'] })) {
      if (line.startsWith('cindy-host listening on ')) break;
    }
  } finally {
    lines.close();
    stdout.resume();
  }
  assert.equal(readHostEndpoint(profile)?.pid, child.pid, `Host (${label}) did not publish its endpoint\n${output}${excerpt(profile)}`);
  while (true) {
    assert.ok(child.exitCode === null && child.signalCode === null, `Host (${label}) exited early\n${output}${excerpt(profile)}`);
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
    output: () => output,
    async stopClean(stopLabel) {
      const requested = performance.now();
      await requestHostStop(profile);
      const acked = performance.now();
      const [code, signal] = await exited;
      const done = performance.now();
      const timing = { stopAckMs: Math.round(acked - requested), exitMs: Math.round(done - requested) };
      assert.equal(code, 0, `Host (${stopLabel}) exited with code=${code} signal=${signal} ${JSON.stringify(timing)}\n${output}${excerpt(profile)}`);
      return timing;
    },
  };
}

async function waitFor(context: TestContext, host: SpawnedHost, profile: string, label: string, ready: () => boolean) {
  const deadline = performance.now() + 90_000;
  while (!ready()) {
    assert.ok(host.child.exitCode === null, host.output());
    assert.ok(performance.now() < deadline, `${label} never happened\n${host.output()}${excerpt(profile)}`);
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

function companionSettled(profile: string): boolean {
  const bots = path.join(ownerScopedPath(profile, OWNER_ID), 'bots');
  return fs.existsSync(path.join(bots, 'cindy-default', 'project-gitignore.json')) && !fs.existsSync(path.join(bots, '.initial-companion.lock'));
}

test('a Host without a built-in Skill projection shuts down cleanly and its successor is admitted', darwinOnly, async context => {
  const env = await createHostProfile(context, 'none', false);
  const h1 = await spawnHost(context, env, 'none-h1');
  await waitFor(context, h1, env.profile, 'initial companion setup', () => companionSettled(env.profile));
  const stop1 = await h1.stopClean('none-h1');
  assert.equal(builtInLinks(env.profile).size, 0);
  const h2 = await spawnHost(context, env, 'none-h2');
  await waitFor(context, h2, env.profile, 'successor companion check', () => companionSettled(env.profile));
  const stop2 = await h2.stopClean('none-h2');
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
