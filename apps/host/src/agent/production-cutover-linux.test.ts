import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { lstat, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { importLinuxProfileOnce } from './linux-profile-import.js';

test('only the released log pointer is omitted from the independent Host copy', {
  skip: process.platform !== 'linux',
}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'source-profile-logs-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'source');
  const target = join(root, 'target');
  const logs = join(source, 'logs');
  await mkdir(logs, { recursive: true });
  await mkdir(target);
  const main = 'main-2026-12-13.log';
  const pointer = join(logs, 'current.log');
  await writeFile(join(logs, main), 'released log');
  await writeFile(join(source, 'settings.json'), 'settings');
  const copy = () => importLinuxProfileOnce(source, target, () => {});
  for (const bad of ['../settings.json', join(logs, main), '/dev/null', 'main-2026-02-30.log', 'missing']) {
    await symlink(bad, pointer);
    await assert.rejects(copy(), { code: 'HANDOVER_UNVERIFIED' });
    assert.equal(await readlink(pointer), bad);
    await rm(pointer);
  }
  const dir = 'main-2026-12-12.log';
  await mkdir(join(logs, dir));
  await symlink(dir, pointer);
  await assert.rejects(copy(), { code: 'HANDOVER_UNVERIFIED' });
  await rm(pointer);
  await rm(join(logs, dir), { recursive: true });
  await symlink(main, pointer);
  await mkdir(join(source, 'nested', 'logs'), { recursive: true });
  const other = join(source, 'nested', 'logs', 'current.log');
  await symlink(main, other);
  await assert.rejects(copy(), { code: 'HANDOVER_UNVERIFIED' });
  await rm(other);
  const instance = join(source, '.dev-instances');
  await mkdir(instance);
  const registered = join(instance, '1.json');
  await symlink(main, registered);
  await assert.rejects(copy(), { code: 'HANDOVER_UNVERIFIED' });
  await rm(registered);
  const socket = join(source, 'SingletonSocket');
  await symlink('/tmp/not-a-socket', socket);
  await assert.rejects(copy(), { code: 'HANDOVER_UNVERIFIED' });
  await rm(socket);
  const name = 'cindy-local-v1.db';
  const file = join(source, name);
  const writer = spawnSync(process.execPath, ['-e', `
    const db = new (require('node:sqlite').DatabaseSync)(process.argv[1]);
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE messages(body); INSERT INTO messages VALUES ('committed')");
    process.kill(process.pid, 'SIGKILL');
  `, file], { timeout: 5000 });
  assert.equal(writer.signal, 'SIGKILL');
  const original = await Promise.all([file, file + '-wal', file + '-shm'].map(path => readFile(path)));
  assert.ok(original[1].length > 0);
  await copy();
  await copy();
  const imported = new DatabaseSync(join(target, name), { readOnly: true });
  try { assert.equal(imported.prepare('SELECT body FROM messages').get()?.body, 'committed'); }
  finally { imported.close(); }
  assert.deepEqual(await Promise.all([file, file + '-wal', file + '-shm'].map(path => readFile(path))), original);
  assert.equal(await readlink(pointer), main);
  await assert.rejects(lstat(join(target, 'logs', 'current.log')), { code: 'ENOENT' });
  assert.equal(await readFile(join(target, 'logs', main), 'utf8'), 'released log');
  assert.equal(await readFile(join(target, 'settings.json'), 'utf8'), 'settings');
});
