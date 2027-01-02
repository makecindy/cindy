import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { hostRuntimeLayout } from '../../apps/host/src/runtime-layout.mjs';
import { compilerArgs } from '../../apps/desktop/native/posix-scope-launcher/build.mjs';

const root = path.resolve(import.meta.dirname, '../..');
const script = path.join(root, 'apps/desktop/native/posix-scope-launcher/build.mjs');
const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });

test('launcher build rejects unsupported and non-native targets', () => {
  assert.match(run('linux', 'invalid').stderr, /Unsupported POSIX scope launcher target/);
  const foreign = process.platform === 'linux' ? 'darwin' : 'linux';
  assert.match(run(foreign, 'x64').stderr, /requires a matching native host/);
});

test('compiler target selection permits macOS cross-architecture builds only', () => {
  assert.deepEqual(compilerArgs('darwin', 'x64', 'darwin', 'arm64', 'source', 'output'),
    ['-std=c11', '-O2', '-arch', 'x86_64', 'source', '-o', 'output']);
  assert.deepEqual(compilerArgs('darwin', 'arm64', 'darwin', 'x64', 'source', 'output'),
    ['-std=c11', '-O2', '-arch', 'arm64', 'source', '-o', 'output']);
  assert.deepEqual(compilerArgs('linux', 'x64', 'linux', 'x64', 'source', 'output'),
    ['-std=c11', '-O2', 'source', '-o', 'output']);
  assert.throws(() => compilerArgs('linux', 'x64', 'linux', 'arm64', 'source', 'output'), /matching native host/);
  assert.throws(() => compilerArgs('darwin', 'x64', 'linux', 'x64', 'source', 'output'), /matching native host/);
  assert.throws(() => compilerArgs('linux', 'arm64', 'darwin', 'arm64', 'source', 'output'), /matching native host/);
});

test('launcher build output and Windows skip', () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'cindy-launcher-test-'));
  try {
    if (process.platform === 'win32') {
      assert.equal(run().status, 0);
      assert.equal(hostRuntimeLayout().posixScopeLauncher, null);
    } else if (['linux', 'darwin'].includes(process.platform) && ['x64', 'arm64'].includes(process.arch)) {
      const output = path.join(temp, 'launcher');
      const result = run(process.platform, process.arch, output);
      assert.equal(result.status, 0, result.stderr);
      assert.ok(existsSync(output));
      assert.equal(statSync(output).mode & 0o111, 0o111);
      assert.ok(hostRuntimeLayout().posixScopeLauncher.endsWith(path.join('native', 'posix-scope-launcher', 'dist', `${process.platform}-${process.arch}`, 'cindy-posix-scope-launcher')));
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
