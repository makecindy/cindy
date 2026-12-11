import assert from 'node:assert/strict';
import { GhostManager } from '../../../desktop/src/main/cindy-brain/GhostManager.ts';
import { ghostUserDataRelocationPaths } from '../../../desktop/src/main/cindy-brain/ghostUserDataRelocation.ts';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  tryAcquirePluginStorageLock,
  type PluginStorageResources,
  type PluginStorageWriter,
} from '../../../desktop/src/main/cindy-brain/pluginStorageLock.ts';

const archived = 'arch_' + 'ab'.repeat(16);
const namespaced = '_ns/team/painter';
const record = { instanceKey: '_ns__team__painter', contentRelId: namespaced };
const install = (...installRelIds: string[]): PluginStorageResources => ({ installRelIds });
const binding = { bindings: { storageParts: [record.instanceKey], records: [record] } };
const archive = { archiveIds: [archived] };

function fixture(t: TestContext) {
  const contentRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-lock-')));
  t.after(() => fs.rmSync(contentRoot, { recursive: true, force: true }));
  const writer: PluginStorageWriter = { contentRoot, ownerId: 'fixture', generation: 1 };
  const acquire = (resources: PluginStorageResources) => tryAcquirePluginStorageLock(writer, () => writer, resources);
  return { writer, acquire, dir: path.join(contentRoot, '.cindy-install-locks') };
}

async function childHolder(t: TestContext, writer: PluginStorageWriter, resources: PluginStorageResources) {
  const child = fork(new URL('../test-support/plugin-storage-lock-holder.ts', import.meta.url),
    [JSON.stringify(writer), JSON.stringify(resources)], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exit = new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', () => resolve());
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exit;
  });
  const message = await Promise.race([
    new Promise(resolve => child.once('message', resolve)),
    exit.then(() => { throw new Error('Lock holder exited before acquisition'); }),
  ]);
  assert.equal(message, 'held');
  return {
    async stop() { child.send('release'); await exit; },
    async crash() { child.kill('SIGKILL'); await exit; },
  };
}

test('physical installation, binding and archive contenders exclude each other in both directions', async t => {
  const f = fixture(t);
  const forward = await childHolder(t, f.writer, { ...install(namespaced), ...archive });
  assert.equal(f.acquire(binding), null);
  assert.equal(f.acquire(archive), null);
  using other = f.acquire(install('_ns/other/painter'));
  assert.ok(other);
  await forward.crash();

  const reverse = await childHolder(t, f.writer, { ...archive, ...binding });
  assert.equal(f.acquire(install(namespaced)), null);
  assert.equal(f.acquire(archive), null);
  await reverse.stop();
  using recovered = f.acquire({ ...install(namespaced), ...binding, ...archive });
  assert.ok(recovered);
  recovered.assertCovers(f.writer, binding);
  recovered.assertCovers(f.writer, archive);
});

test('registry and journal evidence identifies historical directories without guessing a missing or ambiguous owner', t => {
  const f = fixture(t);
  const bare = { instanceKey: 'painter', contentRelId: 'painter' };
  const migrated = { instanceKey: 'painter', contentRelId: '_ns/_root/painter' };
  const resource = (records: typeof bare[]) => ({ bindings: { records, storageParts: ['painter'] } });
  assert.throws(() => f.acquire(resource([])), /unique physical/);
  assert.throws(() => f.acquire(resource([bare, migrated])), /unique physical/);
  assert.throws(() => f.acquire({ ...install('painter'), archiveIds: ['../painter'] }), /archive/);
  assert.throws(() => f.acquire(install(archived)));
  assert.throws(() => f.acquire({}), /No plugin storage/);
  assert.deepEqual(fs.readdirSync(f.writer.contentRoot), []);

  using known = f.acquire(resource([migrated]));
  assert.ok(known);
  assert.equal(f.acquire(install(migrated.contentRelId)), null);
  using legacy = f.acquire(install(bare.contentRelId));
  assert.ok(legacy);
  known.release();
  legacy.release();

  using rename = f.acquire({ ...install(bare.contentRelId), ...resource([migrated]) });
  assert.ok(rename);
  assert.equal(f.acquire(install(bare.contentRelId)), null);
  assert.equal(f.acquire(install(migrated.contentRelId)), null);
});

