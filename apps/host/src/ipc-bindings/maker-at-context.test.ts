import assert from 'node:assert/strict';
import { mkdirSync, renameSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { scanAtResourceCatalog } from '../../../desktop/src/main/maker-ipc/atResourcesCore.js';
import { projectSkillLinkWrites } from '../../../desktop/src/main/maker-host/projectSkillLinkWrites.js';
import { prepareSharedProjectSkillLinks } from '../../../desktop/src/main/maker-host/shared-global-skills.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { captureProjectRoot } from '@cindy/maker-core/at-resources';
import type { ContextUsageData } from '@cindy/maker-core';
import { createHostAtContext, type AtContextPorts } from './maker-at-context.js';

const usage: ContextUsageData = {
  categories: [], totalTokens: 32, maxTokens: 100, rawMaxTokens: 100, percentage: 32,
  gridRows: [], model: 'fixture', memoryFiles: [], mcpTools: [], agents: [], isAutoCompactEnabled: false, apiUsage: null,
};
const check = () => {};
const session = { id: 'task', status: 'active', agentKind: 'claude-code' as const, getContextUsage: async () => usage };
const ports: AtContextPorts = {
  registeredRoots: async () => [], readSession: async id => id === session.id ? session : null,
  liveSession: () => session, restoreSession: async () => assert.fail('unexpected restore'),
};

test('scans one registered project, limits the merged response and admits only project agents', async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-at-context-'));
  t.after(() => fs.rm(tmp, { force: true, recursive: true }));
  const root = path.join(tmp, 'project');
  const agents = path.join(root, '.claude', 'agents');
  const other = path.join(tmp, 'other');
  await fs.mkdir(agents, { recursive: true });
  await fs.mkdir(other);
  await fs.writeFile(path.join(other, 'outside.md'), 'outside');
  await fs.writeFile(path.join(agents, 'review.md'), `---\ndescription: ${'a'.repeat(240)} reviews snapshots\n---`);
  await fs.writeFile(path.join(root, 'readme'), 'hello');
  await fs.symlink(other, path.join(root, 'linked'), 'dir');
  await fs.symlink(path.join(other, 'outside.md'), path.join(agents, 'linked.md'), 'file');
  const identity = await captureProjectRoot(root);
  let lookups = 0;
  const api = createHostAtContext({ ...ports, registeredRoots: async () => { lookups++; return [identity]; } });
  const scan = (kind: string, cap: number, query?: string, workingDir = root) => api.scan(kind, { workingDir, cap, query }, check);
  const all = await scan('claude-code', 5000);
  assert.equal(all.success, true);
  assert.equal(lookups, 1);
  assert.deepEqual(all.items.map(item => item.relPath), ['.claude/agents/review.md', '.claude', 'readme']);
  assert.deepEqual((await scan('claude-code', 1, 'snapshots')).items, [all.items[0]]);
  assert.deepEqual((await scan('pi', 2)).items.map(item => item.relPath), ['.claude', 'readme']);
  const capped = await scan('claude-code', 1);
  assert.equal(capped.truncated, true);
  assert.deepEqual(capped.items, [all.items[0]]);
  assert.equal((await scan('pi', 1, '', other)).success, false);
  assert.equal((await scan('pi', 1, '', root + path.sep + '..' + path.sep + 'project')).success, false);
  await fs.rm(agents, { recursive: true });
  await fs.symlink(other, agents, 'dir');
  assert.deepEqual((await scan('claude-code', 10, 'outside')).items, []);
});

test('hard cap applies to oversized requests', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-at-cap-'));
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  for (let first = 0; first < 2001; first += 100) {
    await Promise.all(Array.from({ length: Math.min(100, 2001 - first) }, (_, i) => fs.writeFile(path.join(root, String(first + i)), '')));
  }
  const identity = await captureProjectRoot(root);
  const api = createHostAtContext({ ...ports, registeredRoots: async () => [identity] });
  const result = await api.scan('pi', { workingDir: root, cap: 3000 }, check);
  assert.equal(result.items.length, 2000);
  assert.equal(result.truncated, true);
});

