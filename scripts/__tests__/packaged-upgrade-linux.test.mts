import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, open, readFile, readdir, readlink, realpath, rename, rm, symlink, truncate, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { buildLinuxUpdateScript } from '../../apps/desktop/src/main/updateScriptLinux.ts';
import { serveMeasurements, unixSocketChannel, type GuestSources } from '../packaged-attach/upgrade/guest-measure-core.ts';
import { instrumentation } from '../packaged-attach/upgrade/mac-driver.ts';
import { canonical, findRelaunch, linuxRound, roundGate, scan, seedHostToken, subreaper, w0Launch } from '../packaged-attach/upgrade/linux-driver.ts';
import { holdSingleton, probeSingleton } from '../packaged-attach/upgrade/linux-singleton-probe.ts';
import { corruptStaged, inside, installState, linuxPreflight, linuxProfile, oldExit, readProc, sessionBus, verifyInstallFailure, verifySuccessor,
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
  return { base, prefix, proc, release: (v: string) => realpath(release(v)), spawned };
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

test('linux log and sources keep their ordering, retry, zombie, containment and length invariants', posix, async t => {
  assert.equal(outcome([...head, 'Cindy: Package SHA-256 mismatch.', at(3) + 'INSTALL FAILED — relaunching previous binary', at(3) + 'install exit code: 1']), undefined);
  assert.throws(() => outcome(installed.map(line => line.replace('alive 1s', 'alive 5s'))), /inconsistent/);
  assert.throws(() => outcome([...installed.slice(0, 7), installed[7], ...installed.slice(7)]), /inconsistent/);
  assert.deepEqual([inside('/p', '/p'), inside('/p', '/p/x'), inside('/p', '/px'), inside('/p', '/')], [false, true, false, false]);
  const f = await fixture(t);
  assert.equal((await f.spawned({ pid: 77, ppid: 1, sid: 77, start: T0, argv: [], version: '1.0.0' })).pid, 77);
  const stat = path.join(f.proc, '77', 'stat');
  await writeFile(stat, (await readFile(stat, 'utf8')).replace(') S ', ') Z '));
  assert.equal(await readProc(77, f.proc), undefined);
  const userData = path.join(f.base, 'u'), staged = path.join(userData, 'cindy.deb');
  await mkdir(userData); await writeFile(staged, 'x'.repeat(8));
  const handle = await open(staged), proto = Object.getPrototypeOf(handle), real = proto.stat;
  let calls = 0; await handle.close();
  t.mock.method(proto, 'stat', async function (this: unknown, ...args: unknown[]) {
    const value = await real.apply(this, args);
    return ++calls === 2 ? { ...value, size: value.size + 1 } : value;
  });
  await assert.rejects(corruptStaged(staged, userData), /size changed while corrupting/);
});

const CLIENT = "const s=require('net').connect(process.argv[1],()=>s.end('START\\0'+process.cwd()+'\\0Cindy\\0--x'));let d='';" +
  "s.on('data',c=>d+=c);s.on('close',()=>process.stdout.write(d))";

test('singleton holder answers like a running instance and reports the kernel peer of each launch', posix, async t => {
  const { base } = await fixture(t), lock = path.join(base, 'l'), scratch = path.join(base, 's');
  await mkdir(lock); await mkdir(scratch);
  await assert.rejects(holdSingleton(lock, lock), /overlaps/);
  const hold = await holdSingleton(lock, scratch), socket = await readlink(path.join(lock, 'SingletonSocket'));
  assert.equal(await readlink(path.join(lock, 'SingletonLock')), os.hostname() + '-' + hold.pid);
  assert.equal(await readlink(path.join(path.dirname(socket), 'SingletonCookie')), await readlink(path.join(lock, 'SingletonCookie')));
  let reply = '';
  const dry = await probeSingleton(hold, () => {
    const child = spawn(process.execPath, ['-e', CLIENT, path.join(lock, 'SingletonSocket')], { cwd: base, stdio: ['ignore', 'pipe', 'inherit'] });
    child.stdout.on('data', chunk => { reply += chunk; });
    return child;
  });
  assert.ok(dry.peer === dry.attempt && dry.peer !== process.pid && dry.alive < 5 && reply === 'ACK', JSON.stringify({ dry, reply }));
  assert.deepEqual(hold.hits, [{ peer: dry.attempt, message: ['START', base, 'Cindy', '--x'] }]);
  const quiet = await probeSingleton(hold, () => spawn(process.execPath, ['-e', '']));
  assert.ok(quiet.peer === 0 && quiet.alive < 5);
  const ready = { packages: true, display: true, bus: { names: [], activatable: [] }, prefix: '/p', observers: [] };
  assert.ok((linuxPreflight({ ...ready, singleton: dry }) as { capabilities: string[] }).capabilities.includes('singleton-hold'));
  assert.ok(!(linuxPreflight({ ...ready, singleton: quiet }) as { capabilities: string[] }).capabilities.includes('singleton-hold'));
  await unlink(path.join(lock, 'SingletonCookie')); await symlink('foreign', path.join(lock, 'SingletonCookie'));
  await hold.release();
  assert.deepEqual([await readdir(lock), await readdir(scratch)], [['SingletonCookie'], []]);
});

test('W0 runs with a parseable update-log clock and the basic password store', posix, async () => {
  const w = w0Launch('/h', { PATH: process.env.PATH, LANG: 'en_US.UTF-8', LC_ALL: 'zh_CN.UTF-8', LC_TIME: 'zh_CN.UTF-8', TZ: 'Asia/Shanghai' }, 9222);
  assert.ok(w.env.LANG === 'zh_CN.UTF-8' && w.env.HOME === '/h' && w.args.includes('--password-store=basic') && w.args.includes('--remote-debugging-port=9222'));
  assert.ok(!w0Launch('/h', {}, 0).args.some(arg => arg.startsWith('--remote-debugging')));
  const { stdout } = await promisify(execFile)('bash', ['-c', 'echo "[$(date)] Update script started, waiting for PID 7"'], { env: w.env });
  const [line] = parseLinuxLog(stdout);
  assert.ok(line?.at && Math.abs(line.at - Date.now() / 1000) < 120, stdout);
});

test('old window finds the Host token in the profile its region resolves to', posix, async t => {
  const base = await mkdtemp(path.join(await realpath(os.tmpdir()), 'linux-token-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const profile = path.join(base, 'attach', 'profile'), home = path.join(base, 'attach', 'home');
  await mkdir(profile, { recursive: true });
  await writeFile(path.join(profile, 'host-api-token'), 'token-1\n');
  assert.equal(await seedHostToken(home, profile, 'global'), path.join(home, 'config', 'CindyGlobal'));
  assert.equal(await seedHostToken(home, profile, 'cn'), path.join(home, 'config', 'Cindy'));
  for (const dir of ['CindyGlobal', 'Cindy']) assert.equal(await readFile(path.join(home, 'config', dir, 'host-api-token'), 'utf8'), 'token-1\n');
  await assert.rejects(seedHostToken(home, profile, 'moon'), /Invalid Cindy region/);
});

test('driver compares canonical paths, binds the only old session leader and gates rounds honestly', posix, async t => {
  const f = await fixture(t), alias = path.join(f.base, 'alias'), old = path.join(await f.release('1.0.0'), 'Cindy');
  await symlink(f.prefix, alias);
  const none = { names: [], activatable: [] };
  assert.deepEqual(linuxPreflight({ packages: true, display: true, bus: none, ...await canonical(alias, [path.join(f.prefix, 'releases', '1.0.0', 'Cindy')]) }),
    { status: 'blocked', reason: 'observer-inside-installation' });
  for (const p of [{ pid: 601, ppid: 900, sid: 601 }, { pid: 602, ppid: 601, sid: 601 }, { pid: 4242, ppid: 1, sid: 4242 }])
    await f.spawned({ ...p, start: T0 + 4, argv: [], version: '1.0.0' });
  await f.spawned({ pid: 700, ppid: 900, sid: 700, start: T0 + 4, argv: [], version: '1.1.0' });
  const table = await scan(f.proc);
  assert.deepEqual(table.map(p => p.pid).sort(), [4242, 601, 602, 700]);
  assert.equal(findRelaunch(table, old, 4242)?.pid, 601);
  assert.equal(findRelaunch(table.filter(p => p.pid !== 601), old, 4242), undefined);
  assert.throws(() => findRelaunch([...table, { ...table.find(p => p.pid === 602)!, sid: 602 }], old, 4242), /ambiguous/);
  const caps = linuxProfile.capabilities, hold = [...caps, 'singleton-hold'];
  assert.deepEqual(['safe', 'continuity', 'updater-retry', 'manual-reopen', 'install-failed'].map(r => roundGate(r, r.includes('-') ? hold : caps)),
    [...Array(4).fill({ status: 'blocked', reason: 'linux-successor-observer-missing' }), undefined]);
  assert.deepEqual(roundGate('updater-retry', caps), { status: 'failed', reason: 'injection-missed' });
  assert.deepEqual(roundGate('manual-reopen', caps), { status: 'failed', reason: 'injection-missed' });
  assert.deepEqual(await linuxRound({ round: 'install-failed', pins: '', host: '', old: '', next: '', runDir: '' }), { status: 'blocked', reason: 'gui-test-disabled' });
});

test('subreaper launcher adopts orphaned updater descendants', { skip: process.platform !== 'linux' }, async () => {
  const orphan = "const {execFileSync}=require('child_process');const pid=execFileSync('sh',['-c','sleep 30 >/dev/null 2>&1 & echo $!']).toString().trim();" +
    "const ppid=require('fs').readFileSync('/proc/'+pid+'/stat','utf8').split(') ')[1].split(' ')[1];process.kill(+pid);" +
    "console.log(JSON.stringify({ppid:+ppid,self:process.pid,marker:process.env.CINDY_UPGRADE_SUBREAPER}))";
  const { stdout } = await promisify(execFile)('python3', subreaper([process.execPath, '-e', orphan]));
  const seen = JSON.parse(stdout);
  assert.deepEqual(seen, { ppid: seen.self, self: seen.self, marker: String(seen.self) });
});
