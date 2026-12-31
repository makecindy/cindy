import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, constants, existsSync, mkdirSync, openSync, readdirSync } from 'node:fs';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  checkTaskGit, prepareIndexRefresh, refreshTaskIndex, replaceStagedEntry, setupLocalTaskGit,
} from '../../test-support/taskGitFixture.js';
import { readPeerWorkspace } from '../../../../desktop/src/main/task-migration/peerWorkspaceCore.js';
import { taskGitRecoveryStamp, taskGitStamp } from '../../../../desktop/src/main/task-migration/taskGitCore.js';
import {
  captureTaskWorkspace, createFreshTaskDirectory, openTaskProject, readOwned, restoreTaskWorkspace, trackTaskDirectory,
} from './taskWorkspaceCore.js';

const none = () => {};

async function files(dir: string) {
  const out: Record<string, string> = {};
  const walk = async (at: string) => {
    for (const entry of await fs.readdir(at, { withFileTypes: true })) {
      const file = path.join(at, entry.name);
      if (at === dir && entry.name === '.git') continue;
      if (entry.isDirectory()) await walk(file);
      else out[path.relative(dir, file)] = await fs.readFile(file, 'utf8');
    }
  };
  await walk(dir);
  return out;
}

async function send(root: string, project: string, moving = true, check = none) {
  const id = randomUUID();
  const stage = await fs.mkdtemp(path.join(root, 'sending-'));
  try {
    const opened = openTaskProject(project, path.join(root, 'profile'), moving, check);
    const captured = await captureTaskWorkspace(opened, stage, id);
    const manifest = Buffer.from(JSON.stringify({ ...captured.description, move: { autoContinue: false } }));
    return { id, manifest, workspace: captured.workspace, repository: captured.repository, captured };
  } finally { await fs.rm(stage, { recursive: true, force: true }); }
}

async function receive(root: string, sent: Awaited<ReturnType<typeof send>>, target?: ReturnType<typeof trackTaskDirectory>,
  check = none) {
  const stage = await fs.mkdtemp(path.join(root, 'receiving-'));
  const parent = path.join(root, 'received');
  mkdirSync(parent, { recursive: true });
  const dir = target ?? createFreshTaskDirectory(parent, check);
  try {
    const workspace = readPeerWorkspace(sent.manifest, true, sent.id);
    const stamp = await restoreTaskWorkspace(workspace, sent.workspace, sent.repository, sent.id, stage, dir, check);
    return { dir, stamp };
  } catch (error) {
    Object.assign(error as object, { target: dir });
    throw error;
  } finally { await fs.rm(stage, { recursive: true, force: true }); }
}

async function setup(t: test.TestContext) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'task-workspace-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, 'profile'));
  const source = path.join(root, 'source');
  mkdirSync(source);
  setupLocalTaskGit(source);
  prepareIndexRefresh(source, 'unchanged');
  mkdirSync(path.join(source, 'notes'));
  await fs.writeFile(path.join(source, 'notes', 'plan.md'), 'nested untracked');
  return { root, source };
}

test('a local Git project moves there and back with history, staging, edits, deletions and untracked files', { timeout: 60000 }, async t => {
  const { root, source } = await setup(t);
  const before = { stamp: taskGitStamp(source), files: await files(source) };
  const there = await receive(root, await send(root, source));
  assert.ok(there.stamp);
  assert.deepEqual(await files(there.dir.dir), before.files);
  checkTaskGit(source, there.dir.dir);
  assert.equal(taskGitStamp(source), before.stamp);
  assert.deepEqual(await files(source), before.files);
  const back = await receive(root, await send(root, there.dir.dir));
  assert.deepEqual(await files(back.dir.dir), before.files);
  checkTaskGit(source, back.dir.dir);
  assert.equal(taskGitStamp(there.dir.dir), there.stamp);
  await fs.writeFile(path.join(there.dir.dir, 'notes', 'plan.md'), 'edited in place');
  assert.throws(() => there.dir.verify(), /TARGET_UNKNOWN/);
  t.diagnostic(JSON.stringify({ restored: Object.keys(before.files).length, git: readdirSync(path.join(back.dir.dir, '.git')).sort() }));

  const plain = path.join(root, 'plain');
  mkdirSync(plain);
  await fs.writeFile(path.join(plain, 'readme'), 'no repository');
  const copied = await receive(root, await send(root, plain, false));
  assert.equal(copied.stamp, undefined);
  assert.deepEqual(await files(copied.dir.dir), { readme: 'no repository' });
  await assert.rejects(send(root, source, false), /TASK_UNSUPPORTED/);
});

