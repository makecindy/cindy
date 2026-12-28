import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { eq } from 'drizzle-orm';
import { checkReservation, reserveCheckout } from '../../../desktop/src/main/worktree/checkoutReservationCore.js';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp } from '../../../desktop/src/main/appSessionState.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { runMigrations } from '../../../desktop/src/main/localDb/migrate.js';
import { configureMigrationRuntime } from '../../../desktop/src/main/localDb/migrationRuntime.js';
import { configureSqliteVecExtPath, loadSqliteVec } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { hibernateIdleImWorktrees, hibernateIdleProjectWorktrees } from '../../../desktop/src/main/mcp-integrations/idleImWorktrees.js';
import { registerImActivityProbe } from '../../../desktop/src/main/worktree/imActivity.js';
import { createHibernateTaskWorktreeService, type HibernateTaskWorktreePorts } from '../../../desktop/src/main/mcp-integrations/hibernateTaskWorktreeCore.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { runBoundedWorkdirOperation } from '../../../desktop/src/main/workdir-probe-host/index.js';
import { readRecycleRecord, writeRecycleRecord } from '../../../desktop/src/main/worktree/recycleJournal.js';
import { physicalWorktreeKey, worktreeResourceId } from '../../../desktop/src/main/worktree/resourceLock.js';
import type { WorktreeMeta } from '../../../desktop/src/main/worktree/types.js';
import * as store from '../../../desktop/src/main/worktree/worktreeStore.js';
import { createHostScheduler } from '../agent/scheduler.js';
import { createHostToolService } from '../agent/host-tools.js';
import { createHostWorkingDirectory, hostSchedulerWorkingDirectoryPorts } from '../agent/working-directory.js';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import { createHostConfirmations } from '../host-confirmations.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';

const OWNER = 'host-hibernate-owner';

