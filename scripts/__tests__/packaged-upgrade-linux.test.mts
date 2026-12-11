import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, truncate, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildLinuxUpdateScript } from '../../apps/desktop/src/main/updateScriptLinux.ts';
import { serveMeasurements, unixSocketChannel, type GuestSources } from '../packaged-attach/upgrade/guest-measure-core.ts';
import { instrumentation } from '../packaged-attach/upgrade/mac-driver.ts';
import { corruptStaged, installState, linuxPreflight, linuxProfile, oldExit, readProc, sessionBus, verifyInstallFailure, verifySuccessor,
  type Proc } from '../packaged-attach/upgrade/linux-sources.ts';
import { linuxOutcome, linuxUpdateLog, parseLinuxLog } from '../packaged-attach/upgrade/linux-update-log.ts';

const posix = { skip: process.platform === 'win32' };
const T0 = Date.UTC(2026, 11, 11, 3, 4, 0) / 1000, btime = T0 - 3600;
const at = (s: number) => `[Thu Dec 11 03:04:${String(s).padStart(2, '0')} UTC 2026] `;
const head = [at(0) + 'Update script started, waiting for PID 4242', at(1) + 'Process 4242 exited, waiting for filesystem to settle'];
const installed = [...head, at(3) + 'install exit code: 0', at(3) + 'Starting app: /p/current/Cindy', at(3) + 'relaunch spawn exit code: 0',
  at(5) + 'launched pid 501 exited with code 0 (seen alive 1s)', '    app: Cindy: Package SHA-256 mismatch.',
  at(18) + 'still not up after 15s — retrying relaunch', at(24) + 'PROCESS VERIFIED: launched pid 502 stayed up for 5s'];
const failed = [...head, 'Cindy: Package SHA-256 mismatch.', at(3) + 'install exit code: 1', at(3) + 'INSTALL FAILED — relaunching previous binary'];
const outcome = (lines: string[]) => linuxOutcome(parseLinuxLog(lines.join('\n') + '\n'), 4242);

