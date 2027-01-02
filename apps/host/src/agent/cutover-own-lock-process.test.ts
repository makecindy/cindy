import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { dataOwnerStorageKey, ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { resolveGuestAdoption } from '../../../desktop/src/main/guestAdoptionCore.js';
import { publishWindowsTransportClose, retireDesktopTransports } from '../../../desktop/src/main/host-cutover-launch.js';
import { createBetterSqliteDatabase } from '../../../desktop/src/main/localDb/betterSqliteFactory.js';
import { readPublishedProviderKeyBatch } from '../../../desktop/src/main/localDb/modelVisibilityAdoption.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { localProfileDatabasePath } from '../../../desktop/src/main/localProfileDataMigration.js';
import { LOCAL_PROFILE_DATA_OWNER_ID } from '../../../desktop/src/main/profile/profileRegistryModel.js';
import { createHostGuestAdoptionDeps } from '../auth/hostGuestAdoptionCore.js';
import { readHostEndpoint, readHostProcessStatus, requestHostStop } from '../control.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { bootNamed, windowsPortsNamed } from '../test-support/boot-identity.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { readHostProcessEvents } from '../test-support/host-cutover-process.js';
import { admitHostProfile } from './handover-admission.js';
import { captureCutoverStartup, openProductionCutover } from './production-cutover.js';

const OWNER = 'first-owner';
const OTHER_OWNER = 'second-owner';
const LOCK = 'cindy-local-v1.local-profile-migration.json.mutation-lock.sqlite';
const hostDir = fileURLToPath(new URL('../../', import.meta.url));
const LOAD_LIMIT = 240_000;
const READY_LIMIT = 90_000;
const realHost = (starts: number) => ({ skip: process.platform === 'linux' && 'Linux takes over a dedicated import', timeout: 120_000 + starts * (LOAD_LIMIT + READY_LIMIT) });
const everything = { tasks: true, projects: true, schedules: true, memory: true, partners: true, customProviders: true, nativeSubscriptions: false };
const openGate = async () => ({ signal: new AbortController().signal, assertCurrent() {}, async release() {} });

async function takeOver(profile: string) {
  const windows = process.platform === 'win32';
  const gate = { enabled: true as const, ports: windowsPortsNamed('boot-of-the-switch', openGate) };
  if (windows) publishWindowsTransportClose(profile, bootNamed('boot-of-the-switch', 'win32'), OWNER, 1, () => {});
  else await retireDesktopTransports(profile, () => ({ dataOwnerId: OWNER, generation: 1 }), () => true, async () => {});
  const startup = windows ? await captureCutoverStartup(profile, true, gate) : await captureCutoverStartup(profile, true);
  const cutover = await openProductionCutover(profile, startup as Parameters<typeof openProductionCutover>[1], openGate, async () => new Map());
  assert.ok(cutover?.cutover);
  try { await assert.rejects(admitHostProfile(profile, hostRuntimeLayout().drizzleDir, cutover.cutover), { code: 'WRITER_RESTART_REQUIRED' }); }
  finally { await cutover.release(); }
}

async function localProfile(context: TestContext) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-own-lock-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const appData = path.join(root, 'app-data');
  const profile = path.join(appData, 'CindyHost', 'cn');
  const [endpoints, home, events] = ['endpoints', 'home', 'events'].map(name => path.join(root, name));
  for (const dir of [profile, endpoints, home, events, path.join(profile, '.dev-instances')]) fs.mkdirSync(dir, { recursive: true });
  const fixture = 'https://fixture.invalid';
  fs.writeFileSync(path.join(endpoints, 'endpoint.json'), JSON.stringify({
    authApiBaseUrl: fixture, modelAccessApiBaseUrl: fixture, deviceLinkApiBaseUrl: fixture,
  }));
  const layout = hostRuntimeLayout();
  const local = await openOwnerDatabase({ userDataDir: profile, ownerId: LOCAL_PROFILE_DATA_OWNER_ID, isPackaged: false,
    drizzleDir: layout.drizzleDir, sqliteVecExtPath: layout.sqliteVecPath });
  local.db.prepare('INSERT INTO sessions (id, title, user_send_at, created_at, updated_at) VALUES (?, ?, 1, 1, 1)').run('before-login', 'Before login');
  local.db.close();
  return { t, appData, profile, endpoints, home, events };
}

type Profile = Awaited<ReturnType<typeof localProfile>>;

const adopt = (profile: string) => resolveGuestAdoption(
  createHostGuestAdoptionDeps({ userDataDir: profile, assertWritable() {}, isOwnerDbOpen: () => false }), OWNER, { accept: true, selection: everything });

