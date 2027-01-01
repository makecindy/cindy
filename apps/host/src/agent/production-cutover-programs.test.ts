import { slowListings } from '../test-support/slow-process-listing.js';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import os, { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { retireDesktopTransports } from '../../../desktop/src/main/host-cutover-launch.js';
import { beginDesktopDevInstance } from '../../../desktop/src/main/devStartupStatus.js';
import { admitHostProfile } from './handover-admission.js';
import { acquireDesktopStartupBarrier } from './platform-startup-barrier.js';
import { createDesktopScanner } from './profile-coexistence.js';
import { limitStopListings } from './process-listing.js';
import { captureCutoverStartup, openProductionCutover, userProcessTable } from './production-cutover.js';

const RESTART = { code: 'WRITER_RESTART_REQUIRED' };
const mac = { skip: process.platform !== 'darwin', timeout: 60_000 };
const IDLE = 'setTimeout(() => process.exit(), 120_000)';

const leftovers = new WeakMap<TestContext, { groups: number[]; folders: string[] }>();

function cleanup(t: TestContext) {
  const known = leftovers.get(t);
  if (known) return known;
  const mine = { groups: [] as number[], folders: [] as string[] };
  leftovers.set(t, mine);
  t.after(() => {
    mine.groups.forEach(stopGroup);
    for (const folder of mine.folders) rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return mine;
}

function stopGroup(leader: number) {
  try { process.kill(-leader, 'SIGKILL'); } catch {}
}

function temporary(t: TestContext, name: string) {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), name)));
  cleanup(t).folders.push(directory);
  return directory;
}

function program(root: string, name: string, ...beside: string[]) {
  const file = join(root, name);
  for (const path of [file, ...beside.map(entry => join(root, entry))]) mkdirSync(dirname(path), { recursive: true });
  symlinkSync(process.execPath, file);
  for (const entry of beside) writeFileSync(join(root, entry), '');
  return file;
}

async function startUnderLaunchd(t: TestContext, file: string, code = IDLE) {
  const parent = spawn(process.execPath, ['-e', `
    const child = require('node:child_process').spawn(process.argv[1], ['-e', process.argv[2]], { detached: true, stdio: 'ignore' });
    child.once('spawn', () => { process.stdout.write(String(child.pid)); child.unref(); });
  `, file, code], { stdio: ['ignore', 'pipe', 'inherit'] });
  const closed = once(parent, 'close');
  const [data] = await once(parent.stdout, 'data');
  const pid = Number(String(data));
  assert.ok(pid > 1);
  cleanup(t).groups.push(pid);
  await closed;
  return { pid, stop: () => stopGroup(pid) };
}

async function computer(t: TestContext, prepare?: (profile: string) => void | Promise<void>) {
  const profile = temporary(t, 'cutover-programs-');
  writeFileSync(join(profile, 'settings.json'), '{}');
  await prepare?.(profile);
  await retireDesktopTransports(profile, () => ({ dataOwnerId: 'local-v1', generation: 1 }), () => true, async () => {});
  let boot: string | undefined;
  const pids = new Set<number>();
  let launchctl: Parameters<typeof userProcessTable>[1];
  const capture = async () => {
    const startup = await captureCutoverStartup(profile, true);
    assert.ok(startup && !('linux' in startup));
    return startup;
  };
  const only = (rows: Awaited<ReturnType<typeof capture>>['before']) => new Map([...rows].filter(([pid]) => pids.has(pid)));
  const begin = async () => {
    const startup = await capture();
    return { ...startup, before: only(startup.before), boot: { ...startup.boot, boot: boot ?? startup.boot.boot }, quietSinceBoot: true };
  };
  const finish = async (startup: Awaited<ReturnType<typeof begin>>, beforeShutdown?: () => void) => {
    const cutover = (await openProductionCutover(profile, startup, async () => {
      const lock = new AbortController();
      return { signal: lock.signal, assertCurrent: () => lock.signal.throwIfAborted(), async release() { lock.abort(); } };
    }, async options => only(await userProcessTable(profile, launchctl, options))))!;
    try {
      const occupancy = await admitHostProfile(profile, profile, cutover.cutover);
      try {
        occupancy.admission!.assertCurrent();
        beforeShutdown?.();
        await cutover.checkpoint();
        await cutover.finishClean(() => occupancy.release());
      } finally { occupancy.release(); }
    } finally { await cutover.release(); }
  };
  await assert.rejects(finish(await begin()), RESTART);
  boot = 'darwin:' + randomUUID();
  return {
    profile, begin, finish,
    async run(file: string, code?: string) {
      const started = await startUnderLaunchd(t, file, code);
      pids.add(started.pid);
      const row = only((await capture()).before).get(started.pid);
      assert.equal(row?.parent, 1);
      return started;
    },
    include(pid: number) { pids.add(pid); },
    launchd(answer: typeof launchctl) { launchctl = answer; },
  };
}

