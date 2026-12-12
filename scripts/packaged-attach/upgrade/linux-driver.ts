import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rename, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { brandUserDataDirName, resolveCindyRegion } from '@cindy/maker-shared/brand-identity';
import { chromium } from 'playwright-core';
import { isolatedEnv } from '../../shared/packaged-env.mts';
import { control } from '../driver.mts';
import { assertRunAllowed, until } from '../run-dir.mts';
import { checkCandidatePair, serveUpgradePayload, verifyRetainedCandidate, type PackageSource } from './candidate.ts';
import { holdSingleton, probeSingleton } from './linux-singleton-probe.ts';
import { corruptStaged, installState, linuxPreflight, linuxProfile, oldExit, readProc, sessionBus, verifyInstallFailure, type Proc } from './linux-sources.ts';
import { linuxOutcome, linuxUpdateLog, type LinuxOutcome } from './linux-update-log.ts';
import { bannerNames } from './mac-driver.ts';

declare const window: { electronAPI: { appVersion: string; checkForUpdate(): Promise<unknown>; getUpdateStatus(): Promise<{ status: string; version?: string }> } };
const execute = promisify(execFile), self = fileURLToPath(import.meta.url);
const blocked = (reason: string) => ({ status: 'blocked' as const, reason });
export const linuxRounds = [...linuxProfile.rounds, 'install-failed'];
export const subreaper = (argv: string[]) => ['-I', '-c', 'import ctypes, os, sys\nassert ctypes.CDLL(None, use_errno=True).prctl(36, 1, 0, 0, 0) == 0\n' +
  "os.environ['CINDY_UPGRADE_SUBREAPER'] = str(os.getpid())\nos.execv(sys.argv[1], sys.argv[1:])", ...argv];

export function w0Launch(home: string, base: NodeJS.ProcessEnv, port: number) {
  const env: NodeJS.ProcessEnv = { ...isolatedEnv(home, base), XDG_CONFIG_HOME: path.join(home, 'config'), XDG_DATA_HOME: path.join(home, 'data'),
    XDG_CACHE_HOME: path.join(home, 'cache'), XDG_STATE_HOME: path.join(home, 'state'), XDG_RUNTIME_DIR: path.join(home, 'runtime'), LC_TIME: 'C', TZ: 'UTC' };
  return { env, args: ['--password-store=basic', '--proxy-server=http://127.0.0.1:9', '--proxy-bypass-list=localhost;127.0.0.1;[::1]',
    ...(port ? ['--remote-debugging-address=127.0.0.1', '--remote-debugging-port=' + port] : [])] };
}

export async function seedHostToken(home: string, profile: string, region: string) {
  const userData = path.join(home, 'config', brandUserDataDirName(resolveCindyRegion(region)));
  await mkdir(userData, { recursive: true, mode: 0o700 });
  await copyFile(path.join(profile, 'host-api-token'), path.join(userData, 'host-api-token'));
  return userData;
}

export async function canonical(prefix: string, observers: string[]) {
  return { prefix: await realpath(prefix), observers: await Promise.all(observers.map(file => realpath(file))) };
}
export async function scan(root = '/proc') {
  const pids = (await readdir(root)).filter(name => /^\d+$/.test(name)).map(Number);
  return (await Promise.all(pids.map(pid => readProc(pid, root).catch(() => undefined)))).filter((p): p is Proc => !!p);
}
export function findRelaunch(table: Proc[], exe: string, skip: number) {
  const leaders = table.filter(p => p.pid !== skip && p.sid === p.pid && p.exe === exe);
  assert.ok(leaders.length <= 1, 'ambiguous old relaunch');
  return leaders[0];
}

export function roundGate(round: string, capabilities: string[]) {
  if (linuxProfile.faultRounds.includes(round) && !capabilities.includes(linuxProfile.fault)) return { status: 'failed' as const, reason: 'injection-missed' };
  return round === 'install-failed' ? undefined : blocked('linux-successor-observer-missing');
}

const exitOf = (child: ChildProcess, deadline: number) => until('process exit', deadline,
  () => child.exitCode === null && child.signalCode === null ? undefined : [child.exitCode, child.signalCode] as const, 100);
const lockScope = (config: string, pid: number, deadline: number) => until('lock scope', deadline, async () => {
  for (const name of await readdir(config).catch(() => [])) {
    if (await readlink(path.join(config, name, 'SingletonLock')).catch(() => '') === os.hostname() + '-' + pid) return realpath(path.join(config, name));
  }
}, 200);

async function cdpPage(pid: number, port: number, deadline: number) {
  const url = await until('W0 debugging endpoint', deadline, async () => {
    const reply = await fetch('http://127.0.0.1:' + port + '/json/version', { signal: AbortSignal.timeout(1000) }).catch(() => undefined);
    return reply?.ok ? String((await reply.json()).webSocketDebuggerUrl) : undefined;
  }, 200);
  const browser = await chromium.connectOverCDP(url);
  const info = await (await browser.newBrowserCDPSession()).send('SystemInfo.getProcessInfo');
  assert.equal(info.processInfo.find(p => p.type === 'browser')?.id, pid, 'CDP belongs to W0');
  return { browser, page: await until('W0 renderer', deadline, () => browser.contexts().flatMap(c => c.pages()).find(p => p.url().startsWith('file:')), 200) };
}