async function createHostFixture(
  context: TestContext,
  opts: { targetWorkingDir?: 'worktree' | 'repo' } = {},
) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-hibernate-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const profile = path.join(root, 'profile');
  const appData = path.join(root, 'app-data');
  const repo = path.join(root, 'repo');
  const gitconfig = path.join(root, 'gitconfig');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(appData, { recursive: true });
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(gitconfig, '');
  fs.writeFileSync(
    path.join(profile, 'ghost-skill-projection-boundary.json'),
    JSON.stringify({ version: 1, phase: 'stable', ownerId: OWNER, transitionId: 'host-hib', updatedAt: Date.now() }),
  );

  const prevGlobal = process.env.GIT_CONFIG_GLOBAL;
  const prevNoSys = process.env.GIT_CONFIG_NOSYSTEM;
  process.env.GIT_CONFIG_GLOBAL = gitconfig;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  t.after(() => {
    if (prevGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = prevGlobal;
    if (prevNoSys === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
    else process.env.GIT_CONFIG_NOSYSTEM = prevNoSys;
  });

  configureUserDataDir(profile);
  configureAppDataDir(appData);
  commitVolatileAppSession('cloud', OWNER);
  t.after(() => commitVolatileAppSession('signed-out', null, true));

  const dbPath = path.join(profile, `cindy-${OWNER}.db`);
  const drizzleDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../desktop/drizzle');
  const vecExt = process.platform === 'darwin' ? 'dylib' : process.platform === 'win32' ? 'dll' : 'so';
  configureSqliteVecExtPath(
    path.resolve(drizzleDir, `../native/sqlite-vec/${process.platform}-${process.arch}/vec0.${vecExt}`),
  );
  configureMigrationRuntime({ drizzleDir, isPackaged: false });
  const sqlite = new Database(dbPath);
  loadSqliteVec(sqlite);
  await runMigrations(sqlite, dbPath);
  const db = drizzle(sqlite, { schema });
  const client = createDbClientForHandle({ db: sqlite, drizzle: db });
  setCurrentDbClient(client, OWNER);
  t.after(() => {
    clearCurrentDbClient(client);
    sqlite.close();
  });

  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.name=Host Test', '-c', 'user.email=host@example.invalid', '-c', 'commit.gpgsign=false', ...args],
      { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();

  git(repo, 'init', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'hello.txt'), 'host-base\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'init');

  const worktreeName = 'host-wt-1';
  const branch = `cindy/${worktreeName}`;
  const worktreePath = path.join(repo, '.cindy-worktrees', worktreeName);
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
  git(repo, 'worktree', 'add', '-b', branch, worktreePath, 'main');
  fs.writeFileSync(path.join(worktreePath, 'feature.txt'), 'host-feature\n');
  git(worktreePath, 'add', 'feature.txt');
  git(worktreePath, 'commit', '-m', 'feature commit');

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  await db.insert(schema.sessions).values([
    {
      id: 'caller-host',
      title: 'caller',
      agentKind: 'claude-code',
      workingDir: repo,
      projectDir: repo,
      status: 'active',
      source: 'desktop',
      createdAt: nowMs,
      updatedAt: nowMs,
    },
    {
      id: 'target-host',
      title: 'target',
      agentKind: 'claude-code',
      workingDir: opts.targetWorkingDir === 'repo' ? repo : worktreePath,
      projectDir: repo,
      worktreePath,
      status: 'active',
      source: 'desktop',
      createdAt: nowMs,
      updatedAt: nowMs,
    },
  ]);

  const lifecycle = createHostWorktreeLifecycle(profile);
  const meta: WorktreeMeta = {
    sessionId: 'target-host',
    name: worktreeName,
    path: worktreePath,
    baseRepo: repo,
    branch,
    sourceBranch: 'main',
    createdAt: nowIso,
    generation: randomUUID(),
    ownerStamp: { dataOwnerId: OWNER },
  };
  await store.set('target-host', meta, undefined, { syncDb: false });

  return { root, profile, repo, worktreePath, branch, sqlite, db, client, lifecycle, git };
}

test('Host repairs an interrupted subproject reservation before sending', async t => {
  const f = await createHostFixture(t);
  const sessionId = 'caller-host';
  const meta: WorktreeMeta = {
    sessionId, name: 'nested', path: path.join(f.repo, '.cindy-worktrees', 'nested'),
    baseRepo: f.repo, branch: 'cindy/nested', sourceBranch: 'main', createdAt: new Date().toISOString(),
    generation: randomUUID(), ownerStamp: { dataOwnerId: OWNER },
    pendingCommit: f.git(f.repo, 'rev-parse', 'HEAD'), projectSubdir: 'group/app',
  };
  const workingDir = path.join(meta.path, 'group', 'app');
  await f.db.update(schema.sessions).set({ workingDir, worktreePath: meta.path }).where(eq(schema.sessions.id, sessionId));
  await reserveCheckout(meta, () => {});
  await store.set(sessionId, meta, undefined, { syncDb: false });
  await fsp.rmdir(workingDir);
  const admission = {
    owner: getActiveDataOwnerPushStamp(), client: getCurrentDbClientSnapshot(),
    assertWritable() {}, profileHoldGeneration: () => 0,
  };
  assert.equal(await f.lifecycle.ensureReadyForSend(sessionId, workingDir, admission), 'retry');
  assert.equal(fs.existsSync(workingDir), false);
  await store.set(sessionId, { ...meta, activatingBranch: true }, undefined, { syncDb: false });
  assert.equal(await f.lifecycle.ensureReadyForSend(sessionId, workingDir, admission), 'ready');
  await checkReservation(meta);
});

test('Node Host hibernates managed worktree, blocks under profileHold, and auto-restores on send, scheduled pre-run hook, and scheduled script', async (t) => {
  const f = await createHostFixture(t);
  let held = false;
  let holdGen = 0;

  const ensureReady = (sessionId: string, workingDir: string) =>
    f.lifecycle.ensureReadyForSend(sessionId, workingDir, {
      owner: { dataOwnerId: OWNER, ownerGeneration: 1 },
      client: getCurrentDbClientSnapshot(),
      assertWritable: () => {
        if (held) throw new Error('held');
      },
      profileHoldGeneration: () => holdGen,
    });
  const ensureAttachedReady = (sessionId: string, workingDir: string) =>
    f.lifecycle.ensureAttachedReadyForSend(sessionId, workingDir, {
      owner: { dataOwnerId: OWNER, ownerGeneration: 1 },
      client: getCurrentDbClientSnapshot(),
      assertWritable: () => {
        if (held) throw new Error('held');
      },
      profileHoldGeneration: () => holdGen,
    });

  const workingDirectory = createHostWorkingDirectory({
    readBoundWorkingDir: async () => [f.worktreePath],
    listActiveSessions: () => [],
    restoreManagedWorktree: ensureReady,
    ensureAttachedWorktreeReady: ensureAttachedReady,
    log: { debug() {}, info() {}, warn() {} },
  });
  const enqueuedPrompts: Array<{ sessionId: string; prompt: string }> = [];
  const hostScheduler = createHostScheduler({
    readyWaitMs: 50,
    profileHold: () => (held ? 'desktop-active' : null),
    workingDirectory: hostSchedulerWorkingDirectoryPorts(() => workingDirectory),
    listProviders: async () => [],
    agents: () => ['claude-code'],
    bootstrapSession: async () => {
      throw new Error('unexpected bootstrap');
    },
    onSessionCreated: () => {},
    broadcastSessionPatched: () => {},
    publish: () => {},
    logger: {},
    quietArchive: { getLiveSession: () => undefined, lastUserActionAt: () => null, isBusy: () => false, hasPendingInput: () => false, publish: () => {} },
    schedulerQueue: () => ({
      isSessionBusy: () => false,
      hasQueuedPrompt: () => false,
      removeQueuedPrompt: () => {},
      isPromptTracked: () => false,
      enqueuePrompt: async (req) => {
        enqueuedPrompts.push({ sessionId: req.sessionId, prompt: req.text });
        return { clientId: 'client-1' };
      },
    }),
    modelGroupStart: {
      prepare: async () => {
        throw new Error('unused');
      },
      canRoute: async () => true,
      exists: async () => true,
    },
    resolveBoundModelGroup: async () => ({ kind: 'missing' as const }),
    commitBoundModelGroupDecision: () => {},
    remoteSourceName: () => null,
    applyPiModelSelectionUnderLock: async () => ({ status: 'applied' as const }),
    readAutoReviewHistory: async () => [],
    scriptBroker: {
      call: async () => ({ ok: true, data: {} }),
    } as never,
    restoreArchivedSessionForSend: async () => {},
    getManagedWorktreeReadinessForSession: ensureReady,
    ensureAttachedWorktreeReadyForSession: ensureAttachedReady,
    createMessage: async () => {
      throw new Error('unused');
    },
    rewindPersistedUserMessageAfterClear: async () => {},
    touchUserSendInDb: async () => {},
    wireSessionToIpc: () => {},
    isSessionInTurn: () => false,
    noteSilentStopUserSend: () => {},
    onSilentStopSettled: () => () => {},
    agentHandoffPending: { peek: async () => null, consume: async () => {} },
  });
  await hostScheduler.start({
    maker: { getSession: () => undefined, getSessionMeta: async () => null, listActiveSessions: () => [] } as never,
    getDb: () => f.db,
  });
  t.after(async () => {
    await hostScheduler.stop();
  });

  const hibernateService = createHibernateTaskWorktreeService({
    fsOps: fsp,
    withAccountContext: async (_callerId, run) =>
      run({
        client: f.client,
        ownerId: OWNER,
        assertCurrent: () => {
          if (held) throw new Error('held');
        },
      }),
    getScheduler: () => hostScheduler.getSchedulerIfInitialized(),
    getWorktreeForSession: (id) =>
      f.lifecycle.getForSession(id, { dataOwnerId: OWNER, ownerGeneration: 1 }, getCurrentDbClientSnapshot()),
    isSessionBusy: () => false,
    isSessionWaitingOrPending: async () => false,
    isSessionSharedTaskActive: () => false,
    hasLiveRuntime: () => false,
    quiesceIdleRuntime: async () => {},
    hibernateWorktree: (meta, params) => f.lifecycle.hibernate(meta, params),
    onWorktreeChanged: () => {},
  });

  const toolService = createHostToolService({
    profileDir: f.profile,
    ownerId: OWNER,
    owner: () => ({ dataOwnerId: OWNER, ownerGeneration: 1 }),
    current: () => true,
    profileHold: () => (held ? 'desktop-active' : null),
    getGhost: () => null,
    getSession: () => undefined,
    confirmations: createHostConfirmations({ current: () => true }),
    taskActions: { input: () => ({ key: 'input', ownerInput: true, boundary: 'input' }) },
    hibernateTaskWorktree: hibernateService,
    t: (k) => k,
  });
  t.after(() => toolService.close());

  const helperProvider = toolService.providers.find((p) => p.name === 'cindy_helper');
  assert.ok(helperProvider?.toHostTools);
  const helperRuntime = helperProvider.toHostTools({
    sessionId: 'caller-host',
    agentKind: 'claude-code',
    workingDir: f.repo,
  });
  t.after(() => helperRuntime.close());

  const callHelper = async (args: Record<string, unknown>) => {
    const res = await helperRuntime.call('hibernate_task_worktree', args);
    return JSON.parse((res.content.find((item) => item.type === 'text') as { text: string }).text);
  };

  held = true;
  holdGen += 1;
  const heldResult = await callHelper({ session_id: 'target-host' });
  assert.equal(heldResult.ok, false);
  assert.equal(fs.existsSync(f.worktreePath), true);
  held = false;
  holdGen += 1;

  fs.writeFileSync(path.join(f.worktreePath, 'uncommitted.txt'), 'host-dirty-payload\n');
  const hib1 = await callHelper({ session_id: 'target-host' });
  assert.equal(hib1.ok, true, JSON.stringify(hib1));
  assert.equal(hib1.dirty_archived, true);
  assert.equal(hib1.restorable, true);
  assert.equal(fs.existsSync(f.worktreePath), false);

  const readyForSend = await workingDirectory.checkWorkDirExists('target-host', f.worktreePath, 'claude-code');
  assert.equal(readyForSend, true);
  assert.equal(fs.readFileSync(path.join(f.worktreePath, 'uncommitted.txt'), 'utf8'), 'host-dirty-payload\n');
  assert.equal(f.git(f.worktreePath, 'symbolic-ref', '--short', 'HEAD'), f.branch);

  const hib2 = await hibernateService({ callerSessionId: 'caller-host', sessionId: 'target-host' });
  assert.equal(hib2.ok, true);
  assert.equal(fs.existsSync(f.worktreePath), false);

  const hookMarker = path.join(f.root, 'hook-saw-file.txt');
  const hookScriptPath = path.join(f.root, 'hook-check.mjs');
  fs.writeFileSync(
    hookScriptPath,
    [
      "import fs from 'node:fs';",
      "if (!fs.existsSync('feature.txt')) process.exit(3);",
      `fs.writeFileSync(${JSON.stringify(hookMarker)}, fs.readFileSync('uncommitted.txt', 'utf8'));`,
      'process.exit(2);',
    ].join('\n'),
  );
  const engine = hostScheduler.mcp.getScheduler();
  const hookSched = await engine.create({
    name: 'Host Hook Auto Restore',
    prompt: 'run after hook',
    kind: 'cron',
    cronExpr: '0 * * * *',
    timezone: 'UTC',
    recurring: true,
    agentKind: 'claude-code',
    useWorktree: false,
    targetSessionId: 'target-host',
    workingDir: f.worktreePath,
    preRunHook: {
      command: `${JSON.stringify(process.execPath)} ${JSON.stringify(hookScriptPath)}`,
      timeoutMs: 10_000,
    },
    notify: { desktop: false, feishu: false },
  });
  await engine.runNow(hookSched.id);
  const [hookRun] = await engine.listRuns(hookSched.id, 1);
  assert.equal(fs.existsSync(f.worktreePath), true, JSON.stringify(hookRun));
  assert.equal(hookRun?.status, 'skipped', JSON.stringify(hookRun));
  assert.equal(fs.readFileSync(hookMarker, 'utf8'), 'host-dirty-payload\n');

  const hib3 = await hibernateService({ callerSessionId: 'caller-host', sessionId: 'target-host' });
  assert.equal(hib3.ok, true);
  assert.equal(fs.existsSync(f.worktreePath), false);

  const scriptMarker = path.join(f.root, 'script-saw-file.txt');
  const scriptFilePath = path.join(f.root, 'script-check.mjs');
  fs.writeFileSync(
    scriptFilePath,
    [
      "import fs from 'node:fs';",
      "if (!fs.existsSync('feature.txt')) process.exit(3);",
      `fs.writeFileSync(${JSON.stringify(scriptMarker)}, fs.readFileSync('uncommitted.txt', 'utf8'));`,
      `process.stdout.write(JSON.stringify({ protocol: 'cindy-script/1', type: 'complete', resultText: 'ok' }) + '\\n');`,
    ].join('\n'),
  );
  const scriptSched = await engine.create({
    name: 'Host Script Auto Restore',
    prompt: '',
    executionMode: 'script',
    scriptConfig: {
      command: `${JSON.stringify(process.execPath)} ${JSON.stringify(scriptFilePath)}`,
      timeoutMs: 10_000,
      capabilities: [],
    },
    kind: 'cron',
    cronExpr: '0 * * * *',
    timezone: 'UTC',
    recurring: true,
    agentKind: 'claude-code',
    useWorktree: false,
    targetSessionId: 'target-host',
    workingDir: f.worktreePath,
    notify: { desktop: false, feishu: false },
  });
  await engine.runNow(scriptSched.id);
  const [scriptRun] = await engine.listRuns(scriptSched.id, 1);
  assert.equal(fs.existsSync(f.worktreePath), true, JSON.stringify(scriptRun));
  assert.equal(scriptRun?.status, 'success', JSON.stringify(scriptRun));
  assert.equal(fs.readFileSync(scriptMarker, 'utf8'), 'host-dirty-payload\n');

  const hib4 = await hibernateService({ callerSessionId: 'caller-host', sessionId: 'target-host' });
  assert.equal(hib4.ok, true);
  assert.equal(fs.existsSync(f.worktreePath), false);
  const abandonedRecord = await readRecycleRecord(f.worktreePath, 'target-host');
  assert.ok(abandonedRecord);
  await writeRecycleRecord({ ...abandonedRecord, phase: 'restoring', directoryIdentity: null });
  const resumedAfterCrash = await workingDirectory.checkWorkDirExists('target-host', f.worktreePath, 'claude-code');
  assert.equal(resumedAfterCrash, true);
  assert.equal(fs.readFileSync(path.join(f.worktreePath, 'uncommitted.txt'), 'utf8'), 'host-dirty-payload\n');
});

test('Node Host auto-restores a hibernated attached worktree on send while keeping repo workingDir, and blocks send on restore failure', async (t) => {
  const f = await createHostFixture(t, { targetWorkingDir: 'repo' });
  const admission = {
    owner: { dataOwnerId: OWNER, ownerGeneration: 1 },
    client: getCurrentDbClientSnapshot(),
    assertWritable: () => {},
    profileHoldGeneration: () => 0,
  };
  const ensureReady = (sessionId: string, workingDir: string) =>
    f.lifecycle.ensureReadyForSend(sessionId, workingDir, admission);
  const ensureAttachedReady = (sessionId: string, workingDir: string) =>
    f.lifecycle.ensureAttachedReadyForSend(sessionId, workingDir, admission);

  const hibernation: HibernateTaskWorktreePorts = {
    fsOps: fsp,
    withAccountContext: async (_callerId, run) =>
      run({ client: f.client, ownerId: OWNER, assertCurrent: () => {} }),
    getScheduler: () => ({
      getInflightRunAttributions: () => [],
      withWorkingDirFence: (_fence, run) => run(),
    }),
    getWorktreeForSession: (id) =>
      f.lifecycle.getForSession(id, { dataOwnerId: OWNER, ownerGeneration: 1 }, getCurrentDbClientSnapshot()),
    isSessionBusy: () => false,
    isSessionWaitingOrPending: async () => false,
    isSessionSharedTaskActive: () => false,
    hasLiveRuntime: () => false,
    quiesceIdleRuntime: async () => {},
    hibernateWorktree: (meta, params) => f.lifecycle.hibernate(meta, params),
    onWorktreeChanged: () => {},
  };

  const hibernateService = createHibernateTaskWorktreeService(hibernation);
  const preservedHead = f.git(f.worktreePath, 'rev-parse', 'HEAD');
  const ordinary = () => hibernateIdleProjectWorktrees({
    client: f.client, hibernation, assertCurrent() {},
    policy: () => ({ enabled: true, idleDays: 14 }), hasBinding: () => false,
    projectProtected: () => false, hasDraft: async () => false,
  }, Date.now() + 16 * 86_400_000);
  assert.equal(await ordinary(), 1);
  assert.equal(fs.existsSync(f.worktreePath), false);
  assert.deepEqual(await ensureAttachedReady('target-host', f.repo), { status: 'ready' });
  assert.equal(f.git(f.worktreePath, 'rev-parse', 'HEAD'), preservedHead);
  assert.equal(f.git(f.worktreePath, 'symbolic-ref', '--short', 'HEAD'), f.branch);
  const release = registerImActivityProbe(() => false);
  t.after(release);
  const auto = () => hibernateIdleImWorktrees({
    client: f.client, hibernation, assertCurrent() {},
    policy: () => ({ enabled: true, idleDays: 14 }), hasBinding: id => id === 'target-host',
  });
  const old = Date.now() - 15 * 86_400_000;
  f.sqlite.prepare("UPDATE sessions SET source='feishu', inbox_handled_at=?, snoozed_until=? WHERE id='target-host'")
    .run(old, Date.now() + 86_400_000);
  assert.equal(await auto(), 0);
  f.sqlite.prepare("UPDATE sessions SET snoozed_until=? WHERE id='target-host'").run(old);
  assert.equal(await auto(), 1);
  assert.equal(fs.existsSync(f.worktreePath), false);
  await t.test('official IM preflight admits new and existing tasks without waking another attached checkout', async () => {
    const scratch = path.join(f.root, 'dialogues', '2026-12-12', 'query');
    const plain = path.join(f.root, 'plain');
    for (const [id, dir, projectDir] of [
      ['plain', plain, plain], ['query', scratch, f.repo], ['project', f.repo, f.repo],
    ]) {
      fs.mkdirSync(dir, { recursive: true });
      assert.deepEqual(await ensureAttachedReady(id, dir), { status: 'ready' });
      await f.db.insert(schema.sessions).values({
        id, title: id, agentKind: 'claude-code', source: 'feishu', status: 'active',
        workingDir: dir, projectDir, createdAt: Date.now(), updatedAt: Date.now(),
      });
      assert.deepEqual(await ensureAttachedReady(id, dir), { status: 'ready' });
    }
    assert.equal(fs.existsSync(f.worktreePath), false);
    assert.deepEqual(fs.readdirSync(scratch), []);
    assert.deepEqual(await f.lifecycle.ensureAttachedReadyForSend('query', scratch, { ...admission, client: null }),
      { status: 'retry' });
  });
  assert.deepEqual(await ensureAttachedReady('target-host', f.repo), { status: 'ready' });
  assert.equal(f.git(f.worktreePath, 'rev-parse', 'HEAD'), preservedHead);
  assert.equal(f.git(f.worktreePath, 'symbolic-ref', '--short', 'HEAD'), f.branch);
  fs.writeFileSync(path.join(f.worktreePath, 'attached-host.txt'), 'attached-host-dirty\n');
  const hib = await hibernateService({ callerSessionId: 'caller-host', sessionId: 'target-host' });
  assert.equal(hib.ok, true, JSON.stringify(hib));
  assert.equal(hib.snapshotHead, preservedHead);
  assert.equal(fs.existsSync(f.worktreePath), false);

  const wd = createHostWorkingDirectory({
    readBoundWorkingDir: async () => [f.repo],
    listActiveSessions: () => [],
    restoreManagedWorktree: ensureReady,
    ensureAttachedWorktreeReady: ensureAttachedReady,
    log: { debug() {}, info() {}, warn() {} },
  });

  assert.deepEqual(await ensureAttachedReady('caller-host', f.repo), { status: 'ready' });
  assert.equal(fs.existsSync(f.worktreePath), false);

  assert.equal(await wd.checkWorkDirExists('target-host', f.repo, 'claude-code'), true);
  assert.equal(wd.resolveRecoveredWorkingDir('target-host', f.repo), f.repo);
  assert.equal(fs.readFileSync(path.join(f.worktreePath, 'attached-host.txt'), 'utf8'), 'attached-host-dirty\n');
  assert.equal(f.git(f.worktreePath, 'rev-parse', 'HEAD'), preservedHead);
  assert.equal(f.git(f.worktreePath, 'symbolic-ref', '--short', 'HEAD'), f.branch);

  const hib2 = await hibernateService({ callerSessionId: 'caller-host', sessionId: 'target-host' });
  assert.equal(hib2.ok, true);
  fs.writeFileSync(f.worktreePath, 'blocking-file');
  assert.equal(await wd.checkWorkDirExists('target-host', f.repo, 'claude-code'), false);
  assert.equal(wd.resolveRecoveredWorkingDir('target-host', f.repo), f.repo);
  fs.rmSync(f.worktreePath, { force: true });
  assert.equal(await wd.checkWorkDirExists('target-host', f.repo, 'claude-code'), true);
  assert.equal(fs.readFileSync(path.join(f.worktreePath, 'attached-host.txt'), 'utf8'), 'attached-host-dirty\n');

  const journalFile = path.join(
    f.profile,
    'worktree-recycle',
    `${worktreeResourceId(await physicalWorktreeKey(f.worktreePath))}.json`,
  );
  fs.writeFileSync(journalFile, '{invalid-json');
  let markStatStarted!: () => void;
  const statStarted = new Promise<void>((resolve) => {
    markStatStarted = resolve;
  });
  let finishStalledStat!: (error: Error) => void;
  const stalledStat = new Promise<never>((_resolve, reject) => {
    finishStalledStat = reject;
  });
  let statCalls = 0;
  const realStat = fsp.stat.bind(fsp);
  const resolvedWorktree = path.resolve(f.worktreePath);
  const statMock = t.mock.method(
    fsp,
    'stat',
    ((target: fs.PathLike, options?: Parameters<typeof fsp.stat>[1]) => {
      if (path.resolve(String(target)) === resolvedWorktree) {
        statCalls += 1;
        markStatStarted();
        return stalledStat;
      }
      return realStat(target, options);
    }) as typeof fsp.stat,
  );
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const first = ensureAttachedReady('target-host', f.repo);
    await statStarted;
    t.mock.timers.tick(5000);
    assert.deepEqual(await first, { status: 'retry', worktreePath: resolvedWorktree });
    assert.equal(statCalls, 1);

    assert.deepEqual(await ensureAttachedReady('target-host', f.repo), {
      status: 'retry',
      worktreePath: resolvedWorktree,
    });
    assert.equal(statCalls, 1);

    assert.equal(
      await runBoundedWorkdirOperation(f.repo, 'healthy-host-probe-after-retry', 5000, async () => 'ok'),
      'ok',
    );
  } finally {
    finishStalledStat(Object.assign(new Error('stalled stat cleanup'), { code: 'ENOENT' }));
    await stalledStat.catch(() => {});
    await Promise.resolve();
    t.mock.timers.reset();
    statMock.mock.restore();
  }
});

test('Node Host reports gone for a missing unowned managed worktree and falls back for bound scheduled runs', async (t) => {
  const f = await createHostFixture(t);
  const unownedWorktree = path.join(f.repo, '.cindy-worktrees', 'token-product-rollup');
  const otherRepoWorktree = path.join(f.root, 'other-repo', '.cindy-worktrees', 'witty-jepsen');
  const nowMs = Date.now();
  await f.db.insert(schema.sessions).values({
    id: 'unowned-host-target',
    title: 'unowned target',
    agentKind: 'claude-code',
    workingDir: unownedWorktree,
    projectDir: f.repo,
    worktreePath: otherRepoWorktree,
    status: 'active',
    source: 'desktop',
    createdAt: nowMs,
    updatedAt: nowMs,
  });

  const admission = {
    owner: { dataOwnerId: OWNER, ownerGeneration: 1 },
    client: getCurrentDbClientSnapshot(),
    assertWritable: () => {},
    profileHoldGeneration: () => 0,
  };
  const ensureReady = (sessionId: string, workingDir: string) =>
    f.lifecycle.ensureReadyForSend(sessionId, workingDir, admission);
  const ensureAttachedReady = (sessionId: string, workingDir: string) =>
    f.lifecycle.ensureAttachedReadyForSend(sessionId, workingDir, admission);

  assert.equal(await ensureReady('unowned-host-target', unownedWorktree), 'gone');

  const workingDirectory = createHostWorkingDirectory({
    readBoundWorkingDir: async () => [unownedWorktree],
    listActiveSessions: () => [],
    restoreManagedWorktree: ensureReady,
    ensureAttachedWorktreeReady: ensureAttachedReady,
    log: { debug() {}, info() {}, warn() {} },
  });
  const enqueuedPrompts: Array<{ sessionId: string; prompt: string }> = [];
  const hostScheduler = createHostScheduler({
    readyWaitMs: 50,
    profileHold: () => null,
    workingDirectory: hostSchedulerWorkingDirectoryPorts(() => workingDirectory),
    listProviders: async () => [],
    agents: () => ['claude-code'],
    bootstrapSession: async () => {
      throw new Error('unexpected bootstrap');
    },
    onSessionCreated: () => {},
    broadcastSessionPatched: () => {},
    publish: () => {},
    logger: {},
    quietArchive: { getLiveSession: () => undefined, lastUserActionAt: () => null, isBusy: () => false, hasPendingInput: () => false, publish: () => {} },
    schedulerQueue: () => ({
      isSessionBusy: () => false,
      hasQueuedPrompt: () => false,
      removeQueuedPrompt: () => {},
      isPromptTracked: () => false,
      enqueuePrompt: async (req) => {
        enqueuedPrompts.push({ sessionId: req.sessionId, prompt: req.text });
        return { clientId: 'client-unowned' };
      },
    }),
    modelGroupStart: {
      prepare: async () => {
        throw new Error('unused');
      },
      canRoute: async () => true,
      exists: async () => true,
    },
    resolveBoundModelGroup: async () => ({ kind: 'missing' as const }),
    commitBoundModelGroupDecision: () => {},
    remoteSourceName: () => null,
    applyPiModelSelectionUnderLock: async () => ({ status: 'applied' as const }),
    readAutoReviewHistory: async () => [],
    scriptBroker: { call: async () => ({ ok: true, data: {} }) } as never,
    restoreArchivedSessionForSend: async () => {},
    getManagedWorktreeReadinessForSession: ensureReady,
    ensureAttachedWorktreeReadyForSession: ensureAttachedReady,
    createMessage: async () => {
      throw new Error('unused');
    },
    rewindPersistedUserMessageAfterClear: async () => {},
    touchUserSendInDb: async () => {},
    wireSessionToIpc: () => {},
    isSessionInTurn: () => false,
    noteSilentStopUserSend: () => {},
    onSilentStopSettled: () => () => {},
    agentHandoffPending: { peek: async () => null, consume: async () => {} },
  });
  await hostScheduler.start({
    maker: {
      getSession: () => undefined,
      getSessionMeta: async () => ({ workDir: unownedWorktree }),
      listActiveSessions: () => [],
    } as never,
    getDb: () => f.db,
  });
  t.after(async () => {
    await hostScheduler.stop();
  });

  const hookCwdMarker = path.join(f.root, 'unowned-hook-cwd.txt');
  const hookScriptPath = path.join(f.root, 'unowned-hook.mjs');
  fs.writeFileSync(
    hookScriptPath,
    [
      "import fs from 'node:fs';",
      `fs.writeFileSync(${JSON.stringify(hookCwdMarker)}, process.cwd());`,
      'process.exit(2);',
    ].join('\n'),
  );
  const engine = hostScheduler.mcp.getScheduler();
  const sched = await engine.create({
    name: 'Host Unowned Worktree Fallback',
    prompt: 'daily report',
    kind: 'cron',
    cronExpr: '0 * * * *',
    timezone: 'UTC',
    recurring: true,
    agentKind: 'claude-code',
    useWorktree: false,
    targetSessionId: 'unowned-host-target',
    preRunHook: {
      command: `${JSON.stringify(process.execPath)} ${JSON.stringify(hookScriptPath)}`,
      timeoutMs: 10_000,
    },
    notify: { desktop: false, feishu: false },
  });
  await engine.runNow(sched.id);
  const [run] = await engine.listRuns(sched.id, 1);
  assert.equal(run?.status, 'skipped', JSON.stringify(run));
  const fallbackCwd = fs.readFileSync(hookCwdMarker, 'utf8');
  const resolvedFallback = workingDirectory.resolveRecoveredWorkingDir('unowned-host-target', unownedWorktree);
  assert.equal(workingDirectory.isPersistedWorktreeFallback(resolvedFallback), true);
  assert.equal(fs.realpathSync(fallbackCwd), fs.realpathSync(resolvedFallback));
  assert.equal(enqueuedPrompts.length, 0);

  const removingId = worktreeResourceId(await physicalWorktreeKey(unownedWorktree));
  await writeRecycleRecord({
    version: 1,
    id: removingId,
    generation: 'gen-removing',
    meta: {
      sessionId: 'deleted-owner',
      name: 'token-product-rollup',
      path: unownedWorktree,
      baseRepo: f.repo,
      branch: 'cindy/token-product-rollup',
      sourceBranch: 'main',
      createdAt: new Date(nowMs).toISOString(),
    },
    requestedAt: new Date(nowMs).toISOString(),
    phase: 'removing',
    attempts: 0,
    nextAttemptAt: 0,
  });
  assert.equal(await ensureReady('unowned-host-target', unownedWorktree), 'retry');
  fs.rmSync(path.join(f.profile, 'worktree-recycle', `${removingId}.json`), { force: true });

  fs.rmSync(f.repo, { recursive: true, force: true });
  assert.equal(await ensureReady('unowned-host-target', unownedWorktree), 'retry');
});

test('Node Host reports gone when worktrees.json only references a missing owner session row', async (t) => {
  const f = await createHostFixture(t);
  const missingWorktree = path.join(f.repo, '.cindy-worktrees', 'stale-missing-owner');
  const otherAccountWorktree = path.join(f.repo, '.cindy-worktrees', 'stale-other-account');
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  await store.set('hard-deleted-owner', {
    sessionId: 'hard-deleted-owner',
    name: 'stale-missing-owner',
    path: missingWorktree,
    baseRepo: f.repo,
    branch: 'cindy/stale-missing-owner',
    sourceBranch: 'main',
    createdAt: nowIso,
    ownerStamp: { dataOwnerId: OWNER },
  }, undefined, { syncDb: false });
  const registryPath = path.join(f.profile, 'worktrees.json');
  const registry = JSON.parse(fs.readFileSync(registryPath, 'utf8')) as { worktrees: Record<string, WorktreeMeta> };
  registry.worktrees['other-account-owner'] = {
    sessionId: 'other-account-owner',
    name: 'stale-other-account',
    path: otherAccountWorktree,
    baseRepo: f.repo,
    branch: 'cindy/stale-other-account',
    sourceBranch: 'main',
    createdAt: nowIso,
    ownerStamp: { dataOwnerId: 'different-account' },
  };
  fs.writeFileSync(registryPath, JSON.stringify(registry));

  await f.db.insert(schema.sessions).values([
    {
      id: 'target-missing-owner',
      title: 'target missing owner',
      agentKind: 'claude-code',
      workingDir: missingWorktree,
      projectDir: f.repo,
      worktreePath: null,
      status: 'active',
      source: 'desktop',
      createdAt: nowMs,
      updatedAt: nowMs,
    },
    {
      id: 'target-other-account',
      title: 'target other account',
      agentKind: 'claude-code',
      workingDir: otherAccountWorktree,
      projectDir: f.repo,
      worktreePath: null,
      status: 'active',
      source: 'desktop',
      createdAt: nowMs,
      updatedAt: nowMs,
    },
  ]);

  const admission = {
    owner: { dataOwnerId: OWNER, ownerGeneration: 1 },
    client: getCurrentDbClientSnapshot(),
    assertWritable: () => {},
    profileHoldGeneration: () => 0,
  };

  assert.equal(await f.lifecycle.ensureReadyForSend('target-missing-owner', missingWorktree, admission), 'gone');
  assert.equal(await f.lifecycle.ensureReadyForSend('target-other-account', otherAccountWorktree, admission), 'gone');
});
