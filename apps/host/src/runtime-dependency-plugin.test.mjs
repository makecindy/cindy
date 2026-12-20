import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { runtimeDependencyPlugin } from '../scripts/runtime-dependency-plugin.mjs';

test('the Host runtime dependency resolver leaves Windows files to esbuild and handles bare packages', () => {
  const resolved = [];
  const plugin = runtimeDependencyPlugin(args => {
    resolved.push(args.path);
    return { path: args.path, external: true };
  }, path.win32);
  plugin.setup({ onResolve({ filter }, resolve) {
    for (const file of ['D:\\source\\index.ts', 'C:/source/index.ts', '\\\\server\\share\\index.ts']) {
      assert.match(file, filter);
      assert.equal(resolve({ path: file }), undefined);
    }
    for (const specifier of ['sharp', '@scope/package/file']) {
      assert.match(specifier, filter);
      assert.deepEqual(resolve({ path: specifier }), { path: specifier, external: true });
    }
  } });
  assert.deepEqual(resolved, ['sharp', '@scope/package/file']);
});