export async function linuxRound(o: { round: string; pins: string; host: string; old: string; next: string; runDir: string }) {
  try { assertRunAllowed(process.env); } catch { return blocked('gui-test-disabled'); }
  if (process.platform !== 'linux') return blocked('linux-required');
  if (process.env.CINDY_UPGRADE_SUBREAPER !== String(process.pid)) return blocked('subreaper-missing');
  let pins: { old: PackageSource; next: PackageSource };
  try {
    assert.ok(linuxRounds.includes(o.round) && path.isAbsolute(o.runDir));
    pins = JSON.parse(await readFile(o.pins, 'utf8'));
    checkCandidatePair(pins, pins);
    assert.equal(pins.next.target, 'linux-' + process.arch);
  } catch { return blocked('immutable-candidates'); }
  const packages = (await Promise.all([o.host, o.old, o.next].map(dir => stat(dir).then(s => s.isDirectory(), () => false)))).every(Boolean);
  const bus = await sessionBus().catch(() => undefined), env = process.env;
  const check = (more: object) => linuxPreflight({ packages, display: !!(env.DISPLAY && env.DBUS_SESSION_BUS_ADDRESS && bus),
    bus: bus ?? { names: [], activatable: [] }, prefix: '/', observers: [], ...more });
  const early = check({});
  if (early.status === 'blocked') return early;
  const deadline = Date.now() + 20 * 60_000, attach = path.join(o.runDir, 'attach'), scratch = path.join(o.runDir, 'upgrade'), home = path.join(attach, 'home');
  await mkdir(o.runDir);
  await execute(process.execPath, [...process.execArgv, path.join(self, '../../driver.mts'), 'start', '--run-dir', attach, '--host', o.host, '--desktop', o.next,
    '--commit', pins.next.commit, '--region', pins.next.region, '--deadline-s', '1500']);
  const children: ChildProcess[] = [];
  let stray: Proc | undefined;
  try {
    const summary = JSON.parse(await readFile(path.join(attach, 'driver.json'), 'utf8')).summary;
    await Promise.all([mkdir(scratch, { mode: 0o700 }), mkdir(path.join(home, 'runtime'), { mode: 0o700 })]);
    const tmp = await mkdtemp(path.join(scratch, 'packages-'));
    const deb = async (dir: string, pin: PackageSource) => (await verifyRetainedCandidate(dir, tmp, pin, JSON.parse(await readFile(path.join(dir, 'acquisition.json'), 'utf8'))))
      .index.payloads.find(p => p.role === 'installer' && p.name.endsWith('.deb'))!;
    const [oldDeb, nextDeb] = [await deb(o.old, pins.old), await deb(o.next, pins.next)];
    const prefix = path.join(home, 'opt', 'Cindy upgrade'), executable = path.join(prefix, 'current', 'Cindy');
    const base = { ...env, CINDY_HOST_API: summary.baseUrl, CINDY_HOST_INSTANCE: summary.hostInstance, NODE_EXTRA_CA_CERTS: path.join(attach, 'auth', 'auth-ca.pem'),
      CINDY_HOST_ENDPOINT_DIR: path.join(attach, 'endpoints'), XDT_DEVICE_ID_OVERRIDE: 'cindy-packaged-upgrade', XDT_DISABLE_MODELS_FETCH: '1', XDT_CDN_BASE_URL: 'http://127.0.0.1:9' };
    await execute('bash', [fileURLToPath(new URL('../../../apps/desktop/resources/linux/install-user.sh', import.meta.url)), '--install',
      path.join(o.old, oldDeb.name), oldDeb.sha256, prefix], { env: w0Launch(home, base, 0).env });
    const [oldRelease, oldExe] = await Promise.all([realpath(path.join(prefix, 'current')), realpath(executable)]), probe = path.join(scratch, path.basename(oldExe));
    await copyFile(await realpath((await execute('sh', ['-c', 'command -v python3'])).stdout.trim()), probe).then(() => chmod(probe, 0o700));
    const profile = await realpath(await seedHostToken(home, path.join(attach, 'profile'), pins.old.region));
    const ready = check(await canonical(prefix, [process.execPath, process.cwd(), o.host, scratch, probe]));
    if (ready.status === 'blocked') return ready;
    const launch = (port: number) => {
      const w = w0Launch(home, base, port), child = spawn(executable, w.args, { env: w.env, cwd: home, stdio: 'ignore' });
      return children.push(child), child;
    };
    let capabilities = ready.capabilities;
    if (linuxProfile.faultRounds.includes(o.round)) {
      const first = launch(0), lock = await lockScope(path.join(home, 'config'), first.pid!, deadline);
      first.kill('SIGTERM'); await exitOf(first, deadline);
      const hold = await holdSingleton(lock, scratch, probe);
      try { capabilities = (check({ singleton: await probeSingleton(hold, () => launch(0)) }) as typeof ready).capabilities; }
      finally { await hold.release(); }
    }
    const gate = roundGate(o.round, capabilities);
    if (gate) return gate;
    const feed = await serveUpgradePayload(tmp, path.join(o.next, nextDeb.name), pins.next, { size: nextDeb.size, sha256: nextDeb.sha256 }, 'installer');
    base.XDT_CDN_BASE_URL = feed.baseUrl;
    try {
      const reserve = createServer().listen(0, '127.0.0.1'), port = (await once(reserve, 'listening'), reserve.address() as { port: number }).port;
      await new Promise(resolve => reserve.close(resolve));
      const w0 = launch(port), { browser, page } = await cdpPage(w0.pid!, port, deadline);
      try {
        assert.equal(await page.evaluate(() => window.electronAPI.appVersion), pins.old.version, 'W0 runs another version');
        const userData = await lockScope(path.join(home, 'config'), w0.pid!, deadline);
        assert.equal(userData, profile, 'W0 uses another profile');
        const lines = await linuxUpdateLog(path.join(userData, 'logs', 'cindy-update.log'));
        await page.evaluate(() => window.electronAPI.checkForUpdate());
        await until('staged update', deadline, async () => {
          const s = await page.evaluate(() => window.electronAPI.getUpdateStatus());
          return s.status === 'ready' && s.version === pins.next.version || undefined;
        }, 500);
        const staged = path.join(userData, 'updates', 'cindy-update.deb'), fault = await corruptStaged(staged, userData), before = await installState(prefix);
        assert.equal(fault.size, nextDeb.size);
        const button = (...keys: string[]) => bannerNames(keys, pins.next.version).map(name => page.getByRole('button', { name, exact: true })).reduce((a, b) => a.or(b));
        await button('ariaCollapsed', 'ariaExpanded').click({ timeout: 10_000 });
        await button('confirmAria').click({ timeout: 3000 }).catch(() => {});
        if (oldExit(...await exitOf(w0, deadline)) !== 'self') return { status: 'failed' as const, reason: 'old-window-forced' };
        const parents = new Set([process.pid]), bash = await realpath('/bin/bash');
        let outcome: LinuxOutcome | undefined;
        const relaunch = await until('old relaunch', deadline, async () => {
          const table = await scan();
          for (const p of table) if (p.ppid === process.pid && p.exe === bash) parents.add(p.pid);
          outcome ??= linuxOutcome(await lines(), w0.pid!);
          if (outcome?.kind === 'installed') throw Error('install-did-not-fail');
          return outcome && findRelaunch(table, oldExe, w0.pid!);
        }, 100);
        stray = relaunch;
        const result = verifyInstallFailure({ outcome: outcome!, staged: fault.size, stagedAfter: (await stat(staged)).size, old: relaunch,
          parents: [...parents], oldRelease, before, after: await installState(prefix) });
        process.kill(relaunch.pid, 'SIGTERM');
        await until('old relaunch exit', deadline, async () => (await readProc(relaunch.pid)) ? undefined : true, 200);
        await control(attach, { op: 'window-scenario' });
        const transfer = await feed.receipt();
        assert.ok(transfer.manifests > 0 && transfer.downloads === 1, 'update feed unused');
        return { ...result, round: o.round, oldExit: 'self' as const, fault, transfer, attach: 'passed' as const };
      } finally { await browser.close(); }
    } finally { await feed.close(); }
  } finally {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    const left = stray && (await readProc(stray.pid).catch(() => undefined))?.start === stray.start ? stray.pid : undefined;
    if (left) {
      try { process.kill(left, 'SIGKILL'); } catch {}
      await until('old relaunch exit', Date.now() + 10_000, async () => (await readProc(left)) ? undefined : true, 200).catch(() => {});
    }
    await control(attach, { op: 'stop' }).catch(() => {});
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === self) {
  const { values: v } = parseArgs({ options: Object.fromEntries(['round', 'pins', 'host', 'old', 'next', 'run-dir', 'out'].map(k => [k, { type: 'string' as const }])) });
  if (process.platform === 'linux' && process.env.CINDY_UPGRADE_SUBREAPER === undefined) {
    const [code] = await once(spawn('python3', subreaper([process.execPath, ...process.execArgv, self, ...process.argv.slice(2)]), { stdio: 'inherit' }), 'exit');
    process.exit(code ?? 5);
  }
  const result = await linuxRound({ round: v.round!, pins: v.pins!, host: v.host!, old: v.old!, next: v.next!, runDir: v['run-dir']! })
    .catch(error => ({ status: 'failed' as const, reason: error instanceof Error && /^[a-z-]+$/.test(error.message) ? error.message : 'linux-round-failed' }));
  await writeFile(v.out! + '.tmp', JSON.stringify({ round: v.round, result }), { flag: 'wx', mode: 0o600 });
  await rename(v.out! + '.tmp', v.out!);
  process.exitCode = result.status === 'blocked' ? 4 : result.status === 'failed' ? 5 : 0;
}
