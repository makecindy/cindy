import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import { bootNamed } from '../test-support/boot-identity.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { openRebootWitness } from './reboot-witness.js';
import { prepareRetirementCutover, sharedProfileFingerprint } from './retirement-coordinator.js';

const hostDir = fileURLToPath(new URL('../../', import.meta.url));
const handoverUnverified = { code: 'HANDOVER_UNVERIFIED' };

function createProfile(context: TestContext) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'cindy-log-reserve-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const logs = join(root, 'logs');
  fs.mkdirSync(logs);
  fs.writeFileSync(join(root, 'settings.json'), '{}');
  const reserves = () => fs.readdirSync(logs).filter(name => name.startsWith('.main-log-reserve-'));
  return { t, root, logs, reserves };
}

async function openWindowWithUnwrittenLog(t: TestContext, root: string) {
  const window = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', `
    const fs = await import('node:fs');
    const { createLogger, getCurrentMainLogPath, initLogger } = await import('../desktop/src/main/logger.ts');
    initLogger({ isPackaged: true, userDataDir: ${JSON.stringify(root)} });
    createLogger('window').info('opened');
    const written = () => fs.existsSync(getCurrentMainLogPath()) && fs.readFileSync(getCurrentMainLogPath(), 'utf8').includes('opened');
    while (!written()) await new Promise(resolve => setImmediate(resolve));
    createLogger('window').info('not written yet');
    fs.writeSync(1, 'ready');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  `], { cwd: hostDir, stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = once(window, 'exit');
  const forceQuit = async () => {
    window.kill('SIGKILL');
    await exited;
  };
  t.after(forceQuit);
  const [line] = await Promise.race([once(window.stdout, 'data'), exited.then(() => ['exited'])]);
  assert.equal(String(line), 'ready');
  return { pid: window.pid, forceQuit };
}

test('log space a window has reserved never looks like changed profile data, neither while it is open nor after it was force quit', async context => {
  const { t, root, reserves } = createProfile(context);
  const before = await sharedProfileFingerprint(root);
  const openOnBoot = async (boot: string) => {
    const witness = openRebootWitness(root);
    try {
      const cutover = await prepareRetirementCutover({
        target: root, witness,
        readBoot: async () => ({ machine: 'same-device', boot: bootNamed(boot) }),
        barrier: {
          assertCurrent() {}, observedTreeExited: async () => false, assertRebootWindowCovered() {},
          writers: async () => ({ complete: true, pids: [] }),
          transports: async () => ({ telegram: 'unused', discord: 'unused', feishu: 'unused' }),
        },
      });
      await cutover.verifyRetirement(root);
    } finally { witness.close(); }
  };

  const first = await openWindowWithUnwrittenLog(t, root);
  const left = reserves();
  assert.equal(left.length, 1);
  assert.match(left[0], new RegExp(`^\\.main-log-reserve-${first.pid}-`));
  assert.equal(await sharedProfileFingerprint(root), before, 'while the window is open');
  await first.forceQuit();
  assert.deepEqual(reserves(), left);
  assert.equal(await sharedProfileFingerprint(root), before, 'after the window was force quit');

  await assert.rejects(openOnBoot('before restart'), { code: 'WRITER_RESTART_REQUIRED' });
  await openWindowWithUnwrittenLog(t, root);
  assert.equal(reserves().includes(left[0]), false);
  assert.equal(reserves().length, 1);
  await openOnBoot('after restart');
});

test('only the log space files themselves are left out of the profile check', async context => {
  const { root, logs } = createProfile(context);
  const before = await sharedProfileFingerprint(root);
  const names = ['.main-log-reserve-4242-0-abcdefgh', '.main-log-reserve-4242-l123-a1.tmp', '.main-log-reserve-4242-m1798800000000-z'];
  for (const name of names) fs.writeFileSync(join(logs, name), '{"2027-01-02":4096}');
  assert.equal(await sharedProfileFingerprint(root), before);

  const lstatSync = fs.lstatSync;
  const closing = join(logs, names[0]);
  context.mock.method(fs, 'lstatSync', ((path: fs.PathLike, options: fs.StatSyncOptions) => {
    if (path === closing && fs.existsSync(closing)) fs.unlinkSync(closing);
    return lstatSync(path, options);
  }) as typeof fs.lstatSync);
  syncBuiltinESMExports();
  try { assert.equal(await sharedProfileFingerprint(root), before, 'removed while the folder is being read'); }
  finally {
    context.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.equal(fs.existsSync(closing), false);

  for (const file of [join(root, names[0]), join(logs, '.main-log-reserve-notes'), join(logs, '.main-log-reserve-4242-0-abc.json')]) {
    fs.writeFileSync(file, '{}');
    assert.notEqual(await sharedProfileFingerprint(root), before, file);
    fs.rmSync(file);
  }
  fs.mkdirSync(closing);
  await assert.rejects(sharedProfileFingerprint(root), handoverUnverified, 'folder');
  fs.rmdirSync(closing);
  fs.linkSync(join(logs, names[1]), closing);
  await assert.rejects(sharedProfileFingerprint(root), handoverUnverified, 'hard link');
  fs.rmSync(closing);
  assert.equal(await sharedProfileFingerprint(root), before);
});
