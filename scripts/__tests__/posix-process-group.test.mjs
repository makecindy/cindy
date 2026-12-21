import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path, { resolve } from 'node:path';
import {
  compilerInvocation,
  nodeHeadersDir,
  validateTarget,
} from '../../apps/desktop/native/posix-process-group/build.mjs';

const root = resolve(import.meta.dirname, '../..');
const native = 'apps/desktop/native/posix-process-group';

test('unsupported targets fail instead of producing an addon', () => {
  const result = spawnSync(process.execPath, [resolve(root, native, 'build.mjs'), 'linux', 'unsupported'], { encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Unsupported POSIX process group target/);
});

test('target selection allows macOS cross-architecture builds only', () => {
  assert.doesNotThrow(() => validateTarget('linux', 'x64', 'linux', 'x64'));
  assert.doesNotThrow(() => validateTarget('darwin', 'x64', 'darwin', 'arm64'));
  assert.doesNotThrow(() => validateTarget('darwin', 'arm64', 'darwin', 'x64'));
  assert.throws(() => validateTarget('linux', 'x64', 'linux', 'arm64'), /matching native Linux architecture/);
  assert.throws(() => validateTarget('linux', 'x64', 'darwin', 'x64'), /Cannot build linux-x64/);
  assert.throws(() => validateTarget('win32', 'x64', 'win32', 'x64'), /Unsupported POSIX process group target/);
});

test('compiler uses cc and node_api headers without cargo', () => {
  const linux = compilerInvocation('linux', 'x64', 'source.c', 'output.node', '/headers');
  assert.equal(linux.command, 'cc');
  assert.deepEqual(linux.args, [
    '-std=c11', '-O2', '-Wall', '-Wextra', '-Werror', '-DNAPI_VERSION=6', '-I', '/headers',
    '-shared', '-fPIC', 'source.c', '-o', 'output.node',
  ]);
  const mac = compilerInvocation('darwin', 'arm64', 'source.c', 'output.node', '/headers');
  assert.equal(mac.command, 'xcrun');
  assert.deepEqual(mac.args, [
    'clang', '-std=c11', '-O2', '-Wall', '-Wextra', '-Werror', '-DNAPI_VERSION=6', '-I', '/headers',
    '-bundle', '-undefined', 'dynamic_lookup', '-arch', 'arm64', '-mmacosx-version-min=12.0',
    'source.c', '-o', 'output.node',
  ]);
});

test('node-gyp cache headers resolve per platform', () => {
  assert.equal(
    nodeHeadersDir('linux', '/home/user', { XDG_CACHE_HOME: '/cache' }, '22.0.0'),
    path.join('/cache', 'node-gyp', '22.0.0', 'include', 'node'),
  );
  assert.equal(
    nodeHeadersDir('linux', '/home/user', {}, '22.0.0'),
    path.join('/home/user', '.cache', 'node-gyp', '22.0.0', 'include', 'node'),
  );
  assert.equal(
    nodeHeadersDir('darwin', '/Users/user', {}, '22.0.0'),
    path.join('/Users/user', 'Library/Caches/node-gyp', '22.0.0', 'include', 'node'),
  );
});
