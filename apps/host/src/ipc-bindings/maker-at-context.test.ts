import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync, renameSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { removeRecentWorkdir, upsertRecentWorkdir } from '../../../desktop/src/main/localDb/ipc/recentWorkdirsCore.js';
import { scanAtResourceCatalog } from '../../../desktop/src/main/maker-ipc/atResourcesCore.js';
import { createProjectSkillPreparation } from '../../../desktop/src/main/maker-ipc/agentSkillListIpcBoundary.js';
import { prepareAtResourceSkillLinks } from '../../../desktop/src/main/maker-ipc/atResourceSkillPreparation.js';
import { projectSkillLinkWrites } from '../../../desktop/src/main/maker-host/projectSkillLinkWrites.js';
import { prepareSharedProjectSkillLinks } from '../../../desktop/src/main/maker-host/shared-global-skills.js';
import { setProjectDirectories } from '../../../desktop/src/main/projectDirectoryStore.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { captureProjectRoot } from '@cindy/maker-core/at-resources';
import type { ContextUsageData } from '@cindy/maker-core';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { assembleAtContext } from '../assembly/maker-at-context.js';
import { testAssemblyContext } from '../test-support/assembly-context.mjs';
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

async function worktreeFixture(context: TestContext) {
  const profileDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-at-worktree-')));
  const ownerId = 'at-worktree-owner';
  const sqlite = new Database(':memory:');
  const client = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  context.after(async () => {
    clearCurrentDbClient(client);
    configureHostOwner({ userDataDir: profileDir, ownerId: null });
    sqlite.close();
    await fs.rm(profileDir, { force: true, recursive: true });
  });
  sqlite.exec('CREATE TABLE recent_workdirs(path TEXT PRIMARY KEY, last_used_at INTEGER NOT NULL)');
  configureHostOwner({ userDataDir: profileDir, ownerId });
  setCurrentDbClient(client, ownerId);
  const tree = path.join(profileDir, 'repo', '.cindy-worktrees', 'task');
  const registry = path.join(profileDir, 'worktrees.json');
  const agents = path.join(tree, '.claude', 'agents');
  await fs.mkdir(agents, { recursive: true });
  await fs.writeFile(path.join(tree, 'readme.txt'), 'worktree note');
  await fs.writeFile(path.join(agents, 'review.md'), ['---', 'description: Reviews snapshots', '---', ''].join('\n'));
  const meta = { sessionId: 'recorded-task', path: tree, name: 'task', baseRepo: path.join(profileDir, 'repo'),
    branch: 'cindy/task', sourceBranch: 'main', createdAt: new Date().toISOString(), ownerStamp: { dataOwnerId: ownerId } };
  const write = (entry: unknown = meta) => fs.writeFile(registry, JSON.stringify({ worktrees: { [meta.sessionId]: entry } }));
  let state: string | null = 'active';
  let held = false;
  let onRead: (() => Promise<void>) | undefined;
  const ctx = testAssemblyContext({
    profileDir,
    localDbAdmission: {
      readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: () => false,
      profileHoldGeneration: () => Number(held),
      assertWritable() { if (held) throw new Error('Profile held'); },
    },
    atContext: {
      ...ports,
      async readSession(id: string) {
        await onRead?.();
        return id === meta.sessionId && state ? { ...session, id, status: state } : null;
      },
    },
  });
  const scan = (
    workingDir = tree,
    local = true,
    checkBeforeReply?: HostIpcHandlerContext['checkBeforeReply'],
    caller?: () => void,
  ) => assembleAtContext(ctx, local ? {
    caller: 'local', owner: getActiveDataOwnerPushStamp(), signal: new AbortController().signal, checkBeforeReply,
  } : undefined, caller).scan('claude-code', { workingDir });
  await write();
  return { profileDir, tree, registry, meta, scan, write, client,
    setState: (value: string | null) => { state = value; },
    hold: () => { held = true; },
    onSessionRead: (callback: () => Promise<void>) => { onRead = callback; } };
}

