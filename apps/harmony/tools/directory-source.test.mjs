import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const bundle = await build({
  entryPoints: [fileURLToPath(new URL('../entry/src/main/ets/pages/DirectorySource.ets', import.meta.url))],
  bundle: true, write: false, format: 'esm', loader: { '.ets': 'ts' },
  banner: { js: "const DataOperationType = { ADD: 'add', DELETE: 'delete', CHANGE: 'change', RELOAD: 'reload' };" },
});
const { DirectorySource } = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));

function directory() {
  const source = new DirectorySource();
  const updates = [];
  const listener = { onDatasetChange: changes => updates.push(...changes) };
  source.registerDataChangeListener(listener);
  const replace = rows => source.replace(rows, row => row.key);
  return { source, listener, updates, replace };
}

test('directory reads the latest task at an offscreen index without replacing unchanged menus', () => {
  const { source, updates, replace } = directory();
  const rows = Array.from({ length: 1000 }, (_, id) => ({ key: 'mac/' + id, title: 'Task ' + id }));
  replace(rows);
  assert.equal(source.totalCount(), 1000);
  assert.deepEqual(updates.splice(0), [{ type: 'add', index: 0, count: 1000 }]);
  const edited = rows.with(897, { ...rows[897], title: 'Updated' });
  replace(edited);
  assert.deepEqual(updates, []);
  assert.equal(source.getData(897).entry.title, 'Updated');
  replace(edited.with(897, { ...edited[897], key: 'mac/897/pinned' }));
  assert.deepEqual(updates, [{ type: 'change', index: 897 }]);
  assert.equal(source.getData(897).key, 'mac/897/pinned');
});

test('directory expands and collapses a section without replacing the rows after it', () => {
  const { source, updates, replace } = directory();
  const group = { key: 'automation' };
  const tail = { key: 'pc/1' };
  const children = [{ key: 'mac/1' }, { key: 'mac/2' }, { key: 'more' }];
  replace([group, tail]);
  updates.length = 0;
  replace([group, ...children, tail]);
  assert.equal(source.getData(4).entry, tail);
  replace([group, tail]);
  assert.equal(source.getData(1).entry, tail);
  assert.deepEqual(updates, [{ type: 'add', index: 1, count: 3 }, { type: 'delete', index: 1, count: 3 }]);
});

test('directory handles reordering, empty search results, separate pages and account changes', () => {
  const { source, listener, updates, replace } = directory();
  const project = directory();
  const a = { key: 'pc/1' }, b = { key: 'mac/1' };
  replace([a, b]);
  project.replace([a]);
  updates.length = 0;
  replace([b, a]);
  assert.equal(source.getData(0).entry, b);
  assert.equal(project.source.getData(0).entry, a);
  replace([{ key: 'empty' }]);
  assert.equal(source.totalCount(), 1);
  assert.equal(source.getData(0).key, 'empty');
  source.clear();
  source.clear();
  assert.equal(source.totalCount(), 0);
  assert.deepEqual(updates, [{ type: 'reload' }, { type: 'reload' }, { type: 'reload' }]);
  source.unregisterDataChangeListener(listener);
  replace([{ key: 'pc/1', title: 'Other account' }]);
  assert.equal(source.getData(0).entry.title, 'Other account');
  assert.equal(updates.length, 3);
});
