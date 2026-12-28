import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

for (const shouldFail of [false, true]) {
  const expectedStatus = Number(shouldFail);
  const outcome = shouldFail ? 'failing' : 'passing';
  test(`home cleanup errors preserve the result of a ${outcome} test`, t => {
    const sandbox = mkdtempSync(join(tmpdir(), 'host-cleanup-test-'));
    t.after(() => rmSync(sandbox, { recursive: true, force: true }));
    const fixture = join(sandbox, 'cleanup.test.mjs');
    writeFileSync(fixture, `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import test from 'node:test';

      fs.rmSync = target => {
        throw Object.assign(new Error('Cannot remove ' + target), { code: 'EBUSY' });
      };
      syncBuiltinESMExports();
      await import(${JSON.stringify(new URL('./test-home.mjs', import.meta.url).href)});
      test('fixture ${outcome} test', () => assert.equal(${shouldFail}, false));
    `);

    const env = { ...process.env, HOME: sandbox, USERPROFILE: sandbox, TMPDIR: sandbox, TMP: sandbox, TEMP: sandbox };
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, ['--test', '--test-reporter=tap', fixture], {
      env, encoding: 'utf8', timeout: 15_000,
    });
    assert.ifError(result.error);
    assert.match(result.stdout, new RegExp(`^${shouldFail ? 'not ok' : 'ok'} 1 - fixture ${outcome} test$`, 'm'));
    assert.equal(result.status, expectedStatus, result.stdout + result.stderr);
    assert.match(result.stdout, /^# tests 1$/m);
    assert.match(result.stdout, new RegExp(`^# fail ${expectedStatus}$`, 'm'));
    assert.deepEqual(result.stdout.split(/\r?\n/).filter(line => line.includes('EBUSY')), [
      '# Host test home cleanup failed (EBUSY)',
    ]);
  });
}
