import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { AdmissionError, enterLegacyWriter, isHostProfileAdopted } from '@cindy/maker-core/handover-gate';
import { acquirePiSubagentLaunchFence } from '@cindy/maker-core/pi-subagent-runs';
import {
  ATTACHED_CLIENT_DATA_PARENT,
  acquireScopedSingleInstanceLock,
  applyAttachedClientElectronPaths,
  flushAttachedClientStorageSafely,
  isIsolatedClientWriteTarget,
  prepareAttachedClientDataDir,
  readAttachedFallbackJson,
  resetAttachedClientDataForTest,
  resolveBusinessUserDataDir,
} from '../../../desktop/src/main/attachedClientDataCore.js';
import { readEndpointManifestCache, writeEndpointManifestCache } from '../../../desktop/src/main/endpointManifestCache.js';
import { recordGpuCrashLoopFallback } from '../../../desktop/src/main/gpuRenderingPolicy.js';
import {
  CLIENT_REGISTRY_DIRECTORY,
  CLIENT_REGISTRY_MIGRATION_LOCK,
  attachAdoptedDesktop,
  authenticatedClientSingleton,
  cutoverScope,
  recordedCutoverScope,
  retireDesktopTransports,
} from '../../../desktop/src/main/host-cutover-launch.js';
import { linuxCutoverPaths, linuxDesktopTarget, publishLinuxRetirement } from '../../../desktop/src/main/linuxCutoverBinding.js';
import { prepareMigrationRuntimeManifest } from '../../../desktop/src/main/localDb/migrationRunner.js';
import { mainCompileCacheAllowed, startMainCompileCache } from '../../../desktop/src/main/mainCompileCache.js';
import { admitHostProfile } from './handover-admission.js';
import { openLinuxCutover } from './linux-production-cutover.js';
import { captureCutoverStartup, listenForCutoverClient, openProductionCutover, startHostProfileCutover } from './production-cutover.js';
import { sharedProfileFingerprint } from './retirement-coordinator.js';
import type { WindowsCutoverPorts } from './windows-production-cutover.js';

const reboot = { code: 'WRITER_RESTART_REQUIRED' };
const busy = { code: 'WRITER_STILL_RUNNING' };
const denied = { code: 'HANDOVER_UNVERIFIED' };
const bootId = () => 'win32:' + randomUUID();
const inPlace = { skip: process.platform === 'linux' && 'Linux admission permits dedicated imports only' };

function cleanChildEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'HOME', 'USERPROFILE', 'TMPDIR', 'LANG', 'TSX_DISABLE_CACHE', 'ELECTRON_SKIP_BINARY_DOWNLOAD']) {
    if (process.env[key] !== undefined) out[key] = process.env[key];
  }
  return { ...out, ...extra };
}

async function runIsolatedChild(script: string, extraEnv: Record<string, string>): Promise<string> {
  const child = spawn(process.execPath, ['-e', script], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: cleanChildEnv(extraEnv),
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0, `isolated child failed (${String(code)}): ${stderr}`);
  return stdout.trim();
}

function recordSlowFsProbe(root: string, context: TestContext) {
  const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { seed: number; first: number[] } | undefined;
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    assert.ok(trace, 'expected test-slow-fs loader to be installed in target process');
  }
  if (!trace) return;
  trace.first.splice(0);
  const probe = path.join(root, '.slow-fs-probe-' + randomUUID());
  const startedAt = performance.now();
  fs.mkdirSync(probe);
  const elapsedMs = performance.now() - startedAt;
  fs.rmdirSync(probe);
  const positive = trace.first.find(ms => ms > 0);
  assert.ok(positive !== undefined && positive > 0);
  assert.ok(elapsedMs > 0);
  context.diagnostic(`pid=${process.pid} seed=${trace.seed} positive fs delay ms=${positive} elapsed_ms=${elapsedMs.toFixed(2)}`);
}

