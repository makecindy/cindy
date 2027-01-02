import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import { createAsyncJsonSettings } from './async-json-settings.ts';

type Mode = 'auto' | 'bypassPermissions' | null;

const settingsAt = (file: string) => createAsyncJsonSettings<Mode>({
  filePath: () => file,
  defaults: () => null,
  normalize: value => value === 'auto' || value === 'bypassPermissions' ? value : null,
  log: { warn() {} },
  label: 'Worker permissions',
});

async function stallFirstStagedWrite(t: TestContext) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-worker-permission-seed-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const open = fs.open;
  const handles = new WeakSet<fs.FileHandle>();
  t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
    const handle = await open(...args);
    if (args[1] === 'wx' && String(args[0]).endsWith('.tmp')) handles.add(handle);
    return handle;
  });
  const writeFile = fs.writeFile;
  const staged = Promise.withResolvers<void>();
  const publish = Promise.withResolvers<void>();
  let blocked = false;
  t.mock.method(fs, 'writeFile', async (...args: Parameters<typeof fs.writeFile>) => {
    await writeFile(...args);
    if (blocked || !handles.has(args[0] as fs.FileHandle)) return;
    blocked = true;
    staged.resolve();
    await publish.promise;
  });
  return { dir, file: path.join(dir, 'orca-worker-creation.json'), staged: staged.promise, publish: () => publish.resolve() };
}

test('a seed from the retiring runtime never replaces the choice the next runtime already saved', async t => {
  const latch = await stallFirstStagedWrite(t);
  const retiring = settingsAt(latch.file);
  const next = settingsAt(latch.file);

  const seed = retiring.createIfMissing('auto', () => {});
  await latch.staged;
  await next.update(() => ({ next: 'bypassPermissions', result: undefined }));
  latch.publish();

  assert.equal(await seed, false);
  assert.equal(await fs.readFile(latch.file, 'utf8'), '"bypassPermissions"\n');
  assert.equal(await next.read(), 'bypassPermissions');
  assert.deepEqual(await fs.readdir(latch.dir), ['orca-worker-creation.json']);
});

test('idle settles only after the in-flight seed has published or given way', async t => {
  const latch = await stallFirstStagedWrite(t);
  const retiring = settingsAt(latch.file);

  const seed = retiring.createIfMissing('auto', () => {});
  await latch.staged;
  let drained = false;
  const idle = retiring.idle().then(() => { drained = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(drained, false);
  latch.publish();

  assert.equal(await seed, true);
  await idle;
  assert.equal(await fs.readFile(latch.file, 'utf8'), '"auto"\n');
});

test('read logs only controlled error codes without file path or error text', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-async-json-warn-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'secret-settings.json');
  const warns: Array<{ message: string; meta: unknown }> = [];
  let normalizeError: unknown = null;
  const settings = createAsyncJsonSettings<Mode>({
    filePath: () => file,
    defaults: () => null,
    normalize: value => {
      if (normalizeError) throw normalizeError;
      return value === 'auto' || value === 'bypassPermissions' ? value : null;
    },
    log: { warn: (message, meta) => { warns.push({ message, meta }); } },
    label: 'Worker permissions',
  });

  assert.equal(await settings.read(), null);
  assert.equal(warns.length, 0);

  await fs.writeFile(file, '"auto"\n', 'utf8');
  assert.equal(await settings.read(), 'auto');
  assert.equal(warns.length, 0);

  await fs.writeFile(file, '{"secret":"SYNTHETIC_SECRET_123"', 'utf8');
  assert.equal(await settings.read(), null);
  assert.equal(warns.length, 1);
  assert.deepEqual(warns[0], { message: 'Worker permissions is unreadable; using defaults', meta: { errorCode: 'INVALID_JSON' } });

  await fs.writeFile(file, '"auto"\n', 'utf8');
  normalizeError = Object.assign(new Error('SYNTHETIC_SECRET_456'), { code: 'PRECONDITION_FAILED' });
  assert.equal(await settings.read(), null);
  assert.equal(warns.length, 2);
  assert.deepEqual(warns[1], { message: 'Worker permissions is unreadable; using defaults', meta: { errorCode: 'PRECONDITION_FAILED' } });

  normalizeError = new Error('SYNTHETIC_SECRET_789');
  assert.equal(await settings.read(), null);
  assert.equal(warns.length, 3);
  assert.deepEqual(warns[2], { message: 'Worker permissions is unreadable; using defaults', meta: { errorCode: 'UNKNOWN_ERROR' } });

  const serialized = JSON.stringify(warns);
  assert.equal(serialized.includes(file), false);
  assert.equal(serialized.includes('SYNTHETIC_SECRET_'), false);
});