test('programs that have nothing to do with Cindy may start while the profile is being checked', mac, async t => {
  const apps = temporary(t, 'cutover-apps-');
  const mine = await computer(t);
  const startup = await mine.begin();
  for (const file of [
    program(apps, 'Safari.app/Contents/MacOS/Safari', 'Safari.app/Contents/Info.plist'),
    program(apps, 'Chat.app/Contents/Library/LoginItems/Chat Helper.app/Contents/MacOS/Chat Helper', 'Chat.app/Contents/Info.plist'),
    program(apps, 'Editor.app/Contents/MacOS/Electron', 'Editor.app/Contents/Info.plist'),
    program(apps, 'libexec/backgroundd'),
    program(apps, 'Code/Cindy/node_modules/tool'),
  ]) await mine.run(file);
  await mine.finish(startup);
});

test('an editor built on Electron may open more of its own processes while the profile is being checked', mac, async t => {
  const apps = temporary(t, 'cutover-editor-');
  const editor = program(apps, 'Editor.app/Contents/MacOS/Electron', 'Editor.app/Contents/Info.plist');
  const mine = await computer(t);
  const child = join(apps, 'child');
  await mine.run(editor, `setTimeout(() => {
    const child = require('node:child_process').spawn(process.execPath, ['-e', '${IDLE}'], { stdio: 'ignore' });
    require('node:fs').writeFileSync(${JSON.stringify(child)}, String(child.pid));
  }, 3500); process.once('SIGTERM', () => process.exit()); ${IDLE}`);
  // real-wait: a program counts as already running only when ps shows it started over a second ago
  await delay(2200);
  const startup = await mine.begin();
  // real-wait: another process creates this file
  while (!existsSync(child) || !readFileSync(child, 'utf8')) await delay(50);
  mine.include(Number(readFileSync(child, 'utf8')));
  await mine.finish(startup);
});

test('quitting Cindy and opening it again while other programs open does not ask for a restart', mac, async t => {
  const apps = temporary(t, 'cutover-reopen-');
  const mine = await computer(t);
  await mine.finish(await mine.begin());
  await mine.run(program(apps, 'Safari.app/Contents/MacOS/Safari'));
  const startup = await mine.begin();
  await mine.run(program(apps, 'Mail.app/Contents/MacOS/Mail'));
  await mine.finish(startup);
  await mine.run(program(apps, 'Notes.app/Contents/MacOS/Notes'));
  await mine.finish({ ...await mine.begin(), revision: 'changed' });
});

test('a clean exit recorded without the registration asks for a restart', mac, async t => {
  const apps = temporary(t, 'cutover-old-record-');
  const mine = await computer(t);
  await mine.finish(await mine.begin());
  const db = new DatabaseSync(join(mine.profile, 'handover-reboot.sqlite'));
  try {
    const cohort: [number, unknown][] = JSON.parse(String(db.prepare('SELECT cohort FROM clean_exit').get()!.cohort));
    assert.equal(cohort.filter(([pid]) => pid === 0).length, 1);
    db.prepare('UPDATE clean_exit SET cohort=?').run(JSON.stringify(cohort.filter(([pid]) => pid !== 0)));
  } finally { db.close(); }
  await mine.run(program(apps, 'left-behind'));
  symlinkSync('old-cindy', join(mine.profile, 'SingletonLock'));
  unlinkSync(join(mine.profile, 'SingletonLock'));
  await assert.rejects(mine.finish(await mine.begin()), RESTART);
});

