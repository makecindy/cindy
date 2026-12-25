import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { bundleCredentialFixture, requiredBindings } from './credential-fixture.mts';

test('missing native probe replacements stop packaging before bootstrap', async () => {
  for (const missing of requiredBindings) {
    await assert.rejects(bundleCredentialFixture('unused.mjs', missing), /Unbound startup port/);
  }
});

test('cold Desktop and Host processes use only injected credentials across rejection and recovery', async t => {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'qualification-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'scenario.mjs');
  writeFileSync(file, await bundleCredentialFixture(file));
  for (const mode of ['seed', 'cold-503', 'cold-401', 'cold-200', 'seed', 'host', 'desktop']) {
    const out = execFileSync(process.execPath, ['--permission', '--allow-fs-read=' + dir, '--allow-fs-write=' + dir, file, mode],
      { cwd: dir, env: { HOME: dir, LANG: 'zh_CN.UTF-8', CINDY_TEST_SLOW_FS: process.env.CINDY_TEST_SLOW_FS,
        CINDY_TEST_SLOW_FS_SEED: process.env.CINDY_TEST_SLOW_FS_SEED }, encoding: 'utf8', timeout: 25_000 });
    if (out) console.log(out.trim());
  }
});