async function projectGrantFixture(t: TestContext, kind: 'project root' | 'attachment') {
  const fixture = await worktreeFixture(t);
  const project = path.join(fixture.profileDir, 'project');
  const target = kind === 'project root' ? project : path.join(fixture.profileDir, 'reference');
  const scope = 'local:' + project;
  const agents = path.join(target, '.claude', 'agents');
  await fs.mkdir(project);
  await fs.mkdir(agents, { recursive: true });
  await fs.writeFile(path.join(target, 'private.txt'), 'fixture');
  await fs.writeFile(path.join(agents, 'private.md'), '---\ndescription: Private fixture\n---\n');
  assert.equal(await upsertRecentWorkdir(project), true);
  if (kind === 'attachment') await setProjectDirectories(scope, [{ path: target, access: 'read' }], check);
  const revoke = async () => {
    if (kind === 'project root') assert.equal((await removeRecentWorkdir(project)).deleted, true);
    else await setProjectDirectories(scope, [], check);
  };
  return { ...fixture, target, agents, revoke };
}

for (const kind of ['project root', 'attachment'] as const) {
  for (const speed of ['normal', 'slow'] as const) {
    test('rejects a revoked ' + kind + ' grant during scanning (' + speed + ' fs)', async t => {
      const fixture = await projectGrantFixture(t, kind);
      const { target, agents } = fixture;
      const allowed = await fixture.scan(target, false);
      assert.equal(allowed.success, true, allowed.error);
      assert.ok(allowed.items.some(item => item.relPath === 'private.txt'));
      assert.ok(allowed.items.some(item => 'description' in item && item.description === 'Private fixture'));
      const readDirectory = fs.readdir;
      const reading = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      let revoked = false;
      const revoke = async () => {
        await fixture.revoke();
        revoked = true;
      };
      t.mock.method(fs, 'readdir', async (...args: Parameters<typeof readDirectory>) => {
        const entries = await readDirectory(...args);
        if (args[0] === agents && !revoked) {
          if (speed === 'normal') await revoke();
          else {
            reading.resolve();
            await resume.promise;
          }
        }
        return entries;
      });
      const pending = fixture.scan(target, false);
      if (speed === 'slow') {
        await Promise.race([reading.promise, pending.then(() => assert.fail('Scan returned before reaching the paused read'))]);
        try { await revoke(); } finally { resume.resolve(); }
      }
      await assert.rejects(pending, { code: 'PERMISSION_DENIED' });
      assert.equal(revoked, true);
      assert.ok((await fs.stat(path.join(target, 'private.txt'))).isFile());
    });
    test('rejects a replaced ' + kind + ' during reply registration lookup (' + speed + ' fs)', async t => {
      const fixture = await projectGrantFixture(t, kind);
      const { target, agents } = fixture;
      const reply: { prepare?: () => Promise<() => void> } = {};
      const fsReading = Promise.withResolvers<void>();
      const fsResume = Promise.withResolvers<void>();
      if (speed === 'slow') {
        const readdir = fs.readdir;
        t.mock.method(fs, 'readdir', async (...args: Parameters<typeof readdir>) => {
          if (args[0] === agents) {
            fsReading.resolve();
            await fsResume.promise;
          }
          return readdir(...args);
        });
      }
      const pending = fixture.scan(target, true, prepare => { reply.prepare = prepare; });
      if (speed === 'slow') {
        await Promise.race([fsReading.promise, pending.then(() => assert.fail('Scan finished before the paused read'))]);
        fsResume.resolve();
      }
      const allowed = await pending;
      assert.equal(allowed.success, true, allowed.error);
      assert.ok(allowed.items.some(item => item.relPath === 'private.txt'));
      assert.ok(reply.prepare);
      const db = fixture.client.drizzle;
      const lookup = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const select = db.select.bind(db);
      t.mock.method(db, 'select', (...args: Parameters<typeof select>) => {
        const query = select(...args);
        const from = query.from.bind(query);
        return { from: (...fromArgs: Parameters<typeof from>) => {
          const table = from(...fromArgs);
          const orderBy = table.orderBy.bind(table);
          return { orderBy: async (...orderArgs: Parameters<typeof orderBy>) => {
            const rows = await orderBy(...orderArgs);
            lookup.resolve();
            await resume.promise;
            return rows;
          } };
        } };
      });
      const prepared = reply.prepare();
      await Promise.race([lookup.promise, prepared.then(() => assert.fail('Reply prepared before the paused lookup'))]);
      try {
        await fs.rename(target, target + '-original');
        await fs.mkdir(target);
      } finally {
        resume.resolve();
      }
      assert.throws(await prepared, { code: 'PERMISSION_DENIED' });
    });
  }
  test('rejects a revoked ' + kind + ' grant at local Host delivery', async t => {
    const fixture = await projectGrantFixture(t, kind);
    const reply: { prepare?: () => Promise<() => void> } = {};
    const result = await fixture.scan(fixture.target, true, prepare => { reply.prepare = prepare; });
    assert.equal(result.success, true, result.error);
    assert.ok(reply.prepare);
    const finalize = await reply.prepare();
    await fixture.revoke();
    assert.throws(finalize, { code: 'PERMISSION_DENIED' });
  });
}