test('usage checks the owner database before looking up runtime and restores by stored task ID', async () => {
  let live = false;
  let restores = 0;
  const api = createHostAtContext({
    ...ports, liveSession: () => live ? session : undefined,
    async restoreSession(id, recheck) { recheck(); assert.equal(id, session.id); live = true; restores++; return session; },
  });
  await assert.rejects(api.usage('other', true, check), { code: 'NOT_FOUND' });
  await assert.rejects(api.usage('task', false, check), /not running/);
  assert.equal(await api.usage('task', true, check), usage);
  assert.equal(await api.usage('task', true, check), usage);
  assert.equal(restores, 1);
});

test('drops pending context replies after a runtime substitution or owner change', async () => {
  for (const change of ['runtime', 'owner']) {
    let current = true;
    const live = { ...session, getContextUsage: async () => { current = false; return usage; } };
    const api = createHostAtContext({ ...ports, liveSession: () => current || change === 'owner' ? live : session });
    await assert.rejects(api.usage('task', false, () => {
      if (change === 'owner' && !current) throw new Error('owner changed');
    }), change === 'owner' ? /owner changed/ : /Session changed/);
  }
});

test('rejects an ancestor replacement before listing resources or preparing skills', async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-at-registration-'));
  t.after(() => fs.rm(tmp, { force: true, recursive: true }));
  const parent = path.join(tmp, 'parent');
  const original = path.join(tmp, 'original');
  const root = path.join(parent, 'repo');
  await fs.mkdir(root, { recursive: true });
  const registered = await captureProjectRoot(root);
  await fs.rename(parent, original);
  await fs.symlink(original, parent, process.platform === 'win32' ? 'junction' : 'dir');
  const readdir = t.mock.method(fs, 'readdir');
  const prepare = t.mock.fn(async () => {});
  const scan = () => scanAtResourceCatalog('pi', { workingDir: root }, async () => [registered], check, prepare);
  for (const replacement of ['link', 'directory']) {
    if (replacement === 'directory') {
      await fs.unlink(parent);
      await fs.mkdir(parent);
      await fs.rename(path.join(original, 'repo'), root);
    }
    const result = await scan();
    assert.equal(result.success, false);
    assert.deepEqual(result.items, []);
    assert.equal(readdir.mock.callCount(), 0);
    assert.equal(prepare.mock.callCount(), 0);
  }
});

test('searches continuation and folded YAML descriptions from the same project agent file', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-at-yaml-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dir = path.join(root, '.claude', 'agents');
  await fs.mkdir(dir, { recursive: true });
  const identity = await captureProjectRoot(root);
  for (const yaml of ['description: deployment\n  reports', 'description: >-\n  deployment\n  reports']) {
    await fs.writeFile(path.join(dir, 'review.md'), '---\n' + yaml + '\n---\n');
    const result = await scanAtResourceCatalog('claude-code', { workingDir: root, query: 'reports' }, async () => [identity], check);
    assert.deepEqual(result.items.map(item => [item.name, item.description]), [['review', 'deployment reports']]);
  }
});

test('guards the skill parent at publication and rolls back its own link after revocation', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-at-write-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const skills = path.join(root, '.agents', 'skills');
  const source = path.join(root, '.claude', 'skills', 'source');
  await fs.mkdir(skills, { recursive: true });
  await fs.mkdir(source, { recursive: true });
  const registered = await captureProjectRoot(root);
  const file = path.join(skills, 'sample');
  const target = process.platform === 'win32' ? source : path.relative(skills, source);
  const writes = await projectSkillLinkWrites(registered, check);
  const adapter = path.dirname(skills);
  await fs.rename(adapter, adapter + '-previous');
  await fs.mkdir(adapter);
  await fs.rename(path.join(adapter + '-previous', 'skills'), skills);
  await assert.rejects(writes.create(file, target, check), /changed/);
  assert.deepEqual(await fs.readdir(skills), []);
  const inFlight = await projectSkillLinkWrites(registered, check);
  await assert.rejects(inFlight.create(file, target, () => {
    renameSync(adapter, adapter + '-moved');
    mkdirSync(adapter);
    renameSync(path.join(adapter + '-moved', 'skills'), skills);
  }), /changed/);
  assert.deepEqual(await fs.readdir(skills), []);
  const current = await projectSkillLinkWrites(registered, check);
  let checks = 0;
  await assert.rejects(current.create(file, target, () => {
    if (++checks === 2) throw new Error('owner revoked');
  }), /owner revoked/);
  assert.deepEqual(await fs.readdir(skills), []);
  await current.create(file, target, check);
  assert.equal(await fs.realpath(file), source);
});

