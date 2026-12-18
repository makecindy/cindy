import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import sync from 'node:fs';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setupLocalTaskGit, prepareIndexRefresh, refreshTaskIndex, replaceStagedEntry } from '../../test-support/taskGitFixture.js';
import { readTaskBundle, taskGitRecoveryStamp, taskGitStamp } from '../../../../desktop/src/main/task-migration/taskGitCore.js';
import { captureRepository, localRepository, restoreRepository } from './taskRepositoryCore.js';

test('Git migration rejects occupied destinations, switched roots, forged bundles and non-local sources', { timeout: 30000 }, async t => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'task-local-git-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const folder = async () => fs.mkdtemp(path.join(root, 'case-'));
  const source = await folder();
  setupLocalTaskGit(source);
  const id = randomUUID();
  const read = async (file: string, limit: number, check: () => void) => {
    check();
    const data = await fs.readFile(file);
    assert.ok(data.length <= limit);
    return data;
  };
  const capture = async () => captureRepository(source, localRepository(source)!, await folder(), id, () => {}, read);
  const { repository, git } = await capture();
  assert.throws(() => readTaskBundle(repository, git, randomUUID()), /INVALID_MANIFEST/);
  const damaged = Buffer.from(repository);
  damaged[damaged.length - 1] ^= 1;
  assert.throws(() => readTaskBundle(damaged, git, id), /INVALID_MANIFEST/);
  const dest = await folder();
  const old = path.join(dest, '.git');
  await fs.mkdir(old);
  await fs.writeFile(path.join(old, 'HEAD'), 'preserve');
  await assert.rejects(restoreRepository(await folder(), repository, git, id, dest, () => {}, read), /EEXIST/);
  assert.equal(await fs.readFile(path.join(old, 'HEAD'), 'utf8'), 'preserve');
  const fresh = await folder();
  let writable = true;
  await assert.rejects(restoreRepository(await folder(), repository, git, id, fresh, () => {
    if (!writable) throw new Error('hold');
  }, read, () => { writable = false; }), /hold/);
  assert.deepEqual(await fs.readdir(path.join(fresh, '.git')), []);
  const stamp = localRepository(source)!;
  const meta = path.join(source, '.git');
  await fs.rename(meta, meta + '-old');
  await fs.cp(meta + '-old', meta, { recursive: true });
  await assert.rejects(captureRepository(source, stamp, await folder(), id, () => {}, read), /WORKSPACE_CHANGED/);
  await fs.appendFile(path.join(meta, 'config'), '\n[remote "origin"]\nurl = https://example.invalid/repo\n');
  await assert.rejects(capture(), /TASK_UNSUPPORTED/);
  const history = await folder();
  setupLocalTaskGit(history, true);
  assert.equal(sync.existsSync(path.join(history, '.env')), false);
  await assert.rejects(captureRepository(history, localRepository(history)!, await folder(), id, () => {}, read), /INVALID_MANIFEST/);
});

test('Git receipts keep strict precommit identity and reject changes beyond an index refresh', async t => {
  const dir = await fs.mkdtemp(path.join(tmpdir(), 'task-index-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  setupLocalTaskGit(dir);
  prepareIndexRefresh(dir, 'unchanged');
  const index = path.join(dir, '.git', 'index');
  await fs.utimes(path.join(dir, 'unchanged'), 1000000000, 1000000000);
  const strict = taskGitStamp(dir);
  const proof = taskGitRecoveryStamp(dir, strict);
  refreshTaskIndex(dir, 'unchanged');
  assert.throws(() => taskGitRecoveryStamp(dir, strict), /INVALID_MANIFEST/);
  assert.equal(taskGitRecoveryStamp(dir), proof);
  for (const change of ['mode', 'content'] as const) {
    const restore = replaceStagedEntry(dir, change);
    assert.notEqual(taskGitRecoveryStamp(dir), proof);
    restore();
    assert.equal(taskGitRecoveryStamp(dir), proof);
  }
  if (process.platform !== 'win32') {
    const mode = (await fs.stat(index)).mode & 0o777;
    await fs.chmod(index, 0o400);
    assert.notEqual(taskGitRecoveryStamp(dir), proof);
    await fs.chmod(index, mode);
  }
  const bytes = await fs.readFile(index);
  await fs.writeFile(index, bytes.subarray(0, -1));
  assert.throws(() => taskGitRecoveryStamp(dir), /INVALID_MANIFEST/);
  await fs.writeFile(index, bytes);
  assert.equal(taskGitRecoveryStamp(dir), proof);
  await fs.appendFile(path.join(dir, '.git', 'config'), '\n');
  assert.notEqual(taskGitRecoveryStamp(dir), proof);
});
