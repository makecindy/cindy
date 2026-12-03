import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createHostChromiumProbe } from './chromium-readiness.js';

// Host unit regression: the launch boundary reports only bounded diagnostics
// and cannot authorize a configured executable from a different release.
test('checks the release digest before launch and caches one sandbox probe', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'host-chromium-probe-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const executablePath = path.join(dir, 'chrome');
  const inventory = path.join(dir, 'SHA256SUMS.json');
  await fs.writeFile(executablePath, 'matches release');
  await fs.writeFile(inventory, JSON.stringify({
    'resources/chromium/chrome': createHash('sha256').update('matches release').digest('hex'),
  }));
  let launches = 0;
  let closes = 0;
  // A Windows release embeds backslashes in its layout, while its manifest
  // always records portable paths.
  const inputs = { executablePath, release: { inventory, entry: String.raw`resources\chromium\chrome` } };
  const deps = {
    launch: async options => {
      assert.equal(options.executablePath, executablePath);
      assert.equal(options.chromiumSandbox, true);
      launches++;
      return { close: async () => { closes++; } };
    },
  };
  const probe = createHostChromiumProbe(inputs, deps);
  assert.deepEqual(await Promise.all([probe(), probe()]), [{ available: true }, { available: true }]);
  assert.deepEqual(await probe(), { available: true });
  assert.equal(launches, 1);
  assert.equal(closes, 1);

  await fs.writeFile(executablePath, 'different release');
  const mismatch = await createHostChromiumProbe(inputs, deps)();
  assert.equal(mismatch.code, 'CHROMIUM_VERSION_MISMATCH');
  assert.equal(mismatch.available, false);
  assert.equal(launches, 1);
  assert.doesNotMatch(mismatch.message, /host-chromium-probe/);
});

test('distinguishes missing system libraries from AppArmor sandbox failure without leaking raw errors', async () => {
  const base = { executablePath: '/fixture/chromium/chrome' };
  const launch = async () => { throw new Error('No usable sandbox! AppArmor user namespaces: /private/profile'); };
  const missing = await createHostChromiumProbe(base, {
    launch, linux: true, missingLibraries: async () => ['libasound.so.2', '/private/file.so', 'libgbm.so.1'],
    appArmorRestrictsUserns: async () => true,
  })();
  assert.deepEqual(missing, {
    available: false, code: 'CHROMIUM_SYSTEM_LIBRARIES_MISSING',
    missingLibraries: ['libasound.so.2', 'libgbm.so.1'],
    message: 'Chromium is missing system libraries: libasound.so.2, libgbm.so.1. Restart the Host after fixing it.',
  });
  const sandbox = await createHostChromiumProbe(base, {
    launch, linux: true, missingLibraries: async () => [], appArmorRestrictsUserns: async () => true,
  })();
  assert.equal(sandbox.available, false);
  assert.equal(sandbox.code, 'CHROMIUM_APPARMOR_USERNS_RESTRICTED');
  assert.doesNotMatch(sandbox.message, /\/private/);
});
