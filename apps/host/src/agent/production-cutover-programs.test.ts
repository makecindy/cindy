import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { retireDesktopTransports } from '../../../desktop/src/main/host-cutover-launch.js';
import { beginDesktopDevInstance } from '../../../desktop/src/main/devStartupStatus.js';
import { admitHostProfile } from './handover-admission.js';
import { acquireDesktopStartupBarrier } from './platform-startup-barrier.js';
import { captureCutoverStartup, openProductionCutover } from './production-cutover.js';

const RESTART = { code: 'WRITER_RESTART_REQUIRED' };
const mac = { skip: process.platform !== 'darwin', timeout: 60_000 };
const IDLE = 'setInterval(() => {}, 1000)';

function temporary(t: TestContext, name: string) {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), name)));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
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
  const stop = () => { try { process.kill(pid, 'SIGKILL'); } catch {} };
  t.after(stop);
  await closed;
  return { pid, stop };
}

async function computer(t: TestContext, prepare?: (profile: string) => void | Promise<void>) {
  const profile = temporary(t, 'cutover-programs-');
  writeFileSync(join(profile, 'settings.json'), '{}');
  await prepare?.(profile);
  await retireDesktopTransports(profile, () => ({ dataOwnerId: 'local-v1', generation: 1 }), () => true, async () => {});
  let boot: string | undefined;
  const pids = new Set<number>();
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
  const finish = async (startup: Awaited<ReturnType<typeof begin>>) => {
    const cutover = (await openProductionCutover(profile, startup, async () => {
      const lock = new AbortController();
      return { signal: lock.signal, assertCurrent: () => lock.signal.throwIfAborted(), async release() { lock.abort(); } };
    }, async () => only((await capture()).before)))!;
    try {
      const occupancy = await admitHostProfile(profile, profile, cutover.cutover);
      try {
        occupancy.admission!.assertCurrent();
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
  const began = performance.now();
  await mine.finish(startup);
  assert.ok(performance.now() - began < 5000);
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
    `setInterval(() => require('node:fs').writeFileSync(${JSON.stringify(settings)}, String(Date.now())), 20)`);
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