async function fixture(t: test.TestContext) {
  const base = await mkdtemp(path.join(await realpath(os.tmpdir()), 'linux-upgrade-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const prefix = path.join(base, 'my prefix'), proc = path.join(base, 'proc'), release = (v: string) => path.join(prefix, 'releases', v);
  for (const v of ['1.0.0', '1.1.0']) { await mkdir(release(v), { recursive: true }); await writeFile(path.join(release(v), 'Cindy'), v); }
  await writeFile(path.join(prefix, '.cindy-user-install'), 'cindy-user-install-v1:global\n');
  await symlink('releases/1.0.0', path.join(prefix, 'current'));
  await mkdir(proc);
  await writeFile(path.join(proc, 'stat'), `cpu 1 2 3\nbtime ${btime}\n`);
  async function spawned(p: Omit<Proc, 'exe'> & { version: string }) {
    const dir = path.join(proc, String(p.pid));
    await mkdir(dir);
    const fields = ['S', p.ppid, p.pid, p.sid, ...Array(15).fill(0), Math.round((p.start - btime) * 100), 0];
    await writeFile(path.join(dir, 'stat'), `${p.pid} (Cindy (main)) ${fields.join(' ')}\n`);
    await writeFile(path.join(dir, 'cmdline'), p.argv.join('\0') + '\0');
    await symlink(path.join(release(p.version), 'Cindy'), path.join(dir, 'exe'));
    return (await readProc(p.pid, proc))!;
  }
  return { base, prefix, release: (v: string) => realpath(release(v)), spawned };
}

test('linux update log markers come from the production script and its embedded installer', () => {
  const script = buildLinuxUpdateScript({ pid: 4242, debPath: '/u/cindy.deb', sha256: 'a'.repeat(64), sizeBytes: 9, exePath: '/p/current/Cindy',
    lockFilePath: '/u/lock', logPath: '/u/logs/cindy-update.log', userInstallation: { prefix: '/p', current: '/p/current/Cindy', region: 'global', version: '1.0.0' } });
  for (const marker of ['[$(date)] Update script started, waiting for PID 4242', 'Process 4242 exited, waiting for filesystem to settle', 'install exit code: $INSTALL_EXIT',
    'INSTALL FAILED — relaunching previous binary', "Starting app: %s\\n' \"$(date)\" '/p/current/Cindy'", 'launched pid $LAUNCHED_PID exited with code $LAUNCH_EXIT (seen alive ${ALIVE_FOR}s)',
    'still not up after ${i}s — retrying relaunch', 'PROCESS VERIFIED: launched pid $LAUNCHED_PID stayed up for 5s', 'WARNING: relaunch not verified', 'sending SIGKILL',
    "printf '\\''Cindy: %s\\n'\\''", "fail '\\''Package SHA-256 mismatch.'\\''", '--apply \'/u/cindy.deb\' \'' + 'a'.repeat(64) + "' 9 '/p'"])
    assert.ok(script.includes(marker), marker);
});

test('linux log yields ordered launch attempts and rejects forced exit, foreign updaters and rewrites', posix, async t => {
  assert.deepEqual(outcome(installed), { kind: 'installed', startedAt: T0 + 3, exits: [{ pid: 501, alive: 1 }], retried: true, verifiedPid: 502 });
  assert.deepEqual(outcome(failed), { kind: 'install-failed', failedAt: T0 + 3, installer: ['Package SHA-256 mismatch.'] });
  assert.equal(outcome(installed.slice(0, 6)), undefined);
  assert.throws(() => outcome([...head, at(2) + 'PID 4242 still alive after 120s — exit appears hung, sending SIGKILL', ...installed.slice(2)]), /forced/);
  assert.throws(() => outcome([...installed, at(30) + 'Update script started, waiting for PID 4243']), /unrelated/);
  const { base } = await fixture(t), file = path.join(base, 'cindy-update.log');
  await writeFile(file, at(0) + 'previous run\n');
  const read = await linuxUpdateLog(file);
  await appendFile(file, failed.join('\n') + '\n');
  assert.deepEqual(linuxOutcome(await read(), 4242), outcome(failed));
  await writeFile(file, at(0) + 'changed! run\n' + failed.join('\n') + '\n');
  await assert.rejects(read(), /update log boundary changed/);
  await truncate(file, 4);
  await assert.rejects(read(), /replaced or truncated/);
  await rename(file, file + '.previous');
  await writeFile(file, at(0) + 'previous run\n' + failed.join('\n') + '\n');
  await assert.rejects(read(), /replaced or truncated/);
});

test('old window counts only when it exits by itself', () => {
  assert.equal(oldExit(0, null), 'self');
  assert.equal(oldExit(null, 'SIGKILL'), 'forced');
  assert.throws(() => oldExit(1, null), /failed/);
});

test('preflight blocks missing packages, display, credential isolation or observers inside the installation', async () => {
  const calls: string[] = [];
  const bus = await sessionBus(async (file, args) => {
    calls.push([file, ...args].join(' '));
    const names = args.at(-1)!.endsWith('ListNames') ? ['org.freedesktop.DBus', ':1.5', 'org.a11y.Bus'] : ['org.freedesktop.secrets'];
    return { stdout: 'method return time=1 sender=org.freedesktop.DBus -> destination=:1.5 serial=3 reply_serial=2\n   array [\n' +
      names.map(name => `      string "${name}"\n`).join('') + '   ]\n' };
  });
  assert.deepEqual(calls.map(call => call.split('.').at(-1)), ['ListNames', 'ListActivatableNames']);
  assert.deepEqual(linuxPreflight({ packages: true, display: true, bus, prefix: '/p', observers: [] }), { status: 'blocked', reason: 'credential-isolation-unproven' });
  const ready = { packages: true, display: true, bus: { ...bus, activatable: [] as string[] }, prefix: '/p', observers: ['/run/host', '/run/probe'] };
  const hold = (singleton: { peer: number; attempt: number; alive: number }) => linuxPreflight({ ...ready, singleton });
  assert.deepEqual(linuxPreflight(ready), { status: 'ready', capabilities: linuxProfile.capabilities });
  assert.ok((hold({ peer: 7, attempt: 7, alive: 0 }) as { capabilities: string[] }).capabilities.includes('singleton-hold'));
  for (const miss of [{ peer: 7, attempt: 8, alive: 0 }, { peer: 7, attempt: 7, alive: 5 }])
    assert.ok(!(hold(miss) as { capabilities: string[] }).capabilities.includes('singleton-hold'));
  const blocks: [Partial<typeof ready>, string][] = [[{ packages: false }, 'linux-package-pair-missing'], [{ display: false }, 'linux-gui-missing'],
    [{ bus: { names: [], activatable: ['org.freedesktop.secrets'] } }, 'credential-isolation-unproven'],
    [{ bus: { names: ['org.kde.kwalletd6'], activatable: [] } }, 'credential-isolation-unproven'],
    [{ observers: ['/p/current/probe'] }, 'observer-inside-installation']];
  for (const [patch, reason] of blocks)
    assert.deepEqual(linuxPreflight({ ...ready, ...patch }), { status: 'blocked', reason });
});

test('measurement core withholds linux recovery rounds until the singleton hold is proven', posix, async t => {
  const { base } = await fixture(t);
  for (const [round, offered, expected] of [['safe', [], linuxProfile.capabilities], ['updater-retry', [], []],
    ['manual-reopen', ['singleton-hold'], [...linuxProfile.capabilities, 'singleton-hold']]] as const) {
    const socket = path.join(base, 'm-' + round, 'observer.sock'), run = randomUUID();
    const sources = { capabilities: async () => [...linuxProfile.capabilities, ...offered] } as unknown as GuestSources;
    const close = await serveMeasurements(unixSocketChannel(socket), run, round, linuxProfile, sources);
    try { assert.deepEqual(await instrumentation(socket, run, t.signal)('capabilities', { round }), expected); } finally { await close(); }
  }
});

test('successor binds to the new release, the switched current link and credential isolation', posix, async t => {
  const f = await fixture(t), argv = ['/p/current/Cindy', '--password-store=basic'];
  await unlink(path.join(f.prefix, 'current')); await symlink('releases/1.1.0', path.join(f.prefix, 'current'));
  const w1 = await f.spawned({ pid: 502, ppid: 900, sid: 502, start: T0 + 18.5, argv, version: '1.1.0' });
  const check = (patch: object) => verifySuccessor({ outcome: outcome(installed)!, w1, parents: [900, 1], prefix: f.prefix, release: '', ...patch });
  const release = await f.release('1.1.0');
  assert.deepEqual(await check({ release }), { status: 'replaced', pid: 502, birth: String(T0 + 18.5) });
  await assert.rejects(check({ release: await f.release('1.0.0') }), /current still points elsewhere/);
  await assert.rejects(check({ release, w1: { ...w1, ppid: 77 } }), /another parent/);
  await assert.rejects(check({ release, outcome: outcome(failed) }), /install failed/);
  const launchTrace = installed.slice(0, -1);
  await assert.rejects(check({ release, outcome: outcome([...launchTrace, at(40) + 'WARNING: relaunch not verified']) }), /relaunch not verified/);
  await assert.rejects(check({ release, w1: { ...w1, pid: 503, sid: 503 } }), /not the verified relaunch/);
  await assert.rejects(check({ release, outcome: outcome([...launchTrace, at(24) + 'PROCESS VERIFIED: launched pid 501 stayed up for 5s']),
    w1: { ...w1, pid: 501, sid: 501 } }), /verified relaunch already exited/);
  assert.deepEqual(await check({ release, w1: { ...w1, argv: argv.slice(0, 1) } }), { status: 'blocked', reason: 'credential-isolation-unproven' });
});

test('checksum fault relaunches the old release and leaves the installation untouched', posix, async t => {
  const f = await fixture(t), userData = path.join(f.base, 'user data'), staged = path.join(userData, 'updates', 'cindy.deb');
  await mkdir(path.dirname(staged), { recursive: true });
  await writeFile(staged, 'x'.repeat(64));
  await assert.rejects(corruptStaged(path.join(f.prefix, '.cindy-user-install'), userData), /outside test userData/);
  assert.deepEqual(await corruptStaged(staged, userData), { at: 32, size: 64 });
  assert.equal((await readFile(staged)).toString('latin1'), 'x'.repeat(32) + String.fromCharCode(0x78 ^ 0xff) + 'x'.repeat(31));
  const before = await installState(f.prefix), oldRelease = await f.release('1.0.0');
  const old = await f.spawned({ pid: 601, ppid: 900, sid: 601, start: T0 + 3.2, argv: ['/p/current/Cindy'], version: '1.0.0' });
  const base = { outcome: outcome(failed)!, staged: 64, stagedAfter: 64, old, parents: [900, 1], oldRelease, before, after: before };
  assert.deepEqual(verifyInstallFailure(base), { status: 'install-failed-old-relaunched', pid: 601, birth: String(T0 + 3.2) });
  await mkdir(path.join(f.prefix, 'releases', '.stage.Ab12Cd34'));
  const residue = await installState(f.prefix);
  await unlink(path.join(f.prefix, 'current')); await symlink('releases/1.1.0', path.join(f.prefix, 'current'));
  const switched = await installState(f.prefix);
  const cases: [string, object, RegExp][] = [
    ['another cause', { outcome: { ...base.outcome, installer: ['Package size mismatch.'] } }, /another cause/],
    ['size changed', { stagedAfter: 63 }, /size changed/], ['parent', { old: { ...old, ppid: 77 } }, /another parent/],
    ['session', { old: { ...old, sid: 900 } }, /another session/], ['release', { oldRelease: await f.release('1.1.0') }, /another release/],
    ['before failure', { old: { ...old, start: T0 + 2 } }, /predates/], ['layout', { after: switched }, /installation changed/],
    ['residue', { after: residue }, /staging residue/]];
  for (const [label, patch, error] of cases) assert.throws(() => verifyInstallFailure({ ...base, ...patch }), error, label);
});
