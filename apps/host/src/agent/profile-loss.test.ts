import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AdmissionError } from '@cindy/maker-core/handover-gate';
import { acquireDesktopStartupBarrier } from './platform-startup-barrier.js';
import { monitorOriginalRegistration } from './production-cutover.js';
import { observeProfileLoss } from './profile-loss.js';

type Loss = Parameters<Parameters<typeof observeProfileLoss>[1]>[0];

function profileDirectory(t: TestContext) {
  const profile = realpathSync(mkdtempSync(join(tmpdir(), 'profile-loss-')));
  t.after(() => rmSync(profile, { recursive: true, force: true }));
  return profile;
}

function recordedWatch() {
  const watchers: FSWatcher[] = [];
  const watchPath = ((...args: Parameters<typeof watch>) => {
    const watcher = watch(...args);
    watchers.push(watcher);
    return watcher;
  }) as typeof watch;
  return { watchers, watchPath };
}

const tooMany = () => Object.assign(new Error("EMFILE: too many open files, watch '/private/profile'"), { code: 'EMFILE' });

async function placeholder(t: TestContext) {
  const profile = profileDirectory(t);
  const { watchers, watchPath } = recordedWatch();
  let child!: ChildProcess;
  const barrier = await acquireDesktopStartupBarrier(profile, () => {
    child = spawn(process.execPath, ['-e', "process.once('disconnect',()=>process.exit(0));process.send('acquired');setInterval(()=>{},10000)"],
      { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    symlinkSync('fixture-' + child.pid, join(profile, 'SingletonLock'));
    return child;
  }, watchPath);
  t.after(async () => { child.kill('SIGKILL'); await barrier.release(); });
  const losses: Loss[] = [];
  observeProfileLoss(barrier.signal, loss => { losses.push(loss); });
  const lost = async () => { if (!barrier.signal.aborted) await once(barrier.signal, 'abort', { signal: AbortSignal.timeout(5000) }); };
  return { profile, watchers, child, barrier, losses, lost };
}

const onMac = { skip: process.platform !== 'darwin', timeout: 15_000 };

test('a broken placeholder watch is reported as a watch failure with its error code only', onMac, async t => {
  const { watchers, barrier, losses, child } = await placeholder(t);
  watchers[0].emit('error', tooMany());
  assert.deepEqual(losses, [{ place: 'singleton-watch', detail: 'EMFILE' }]);
  assert.equal(child.connected, true);
  assert.throws(barrier.assertCurrent, { code: 'HANDOVER_UNVERIFIED' });
});

test('a placeholder that dies and a lock that vanishes are reported as different places', onMac, async t => {
  const killed = await placeholder(t);
  killed.child.kill('SIGKILL');
  await killed.lost();
  assert.equal(killed.losses.length, 1);
  assert.match(killed.losses[0].place, /^singleton-(disconnect|exit)$/);

  const unlocked = await placeholder(t);
  unlinkSync(join(unlocked.profile, 'SingletonLock'));
  await unlocked.lost();
  assert.deepEqual(unlocked.losses, [{ place: 'singleton-lock' }]);
});

test('letting the placeholder go on purpose is not reported as a loss', onMac, async t => {
  const { barrier, losses } = await placeholder(t);
  await barrier.release();
  assert.equal(barrier.signal.aborted, true);
  assert.deepEqual(losses, []);
});

test('registration losses tell a broken watch from a changed file', { timeout: 15_000 }, async t => {
  const name = 'cindy-local-v1.local-profile-migration.json.mutation-lock.sqlite';
  for (const broken of [true, false]) {
    const profile = profileDirectory(t);
    writeFileSync(join(profile, name), '');
    const { watchers, watchPath } = recordedWatch();
    const monitor = monitorOriginalRegistration(profile, watchPath);
    t.after(() => monitor.close());
    const losses: Loss[] = [];
    observeProfileLoss(monitor.signal, loss => { losses.push(loss); });
    if (broken) watchers.at(-1)!.emit('error', tooMany());
    else watchers.at(-1)!.emit('change', 'change', name);
    assert.deepEqual(losses, [broken ? { place: 'registration-watch', detail: 'EMFILE' } : { place: 'registration-change', detail: name }]);
    assert.throws(monitor.assertCurrent, { code: 'WRITER_STILL_RUNNING' });
  }
});

test('one loss seen through two signals is reported once, including one that happened before anyone listened', () => {
  const lifetime = new AbortController();
  lifetime.abort(new AdmissionError('HANDOVER_UNVERIFIED'));
  const losses: Loss[] = [];
  const report = observeProfileLoss(AbortSignal.any([lifetime.signal]), loss => { losses.push(loss); });
  report(lifetime.signal.reason);
  assert.deepEqual(losses, [{ place: 'other', detail: 'HANDOVER_UNVERIFIED' }]);
});