test('Cindy opened while the profile is being checked is still refused until it has gone', { ...mac, concurrency: true }, async t => {
  await Promise.all(([
    ['an old Cindy', 'Cindy.app/Contents/MacOS/Cindy'],
    ['a renamed Cindy', 'Mine.app/Contents/MacOS/Cindy', 'Mine.app/Contents/Info.plist'],
    ['a helper left by a renamed Cindy', 'Mine.app/Contents/Resources/tools/node', 'Mine.app/Contents/MacOS/Cindy', 'Mine.app/Contents/Info.plist'],
    ['a window process left by a renamed Cindy', 'Mine.app/Contents/Frameworks/Cindy Helper.app/Contents/MacOS/Cindy Helper'],
    ['a development Electron', 'electron/dist/Electron.app/Contents/MacOS/Electron', 'electron/dist/Electron.app/Contents/Info.plist'],
    ['a renamed development Electron', 'Test.app/Contents/MacOS/Electron', 'Test.app/Contents/Info.plist', 'Test.app/Contents/Resources/default_app.asar'],
  ] as const).map(([name, file, ...beside]) => t.test(name, async t => {
    const mine = await computer(t);
    const startup = await mine.begin();
    const old = await mine.run(program(temporary(t, 'cutover-old-'), file, ...beside));
    await assert.rejects(mine.finish(startup), RESTART);
    old.stop();
    await mine.finish(startup);
  })));
});

test('a service installed inside the profile and started during the check is still refused', mac, async t => {
  let service = '';
  const mine = await computer(t, profile => { service = program(profile, 'cindy-versions/versions/1/runtime/node'); });
  const startup = await mine.begin();
  await mine.run(service);
  await assert.rejects(mine.finish(startup), RESTART);
});

const SERVICE = 'remote-desktop-service/state/CindyRemoteDaemon.app/Contents/MacOS/CindyRemoteDaemon';

function installService(root: string, name = SERVICE) {
  const file = join(root, name);
  mkdirSync(dirname(file), { recursive: true });
  copyFileSync(process.execPath, file, constants.COPYFILE_FICLONE);
  return file;
}

function launchdRunning(program: string, pid: number) {
  return async (_: string, [command, job]: string[]) => {
    assert.equal(command, 'print');
    const label = 'app.cindycn.remote-daemon';
    if (!job.endsWith('/' + label)) throw Object.assign(new Error('not found'), { code: 113 });
    return { stderr: '', stdout: [job + ' = {', '\tactive count = 1', '\tpath = ' + join(homedir(), 'Library/LaunchAgents', label + '.plist'),
      '\tstate = running', '', '\tprogram = ' + program, '\truns = 2', '\tpid = ' + pid, '}'].join('\n') };
  };
}

test("Cindy's remote service restarted by launchd during the check does not ask for a restart", mac, async t => {
  let service = '';
  let worker = '';
  const mine = await computer(t, profile => {
    service = installService(profile);
    worker = installService(profile, 'remote-desktop-service/versions/1/CindyRemoteDaemon.app/Contents/MacOS/CindyRemoteDaemon');
  });
  const child = join(temporary(t, 'cutover-service-'), 'child');
  const startup = await mine.begin();
  const started = await mine.run(service, `const child = require('node:child_process').spawn(${JSON.stringify(worker)}, ['-e', '${IDLE}'], { stdio: 'ignore' });
    require('node:fs').writeFileSync(${JSON.stringify(child)}, String(child.pid)); ${IDLE}`);
  // real-wait: another process creates this file
  while (!existsSync(child) || !readFileSync(child, 'utf8')) await delay(50);
  const pid = Number(readFileSync(child, 'utf8'));
  mine.include(pid);
  mine.launchd(launchdRunning(service, started.pid));
  await mine.finish(startup);
});

