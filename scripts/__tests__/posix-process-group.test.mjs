import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmdirSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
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

test('the CLI runs when invoked through a linked directory', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cindy-posix-build-'));
  t.after(() => rmdirSync(dir));
  const linked = path.join(dir, 'linked');
  symlinkSync(resolve(root, native), linked, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    const result = spawnSync(process.execPath, [path.join(linked, 'build.mjs'), 'linux', 'unsupported'], { encoding: 'utf8' });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /Unsupported POSIX process group target/);
  } finally {
    unlinkSync(linked);
  }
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

test('node-gyp configured headers and cache take precedence over the default cache', () => {
  const legacy = path.resolve('legacy-cache');
  const configured = path.resolve('configured-cache');
  const installed = path.resolve('installed-node');
  const env = { npm_config_devdir: legacy, npm_package_config_node_gyp_devdir: configured };
  assert.equal(nodeHeadersDir('linux', '/home/user', { npm_config_devdir: legacy }, '22.0.0'),
    path.join(legacy, '22.0.0', 'include/node'));
  assert.equal(nodeHeadersDir('darwin', '/home/user', env, '22.0.0'),
    path.join(configured, '22.0.0', 'include/node'));
  assert.equal(nodeHeadersDir('linux', '/home/user', { ...env, npm_config_target: 'v22.1.0' }, '22.0.0'),
    path.join(configured, '22.1.0', 'include/node'));
  assert.equal(nodeHeadersDir('linux', '/home/user', { ...env, npm_config_nodedir: installed }, '22.0.0'),
    path.join(installed, 'include/node'));
});