test('local Host suggests files and project agents from a live worktree owned by the account', async t => {
  const fixture = await worktreeFixture(t);
  const result = await fixture.scan();
  assert.equal(result.success, true, result.error);
  assert.deepEqual(result.items.map(item => item.relPath), ['.claude/agents/review.md', '.claude', 'readme.txt']);
  assert.equal((await fixture.scan(fixture.tree, false)).success, false);
});

test('authorized remote controller scans a live worktree owned by the account and respects revocation', async t => {
  const fixture = await worktreeFixture(t);
  let revoked = false;
  const caller = () => {
    if (revoked) throw Object.assign(new Error('Controller revoked'), { code: 'PERMISSION_DENIED' });
  };
  const remoteResult = await fixture.scan(fixture.tree, false, undefined, caller);
  assert.equal(remoteResult.success, true, remoteResult.error);
  assert.deepEqual(remoteResult.items.map(item => item.relPath), ['.claude/agents/review.md', '.claude', 'readme.txt']);

  let reads = 0;
  fixture.onSessionRead(async () => {
    reads += 1;
    if (reads === 2) revoked = true;
  });
  await assert.rejects(fixture.scan(fixture.tree, false, undefined, caller), { code: 'PERMISSION_DENIED' });

  revoked = false;
  fixture.onSessionRead(async () => {
    await fs.rm(fixture.registry, { force: true });
  });
  await assert.rejects(fixture.scan(fixture.tree, false, undefined, caller), { code: 'PERMISSION_DENIED' });
});

test('local Host rejects a worktree stamped for a different account', async t => {
  const fixture = await worktreeFixture(t);
  await fixture.write({ ...fixture.meta, ownerStamp: { dataOwnerId: 'different-owner' } });
  assert.equal((await fixture.scan()).success, false);
});

test('local Host rejects worktree paths without a valid live registration', async t => {
  const fixture = await worktreeFixture(t);
  const outside = path.join(fixture.profileDir, 'outside');
  await fs.mkdir(outside);
  assert.equal((await fixture.scan(outside)).success, false, 'unregistered directory');
  assert.equal((await fixture.scan(path.join(fixture.tree, '.claude'))).success, false, 'registered tree subdirectory');
  for (const status of ['archived', 'deleted', null]) {
    fixture.setState(status);
    assert.equal((await fixture.scan()).success, false, 'session status: ' + status);
  }
  fixture.setState('active');
  await fixture.write({ ...fixture.meta, ownerStamp: null });
  assert.equal((await fixture.scan()).success, false, 'malformed record');
  await fixture.write();
  await fs.rename(fixture.registry, fixture.registry + '.bak');
  assert.equal((await fixture.scan()).success, false, 'deleted registration is not restored from backup');
  await fs.writeFile(fixture.registry, 'unreadable registry JSON');
  assert.equal((await fixture.scan()).success, false, 'invalid registry file');
  await fixture.write();
  await fs.rename(fixture.tree, fixture.tree + '-original');
  await fs.symlink(outside, fixture.tree, 'junction');
  assert.equal((await fixture.scan()).success, false, 'registered path now points outside the checkout');
});