test('an older remote service that was already running before the check does not ask for a restart', mac, async t => {
  let service = '';
  const mine = await computer(t, profile => { service = installService(profile, 'remote-desktop-service/state/node'); });
  const child = join(temporary(t, 'cutover-service-'), 'child');
  await mine.run(service, `setTimeout(() => {
    const child = require('node:child_process').spawn(process.execPath, ['-e', '${IDLE}'], { stdio: 'ignore' });
    require('node:fs').writeFileSync(${JSON.stringify(child)}, String(child.pid));
  }, 3500); ${IDLE}`);
  // real-wait: a program counts as already running only when ps shows it started over a second ago
  await delay(2200);
  const startup = await mine.begin();
  // real-wait: another process creates this file
  while (!existsSync(child) || !readFileSync(child, 'utf8')) await delay(50);
  mine.include(Number(readFileSync(child, 'utf8')));
  await mine.finish(startup);
});

test("a program that only looks like Cindy's remote service is still refused", { ...mac, concurrency: true }, async t => {
  await Promise.all(([
    ['installed somewhere else', false, SERVICE, 'same'],
    ['renamed in place', true, SERVICE.replace('CindyRemoteDaemon.app', 'Service.app'), 'same'],
    ['in the right place but not started by launchd', true, SERVICE, 'none'],
    ['in the right place beside the one launchd started', true, SERVICE, 'other'],
  ] as const).map(([name, inside, file, answer]) => t.test(name, async t => {
    let service = '';
    const elsewhere = temporary(t, 'cutover-elsewhere-');
    const mine = await computer(t, profile => { service = installService(inside ? profile : elsewhere, file); });
    const startup = await mine.begin();
    const { pid } = await mine.run(service);
    mine.launchd(answer === 'none' ? async () => { throw Object.assign(new Error('not found'), { code: 113 }); }
      : launchdRunning(service, answer === 'same' ? pid : pid + 1));
    await assert.rejects(mine.finish(startup), RESTART);
  })));
});

test("another Cindy program started by the remote service is still refused", mac, async t => {
  let service = '';
  let host = '';
  const mine = await computer(t, profile => {
    service = installService(profile);
    host = installService(profile, 'cindy-versions/versions/1/runtime/cindy-host');
  });
  const child = join(temporary(t, 'cutover-service-'), 'child');
  const startup = await mine.begin();
  const started = await mine.run(service, `const child = require('node:child_process').spawn(${JSON.stringify(host)}, ['-e', '${IDLE}'], { stdio: 'ignore' });
    require('node:fs').writeFileSync(${JSON.stringify(child)}, String(child.pid)); ${IDLE}`);
  // real-wait: another process creates this file
  while (!existsSync(child) || !readFileSync(child, 'utf8')) await delay(50);
  const pid = Number(readFileSync(child, 'utf8'));
  mine.include(pid);
  mine.launchd(launchdRunning(service, started.pid));
  await assert.rejects(mine.finish(startup), RESTART);
});

test('the remote service is refused once it changes the profile', mac, async t => {
  let service = '';
  const mine = await computer(t, profile => { service = installService(profile); });
  const settings = join(mine.profile, 'settings.json');
  const startup = await mine.begin();
  const started = await mine.run(service, `require('node:fs').writeFileSync(${JSON.stringify(settings)}, '{"changed":true}'); ${IDLE}`);
  // real-wait: another process writes this file
  while (!readFileSync(settings, 'utf8').includes('changed')) await delay(20);
  mine.launchd(launchdRunning(service, started.pid));
  await assert.rejects(mine.finish(startup), RESTART);
});

const register = (profile: string) => beginDesktopDevInstance({
  userDataDir: profile, dbFilePrefix: 'cindy', rootDir: profile, passive: false, isolated: false });

test('an old Cindy that opened and quit during the check is refused by the registration it left, whatever its children are called', mac, async t => {
  const mine = await computer(t, async profile => (await register(profile))());
  const startup = await mine.begin();
  const unregister = await register(mine.profile);
  await mine.run(program(temporary(t, 'cutover-child-'), 'bin/agent'));
  unregister();
  await assert.rejects(mine.finish(startup), { code: /^WRITER_(?:RESTART_REQUIRED|STILL_RUNNING)$/ });
});