function startHost(env: Profile) {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(path|systemroot|tmpdir|tmp|temp|lang|lc_all|lc_ctype|tsx_disable_cache|cindy_test_slow_fs.*|cindy_host_sqlite_vec_path)$/i.test(key)));
  const child = spawn(process.execPath, [
    '--require', './src/test-support/exit-on-test-disconnect.cjs', '--import', 'tsx',
    ...(process.env.CINDY_TEST_SLOW_FS === '1' ? ['--import', './src/loaders/test-slow-fs.ts'] : []),
    '--import', './src/loaders/register-raw.mjs', '--import', './src/test-support/host-cutover-process.ts',
    'src/main.ts', 'serve', '--handover-to-host',
  ], {
    cwd: hostDir, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: { ...inherited, HOME: env.home, USERPROFILE: env.home, LOCALAPPDATA: path.join(env.home, 'AppData', 'Local'),
      APPDATA: path.join(env.home, 'AppData', 'Roaming'), XDG_CONFIG_HOME: path.join(env.home, 'config'),
      XDG_CACHE_HOME: path.join(env.home, 'cache'), XDG_DATA_HOME: path.join(env.home, 'data'),
      CINDY_HOST_DATA_DIR: env.profile, CINDY_HOST_APP_DATA_DIR: env.appData, CINDY_HOST_ENDPOINT_DIR: env.endpoints,
      CINDY_HOST_PROCESS_EVENTS_DIR: env.events, CINDY_HOST_OWNER: OWNER, CINDY_HOST_PORT: '0', CINDY_HOST_REGION: 'cn',
      XDT_DEVICE_ID_OVERRIDE: 'fixture-own-lock', XDT_DISABLE_MODELS_FETCH: '1', GIT_NO_LAZY_FETCH: '1' },
  });
  const exited = once(child, 'exit') as Promise<[number | null, NodeJS.Signals | null]>;
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream!.on('data', chunk => { output = (output + chunk).slice(-12_000); });
  env.t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });
  const log = () => {
    const dir = path.join(env.profile, 'logs');
    return output + (fs.existsSync(dir) ? fs.readdirSync(dir) : []).filter(name => /^main-.*\.log$/.test(name)).map(name => fs.readFileSync(path.join(dir, name), 'utf8')).join('').slice(-6_000);
  };
  const running = async () => {
    if (readHostEndpoint(env.profile)?.pid !== child.pid) return undefined;
    const status = await readHostProcessStatus(env.profile);
    return 'runtime' in status ? status.runtime : undefined;
  };
  const spawned = performance.now();
  let loaded: number | undefined;
  const seconds = (from: number, to = performance.now()) => `${((to - from) / 1000).toFixed(1)} s`;
  const codeLoaded = async () => {
    // real-wait: the separate Host process loads its source on its own clock.
    for (; !readHostProcessEvents(env.events).some(event => event.type === 'cutover_starting' && event.pid === child.pid); await delay(25)) {
      assert.equal(child.exitCode, null, `Host stopped by itself while loading its code, ${seconds(spawned)} after it was started\n${log()}`);
      assert.ok(performance.now() - spawned < LOAD_LIMIT, `Host was still loading its code ${seconds(spawned)} after it was started, before taking over the profile\n${log()}`);
    }
    return performance.now();
  };
  const until = async (label: string, done: (runtime: Awaited<ReturnType<typeof running>>) => boolean) => {
    const from = loaded === undefined ? loaded = await codeLoaded() : performance.now();
    // real-wait: the separate Host process reaches this state on its own clock.
    for (; !done(await running()); await delay(25)) {
      assert.equal(child.exitCode, null, `Host stopped by itself before ${label}\n${log()}`);
      assert.ok(performance.now() - from < READY_LIMIT, `${label} never happened in ${seconds(from)}, after ${seconds(spawned, loaded)} of loading code\n${log()}`);
    }
  };
  return {
    until,
    async keepsRunning(owner: string) {
      await until(`${owner} was ready`, runtime => runtime?.state === 'ready' && runtime.owner === owner);
      // real-wait: the system can report a change in the data folder to the Host several hundred milliseconds late.
      await delay(2_000);
      assert.equal(child.exitCode, null, `Host stopped by itself with ${owner} signed in\n${log()}`);
      assert.equal((await running())?.state, 'ready', log());
    },
    async request(pathname: string, body: unknown): Promise<Record<string, any>> {
      const endpoint = readHostEndpoint(env.profile)!;
      const response = await fetch(endpoint.baseUrl + pathname, { method: 'POST', body: JSON.stringify(body), headers: {
        authorization: `Bearer ${fs.readFileSync(path.join(env.profile, 'host-api-token'), 'utf8').trim()}`,
        'x-cindy-host-instance': endpoint.instanceId, 'content-type': 'application/json',
      } });
      const answer = await response.json() as Record<string, any>;
      assert.equal(response.status, 200, `${pathname} ${JSON.stringify(answer)}\n${log()}`);
      return answer;
    },
    async stop() {
      await requestHostStop(env.profile);
      assert.deepEqual(await exited, [0, null], log());
    },
    async stopsByItself() {
      // real-wait: bounds how long the separate Host process may take to stop.
      assert.ok(await Promise.race([exited, delay(30_000, undefined, { ref: false })]), log());
      assert.match(log(), /profile ownership lost \{\s+place: 'registration-change',\s+detail: '[^']+-journal'/);
    },
  };
}