test('a Git project with its own repository inside a parent repository moves there and back', { timeout: 60000 }, async t => {
  const { root, source } = await setup(t);
  setupLocalTaskGit(root);
  const before = { stamp: taskGitStamp(source), files: await files(source) };
  const there = await receive(root, await send(root, source));
  assert.ok(there.stamp);
  assert.deepEqual(await files(there.dir.dir), before.files);
  checkTaskGit(source, there.dir.dir);
  assert.equal(taskGitStamp(source), before.stamp);
  const plain = path.join(root, 'plain-sub');
  mkdirSync(plain);
  await fs.writeFile(path.join(plain, 'readme'), 'no repository');
  await assert.rejects(send(root, plain, false), /TASK_UNSUPPORTED/);
});

test('a moved repository survives an index refresh but not a real change, and the source must hold still until it is sent', { timeout: 60000 }, async t => {
  const { root, source } = await setup(t);
  const sent = await send(root, source);
  const { dir, stamp } = await receive(root, sent);
  const proof = taskGitRecoveryStamp(dir.dir, stamp);
  refreshTaskIndex(dir.dir, 'unchanged');
  assert.notEqual(taskGitStamp(dir.dir), stamp);
  assert.equal(taskGitRecoveryStamp(dir.dir), proof);
  for (const change of ['mode', 'content'] as const) {
    const restore = replaceStagedEntry(dir.dir, change);
    assert.notEqual(taskGitRecoveryStamp(dir.dir), proof);
    restore();
    assert.equal(taskGitRecoveryStamp(dir.dir), proof);
  }
  assert.throws(() => dir.verify());

  const opened = openTaskProject(source, path.join(root, 'profile'), true, none);
  const stage = await fs.mkdtemp(path.join(root, 'sending-'));
  const captured = await captureTaskWorkspace(opened, stage, randomUUID());
  const restore = replaceStagedEntry(source, 'mode');
  await assert.rejects(captured.confirm(), /WORKSPACE_CHANGED/);
  assert.throws(() => captured.checkRepository(), /WORKSPACE_CHANGED/);
  restore();
  await fs.writeFile(path.join(source, 'untracked'), 'edited after capture');
  await assert.rejects(captured.confirm(), /WORKSPACE_CHANGED/);
});

