import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../..');
const native = 'apps/desktop/native/posix-process-group';

test('unsupported targets fail instead of producing an addon', () => {
  const result = spawnSync(process.execPath, [resolve(root, native, 'build.mjs'), 'linux', 'unsupported'], { encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Unsupported POSIX process group target/);
});