test('a legacy archive and a registered installation in the same data slot exclude each other in both directions', async t => {
  const f = fixture(t);
  const part = '_ns__cindy-archive-00000000-0000-4000-8000-000000000002__painter';
  const rel = '_ns/cindy-archive-00000000-0000-4000-8000-000000000002/painter';
  const archived = { archiveIds: [part] };
  const holder = await childHolder(t, f.writer, archived);
  using independent = f.acquire(install('_ns/other/painter'));
  assert.ok(independent);
  assert.equal(f.acquire(install(rel)), null);
  await holder.stop();
  const installed = await childHolder(t, f.writer, install(rel));
  assert.equal(f.acquire(archived), null);
  await installed.stop();
});

test('incomplete groups release partial ownership immediately, including after a file check fails', async t => {
  const f = fixture(t);
  const holder = await childHolder(t, f.writer, install(namespaced));
  assert.equal(f.acquire({ ...binding, ...archive }), null);
  using independent = f.acquire(archive);
  assert.ok(independent);
  independent.release();
  await holder.stop();

  const damaged = path.join(f.dir, 'install-zeta.db');
  fs.mkdirSync(damaged);
  assert.throws(() => f.acquire(install('alpha', 'zeta')), /Invalid plugin storage lock file/);
  using alpha = f.acquire(install('alpha'));
  assert.ok(alpha);
  assert.doesNotThrow(() => assert.equal(f.acquire(install('zeta', 'alpha')), null));
});

test('nested mutations require every physical key, the live owner generation and an unreleased handle', t => {
  const f = fixture(t);
  let live: PluginStorageWriter | null = f.writer;
  using lock = tryAcquirePluginStorageLock(f.writer, () => live, { ...install(namespaced), ...archive });
  assert.ok(lock);
  lock.assertCovers(f.writer, { ...binding, ...archive });
  assert.throws(() => lock.assertCovers(f.writer, install(namespaced, 'other')), /does not cover/);
  assert.throws(() => lock.assertCovers({ ...f.writer, ownerId: 'another' }, binding), /does not cover/);
  for (const change of [{ ownerId: 'other' }, { generation: 2 }, { contentRoot: path.dirname(f.writer.contentRoot) }]) {
    live = { ...f.writer, ...change };
    assert.throws(() => lock.assertCovers(f.writer, binding), /no longer current/);
    assert.throws(() => tryAcquirePluginStorageLock(f.writer, () => live, install('other')), /no longer current/);
  }
  live = null;
  assert.throws(() => lock.assertCovers(f.writer, archive), /no longer current/);
  live = f.writer;
  lock.release();
  using next = f.acquire(install(namespaced));
  assert.ok(next);
  assert.throws(() => lock.assertCovers(f.writer, binding), /no longer current/);
  lock.release();
  assert.equal(f.acquire(binding), null);
});

test('a context which observed loss of write authority cannot be revived by a reconnect', t => {
  const f = fixture(t);
  let current: PluginStorageWriter | null = f.writer;
  using prior = tryAcquirePluginStorageLock(f.writer, () => current, binding);
  assert.ok(prior);
  current = null;
  assert.throws(() => prior.assertCovers(f.writer, binding));
  current = f.writer;
  assert.throws(() => prior.assertCovers(f.writer, binding));
  prior.release();
  using fresh = f.acquire(binding);
  assert.ok(fresh);
  fresh.assertCovers(current, binding);
});

