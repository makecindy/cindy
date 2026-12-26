import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { configureAppDataDir, configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { captureSetupExecution } from '../../../../desktop/src/main/setup-migration/setupExecutionCore.js';
import { withLock } from '../../../../desktop/src/main/skillhub/registry/lock.js';
import { addInstall } from '../../../../desktop/src/main/skillhub/registry/registryService.js';

test('setup registry rechecks a queued migration and retains an unacknowledged publication across owners of the writer lock', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-registry-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  configureAppDataDir(root);
  configureUserDataDir(root);
  const file = path.join(root, 'skillhub', 'manifests', 'sample.json');
  const destination = path.join(root, 'sample');
  const install = { authorId: 'synthetic', version: '1', folderHash: 'test', installedAt: 1, updatedAt: 1 };
  let epoch = 0;
  let writes = 0;
  let elapsed = 0;
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from: string, to: string) => {
    const start = performance.now();
    rename(from, to);
    if (to === file) {
      elapsed = performance.now() - start;
      writes++;
    }
  });
  const attempt = async (source: string, revoke: boolean) => {
    const current = epoch;
    const run = await captureSetupExecution(() => root, () => {});
    await run(source, async () => async finish => {
      if (epoch !== current) throw new Error('connection changed');
      finish?.();
    }, async execution => {
      await execution.effect('skill:sample', async writer => {
        const release = Promise.withResolvers<void>();
        const prior = withLock('sample', () => release.promise);
        const queued = addInstall('sample', destination, install, {
          check: writer.assertCurrent, beforePublish: writer.check,
        });
        if (revoke) epoch++;
        release.resolve();
        await prior;
        await queued;
        throw new Error('receipt lost');
      });
    });
  };
  await assert.rejects(attempt('old', true), { code: 'SETUP_PLAN_EXPIRED' });
  assert.equal(writes, 0);
  assert.equal(fs.existsSync(file), false);
  await assert.rejects(attempt('peer', false), /receipt lost/);
  assert.equal(writes, 1);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).installs[destination].version, '1');
  await assert.rejects(attempt('peer', false), { code: 'PRECONDITION_FAILED' });
  assert.equal(writes, 1);
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    assert.ok(Reflect.has(rename, Symbol.for('cindy.testSlowFs')));
    assert.ok(elapsed > 0);
    t.diagnostic('setup seed=' + process.env.CINDY_TEST_SLOW_FS_SEED + ' pid=' + process.pid +
      ' sample.json renameMs=' + elapsed.toFixed(3));
  }
});
