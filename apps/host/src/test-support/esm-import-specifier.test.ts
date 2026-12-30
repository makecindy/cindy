import assert from 'node:assert/strict';
import test from 'node:test';
import { bareAbsoluteImports, esmImportSpecifier } from './esm-import-specifier.js';

test('a Windows drive or UNC loader path becomes a file URL instead of a d: scheme', () => {
  assert.equal(
    esmImportSpecifier('D:\\a\\cindy\\cindy\\apps\\host\\src\\test-support\\real-host-maintenance-loader.ts', true),
    'file:///D:/a/cindy/cindy/apps/host/src/test-support/real-host-maintenance-loader.ts',
  );
  assert.equal(esmImportSpecifier('\\\\server\\share\\loader.ts', true), 'file://server/share/loader.ts');
  assert.equal(esmImportSpecifier('/home/runner/work/loader.ts', false), 'file:///home/runner/work/loader.ts');
  assert.equal(new URL(esmImportSpecifier('C:\\Program Files\\x y.ts', true)).protocol, 'file:');
});

test('only bare absolute paths after --import are reported', () => {
  assert.deepEqual(bareAbsoluteImports([
    '--import', 'tsx',
    '--import', './src/loaders/register-raw.mjs',
    '--import', 'file:///D:/a/loader.ts',
    '--import', 'D:\\a\\loader.ts',
    '--import', '\\\\server\\share\\loader.ts',
    '--import', '/home/runner/loader.ts',
    'D:\\a\\entry.ts',
  ]), ['D:\\a\\loader.ts', '\\\\server\\share\\loader.ts', '/home/runner/loader.ts']);
});
