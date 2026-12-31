import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { retireDesktopTransports } from '../../apps/desktop/src/main/host-cutover-launch.js';
import { markStartupNoticeStart, processAlive, startupNoticeDone, type ChainEnvironment } from '../../apps/desktop/src/main/startupNoticeChain.js';
import { runBehindHostUntilItStops } from '../../apps/host/scripts/host-package-release.js';
import { admitHostProfile } from '../../apps/host/src/agent/handover-admission.js';
import { captureCutoverStartup, openProductionCutover } from '../../apps/host/src/agent/production-cutover.js';
import { startHostStartupNotice } from '../../apps/host/src/agent/startup-notice.js';
import { windowsCutoverNativePorts } from '../../apps/host/src/agent/windows-production-cutover.js';
import { bootNamed } from '../../apps/host/src/test-support/boot-identity.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const desktopRequire = createRequire(path.join(repoRoot, 'apps/desktop/package.json'));
const hostRequire = createRequire(path.join(repoRoot, 'apps/host/package.json'));

function resolveRealElectronBinary(): string | null {
  try {
    const candidate = desktopRequire('electron') as string;
    return typeof candidate === 'string' && fs.existsSync(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

const requireRealElectron = process.env.CINDY_REQUIRE_REAL_ELECTRON === '1';
const electronBinary = resolveRealElectronBinary();
const skipReal = !requireRealElectron ? 'set CINDY_REQUIRE_REAL_ELECTRON=1 to run real Electron notice cutover checks' : false;

function bundleElectronScript(entryPoint: string, outfile: string): void {
  const { buildSync } = hostRequire('esbuild') as typeof import('esbuild');
  buildSync({
    absWorkingDir: repoRoot,
    entryPoints: [entryPoint],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    external: ['electron'],
  });
}

function cleanElectronEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !['ELECTRON_RUN_AS_NODE', 'NODE_OPTIONS', 'NODE_PATH'].includes(name)));
}

async function waitForNoticeShown(child: ChildProcess): Promise<void> {
  const signal = AbortSignal.timeout(15_000);
  while (true) {
    const [message] = await once(child, 'message', { signal });
    if (message === 'shown') return;
  }
}

async function waitForProcessGone(pid: number): Promise<boolean> {
  const deadline = Date.now() + 5_000;
  // real-wait: another Electron process has to end by itself
  while (processAlive(pid) && Date.now() < deadline) await delay(50);
  return !processAlive(pid);
}

