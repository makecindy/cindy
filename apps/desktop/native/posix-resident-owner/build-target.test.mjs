import assert from 'node:assert/strict';
import { test } from 'node:test';
import { residentOwnerCompiler } from './build-target.mjs';

test('selects clang for each macOS target regardless of host architecture', () => {
  for (const host of ['x64', 'arm64']) {
    assert.deepEqual(residentOwnerCompiler('darwin', host, 'darwin', 'x64'), { command: 'clang', args: ['-arch', 'x86_64'] });
    assert.deepEqual(residentOwnerCompiler('darwin', host, 'darwin', 'arm64'), { command: 'clang', args: ['-arch', 'arm64'] });
  }
});

test('rejects unsupported or cross-platform targets and Linux cross builds', () => {
  for (const target of [
    ['linux', 'x64', 'linux', 'arm64'], ['linux', 'x64', 'darwin', 'x64'],
    ['darwin', 'arm64', 'darwin', 'universal'], ['darwin', 'ia32', 'darwin', 'x64'],
    ['linux', 'ia32', 'linux', 'ia32'],
  ]) assert.throws(() => residentOwnerCompiler(...target));
  assert.deepEqual(residentOwnerCompiler('linux', 'x64', 'linux', 'x64'), { command: 'cc', args: [] });
  assert.deepEqual(residentOwnerCompiler('linux', 'arm64', 'linux', 'arm64'), { command: 'cc', args: [] });
});