async function desktopTakesTheLock(profile: string, killed = false) {
  const desktop = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', `
    import { withLocalProfileMigrationStartupBarrier } from '../desktop/src/main/localProfileDataMigration.ts';
    await withLocalProfileMigrationStartupBarrier(${JSON.stringify(profile)}, 'cindy', () => {
      if (${killed}) process.kill(process.pid, 'SIGKILL');
    });
  `], { cwd: hostDir, stdio: ['ignore', 'inherit', 'inherit'] });
  const [code] = await once(desktop, 'exit');
  assert.equal(code === 0, !killed);
  assert.equal(fs.existsSync(path.join(profile, LOCK + '-journal')), killed);
}

test('an account that took over the local data keeps the Host running across restarts and account changes, and a desktop taking the lock still stops it', realHost(2), async context => {
  const env = await localProfile(context);
  assert.equal((await adopt(env.profile)).kind, 'adopted');
  await takeOver(env.profile);
  const first = startHost(env);
  await first.keepsRunning(OWNER);
  const signIn = async (owner: string) => {
    const identity = { kind: 'email', identifier: `${owner}@example.test` };
    await first.request('/api/auth/accounts/add/begin', {});
    await first.request('/api/auth/accounts/add/action', { action: { type: 'request-code', ...identity } });
    await first.request('/api/auth/accounts/add/action', { action: { type: 'verify-code', ...identity, code: '123456' } });
  };
  const switchTo = async (owner: string) => {
    const { accounts } = await first.request('/api/auth/accounts/list', {});
    const account = accounts.find((saved: { accountKey: string }) => saved.accountKey.includes(owner));
    assert.ok(account, JSON.stringify(accounts));
    await first.request('/api/auth/accounts/switch', { accountKey: account.accountKey, interruptConfirmed: true });
  };
  for (const [change, owner] of [[signIn, OTHER_OWNER], [signIn, OWNER], [switchTo, OTHER_OWNER], [switchTo, OWNER]] as const) {
    await change(owner);
    await first.request('/api/local-db/ensure-ready', { userId: owner });
    await first.keepsRunning(owner);
  }
  await first.stop();
  const second = startHost(env);
  await second.keepsRunning(OWNER);
  await desktopTakesTheLock(env.profile);
  await second.stopsByItself();
});

test('the first takeover of local data after the switch keeps the Host running, and its next start needs no restart of the computer', realHost(2), async context => {
  const env = await localProfile(context);
  await takeOver(env.profile);
  assert.equal(fs.existsSync(path.join(env.profile, LOCK)), false);
  const first = startHost(env);
  await first.until('the Host asked about the local data', runtime => runtime?.state === 'awaiting-owner' || runtime?.state === 'ready');
  const offer = await first.request('/api/local-db/ensure-ready', { userId: OWNER });
  assert.equal(offer.guestAdoption?.counts.tasks, 1, JSON.stringify(offer));
  assert.deepEqual(await first.request('/api/local-db/ensure-ready', { userId: OWNER, guestAdoption: { accept: true, selection: everything } }), { ready: true });
  await first.keepsRunning(OWNER);
  await first.stop();
  const second = startHost(env);
  await second.keepsRunning(OWNER);
  await second.stop();
});

const record = (profile: string) => ownerScopedPath(profile, OWNER, 'guest-adoption.json');
const database = (profile: string, owner = OWNER) => localProfileDatabasePath({ userDataDir: profile, dbFilePrefix: 'cindy' }, owner);
const adoptedTask = (profile: string) => {
  const db = createBetterSqliteDatabase(database(profile), { readonly: true, fileMustExist: true });
  try { return db.prepare("SELECT title FROM sessions WHERE id='before-login'").get(); } finally { db.close(); }
};
async function finished(profile: string) {
  assert.equal((await adopt(profile)).kind, 'adopted');
  return () => assert.deepEqual(adoptedTask(profile), { title: 'Before login' });
}

async function turnedDown(profile: string) {
  const pending = database(profile) + '.local-profile-copy-pending';
  const assertKept = await finished(profile);
  fs.writeFileSync(record(profile), JSON.stringify({ status: 'declined', decidedAt: 1 }));
  fs.writeFileSync(pending, JSON.stringify({ version: 1, attemptId: 'interrupted', phase: 'published' }));
  return () => {
    assertKept();
    assert.equal(fs.existsSync(pending), false);
    assert.equal(JSON.parse(fs.readFileSync(record(profile), 'utf8')).status, 'declined');
  };
}

const interrupted = {
  'a takeover stopped halfway'(profile: string) {
    fs.mkdirSync(path.dirname(record(profile)), { recursive: true });
    fs.writeFileSync(record(profile), JSON.stringify({ status: 'adopting', decidedAt: 1, selection: everything }));
    return () => {
      assert.equal(JSON.parse(fs.readFileSync(record(profile), 'utf8')).status, 'adopted');
      assert.deepEqual(adoptedTask(profile), { title: 'Before login' });
    };
  },
  'a takeover stopped while the copied database was being put in place'(profile: string) {
    const finished = interrupted['a takeover stopped halfway'](profile);
    const pending = database(profile) + '.local-profile-copy-pending';
    fs.copyFileSync(database(profile, LOCAL_PROFILE_DATA_OWNER_ID), database(profile));
    fs.writeFileSync(pending, JSON.stringify({ version: 1, attemptId: 'interrupted', phase: 'copying' }));
    return () => { finished(); assert.equal(fs.existsSync(pending), false); };
  },
  async 'a takeover with a provider key still to copy'(profile: string) {
    const provider = { id: 'own-provider', runtimes: '{"pi":{"baseUrl":"https://fixture.invalid/v1"}}', auth: '{"method":"apiKey"}', created_at: 1, updated_at: 1 };
    const local = createBetterSqliteDatabase(database(profile, LOCAL_PROFILE_DATA_OWNER_ID));
    local.prepare('INSERT INTO custom_providers (id, name, runtimes, auth, created_at, updated_at) VALUES (@id, @id, @runtimes, @auth, @created_at, @updated_at)').run(provider);
    local.close();
    const keys = path.join(profile, 'safe-storage');
    const key = (owner: string) => path.join(keys, `owner_${dataOwnerStorageKey(owner)}_provider_key_own-provider_pi.enc`);
    fs.mkdirSync(keys);
    fs.writeFileSync(key(LOCAL_PROFILE_DATA_OWNER_ID), 'fixture key');
    assert.equal((await adopt(profile)).kind, 'adopted');
    fs.rmSync(record(profile));
    fs.rmSync(key(OWNER));
    const waiting = path.join(keys, `.provider-key-adoption-${dataOwnerStorageKey(OWNER)}-${readPublishedProviderKeyBatch(database(profile))}`);
    const row = path.join(waiting, createHash('sha256').update(JSON.stringify(provider)).digest('hex'));
    fs.mkdirSync(row, { recursive: true });
    fs.writeFileSync(path.join(row, 'provider_key_own-provider_pi'), 'fixture key');
    return () => assert.equal(fs.readFileSync(key(OWNER), 'utf8'), 'fixture key');
  },
};

for (const [state, prepare, desktopKilled] of [
  ...Object.entries(interrupted).map(([state, prepare]) => [state, prepare, false] as const),
  ['a takeover stopped halfway', interrupted['a takeover stopped halfway'], true] as const,
  ['a finished takeover', finished, true] as const,
  ['a takeover that was turned down after its database was in place', turnedDown, false] as const,
]) {
  test(`the Host settles ${state}${desktopKilled ? ', left with the lock of a desktop that was killed,' : ''} and keeps running`, realHost(1), async context => {
    const env = await localProfile(context);
    if (desktopKilled) await desktopTakesTheLock(env.profile);
    const assertFinished = await prepare(env.profile);
    await takeOver(env.profile);
    if (desktopKilled) await desktopTakesTheLock(env.profile, true);
    const host = startHost(env);
    await host.keepsRunning(OWNER);
    assertFinished();
    await host.stop();
  });
}