test('an old Cindy that opened and quit after this one quit is refused by the registration it left', mac, async t => {
  const mine = await computer(t, async profile => (await register(profile))());
  await mine.finish(await mine.begin());
  await mine.finish({ ...await mine.begin(), revision: 'changed' });
  const unregister = await register(mine.profile);
  await mine.run(program(temporary(t, 'cutover-child-'), 'bin/agent'));
  unregister();
  await assert.rejects(mine.finish({ ...await mine.begin(), revision: 'changed' }), RESTART);
});

test('a child of an old Cindy that is still writing the profile is refused', mac, async t => {
  const mine = await computer(t);
  await mine.finish(await mine.begin());
  const settings = join(mine.profile, 'settings.json');
  const started = lstatSync(settings, { bigint: true }).mtimeNs;
  const startup = await mine.begin();
  const writer = await mine.run(program(temporary(t, 'cutover-writer-'), 'bin/agent'),
    `setInterval(() => require('node:fs').writeFileSync(${JSON.stringify(settings)}, String(Date.now())), 20); ${IDLE}`);
  // real-wait: another process writes this file
  while (lstatSync(settings, { bigint: true }).mtimeNs === started) await delay(20);
  try { await assert.rejects(mine.finish(startup), RESTART); }
  finally {
    writer.stop();
    // real-wait: launchd, not this process, reaps the program
    while (spawnSync('/bin/ps', ['-p', String(writer.pid)]).status === 0) await delay(20);
  }
});