for (const target of ['root', 'directory', 'file'] as const) {
  test(`a held context detects replacement of its physical ${target}`, t => {
    const f = fixture(t);
    using lock = f.acquire(install('alpha'));
    assert.ok(lock);
    const original = target === 'root' ? f.writer.contentRoot :
      target === 'directory' ? f.dir : path.join(f.dir, 'install-alpha.db');
    const moved = original + '-moved';
    try {
      fs.renameSync(original, moved);
    } catch (error) {
      if (process.platform !== 'win32' || !['EPERM', 'EBUSY', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      lock.assertCovers(f.writer, install('alpha'));
      return;
    }
    try {
      if (target === 'file') fs.writeFileSync(original, '');
      else fs.mkdirSync(original);
      assert.throws(() => lock.assertCovers(f.writer, install('alpha')), /identity changed/);
    } finally {
      fs.rmSync(original, { recursive: true, force: true });
      fs.renameSync(moved, original);
    }
  });
}

test('a redirected lock directory or hard-linked database cannot claim a user file', t => {
  const f = fixture(t);
  const other = fs.mkdtempSync(path.join(f.writer.contentRoot, 'other-'));
  fs.symlinkSync(other, f.dir, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => f.acquire(install('a')), /Invalid plugin storage lock directory/);
  assert.deepEqual(fs.readdirSync(other), []);
  fs.unlinkSync(f.dir);
  fs.mkdirSync(f.dir);
  const untouched = path.join(other, 'content');
  fs.writeFileSync(untouched, '');
  fs.linkSync(untouched, path.join(f.dir, 'install-a.db'));
  assert.throws(() => f.acquire(install('a')), /Invalid plugin storage lock file/);
  assert.equal(fs.readFileSync(untouched).length, 0);
});

test('first creation rejects replacement before the SQLite connection is registered', t => {
  const f = fixture(t);
  const file = path.join(f.dir, 'install-alpha.db');
  const read = fs.lstatSync;
  let replaced = false;
  t.mock.method(fs, 'lstatSync', (...args: Parameters<typeof fs.lstatSync>) => {
    if (!replaced && args[0] === file && fs.existsSync(file)) {
      fs.renameSync(file, file + '.old');
      fs.writeFileSync(file, '');
      replaced = true;
    }
    return read(...args);
  });
  assert.throws(() => f.acquire(install('alpha')), /identity changed/);
  assert.equal(replaced, true);
  using fresh = f.acquire(install('alpha'));
  assert.ok(fresh);
});

test('two first applicants released together grant exactly one exclusive lock', async t => {
  const stopChildren: Array<() => Promise<void>> = [];
  t.after(async () => {
    await Promise.all(stopChildren.map(stop => stop()));
  });
  const f = fixture(t);
  const children = await Promise.all([0, 1].map(async () => {
    const child = fork(new URL('../test-support/plugin-storage-lock-holder.ts', import.meta.url),
      [JSON.stringify(f.writer), JSON.stringify(install('alpha')), 'wait'], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    const exit = once(child, 'exit');
    stopChildren.push(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exit;
    });
    assert.deepEqual(await Promise.race([once(child, 'message'), exit]), ['ready', undefined]);
    return child;
  }));
  const replies = children.map(child => Promise.race([once(child, 'message'), once(child, 'exit')]));
  for (const child of children) child.send('go');
  assert.deepEqual((await Promise.all(replies)).map(reply => reply[0]).sort(), ['busy', 'held']);
});

test('legacy installation cleanup and source archival preserve a live lock directory', async t => {
  const f = fixture(t);
  const contentRoot = path.join(f.writer.contentRoot, 'cindy-brain');
  fs.mkdirSync(contentRoot);
  const writer = { ...f.writer, contentRoot };
  const holder = await childHolder(t, writer, install('alpha'));
  const file = path.join(contentRoot, '.cindy-install-locks', 'install-alpha.db');
  const before = fs.lstatSync(file, { bigint: true });
  const bytes = fs.readFileSync(file);
  const stale = path.join(contentRoot, '.cindy-installing-abandoned');
  const backup = path.join(contentRoot, '.cindy-updating-alpha-1234abcd');
  for (const dir of [stale, backup, path.join(contentRoot, 'alpha')]) fs.mkdirSync(dir);

  const manager = new GhostManager({ getRootDir: () => contentRoot });
  t.after(() => manager.disposeNotificationIndex());
  assert.equal(fs.existsSync(stale), false);
  assert.equal(fs.existsSync(backup), false);
  for (const [from, to] of [['alpha', archived], [archived, 'alpha']] as const) {
    const moves = ghostUserDataRelocationPaths(from, to, (...parts) => path.join(f.writer.contentRoot, ...parts));
    assert.ok(moves.length > 0);
    for (const move of moves) for (const target of [move.from, move.to]) {
      assert.ok(path.relative(contentRoot, target).startsWith('..' + path.sep), target);
    }
  }
  const after = fs.lstatSync(file, { bigint: true });
  assert.deepEqual([after.dev, after.ino, fs.readFileSync(file)], [before.dev, before.ino, bytes]);
  assert.equal(tryAcquirePluginStorageLock(writer, () => writer, install('alpha')), null);
  await holder.stop();
  using next = tryAcquirePluginStorageLock(writer, () => writer, install('alpha'));
  assert.ok(next);
  assert.deepEqual(Reflect.ownKeys(next), ['assertCovers', 'release', Symbol.dispose]);
});