test('local Host discards worktree suggestions when registration is removed during the query', async t => {
  const fixture = await worktreeFixture(t);
  fixture.onSessionRead(async () => fs.rm(fixture.registry, { force: true }));
  await assert.rejects(fixture.scan(), { code: 'PERMISSION_DENIED' });
});

test('local Host rechecks the worktree grant at delivery without blocking completed reads on hold', async t => {
  const fixture = await worktreeFixture(t);
  const reply: { prepare?: () => Promise<() => void> } = {};
  const result = await fixture.scan(fixture.tree, true, prepare => { reply.prepare = prepare; });
  assert.equal(result.success, true, result.error);
  assert.ok(reply.prepare);
  fixture.hold();
  assert.doesNotThrow(await reply.prepare());
  const finalize = await reply.prepare();
  await fs.rm(fixture.registry);
  assert.throws(finalize, { code: 'PERMISSION_DENIED' });
});

for (const change of ['removed', 'retargeted'] as const) {
  test('local Host rejects a worktree grant ' + change + ' during reply preparation', async t => {
    const fixture = await worktreeFixture(t);
    const reply: { prepare?: () => Promise<() => void> } = {};
    const result = await fixture.scan(fixture.tree, true, prepare => { reply.prepare = prepare; });
    assert.equal(result.success, true, result.error);
    assert.ok(reply.prepare);
    const next = fixture.registry + '.next';
    const newPath = fixture.tree + '-new';
    await fs.mkdir(newPath);
    await fs.writeFile(next, JSON.stringify({ worktrees: change === 'removed' ? {} : {
      [fixture.meta.sessionId]: { ...fixture.meta, path: newPath },
    } }));
    fixture.onSessionRead(() => fs.rename(next, fixture.registry));
    const finalize = await reply.prepare();
    assert.ok((await fs.stat(path.join(fixture.tree, 'readme.txt'))).isFile());
    assert.throws(finalize, { code: 'PERMISSION_DENIED' });
  });
}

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

for (const implementation of ['legacy', 'registered'] as const) {
  for (const speed of ['normal', 'slow'] as const) {
    test('overlapping @ scans share ' + implementation + ' skill preparation (' + speed + ' fs)', async t => {
      const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-at-overlap-')));
      t.after(() => fs.rm(root, { recursive: true, force: true }));
      configureUserDataDir(root);
      configureAppDataDir(root);
      const source = path.join(root, '.claude', 'skills');
      const adapter = path.join(root, '.agents');
      const destination = path.join(adapter, 'skills');
      for (const name of ['alpha', 'beta']) {
        await fs.mkdir(path.join(source, name), { recursive: true });
        await fs.writeFile(path.join(source, name, 'SKILL.md'), '---\nname: ' + name + '\ndescription: Fixture skill\n---\n');
      }
      await fs.writeFile(path.join(root, 'readme.txt'), 'fixture');
      const identity = await captureProjectRoot(root);
      const requests = new AsyncLocalStorage<'first' | 'second'>();
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const secondStarted = Promise.withResolvers<void>();
      const readdir = fs.readdir;
      const mkdir = fs.mkdir;
      let contenders = 0;
      t.mock.method(fs, 'readdir', async (...args: Parameters<typeof readdir>) => {
        const entries = await readdir(...args);
        if (args[0] === source && args[1]?.withFileTypes && requests.getStore() === 'second') {
          return entries.filter(entry => entry.name.toString() === 'beta');
        }
        return entries;
      });
      const watched = implementation === 'legacy' ? destination : adapter;
      t.mock.method(fs, 'mkdir', async (...args: Parameters<typeof mkdir>) => {
        if (args[0] === watched && (implementation !== 'legacy' || contenders === 0)) {
          contenders++;
          if (contenders === 1) {
            entered.resolve();
            await resume.promise;
            if (speed === 'slow') await new Promise<void>(resolve => setImmediate(resolve));
          }
        }
        return Reflect.apply(mkdir, fs, args);
      });
      const legacy = createProjectSkillPreparation(async workingDir => {
        try { return (await prepareSharedProjectSkillLinks({ workingDir })).changed; }
        catch { return false; }
      });
      let firstPreparation: Promise<unknown> | undefined;
      let secondPreparation: Promise<unknown> | undefined;
      const scan = (request: 'first' | 'second') => requests.run(request, () =>
        scanAtResourceCatalog('pi', { workingDir: root, query: 'readme' }, async () => [identity], check, (registered, guard) => {
          const work = implementation === 'legacy' ? legacy('account', root)
            : prepareAtResourceSkillLinks('account', registered, guard, check);
          if (request === 'first') firstPreparation = work;
          else {
            secondPreparation = work;
            secondStarted.resolve();
          }
          return work;
        }));
      const first = scan('first');
      await Promise.race([entered.promise, first.then(result => assert.fail('First scan did not reach directory creation: ' + result.error))]);
      const second = scan('second');
      try {
        await Promise.race([secondStarted.promise, second.then(() => assert.fail('Second scan did not reach skill preparation'))]);
        if (firstPreparation !== secondPreparation) await second;
      } finally {
        resume.resolve();
      }
      const results = await Promise.all([first, second]);
      for (const result of results) {
        assert.equal(result.success, true, result.error);
        assert.deepEqual(result.items.map(item => item.relPath), ['readme.txt']);
      }
      assert.equal(firstPreparation, secondPreparation);
      assert.equal(contenders, 1);
      for (const name of ['alpha', 'beta']) {
        assert.equal(await fs.realpath(path.join(destination, name)), path.join(source, name));
      }
    });
  }
}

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