for (const [answer, seconds] of [['in time', 59], ['too late', 60]] as const) {
  test('a cold start of the startup barrier that answers ' + answer, { ...mac, timeout: 15_000 }, async t => {
    const profile = temporary(t, 'cutover-cold-');
    let child!: ChildProcess;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const opening = acquireDesktopStartupBarrier(profile, () => {
      child = spawn(process.execPath, ['-e', "process.once('message', () => process.send('acquired')); process.once('disconnect', () => process.exit()); " + IDLE],
        { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
      symlinkSync('fixture-' + child.pid, join(profile, 'SingletonLock'));
      return child;
    });
    void opening.catch(() => {});
    t.after(() => { child.kill('SIGKILL'); });
    t.mock.timers.tick(seconds * 1000);
    child.send('ready');
    if (answer === 'too late') await assert.rejects(opening);
    else {
      const barrier = await opening;
      barrier.assertCurrent();
      await barrier.release();
    }
    assert.equal(child.exitCode !== null || child.signalCode !== null, true);
  });
}

function placeholder(profile: string, code: string) {
  const lock = join(profile, 'SingletonLock');
  const child = spawn(process.execPath, ['-e', code + IDLE], { stdio: ['ignore', 'pipe', 'ignore', 'ipc'] });
  rmSync(lock, { force: true });
  symlinkSync('fixture-' + child.pid, lock);
  return child;
}

for (const [moment, answer] of [['before it answers', ''], ['after it answered', "process.send('acquired');"]] as const) {
  test('a placeholder that hangs ' + moment + ' is ended and does not block the next opening', { ...mac, timeout: 30_000 }, async t => {
    const profile = temporary(t, 'cutover-stuck-');
    const children: ChildProcess[] = [];
    t.after(() => { for (const child of children) child.kill('SIGKILL'); });
    const open = (code: string) => acquireDesktopStartupBarrier(profile, () => {
      const child = placeholder(profile, code);
      children.push(child);
      return child;
    });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const opening = open("process.on('SIGTERM', () => {}); process.on('disconnect', () => {}); console.log('ready');" + answer);
    void opening.catch(() => {});
    const [stuck] = children;
    await once(stuck.stdout!, 'data');
    if (answer) {
      const released = (await opening).release();
      t.mock.timers.tick(10_000);
      await released;
    } else {
      t.mock.timers.tick(60_000);
      await new Promise(setImmediate);
      assert.equal(stuck.signalCode, null);
      t.mock.timers.tick(3_000);
      await assert.rejects(opening);
    }
    assert.equal(stuck.signalCode, 'SIGKILL');
    assert.equal(readlinkSync(join(profile, 'SingletonLock')), 'fixture-' + stuck.pid);
    assert.deepEqual(await createDesktopScanner(profile)(), []);
    const next = await open("process.once('disconnect', () => process.exit()); process.send('acquired');");
    next.assertCurrent();
    await next.release();
    assert.equal(children[1].exitCode, 0);
  });
}

test('userProcessTable queries ps with -Ax instead of -U, skips -2 and other users, and rejects malformed self rows', mac, async t => {
  const profile = temporary(t, 'cutover-ps-ax-');
  const selfUid = process.getuid!();
  const otherUid = selfUid === 501 ? 502 : 501;
  const invocations: Array<{ file: string; args: string[] }> = [];
  const selfRow = `  ${selfUid}  ${process.pid}  ${process.ppid} Wed Dec 30 19:11:02 2026 ${process.execPath}`;

  const rows = await userProcessTable(profile, undefined, {
    runPs: async (file, args) => {
      invocations.push({ file, args });
      return {
        stdout: [
          '   -2   411     1 Wed Dec 30 19:11:02 2026     /usr/sbin/distnoted',
          '   -2   412     1 non-standard-other-user-format',
          '    0     1     0 Wed Dec 30 19:11:02 2026     /sbin/launchd',
          `  ${otherUid} 99999 1 Wed Dec 30 19:11:02 2026 /usr/bin/other`,
          selfRow,
          `  ${selfUid} 88888 1 Wed Dec 30 19:11:02 2026 /Applications/Safari.app/Contents/MacOS/Safari`,
        ].join('\n') + '\n',
      };
    },
  });

  assert.equal(invocations.length, 1);
  assert.equal(invocations[0]!.file, '/bin/ps');
  assert.ok(invocations[0]!.args.includes('-Ax'));
  assert.equal(invocations[0]!.args.includes('-U'), false);
  assert.ok(rows.has(process.pid));
  assert.ok(rows.has(88888));
  assert.equal(rows.has(411), false);
  assert.equal(rows.has(412), false);
  assert.equal(rows.has(1), false);
  assert.equal(rows.has(99999), false);

  await assert.rejects(userProcessTable(profile, undefined, {
    runPs: async () => ({
      stdout: [
        '   -2   411     1 Wed Dec 30 19:11:02 2026     /usr/sbin/distnoted',
        selfRow,
        `  ${selfUid} 77777 1 malformed-lstart /bin/sh`,
      ].join('\n') + '\n',
    }),
  }), { code: 'HANDOVER_UNVERIFIED' });

  await assert.rejects(userProcessTable(profile, undefined, {
    runPs: async () => ({
      stdout: [
        'nobody 411 1 Wed Dec 30 19:11:02 2026 /usr/sbin/distnoted',
        selfRow,
      ].join('\n') + '\n',
    }),
  }), { code: 'HANDOVER_UNVERIFIED' });

  const realRows = await userProcessTable(profile);
  assert.ok(realRows.has(process.pid));
});

test('clean shutdown with a running remote service still records clean_exit when launchctl and homedir fail', mac, async t => {
  let service = '';
  let worker = '';
  const mine = await computer(t, profile => {
    service = installService(profile);
    worker = installService(profile, 'remote-desktop-service/versions/1/CindyRemoteDaemon.app/Contents/MacOS/CindyRemoteDaemon');
  });
  const child = join(temporary(t, 'cutover-service-shutdown-'), 'child');
  const startup = await mine.begin();
  const started = await mine.run(service, `const child = require('node:child_process').spawn(${JSON.stringify(worker)}, ['-e', '${IDLE}'], { stdio: 'ignore' });
    require('node:fs').writeFileSync(${JSON.stringify(child)}, String(child.pid)); ${IDLE}`);
  // real-wait: another process creates this file
  while (!existsSync(child) || !readFileSync(child, 'utf8')) await delay(50);
  mine.include(Number(readFileSync(child, 'utf8')));
  mine.launchd(launchdRunning(service, started.pid));

  let shutdownLaunchctlCalls = 0;
  await mine.finish(startup, () => {
    mine.launchd(async () => {
      shutdownLaunchctlCalls++;
      throw Object.assign(new Error('launchctl unavailable during shutdown'), { code: 113 });
    });
    t.mock.method(os, 'homedir', () => {
      throw Object.assign(new Error('getpwuid failed'), { code: 'ERR_SYSTEM_ERROR' });
    });
  });

  assert.equal(shutdownLaunchctlCalls, 0);
  const db = new DatabaseSync(join(mine.profile, 'handover-reboot.sqlite'));
  try {
    const clean = db.prepare('SELECT revision FROM clean_exit WHERE id=1').get() as { revision: string | null } | undefined;
    assert.ok(clean?.revision);
  } finally { db.close(); }

  const unverified = await userProcessTable(mine.profile, async () => {
    throw Object.assign(new Error('launchctl unavailable during shutdown'), { code: 113 });
  });
  assert.equal(unverified.get(started.pid)?.launched, false);
});

const TIMED_OUT = { killed: true, signal: 'SIGTERM' };

function cleanExit(profile: string) {
  const db = new DatabaseSync(join(profile, 'handover-reboot.sqlite'), { readOnly: true });
  try { return db.prepare('SELECT revision FROM clean_exit WHERE id=1').get()?.revision ?? null; }
  finally { db.close(); }
}

test('opening Cindy lists the running programs once more when the first listing times out', mac, async t => {
  limitStopListings(100_000);
  const mine = await computer(t);
  await mine.finish(await mine.begin());
  const once = slowListings(1);
  const startup = await mine.begin();
  assert.deepEqual(once, [4_000, 8_000]);

  slowListings(1);
  await mine.finish(startup);

  const twice = slowListings(2);
  await assert.rejects(mine.begin(), TIMED_OUT);
  assert.deepEqual(twice, [4_000, 8_000], 'a second timeout is a failure, not an empty list');
  slowListings(0);
  await mine.finish(await mine.begin());
});

test('an old Cindy found only by the second listing still refuses the opening', mac, async t => {
  limitStopListings(100_000);
  const mine = await computer(t);
  const startup = await mine.begin();
  const old = await mine.run(program(temporary(t, 'cutover-old-'), 'Cindy.app/Contents/MacOS/Cindy'));
  slowListings(1);
  await assert.rejects(mine.finish(startup), RESTART);
  old.stop();
  await mine.finish(startup);
});

test('quitting Cindy lists the running programs once more when the first listing times out', mac, async t => {
  const mine = await computer(t);
  let limits: number[] = [];
  await mine.finish(await mine.begin(), () => { limitStopListings(30_000); limits = slowListings(1); });
  assert.deepEqual(limits, [4_000, 8_000, 4_000]);
  assert.ok(cleanExit(mine.profile));

  await assert.rejects(mine.finish(await mine.begin(), () => { limitStopListings(30_000); limits = slowListings(2); }), TIMED_OUT);
  assert.deepEqual(limits, [4_000, 8_000]);
  assert.equal(cleanExit(mine.profile), null, 'nothing is recorded as a normal exit');
  await assert.rejects(mine.finish(await mine.begin()), RESTART);
});

test('the second listing while quitting ends before the time allowed for quitting', mac, async t => {
  const mine = await computer(t);
  let limits: number[] = [];
  await mine.finish(await mine.begin(), () => { limitStopListings(12_000); limits = slowListings(1); });
  const [first, second] = limits;
  assert.equal(first, 4_000);
  assert.ok(second > 4_000 && second < 7_000, String(second));

  await assert.rejects(mine.finish(await mine.begin(), () => { limitStopListings(9_000); limits = slowListings(1); }), TIMED_OUT);
  assert.deepEqual(limits, [4_000], 'no time is left for a longer second listing');
  assert.equal(cleanExit(mine.profile), null);
});

test('a listing that fails for another reason is not repeated', mac, async t => {
  limitStopListings(100_000);
  const profile = temporary(t, 'cutover-ps-refused-');
  let asked = 0;
  await assert.rejects(userProcessTable(profile, undefined, { runPs: async () => {
    asked++;
    throw Object.assign(new Error('refused'), { code: 'EACCES', killed: false });
  } }), { code: 'EACCES' });
  assert.equal(asked, 1);
});