for (const destinationExists of [true, false]) {
  const readOnlyDirectory = destinationExists ? 'skill directory' : 'project root with no skill destination';
  test(`a read-only ${readOnlyDirectory} reports a warning and still lists readable project files`, {
    skip: process.platform === 'win32' || process.getuid?.() === 0,
  }, async t => {
    const profile = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-at-readonly-')));
    t.after(() => fs.rm(profile, { recursive: true, force: true }));
    configureUserDataDir(profile);
    configureAppDataDir(profile);
    const root = path.join(profile, 'project');
    const source = path.join(root, '.claude', 'skills', 'example');
    const destination = path.join(root, '.agents', 'skills');
    await fs.mkdir(source, { recursive: true });
    if (destinationExists) await fs.mkdir(destination, { recursive: true });
    await fs.writeFile(path.join(source, 'SKILL.md'), '---\nname: example\ndescription: Local example\n---\n');
    await fs.writeFile(path.join(root, 'readme.txt'), 'project note');
    const identity = await captureProjectRoot(root);
    const deniedDirectory = destinationExists ? destination : root;
    await fs.chmod(deniedDirectory, 0o555);
    try {
      const warnings: string[] = [];
      const result = await scanAtResourceCatalog('pi', { workingDir: root, query: 'readme' }, async () => [identity],
        check, async (registered, assertCurrent) => {
          const writes = await projectSkillLinkWrites(registered, assertCurrent);
          const links = await prepareSharedProjectSkillLinks({ workingDir: registered.canonical, writes });
          warnings.push(...links.warningsToReport);
        });
      assert.equal(result.success, true, result.error);
      assert.deepEqual(result.items.map(item => item.relPath), ['readme.txt']);
      assert.match(warnings.join('\n'), /cannot link skill example.*(?:EACCES|EPERM|EROFS)/);
      if (destinationExists) assert.deepEqual(await fs.readdir(destination), []);
      else await assert.rejects(fs.lstat(path.dirname(destination)), { code: 'ENOENT' });
    } finally {
      await fs.chmod(deniedDirectory, 0o755);
    }
  });
}

for (const [destinationAdapter, sourceAdapter] of [['.agents', '.claude'], ['.claude', '.agents']]) {
  test(`denied ${destinationAdapter} skill cleanup preserves both the stale link and readable project files`, {
    skip: process.platform === 'win32' || process.getuid?.() === 0,
  }, async t => {
    const profile = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-at-cleanup-readonly-')));
    t.after(() => fs.rm(profile, { recursive: true, force: true }));
    configureUserDataDir(profile);
    configureAppDataDir(profile);
    const root = path.join(profile, 'project');
    const skills = path.join(root, destinationAdapter, 'skills');
    const link = path.join(skills, 'example');
    const target = path.relative(skills, path.join(root, sourceAdapter, 'skills', 'example'));
    await fs.mkdir(skills, { recursive: true });
    await fs.mkdir(path.join(root, sourceAdapter, 'skills'), { recursive: true });
    await fs.symlink(target, link, 'dir');
    await fs.writeFile(path.join(root, 'readme.txt'), 'project note');
    const identity = await captureProjectRoot(root);
    await fs.chmod(skills, 0o555);
    try {
      const warnings: string[] = [];
      const result = await scanAtResourceCatalog('pi', { workingDir: root, query: 'readme' }, async () => [identity],
        check, async (registered, assertCurrent) => {
          const writes = await projectSkillLinkWrites(registered, assertCurrent);
          const links = await prepareSharedProjectSkillLinks({ workingDir: registered.canonical, writes });
          warnings.push(...links.warningsToReport);
        });
      assert.equal(result.success, true, result.error);
      assert.deepEqual(result.items.map(item => item.relPath), ['readme.txt']);
      assert.match(warnings.join('\n'), /could not remove Skill projection.*write permission denied/);
      assert.equal(await fs.readlink(link), target);
    } finally {
      await fs.chmod(skills, 0o755);
    }
  });
}