for (const kind of ['project root', 'attachment'] as const) {
  test(`local Host scans persisted macOS ${kind} across reboot device drift and keeps live TOCTOU strict`, {
    skip: process.platform !== 'darwin',
  }, async t => {
    const fixture = await projectGrantFixture(t, kind);
    const { target } = fixture;
    const storeFile = ownerScopedUserDataPath('project-directories.json');
    const persisted = JSON.parse(await fs.readFile(storeFile, 'utf8')) as {
      directories: Record<string, unknown>;
      roots: Record<string, { path: string; canonical: string; ancestors: string[] }>;
      directoryIdentities: Record<string, Array<{ path: string; canonical: string; ancestors: string[] }>>;
    };
    const shift = (ancestors: readonly string[], delta: bigint) => ancestors.map((entry) => {
      const [dev, ino] = entry.split(':');
      return `${BigInt(dev!) + delta}:${ino!}`;
    });
    for (const root of Object.values(persisted.roots ?? {})) {
      root.ancestors = shift(root.ancestors, 41n);
    }
    for (const list of Object.values(persisted.directoryIdentities ?? {})) {
      for (const root of list) root.ancestors = shift(root.ancestors, 41n);
    }
    await fs.writeFile(storeFile, JSON.stringify(persisted));

    const reply: { prepare?: () => Promise<() => void> } = {};
    const scanned = await fixture.scan(target, true, prepare => { reply.prepare = prepare; });
    assert.equal(scanned.success, true, scanned.error);
    assert.ok(scanned.items.some(item => item.relPath === 'private.txt'));
    assert.ok(scanned.items.some(item => 'description' in item && item.description === 'Private fixture'));
    assert.ok(reply.prepare);
    const finalizeOk = await reply.prepare();
    assert.doesNotThrow(finalizeOk);

    const replySwap: { prepare?: () => Promise<() => void> } = {};
    const beforeSwap = await fixture.scan(target, true, prepare => { replySwap.prepare = prepare; });
    assert.equal(beforeSwap.success, true, beforeSwap.error);
    assert.ok(replySwap.prepare);
    const finalizeAfterSwap = await replySwap.prepare();
    await fs.rename(target, target + '-replaced');
    await fs.mkdir(target);
    assert.throws(finalizeAfterSwap, { code: 'PERMISSION_DENIED' });

    const rejected = await fixture.scan(target, true);
    assert.equal(rejected.success, false);
  });
}