test('a receiving folder that is taken, a stop mid-way and a forged or missing repository keep existing content and leave no half copy', { timeout: 60000 }, async t => {
  const { root, source } = await setup(t);
  const sent = await send(root, source);
  const taken = path.join(root, 'taken');
  mkdirSync(path.join(taken, '.git'), { recursive: true });
  await fs.writeFile(path.join(taken, '.git', 'HEAD'), 'preserve');
  await fs.writeFile(path.join(taken, 'tracked'), 'theirs');
  const occupied = trackTaskDirectory(taken, none);
  await assert.rejects(receive(root, sent, occupied), /EEXIST/);
  assert.throws(() => occupied.clean(), /ENOTEMPTY/);
  assert.equal(await fs.readFile(path.join(taken, 'tracked'), 'utf8'), 'theirs');
  assert.equal(await fs.readFile(path.join(taken, '.git', 'HEAD'), 'utf8'), 'preserve');

  const meta = path.join(root, 'meta-taken');
  mkdirSync(path.join(meta, '.git'), { recursive: true });
  const target = trackTaskDirectory(meta, none);
  await assert.rejects(receive(root, sent, target), /EEXIST/);
  assert.throws(() => target.clean(), /ENOTEMPTY/);
  assert.deepEqual(readdirSync(meta), ['.git']);

  let total = 0;
  mkdirSync(path.join(root, 'counted'));
  const counted = createFreshTaskDirectory(path.join(root, 'counted'), none);
  await receive(root, sent, counted, () => { total++; });
  t.diagnostic('restore checks ' + total);
  counted.clean();
  assert.equal(existsSync(counted.dir), false);
  for (const stopAt of [1, Math.floor(total / 2), total - 1]) {
    let calls = 0;
    const parent = path.join(root, 'stopped-' + stopAt);
    mkdirSync(parent);
    const stop = () => { if (++calls > stopAt) throw new Error('MIGRATION_HOST_NOT_READY'); };
    const dir = createFreshTaskDirectory(parent, none);
    await assert.rejects(receive(root, sent, dir, stop), /HOST_NOT_READY/);
    dir.clean();
    assert.deepEqual(readdirSync(parent), []);
  }
  let calls = 0;
  await assert.rejects(send(root, source, true, () => { if (++calls > 20) throw new Error('MIGRATION_HOST_NOT_READY'); }),
    /HOST_NOT_READY/);

  const foreign = await send(root, source);
  for (const [repository, error] of [[undefined, /TASK_UNSUPPORTED/], [foreign.repository, /INVALID_MANIFEST/]] as const) {
    const parent = path.join(root, 'forged-' + (repository ? 'other' : 'missing'));
    mkdirSync(parent);
    const dir = createFreshTaskDirectory(parent, none);
    await assert.rejects(receive(root, { ...sent, repository }, dir), error);
    dir.clean();
    assert.deepEqual(readdirSync(parent), []);
  }

  await fs.appendFile(path.join(source, '.git', 'config'), '\n[remote "origin"]\nurl = https://example.invalid/repo\n');
  await assert.rejects(send(root, source), /TASK_UNSUPPORTED/);
  const slowFs = (globalThis as Record<symbol, unknown>)[Symbol.for('cindy.testSlowFs')];
  if (slowFs) t.diagnostic('slow-fs ' + JSON.stringify(slowFs));
});

test('a peer manifest with a reserved name at any depth is refused before anything is written', { timeout: 60000 }, async t => {
  const { root, source } = await setup(t);
  const sent = await send(root, source);
  const manifest = JSON.parse(sent.manifest.toString('utf8'));
  assert.equal(manifest.archive.files.notes.kind, 'directory');
  for (const name of ['notes/.ssh', 'notes/.env.local', 'notes/deep/.cindy-worktrees', 'notes/__proto__']) {
    const forged = structuredClone(manifest);
    forged.archive.files[name] = structuredClone(manifest.archive.files.notes);
    assert.throws(() => readPeerWorkspace(Buffer.from(JSON.stringify(forged)), true, sent.id), /INVALID_MANIFEST/, name);
  }
  const nested = structuredClone(manifest);
  nested.archive.files['notes/kept'] = structuredClone(manifest.archive.files.notes);
  assert.ok(readPeerWorkspace(Buffer.from(JSON.stringify(nested)), true, sent.id));
});

test('an owned read refuses a file replaced by a FIFO instead of waiting on it', { timeout: 20000, skip: process.platform === 'win32' }, async t => {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'task-owned-read-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'workspace.bin');
  await fs.writeFile(file, 'archive');
  assert.equal((await readOwned(file, 64, none)).toString(), 'archive');
  t.after(() => {
    if (existsSync(file)) closeSync(openSync(file, constants.O_RDWR | constants.O_NONBLOCK));
  });
  const open = fs.open;
  t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
    await fs.rm(file);
    execFileSync('mkfifo', [file]);
    return open(...args);
  });
  await assert.rejects(readOwned(file, 64, none), /WORKSPACE_CHANGED/);
});