function localLogDate(date: Date) {
  return [
    String(date.getFullYear()),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-');
}

function createElectronPathHarness(initialUserData: string) {
  const state = {
    userData: initialUserData,
    sessionData: initialUserData,
    crashDumps: path.join(initialUserData, 'Crashpad'),
  };
  return {
    state,
    appPaths: {
      getPath: (name: 'userData' | 'sessionData') => state[name],
      setPath: (name: string, value: string) => {
        state[name as keyof typeof state] = value;
        if (name === 'userData') state.sessionData = value;
      },
    },
  };
}

function createWindowsCutoverFixture(t: TestContext) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cutover-g3-')));
  t.after(() => {
    resetAttachedClientDataForTest();
    fs.rmSync(root, { recursive: true, force: true });
  });
  recordSlowFsProbe(root, t);
  const appData = path.join(root, 'appData');
  const profile = path.join(appData, 'Cindy');
  fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
  const account = path.join(profile, 'cindy-example.db');
  const db = new DatabaseSync(account);
  db.exec("PRAGMA journal_mode=wal; CREATE TABLE migration_meta(key,value); INSERT INTO migration_meta VALUES('schema_version','0'); CREATE TABLE messages(text); INSERT INTO messages VALUES('preserved')");
  db.close();
  const initialSettings = JSON.stringify({ theme: 'dark', language: 'zh-CN' });
  const initialDisplayLang = JSON.stringify({ language: 'zh-CN' });
  const initialThemeSnapshot = JSON.stringify({ mode: 'dark', familyId: 'cindy' });
  const token = randomUUID();
  fs.writeFileSync(path.join(profile, 'host-api-token'), token, { mode: 0o600 });
  fs.writeFileSync(path.join(profile, 'settings.json'), initialSettings);
  fs.writeFileSync(path.join(profile, 'display-language.json'), initialDisplayLang);
  fs.writeFileSync(path.join(profile, 'window-theme-mode.json'), initialThemeSnapshot);
  const drizzle = path.join(root, 'drizzle');
  fs.mkdirSync(drizzle);
  fs.writeFileSync(path.join(drizzle, '0000_fixture.sql'), 'SELECT 1');
  prepareMigrationRuntimeManifest(account, drizzle, 0);
  const receipt = path.join(profile, 'handover-reboot.sqlite');
  const state = {
    boot: bootId(),
    machine: '2'.repeat(64),
    held: false,
    barrierHeld: true,
    releases: 0,
    services: 0,
    sample: { started: Date.now() - 60_000, bootType: 0, singleton: '234567', writers: [] as number[] },
  };
  const rdb = new DatabaseSync(receipt);
  const stat = fs.lstatSync(receipt, { bigint: true });
  rdb.exec('CREATE TABLE transport_close(id TEXT PRIMARY KEY, boot TEXT, scope TEXT, identity TEXT, owner TEXT, generation INTEGER)');
  rdb.prepare('INSERT INTO transport_close VALUES (?,?,?,?,?,?)')
    .run(randomBytes(24).toString('hex'), state.boot, recordedCutoverScope(profile), [stat.ino, stat.birthtimeNs].join('/'), 'example', 1);
  rdb.close();
  const ports: WindowsCutoverPorts = {
    async boot() { return { boot: state.boot, machine: state.machine }; },
    async acquire(target) {
      assert.equal(target, profile);
      const controller = new AbortController();
      return {
        singletonPid: 88,
        signal: controller.signal,
        assertCurrent() { if (!state.barrierHeld) throw new AdmissionError('HANDOVER_UNVERIFIED'); },
        async release() { controller.abort(); state.releases++; },
      };
    },
    async inspect(target, pid) {
      assert.equal(target, profile);
      assert.equal(pid, 88);
      return { ...state.sample };
    },
  };
  async function launch() {
    const snapshot = await captureCutoverStartup(profile, true, { enabled: true, ports });
    return startHostProfileCutover(profile, snapshot, drizzle, () => state.held, () => state.services++);
  }
  async function adoptFirstBoot() {
    await assert.rejects(launch(), reboot);
    state.boot = bootId();
    t.mock.timers.reset();
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 60_000 });
    state.sample.started = Date.now() - 1_000;
    const host = await launch();
    assert.equal(isHostProfileAdopted(profile), true);
    return host;
  }
  return { root, appData, profile, account, drizzle, token, initialSettings, initialDisplayLang, state, launch, adoptFirstBoot };
}