test('macOS real Electron startup notice passes cutover with real /bin/ps, has no detached helpers, and closes cleanly', {
  skip: skipReal || (process.platform !== 'darwin' && 'macOS-only real Electron check'),
  timeout: 90_000,
}, async () => {
  assert.ok(electronBinary, 'real Electron binary is required');
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-real-notice-mac-')));
  let notice: ReturnType<typeof startHostStartupNotice> | undefined;
  const extraPids = new Set<number>();
  try {
    const bundle = path.join(root, 'Electron.app');
    fs.cpSync(path.resolve(electronBinary, '../../..'), bundle, { recursive: true, verbatimSymlinks: true });
    runBehindHostUntilItStops(bundle);
    const packagedElectron = path.join(bundle, 'Contents/MacOS/Electron');
    const noticeBundle = path.join(root, 'startup-notice.cjs');
    bundleElectronScript('apps/host/scripts/startup-notice.cts', noticeBundle);

    const drizzle = path.join(root, 'drizzle');
    const chainRoot = path.join(root, 'chain');
    fs.mkdirSync(drizzle);
    fs.mkdirSync(chainRoot, { mode: 0o700 });
    fs.writeFileSync(path.join(drizzle, '0000_fixture.sql'), 'SELECT 1');

    const prepareRebootedProfile = async (name: string) => {
      const dir = path.join(root, name);
      fs.mkdirSync(dir);
      await retireDesktopTransports(dir, () => ({ dataOwnerId: 'local-v1', generation: 1 }), () => true, async () => {});
      const snap = await captureCutoverStartup(dir, true);
      assert.ok(snap && !('linux' in snap) && !('windows' in snap));
      const prior = (await openProductionCutover(dir, snap, barrier))!;
      try {
        await assert.rejects(admitHostProfile(dir, drizzle, prior.cutover), { code: 'WRITER_RESTART_REQUIRED' });
      } finally {
        await prior.release();
      }
      const nextBoot = {
        ...snap,
        boot: { ...snap.boot, boot: bootNamed(`${name}-second`) },
        quietSinceBoot: true,
        revision: String(fs.lstatSync(dir, { bigint: true }).ctimeNs),
      };
      return { dir, nextBoot };
    };

    const barrier = async () => ({ signal: new AbortController().signal, assertCurrent() {}, async release() {} });
    const first = await prepareRebootedProfile('profile');
    const second = await prepareRebootedProfile('profile-mid-close');

    const env: ChainEnvironment = { root: chainRoot, uid: process.getuid?.(), now: () => Date.now(), alive: processAlive, updating: () => false };
    markStartupNoticeStart({ region: 'global', platform: 'darwin', text: 'Starting Cindy…', startedAt: Date.now() - 5000, environment: env });
    let noticeChild: ChildProcess | undefined;
    notice = startHostStartupNotice({
      region: 'global', platform: 'darwin', electronBinary: packagedElectron, scriptPath: noticeBundle, environment: env,
      spawnChild: (bin, args) => (noticeChild = spawn(bin, args, { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], env: cleanElectronEnv() })),
    });
    assert.ok(noticeChild);
    await waitForNoticeShown(noticeChild);
    const noticePid = notice.pid();
    assert.ok(noticePid && processAlive(noticePid));
    const appType = execFileSync('/usr/bin/lsappinfo', ['info', '-only', 'ApplicationType', String(noticePid)], { encoding: 'utf8' })
      .trim().replace(/^.*=/, '');
    assert.notEqual(appType, '"Foreground"', 'shared Electron notice must stay out of the Dock');

    const blockedAt = performance.now();
    const blocked = (await openProductionCutover(first.dir, first.nextBoot, barrier))!;
    try {
      await assert.rejects(admitHostProfile(first.dir, drizzle, blocked.cutover), { code: 'WRITER_RESTART_REQUIRED' });
    } finally {
      await blocked.release();
    }
    assert.ok(performance.now() - blockedAt >= 4500, 'unowned notice must fail inside awaitQuiet');

    const allowed = (await openProductionCutover(first.dir, first.nextBoot, barrier, undefined, notice))!;
    try {
      const occupancy = await admitHostProfile(first.dir, drizzle, allowed.cutover);
      occupancy.release();
    } finally {
      await allowed.release();
    }

    noticeChild.send('close');
    const afterMidClose = (await openProductionCutover(second.dir, second.nextBoot, barrier, undefined, notice))!;
    try {
      const occupancy = await admitHostProfile(second.dir, drizzle, afterMidClose.cutover);
      occupancy.release();
    } finally {
      await afterMidClose.release();
    }

    await notice.close();
    assert.equal(notice.pid(), undefined);
    assert.equal(processAlive(noticePid), false);

    const spawnPackagedNotice = (tag: string) => {
      const helperChain = path.join(root, `chain-${tag}`);
      fs.mkdirSync(helperChain, { mode: 0o700 });
      const helperEnv: ChainEnvironment = { root: helperChain, uid: process.getuid?.(), now: () => Date.now(), alive: processAlive, updating: () => false };
      markStartupNoticeStart({ region: 'global', platform: 'darwin', text: 'Starting Cindy…', startedAt: Date.now() - 5000, environment: helperEnv });
      const startedAt = Date.now() - 5000;
      const chainDir = path.join(helperChain, fs.readdirSync(helperChain)[0]!);
      const profileDir = path.join(chainDir, `p-${tag}`);
      const args = [
        noticeBundle, '--disable-crash-reporter', '--disable-breakpad', '--disable-background-networking',
        `--cindy-notice-profile=${profileDir}`, `--cindy-notice-dir=${chainDir}`,
        `--cindy-notice-started=${startedAt}`,
      ];
      return { args };
    };

    const sigtermCase = spawnPackagedNotice('sigterm');
    const sigtermChild = spawn(packagedElectron, [...sigtermCase.args, `--cindy-notice-host=${process.pid}`], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'], env: cleanElectronEnv(),
    });
    assert.ok(sigtermChild.pid);
    extraPids.add(sigtermChild.pid);
    await waitForNoticeShown(sigtermChild);
    sigtermChild.kill('SIGTERM');
    assert.equal(await waitForProcessGone(sigtermChild.pid), true, 'startup notice must exit on SIGTERM');

    const sigkillCase = spawnPackagedNotice('sigkill');
    const parentScript = `
const { spawn } = require('node:child_process');
const child = spawn(process.argv[1], [...JSON.parse(process.argv[2]), '--cindy-notice-host=' + process.pid], {
  stdio: ['ignore', 'ignore', 'ignore', 'ipc'], env: process.env,
});
child.on('message', m => { if (m === 'shown') process.send(child.pid); });
setTimeout(() => process.exit(0), 60000);
`;
    const fakeHost = spawn(process.execPath, ['-e', parentScript, packagedElectron, JSON.stringify(sigkillCase.args)], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'], env: cleanElectronEnv(),
    });
    assert.ok(fakeHost.pid);
    extraPids.add(fakeHost.pid);
    const [orphanPid] = await once(fakeHost, 'message', { signal: AbortSignal.timeout(15_000) }) as [number];
    extraPids.add(orphanPid);
    fakeHost.kill('SIGKILL');
    assert.equal(await waitForProcessGone(orphanPid), true, 'startup notice must exit when its Host is killed');
  } finally {
    await notice?.close();
    for (const pid of extraPids) try { process.kill(pid, 'SIGKILL'); } catch {}
    startupNoticeDone();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('Windows real Electron startup notice is exempted by real PowerShell inspectWindows and caught when unowned', {
  skip: skipReal || (process.platform !== 'win32' && 'Windows-only real Electron check'),
  timeout: 60_000,
}, async t => {
  assert.ok(electronBinary, 'real Electron binary is required');
  const previousPsModulePath = process.env.PSModulePath;
  delete process.env.PSModulePath;
  t.after(() => {
    if (previousPsModulePath !== undefined) process.env.PSModulePath = previousPsModulePath;
  });

  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-real-notice-win-')));
  let singleton: ChildProcess | undefined;
  let notice: ReturnType<typeof startHostStartupNotice> | undefined;
  try {
    const noticeBundle = path.join(root, 'startup-notice.cjs');
    const singletonBundle = path.join(root, 'profile-singleton.cjs');
    bundleElectronScript('apps/host/scripts/startup-notice.cts', noticeBundle);
    bundleElectronScript('apps/host/scripts/profile-singleton.cts', singletonBundle);

    const profile = path.join(root, 'Profile');
    const chainRoot = path.join(root, 'chain');
    fs.mkdirSync(profile);
    fs.mkdirSync(chainRoot);
    const receipt = path.join(profile, 'handover-reboot.sqlite');
    fs.writeFileSync(receipt, '');
    const ps = path.join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe');
    execFileSync(ps, ['-NoProfile', '-NonInteractive', '-Command',
      "$me = [Security.Principal.WindowsIdentity]::GetCurrent().User; foreach ($p in @($env:P1, $env:P2)) { $a = Get-Acl -LiteralPath $p; $a.SetOwner($me); Set-Acl -LiteralPath $p -AclObject $a }"],
    { windowsHide: true, env: { ...process.env, P1: profile, P2: receipt } });

    singleton = spawn(electronBinary, [singletonBundle, profile], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true, env: cleanElectronEnv(),
    });
    const [acquired] = await once(singleton, 'message', { signal: AbortSignal.timeout(15_000) });
    assert.equal(acquired, 'acquired');
    assert.ok(singleton.pid);

    const env: ChainEnvironment = { root: chainRoot, uid: undefined, now: () => Date.now(), alive: processAlive, updating: () => false };
    markStartupNoticeStart({ region: 'global', platform: 'win32', text: 'Starting Cindy…', startedAt: Date.now() - 5000, environment: env });
    let noticeChild: ChildProcess | undefined;
    notice = startHostStartupNotice({
      region: 'global', platform: 'win32', electronBinary, scriptPath: noticeBundle, environment: env,
      spawnChild: (bin, args) => (noticeChild = spawn(bin, args, { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true, env: cleanElectronEnv() })),
    });
    assert.ok(noticeChild);
    await waitForNoticeShown(noticeChild);
    const noticePid = notice.pid();
    assert.ok(noticePid && processAlive(noticePid));

    const describeWriters = (pids: readonly number[]) => {
      if (!pids.length) return '';
      try {
        return execFileSync(ps, ['-NoProfile', '-NonInteractive', '-Command',
          `Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -in @(${pids.join(',')}) } | Select-Object ProcessId,ParentProcessId,SessionId,Name,CommandLine | ConvertTo-Json -Compress`],
        { windowsHide: true, encoding: 'utf8' });
      } catch { return ''; }
    };

    const ownedSample = await windowsCutoverNativePorts.inspect(profile, singleton.pid, false, noticePid);
    assert.deepEqual(ownedSample.writers, [], describeWriters(ownedSample.writers));
    assert.match(String(ownedSample.notice ?? ''), /^[1-9]\d*$/);

    const unownedSample = await windowsCutoverNativePorts.inspect(profile, singleton.pid, false, undefined);
    assert.ok(unownedSample.writers.includes(noticePid));

    const lastSpawned = notice.lastSpawned?.();
    assert.equal(lastSpawned?.pid, noticePid);
    const lastNotice = { pid: noticePid, minCreatedTicks: String(ownedSample.notice) };

    noticeChild.send('close');
    const deadline = performance.now() + 5000;
    let settled = false;
    while (performance.now() < deadline) {
      const livePid = notice.pid();
      const sample = await windowsCutoverNativePorts.inspect(profile, singleton.pid, false, livePid, lastNotice);
      if (sample.writers.length === 0) {
        if (!livePid && !processAlive(noticePid)) { settled = true; break; }
      } else {
        assert.equal(sample.onlyExitingNotice, true, describeWriters(sample.writers));
      }
    }
    assert.equal(settled, true, 'mid-flight closed notice must settle to zero writers within 5s');

    await notice.close();
    assert.equal(notice.pid(), undefined);
    assert.equal(processAlive(noticePid), false);

    const afterCloseSample = await windowsCutoverNativePorts.inspect(profile, singleton.pid, false, undefined);
    assert.deepEqual(afterCloseSample.writers, [], describeWriters(afterCloseSample.writers));
  } finally {
    await notice?.close();
    if (singleton) {
      if (singleton.connected) singleton.disconnect();
      if (singleton.exitCode === null && singleton.signalCode === null) {
        try { await once(singleton, 'exit', { signal: AbortSignal.timeout(3000) }); }
        catch {
          if (singleton.exitCode === null && singleton.signalCode === null) singleton.kill('SIGKILL');
          try { await once(singleton, 'exit', { signal: AbortSignal.timeout(3000) }); } catch {}
        }
      }
    }
    startupNoticeDone();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