test('G3 window 1: first cold-start coordinate early exit leaves profile fingerprint untouched and creates no client data dir', async t => {
  const f = createWindowsCutoverFixture(t);
  const before = await sharedProfileFingerprint(f.profile);
  assert.equal(isHostProfileAdopted(f.profile), false);
  const nonManaged = prepareAttachedClientDataDir({
    appDataDir: f.appData,
    profileDir: f.profile,
    region: 'global',
    platform: 'win32',
    sameDirectoryCutover: false,
  });
  assert.equal(nonManaged, null);
  assert.equal(fs.existsSync(path.join(f.appData, ATTACHED_CLIENT_DATA_PARENT)), false);
  assert.equal(await sharedProfileFingerprint(f.profile), before);
});

test('G3 control: allowlisted client registration, released logs and sidebar settings keep scanSharedProfile stable', async t => {
  const f = createWindowsCutoverFixture(t);
  const clientDir = path.join(f.profile, CLIENT_REGISTRY_DIRECTORY);
  fs.mkdirSync(path.join(clientDir, '.dev-instances'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(f.profile, 'logs'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(f.profile, 'cindy-versions'), { recursive: true, mode: 0o700 });
  const before = await sharedProfileFingerprint(f.profile);

  const today = localLogDate(new Date());
  const mainLog = `main-${today}.log`;
  fs.writeFileSync(path.join(f.profile, 'logs', mainLog), 'client started\n');
  fs.writeFileSync(path.join(f.profile, 'logs', `agent-${today}.ndjson`), '{"ok":true}\n');
  fs.writeFileSync(path.join(clientDir, '.dev-instances', 'client-1.json'), '{"runtime":"client"}\n');
  fs.writeFileSync(path.join(clientDir, CLIENT_REGISTRY_MIGRATION_LOCK), '');
  if (process.platform !== 'win32') {
    fs.symlinkSync(mainLog, path.join(f.profile, 'logs', 'current.log'));
    fs.symlinkSync('host-1234', path.join(clientDir, 'SingletonLock'));
  }
  fs.writeFileSync(path.join(f.profile, 'right-sidebar-window-settings.json'), '{"open":true}\n');
  fs.writeFileSync(path.join(f.profile, 'cindy-versions', 'pending.json'), '{"id":"x","pid":1}\n');

  assert.equal(await sharedProfileFingerprint(f.profile), before);
});

test('G3 post-clean-exit isolated writers: window-state, endpoint-manifest-cache, and subagent launch-fence no longer trigger reboot on same-boot reopen', inPlace, async t => {
  const isolatedCases: Array<{
    name: string;
    runIsolatedAfterShutdown: (layout: NonNullable<ReturnType<typeof prepareAttachedClientDataDir>>, profile: string) => Promise<void>;
    runUnisolatedRedControl: (profile: string) => Promise<void>;
  }> = [
    {
      name: 'window-state (main + right-sidebar + sidebar-tab) written by independent late child process',
      async runIsolatedAfterShutdown(layout) {
        const out = await runIsolatedChild(
          `const fs = require('node:fs'), p = require('node:path');
           fs.writeFileSync(p.join(process.env.CLIENT_ROOT, 'window-state.json'), JSON.stringify({ x: 100, y: 120, width: 1280, height: 800 }));
           fs.writeFileSync(p.join(process.env.CLIENT_ROOT, 'right-sidebar-window-state.json'), JSON.stringify({ width: 420, height: 760 }));
           fs.writeFileSync(p.join(process.env.CLIENT_ROOT, 'sidebar-tab-window-state.json'), JSON.stringify({ width: 520, height: 760 }));
           console.log('ok');`,
          { CLIENT_ROOT: layout.root },
        );
        assert.equal(out, 'ok');
        assert.equal(fs.existsSync(path.join(layout.root, 'window-state.json')), true);
      },
      async runUnisolatedRedControl(profile) {
        fs.writeFileSync(path.join(profile, 'window-state.json'), JSON.stringify({ width: 1400, height: 900 }));
      },
    },
    {
      name: 'endpoint-manifest-cache written by independent late child process',
      async runIsolatedAfterShutdown(layout) {
        const wrote = writeEndpointManifestCache(layout.root, {
          savedAt: new Date().toISOString(),
          sourceUrl: 'https://cdn.example.invalid/endpoint.json',
          manifestText: '{"schemaVersion":1,"region":"global"}',
        }, 'global');
        assert.equal(wrote, true);
        assert.ok(readEndpointManifestCache(layout.root, 'global'));
      },
      async runUnisolatedRedControl(profile) {
        const wrote = writeEndpointManifestCache(profile, {
          savedAt: new Date().toISOString(),
          sourceUrl: 'https://cdn.example.invalid/endpoint.json',
          manifestText: '{"schemaVersion":1,"region":"global"}',
        }, 'global');
        assert.equal(wrote, true);
      },
    },
    {
      name: 'subagent launch-fence isolated to clientDataDir while raw profile write still trips fingerprint',
      async runIsolatedAfterShutdown(layout, profile) {
        assert.equal(isIsolatedClientWriteTarget(profile, layout), false);
        assert.equal(isIsolatedClientWriteTarget(layout.root, layout), true);
        const release = await acquirePiSubagentLaunchFence(path.join(layout.root, 'pi-agent-home'));
        await release();
        assert.equal(fs.existsSync(path.join(profile, 'pi-agent-home')), false);
      },
      async runUnisolatedRedControl(profile) {
        const release = await acquirePiSubagentLaunchFence(path.join(profile, 'pi-agent-home'));
        await release();
      },
    },
  ];

  for (const item of isolatedCases) {
    const f = createWindowsCutoverFixture(t);
    const first = await f.adoptFirstBoot();
    const layout = prepareAttachedClientDataDir({
      appDataDir: f.appData,
      profileDir: f.profile,
      region: 'global',
      platform: 'win32',
      sameDirectoryCutover: true,
      expectedScope: cutoverScope(f.profile),
    })!;
    assert.ok(layout);
    const harness = createElectronPathHarness(f.profile);
    applyAttachedClientElectronPaths(harness.appPaths, layout);

    await first.finishCleanShutdown();
    await first.closeAfterShutdown(() => {});

    await item.runIsolatedAfterShutdown(layout, f.profile);

    const reopened = await f.launch();
    try {
      assert.equal(isHostProfileAdopted(f.profile), true);
      assert.equal(resolveBusinessUserDataDir(harness.appPaths.getPath('userData')), f.profile);
      assert.equal(fs.readFileSync(path.join(f.profile, 'settings.json'), 'utf8'), f.initialSettings);
      assert.equal(fs.readFileSync(path.join(f.profile, 'display-language.json'), 'utf8'), f.initialDisplayLang);
      assert.equal(fs.existsSync(path.join(layout.root, 'settings.json')), false);
      const verifyDb = new DatabaseSync(f.account, { readOnly: true });
      try {
        assert.deepEqual(verifyDb.prepare('SELECT text FROM messages').all().map(r => r.text), ['preserved']);
      } finally {
        verifyDb.close();
      }
      await reopened.finishCleanShutdown();
      await reopened.closeAfterShutdown(() => {});
    } finally {
      await reopened.closeAfterShutdown(() => {});
    }

    await item.runUnisolatedRedControl(f.profile);
    await assert.rejects(f.launch(), reboot, `raw unisolated write must still reject: ${item.name}`);
  }
});

test('G3 full multi-process same-directory handover: dual-window singleton, Chromium session/compile-cache/diagnostics late writes, reopen, and hold', {
  skip: process.platform !== 'darwin',
  timeout: 30_000,
}, async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cutover-g3-mac-')));
  t.after(() => {
    resetAttachedClientDataForTest();
    fs.rmSync(root, { recursive: true, force: true });
  });
  recordSlowFsProbe(root, t);
  const appData = path.join(root, 'appData');
  const profile = path.join(appData, 'Cindy');
  const drizzle = path.join(root, 'drizzle');
  fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
  fs.mkdirSync(drizzle, { recursive: true, mode: 0o700 });
  const token = randomUUID();
  fs.writeFileSync(path.join(profile, 'host-api-token'), token, { mode: 0o600 });
  fs.writeFileSync(path.join(profile, 'settings.json'), '{"theme":"dark"}');
  fs.writeFileSync(path.join(profile, 'display-language.json'), '{"language":"zh-CN"}');
  fs.writeFileSync(path.join(profile, 'window-theme-mode.json'), '{"mode":"dark","familyId":"cindy"}');
  fs.mkdirSync(path.join(profile, 'owners', 'owner-a'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(profile, 'owners', 'owner-a', 'profile.json'), '{"owner":"owner-a"}');

  await retireDesktopTransports(profile, () => ({ dataOwnerId: 'owner-a', generation: 1 }), () => true, async () => {});
  const initial = await captureCutoverStartup(profile, true);
  assert.ok(initial && !('linux' in initial));
  const emptyInv = async () => new Map();
  const noopBarrier = async () => ({ signal: new AbortController().signal, assertCurrent() {}, async release() {} });
  const boot1 = await openProductionCutover(profile, initial, noopBarrier, emptyInv);
  assert.ok(boot1);
  try {
    await assert.rejects(admitHostProfile(profile, drizzle, boot1.cutover), reboot);
  } finally {
    await boot1.release();
  }
  const boot2 = {
    ...initial,
    boot: { ...initial.boot, boot: `darwin:${randomUUID()}` },
    quietSinceBoot: true,
    revision: String(fs.lstatSync(profile, { bigint: true }).ctimeNs),
  };

  const host1 = await openProductionCutover(profile, boot2, noopBarrier, emptyInv);
  assert.ok(host1);
  const env: NodeJS.ProcessEnv = {};
  const harness = createElectronPathHarness(profile);
  let layout!: NonNullable<ReturnType<typeof prepareAttachedClientDataDir>>;
  let singletonDir!: string;
  try {
    const occ = await admitHostProfile(profile, drizzle, host1.cutover);
    try {
      const endpoint = { instanceId: randomUUID(), baseUrl: 'http://127.0.0.1:19876', pid: process.pid };
      fs.writeFileSync(path.join(profile, 'host-endpoint.json'), JSON.stringify(endpoint));
      const closeListener = await listenForCutoverClient(occ.admission!, endpoint, token, async () => host1.clientBarrier);
      try {
        await attachAdoptedDesktop(profile, env);
        singletonDir = authenticatedClientSingleton(profile, env)!;
        assert.equal(singletonDir, path.join(profile, CLIENT_REGISTRY_DIRECTORY));

        layout = prepareAttachedClientDataDir({
          appDataDir: appData,
          profileDir: profile,
          region: 'global',
          platform: 'darwin',
          sameDirectoryCutover: true,
          expectedScope: cutoverScope(profile),
        })!;
        applyAttachedClientElectronPaths(harness.appPaths, layout);

        const win1Lock = acquireScopedSingleInstanceLock({
          appPaths: harness.appPaths,
          lockScopeDir: authenticatedClientSingleton(resolveBusinessUserDataDir(harness.appPaths.getPath('userData')), env)!,
          ensureDir: (dir) => fs.mkdirSync(dir, { recursive: true }),
          requestLock: () => {
            fs.symlinkSync(`win1-${process.pid}`, path.join(harness.appPaths.getPath('userData'), 'SingletonLock'));
            return true;
          },
        });
        assert.equal(win1Lock, true);
        assert.equal(harness.state.userData, layout.root);
        assert.equal(harness.state.sessionData, layout.sessionDataDir);

        const win2 = createElectronPathHarness(layout.root);
        win2.state.sessionData = layout.sessionDataDir;
        const win2Lock = acquireScopedSingleInstanceLock({
          appPaths: win2.appPaths,
          lockScopeDir: authenticatedClientSingleton(resolveBusinessUserDataDir(win2.appPaths.getPath('userData')), env)!,
          requestLock: () => fs.lstatSync(path.join(win2.appPaths.getPath('userData'), 'SingletonLock'), { throwIfNoEntry: false }) === undefined,
        });
        assert.equal(win2Lock, false);
        assert.equal(win2.state.userData, layout.root);
        assert.equal(win2.state.sessionData, layout.sessionDataDir);

        fs.mkdirSync(path.join(singletonDir, '.dev-instances'), { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(singletonDir, '.dev-instances', `${process.pid}.json`), JSON.stringify({ runtime: 'client', pid: process.pid }));
      } finally {
        await closeListener();
      }
      fs.rmSync(path.join(profile, 'host-endpoint.json'), { force: true });
      await host1.checkpoint();
      await host1.finishClean(() => occ.release());
    } finally {
      occ.release();
    }
  } finally {
    await host1.release();
  }

  const childOut = await runIsolatedChild(
    `const fs = require('node:fs'), p = require('node:path');
     const root = process.env.CLIENT_ROOT;
     const sess = process.env.SESSION_DIR;
     const crash = process.env.CRASH_DIR;
     const single = process.env.SINGLETON_DIR;
     fs.writeFileSync(p.join(root, 'Local State'), JSON.stringify({ os_crypt: { v: 1 } }));
     fs.writeFileSync(p.join(root, 'window-state.json'), JSON.stringify({ width: 1440, height: 900 }));
     fs.mkdirSync(p.join(root, 'diagnostics', 'run-markers'), { recursive: true });
     fs.writeFileSync(p.join(root, 'diagnostics', 'run-markers', 'run-1.json'), JSON.stringify({ exitCode: 0 }));
     fs.mkdirSync(p.join(root, 'logs'), { recursive: true });
     fs.symlinkSync('main-2026-12-16.log', p.join(root, 'logs', '.current.log.9999.tmp'));
     fs.mkdirSync(p.join(root, 'owners', 'owner-a'), { recursive: true });
     fs.writeFileSync(p.join(root, 'owners', 'owner-a', 'host-roster-dirty.json'), JSON.stringify({ revision: 'r1' }));
     fs.writeFileSync(p.join(sess, 'Preferences'), JSON.stringify({ flushed: true }));
     fs.mkdirSync(p.join(sess, 'Network'), { recursive: true });
     fs.writeFileSync(p.join(sess, 'Network', 'Cookies'), 'cookies-late');
     fs.mkdirSync(p.join(sess, 'Cache'), { recursive: true });
     fs.writeFileSync(p.join(sess, 'Cache', 'data_0'), 'cache-late');
     fs.writeFileSync(p.join(crash, 'metadata'), 'crash-late');
     fs.symlinkSync('148.0.0.0', p.join(root, 'RunningChromeVersion'));
     fs.rmSync(p.join(single, 'SingletonLock'), { force: true });
     fs.rmSync(p.join(single, '.dev-instances', process.env.REG_FILE), { force: true });
     console.log('late-ok');`,
    {
      CLIENT_ROOT: layout.root,
      SESSION_DIR: layout.sessionDataDir,
      CRASH_DIR: layout.crashDumpsDir,
      SINGLETON_DIR: singletonDir,
      REG_FILE: `${process.pid}.json`,
    },
  );
  assert.equal(childOut, 'late-ok');

  assert.deepEqual(
    flushAttachedClientStorageSafely({
      flushStorageData: () => fs.writeFileSync(path.join(harness.appPaths.getPath('sessionData'), 'FlushMarker'), '1'),
      sessionDataDir: () => harness.appPaths.getPath('sessionData'),
    }),
    { flushed: true },
  );
  assert.deepEqual(
    flushAttachedClientStorageSafely({
      flushStorageData: () => assert.fail('must refuse flush to profileDir'),
      sessionDataDir: () => profile,
    }),
    { flushed: false, reason: 'unisolated-session-data' },
  );

  const homeDir = 'C:\\Users\\Alice';
  const resourcesPath = 'C:\\Users\\Alice\\AppData\\Local\\Programs\\Cindy\\resources';
  assert.equal(mainCompileCacheAllowed({ isPackaged: true, platform: 'win32', resourcesPath, homeDir }), true);
  assert.equal(mainCompileCacheAllowed({ isPackaged: true, platform: 'darwin', resourcesPath: '/Applications/Cindy.app/Contents/Resources', homeDir: '/Users/alice' }), false);
  assert.equal(mainCompileCacheAllowed({ isPackaged: true, platform: 'win32', resourcesPath: 'C:\\Program Files\\Cindy\\resources', homeDir }), false);

  const blockedCache = startMainCompileCache(
    { userDataDir: profile, forbiddenProfileDir: profile, buildId: '1.2.3-g3', isPackaged: true, platform: 'win32', resourcesPath, homeDir },
    {
      enableCompileCache() { assert.fail('must refuse compile cache inside forbiddenProfileDir'); },
      flushCompileCache() {},
      getCompileCacheDir: () => undefined,
      realpath: (v) => v,
    },
  );
  assert.equal(blockedCache.status, 'not-allowed');

  let compiledDir = '';
  const isolatedCache = startMainCompileCache(
    { userDataDir: layout.root, forbiddenProfileDir: profile, buildId: '1.2.3-g3', isPackaged: true, platform: 'win32', resourcesPath, homeDir },
    {
      enableCompileCache(dir) {
        compiledDir = dir;
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'entry.cache'), 'v8');
        return { status: 1 };
      },
      flushCompileCache() {
        fs.writeFileSync(path.join(compiledDir, 'entry.cache'), 'v8-flushed');
      },
      getCompileCacheDir: () => undefined,
      realpath: (v) => v,
    },
  );
  assert.equal(isolatedCache.status, 'enabled');
  isolatedCache.flush();
  await isolatedCache.pruneUnused();

  assert.equal(recordGpuCrashLoopFallback({ userDataDir: layout.root, appVersion: '1.2.3', crashCount: 3 }), true);
  assert.deepEqual(
    readAttachedFallbackJson(path.join(layout.root, 'window-theme-mode.json'), 'window-theme-mode.json', 4096),
    { mode: 'dark', familyId: 'cindy' },
  );

  const { registered, revision } = (await captureCutoverStartup(profile, true)) as typeof initial;
  const host2 = await openProductionCutover(
    profile,
    { ...boot2, registered, revision },
    noopBarrier,
    emptyInv,
  );
  assert.ok(host2);
  try {
    const occ2 = await admitHostProfile(profile, drizzle, host2.cutover);
    try {
      occ2.admission!.assertCurrent();
      await host2.checkpoint();
      await host2.finishClean(() => occ2.release());
    } finally {
      occ2.release();
    }
  } finally {
    await host2.release();
  }

  assert.equal(fs.readFileSync(path.join(profile, 'settings.json'), 'utf8'), '{"theme":"dark"}');
  assert.equal(fs.readFileSync(path.join(profile, 'display-language.json'), 'utf8'), '{"language":"zh-CN"}');
  assert.equal(fs.existsSync(path.join(profile, 'Local State')), false);
  assert.equal(fs.existsSync(path.join(profile, 'Preferences')), false);
  assert.equal(fs.existsSync(path.join(profile, 'window-state.json')), false);
  assert.equal(fs.existsSync(path.join(profile, 'main-compile-cache')), false);
  assert.equal(fs.existsSync(path.join(profile, 'gpu-rendering-policy.json')), false);

  const reopenedLayout = prepareAttachedClientDataDir({
    appDataDir: appData,
    profileDir: profile,
    region: 'global',
    platform: 'darwin',
    sameDirectoryCutover: true,
    expectedScope: cutoverScope(profile),
  });
  assert.equal(reopenedLayout?.root, layout.root);
});

test('G3 security control: real legacy business mutations, hold, and forbidden artifacts are still blocked', inPlace, async t => {
  const f1 = createWindowsCutoverFixture(t);
  const first = await f1.adoptFirstBoot();
  await first.finishCleanShutdown();
  await first.closeAfterShutdown(() => {});

  assert.throws(() => enterLegacyWriter(f1.profile), { code: 'HOST_PROFILE_ADOPTED' });

  const db = new DatabaseSync(f1.account);
  db.exec("INSERT INTO messages VALUES ('rogue-legacy-write')");
  db.close();
  await assert.rejects(f1.launch(), reboot);

  const f2 = createWindowsCutoverFixture(t);
  const beforeOwner = await sharedProfileFingerprint(f2.profile);
  fs.mkdirSync(path.join(f2.profile, 'owners', 'example'), { recursive: true });
  fs.writeFileSync(path.join(f2.profile, 'owners', 'example', 'settings.json'), '{"theme":"light"}');
  assert.notEqual(await sharedProfileFingerprint(f2.profile), beforeOwner);

  const f3 = createWindowsCutoverFixture(t);
  fs.mkdirSync(path.join(f3.profile, 'logs'), { recursive: true });
  if (process.platform !== 'win32') {
    fs.symlinkSync('main-2026-12-15.log', path.join(f3.profile, 'logs', '.current.log.9999.tmp'));
  } else {
    fs.symlinkSync(f3.drizzle, path.join(f3.profile, 'logs', '.current.log.9999.tmp'), 'junction');
  }
  await assert.rejects(sharedProfileFingerprint(f3.profile), denied);

  const f4 = createWindowsCutoverFixture(t);
  const clientDir = path.join(f4.profile, CLIENT_REGISTRY_DIRECTORY);
  fs.mkdirSync(clientDir, { recursive: true });
  fs.writeFileSync(path.join(clientDir, 'SingletonLock'), 'regular-file-not-symlink');
  await assert.rejects(sharedProfileFingerprint(f4.profile), denied);

  const f5 = createWindowsCutoverFixture(t);
  const f5Before = await sharedProfileFingerprint(f5.profile);
  fs.mkdirSync(path.join(f5.profile, 'cindy-versions'), { recursive: true });
  const selectedPath = path.join(f5.profile, 'cindy-versions', 'selected.json');
  fs.writeFileSync(selectedPath, '{"id":"original"}\n');
  assert.notEqual(await sharedProfileFingerprint(f5.profile), f5Before);
  const hardlinkTarget = path.join(f5.profile, 'cindy-versions', 'selected-link.json');
  fs.linkSync(selectedPath, hardlinkTarget);
  await assert.rejects(sharedProfileFingerprint(f5.profile), denied);

  const f6 = createWindowsCutoverFixture(t);
  const host6 = await f6.adoptFirstBoot();
  await host6.finishCleanShutdown();
  await host6.closeAfterShutdown(() => {});
  f6.state.held = true;
  await assert.rejects(f6.launch(), busy);
  f6.state.held = false;
  const recovered = await f6.launch();
  try {
    assert.equal(isHostProfileAdopted(f6.profile), true);
  } finally {
    await recovered.finishCleanShutdown();
    await recovered.closeAfterShutdown(() => {});
  }
});

test('G3 non-managed mode and Linux separate-target cutover remain unregressed', async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cutover-g3-linux-')));
  t.after(() => {
    resetAttachedClientDataForTest();
    fs.rmSync(root, { recursive: true, force: true });
  });
  recordSlowFsProbe(root, t);
  const appData = path.join(root, 'appData');
  const linuxPaths = linuxCutoverPaths(appData, 'global');
  const legacyProfile = linuxPaths.source;
  fs.mkdirSync(legacyProfile, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(legacyProfile, 'settings.json'), '{"theme":"light"}');

  assert.equal(prepareAttachedClientDataDir({
    appDataDir: appData,
    profileDir: legacyProfile,
    region: 'global',
    platform: 'darwin',
    sameDirectoryCutover: false,
  }), null);
  const legacyLease = enterLegacyWriter(legacyProfile);
  legacyLease.release();

  assert.equal(prepareAttachedClientDataDir({
    appDataDir: appData,
    profileDir: linuxPaths.target,
    region: 'global',
    platform: 'linux',
    sameDirectoryCutover: true,
  }), null);

  if (process.getuid && process.getuid() !== 0) {
    fs.mkdirSync(path.join(linuxPaths.source, '.dev-instances'), { recursive: true, mode: 0o700 });
    const oldBoot = `linux:${randomUUID()}`;
    const newBoot = `linux:${randomUUID()}`;
    publishLinuxRetirement(linuxPaths, linuxPaths.source, oldBoot, 'owner-linux', 2);
    const futureNs = BigInt(Date.now() + 60_000) * 1_000_000n;
    const cutover = await openLinuxCutover(linuxPaths, async () => ({ boot: newBoot, startNs: futureNs }));
    try {
      const evidence = await cutover.cutover.verifyRetirement(linuxPaths.target);
      assert.equal(evidence.profile, linuxPaths.target);
      cutover.cutover.sealRetirement?.();
      assert.equal(linuxDesktopTarget(linuxPaths, linuxPaths.source), linuxPaths.target);
    } finally {
      cutover.release();
      try {
        fs.chmodSync(path.join(linuxPaths.source, '.dev-instances'), 0o700);
      } catch {
      }
    }
  }
});
