import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Scheduler } from '@cindy/maker-scheduler';

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const liveRefsMock = vi.hoisted(() => ({
  paths: new Set<string>() as ReadonlySet<string> | null,
}));

vi.mock('../../worktree/liveSessionRefs', async () => {
  const actual = await vi.importActual<typeof import('../../worktree/liveSessionRefs')>('../../worktree/liveSessionRefs');
  return {
    ...actual,
    loadLiveSessionPathKeys: vi.fn(async () => liveRefsMock.paths),
  };
});

vi.mock('../../worktree/restoreRecovery', async () => {
  const { restoreRecordedWorktreeWith } = await import('../../worktree/restoreRecoveryCore');
  return {
    restoreRecordedWorktree: (sessionId: string, worktreePath: string) =>
      restoreRecordedWorktreeWith(sessionId, worktreePath, {
        extractRecoveryArchive: async () => {
          throw new Error('unexpected archive');
        },
        inventoryWorktree: async () => ({}),
        verifyRecoveryArchive: async () => {},
        withRuntimeGuard: (task) => task(() => true),
      }),
  };
});

import { commitVolatileAppSession } from '../../appSessionState';
import { createDbClientForHandle } from '../../localDb/client/createDbClientForHandle';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current';
import { runMigrations } from '../../localDb/migrate';
import { configureMigrationRuntime } from '../../localDb/migrationRuntime';
import { configureSqliteVecExtPath, loadSqliteVec } from '../../localDb/sqliteVecLoader';
import * as schema from '../../localDb/schema';
import { DrizzleScheduleStorage } from '../../scheduler-host/storage';
import { configureAppDataDir, configureUserDataDir } from '../../userDataPath';
import { hibernateManagedWorktreeWith } from '../../worktree/hibernateWorktreeCore';
import { getManagedWorktreeReadinessForSession } from '../../worktree/restore';
import type { WorktreeMeta } from '../../worktree/types';
import * as store from '../../worktree/worktreeStore';
import { createHibernateTaskWorktreeService, type HibernateSchedulerPort } from '../hibernateTaskWorktreeCore';

const OWNER_ID = 'mcp-hibernate-owner';
let root = '';
let dbPath = '';
let sqlite: Database.Database;
let client: ReturnType<typeof createDbClientForHandle>;
let scheduler: Scheduler;
let sequence = 0;

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=Cindy Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_CONFIG_GLOBAL: path.join(root, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' },
    },
  ).trim();
}

async function createRepoWorktree(sessionId: string, opts: {
  workingDir?: string;
  worktreePathInDb?: string | null;
  status?: 'active' | 'archived' | 'deleted';
  source?: string;
  orcaRole?: 'lead' | 'worker' | null;
  remoteHostId?: string | null;
} = {}) {
  const suffix = `s-${++sequence}`;
  const repoDir = path.join(root, `repo-${suffix}`);
  await fs.mkdir(repoDir, { recursive: true });
  git(repoDir, 'init', '-b', 'main');
  await fs.writeFile(path.join(repoDir, 'app.txt'), `hello-${suffix}\n`);
  git(repoDir, 'add', '.');
  git(repoDir, 'commit', '-m', 'init');

  const wtName = `wt-${suffix}`;
  const branch = `cindy/${wtName}`;
  const worktreePath = path.join(repoDir, '.cindy-worktrees', wtName);
  await fs.mkdir(path.dirname(worktreePath), { recursive: true });
  git(repoDir, 'worktree', 'add', '-b', branch, worktreePath, 'main');

  const meta: WorktreeMeta = {
    sessionId,
    name: wtName,
    path: worktreePath,
    baseRepo: repoDir,
    branch,
    sourceBranch: 'main',
    createdAt: new Date().toISOString(),
    generation: randomUUID(),
    ownerStamp: { dataOwnerId: OWNER_ID },
  };
  await store.set(sessionId, meta, undefined, { syncDb: false });

  const now = Date.now();
  await client.drizzle.insert(schema.sessions).values({
    id: sessionId,
    title: sessionId,
    agentKind: 'claude-code',
    workingDir: opts.workingDir ?? worktreePath,
    projectDir: repoDir,
    worktreePath: opts.worktreePathInDb === undefined ? worktreePath : opts.worktreePathInDb,
    status: opts.status ?? 'active',
    source: (opts.source ?? 'desktop') as 'desktop',
    orcaRole: opts.orcaRole ?? null,
    remoteHostId: opts.remoteHostId ?? null,
    createdAt: now,
    updatedAt: now,
  });

  return { repoDir, worktreePath, branch, meta };
}

async function insertSession(id: string, overrides: Partial<typeof schema.sessions.$inferInsert> = {}) {
  const now = Date.now();
  await client.drizzle.insert(schema.sessions).values({
    id,
    title: id,
    agentKind: 'claude-code',
    workingDir: root,
    status: 'active',
    source: 'desktop',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  });
}

function makeService(overrides: Partial<{
  busyIds: Set<string>;
  waitingIds: Set<string>;
  sharedActiveIds: Set<string>;
  liveRuntimeIds: Set<string>;
  quiesceFailsIds: Set<string>;
  schedulerOverride: HibernateSchedulerPort | null;
  changed: string[];
  quiesced: string[];
}> = {}) {
  const busyIds = overrides.busyIds ?? new Set<string>();
  const waitingIds = overrides.waitingIds ?? new Set<string>();
  const sharedActiveIds = overrides.sharedActiveIds ?? new Set<string>();
  const liveRuntimeIds = overrides.liveRuntimeIds ?? new Set<string>();
  const quiesceFailsIds = overrides.quiesceFailsIds ?? new Set<string>();
  const changed = overrides.changed ?? [];
  const quiesced = overrides.quiesced ?? [];

  return createHibernateTaskWorktreeService({
    fsOps: fs,
    withAccountContext: async (_callerSessionId, run) =>
      run({ client, ownerId: OWNER_ID, assertCurrent: () => {} }),
    getScheduler: () => (overrides.schedulerOverride === undefined ? scheduler : overrides.schedulerOverride),
    getWorktreeForSession: async (id) => store.get(id),
    isSessionBusy: (id) => busyIds.has(id),
    isSessionWaitingOrPending: async (id) => waitingIds.has(id),
    isSessionSharedTaskActive: (id) => sharedActiveIds.has(id),
    hasLiveRuntime: (id) => liveRuntimeIds.has(id),
    quiesceIdleRuntime: async (id) => {
      quiesced.push(id);
      if (!quiesceFailsIds.has(id)) liveRuntimeIds.delete(id);
    },
    hibernateWorktree: (meta, params) =>
      hibernateManagedWorktreeWith(
        meta,
        {
          fsOps: fs,
          ownerId: params.ownerId,
          assertAdmission: params.assertAdmission,
          withRuntimeGuard: (task) => task(() => true),
          withScheduleFence: params.withScheduleFence,
          canHibernate: params.canHibernate,
          onRemoved: params.onRemoved,
        },
        params.options,
      ),
    onWorktreeChanged: (id) => changed.push(id),
  });
}

beforeAll(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-hibernate-mcp-')));
  const userDataDir = path.join(root, 'user-data');
  const appDataDir = path.join(root, 'app-data');
  await fs.mkdir(userDataDir, { recursive: true });
  await fs.mkdir(appDataDir, { recursive: true });
  await fs.writeFile(path.join(root, 'gitconfig'), '');
  vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(root, 'gitconfig'));
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  configureUserDataDir(userDataDir);
  configureAppDataDir(appDataDir);
  commitVolatileAppSession('cloud', OWNER_ID);

  dbPath = path.join(userDataDir, 'local.db');
  const drizzleDir = path.resolve(__dirname, '../../../../drizzle');
  const vecExt = process.platform === 'darwin' ? 'dylib' : process.platform === 'win32' ? 'dll' : 'so';
  configureSqliteVecExtPath(
    path.resolve(drizzleDir, `../native/sqlite-vec/${process.platform}-${process.arch}/vec0.${vecExt}`),
  );
  configureMigrationRuntime({ drizzleDir, isPackaged: false });
  sqlite = new Database(dbPath);
  loadSqliteVec(sqlite);
  await runMigrations(sqlite, dbPath);
  const db = drizzle(sqlite, { schema });
  client = createDbClientForHandle({ db: sqlite, drizzle: db });
  setCurrentDbClient(client, OWNER_ID);

  const storage = new DrizzleScheduleStorage(() => db, () => {});
  scheduler = new Scheduler({
    storage,
    runner: { fire: async () => ({ sessionId: 'none', resultText: 'ok' }) },
  });
});

beforeEach(async () => {
  liveRefsMock.paths = new Set();
  await client.drizzle.delete(schema.scheduleRuns);
  await client.drizzle.delete(schema.schedules);
  await client.drizzle.delete(schema.orcaWorkers);
  await client.drizzle.delete(schema.orcaTeams);
  await client.drizzle.delete(schema.botSessionLinks);
  await client.drizzle.delete(schema.sessions);
});

afterAll(async () => {
  clearCurrentDbClient(client);
  sqlite.close();
  commitVolatileAppSession('signed-out');
  vi.unstubAllEnvs();
  if (root) await fs.rm(root, { recursive: true, force: true });
});

describe('createHibernateTaskWorktreeService', () => {
  it('quiesces warm idle runtime, backfills null worktreePath, hibernates, returns idempotent repeat, and auto-restores via restore.ts', async () => {
    await insertSession('caller-ok');
    const target = await createRepoWorktree('target-ok', { worktreePathInDb: null });
    await fs.writeFile(path.join(target.worktreePath, 'notes.txt'), 'unsaved-work\n');

    const liveRuntimeIds = new Set(['target-ok']);
    const quiesced: string[] = [];
    const changed: string[] = [];
    const service = makeService({ liveRuntimeIds, quiesced, changed });

    const res = await service({ callerSessionId: 'caller-ok', sessionId: 'target-ok' });
    expect(res).toMatchObject({
      ok: true,
      sessionId: 'target-ok',
      worktreePath: target.worktreePath,
      branch: target.branch,
      dirtyArchived: true,
      alreadyHibernated: false,
      restorable: true,
    });
    expect(quiesced).toEqual(['target-ok']);
    expect(changed).toEqual(['target-ok']);

    const [row] = await client.drizzle.select().from(schema.sessions).where(eq(schema.sessions.id, 'target-ok'));
    expect(row?.worktreePath).toBe(target.worktreePath);
    await expect(fs.lstat(target.worktreePath)).rejects.toMatchObject({ code: 'ENOENT' });

    const repeat = await service({ callerSessionId: 'caller-ok', sessionId: 'target-ok' });
    expect(repeat).toMatchObject({ ok: true, alreadyHibernated: true, restorable: true, branch: target.branch });

    const readiness = await getManagedWorktreeReadinessForSession('target-ok', target.worktreePath);
    expect(readiness).toBe('ready');
    expect(await fs.readFile(path.join(target.worktreePath, 'notes.txt'), 'utf8')).toBe('unsaved-work\n');
    expect(git(target.worktreePath, 'symbolic-ref', '--short', 'HEAD')).toBe(target.branch);
  }, 20_000);

  it('enforces caller and target authorization, busy/waiting/runtime guards, and missing scheduler fail-closed', async () => {
    await insertSession('caller-active');
    await insertSession('caller-archived', { status: 'archived' });
    await insertSession('caller-worker', { orcaRole: 'worker' });
    await insertSession('caller-shared', { source: 'shared' });
    await insertSession('caller-remote', { remoteHostId: 'ssh-1' });
    await createRepoWorktree('target-main');
    await createRepoWorktree('target-deleted', { status: 'deleted' });
    await createRepoWorktree('target-worker', { orcaRole: 'worker' });
    await createRepoWorktree('target-bot', { source: 'bot' });
    await createRepoWorktree('target-mismatch', { worktreePathInDb: path.join(root, 'other') });

    const service = makeService();
    expect(await service({ callerSessionId: 'target-main', sessionId: 'target-main' })).toMatchObject({ ok: false, errorCode: 'PRECONDITION_FAILED' });
    expect(await service({ callerSessionId: 'caller-archived', sessionId: 'target-main' })).toMatchObject({ ok: false, errorCode: 'PRECONDITION_FAILED' });
    expect(await service({ callerSessionId: 'caller-worker', sessionId: 'target-main' })).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(await service({ callerSessionId: 'caller-shared', sessionId: 'target-main' })).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
    expect(await service({ callerSessionId: 'caller-remote', sessionId: 'target-main' })).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
    expect(await service({ callerSessionId: 'caller-active', sessionId: 'target-deleted' })).toMatchObject({ ok: false, errorCode: 'PRECONDITION_FAILED' });
    expect(await service({ callerSessionId: 'caller-active', sessionId: 'target-worker' })).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
    expect(await service({ callerSessionId: 'caller-active', sessionId: 'target-bot' })).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
    expect(await service({ callerSessionId: 'caller-active', sessionId: 'target-mismatch' })).toMatchObject({ ok: false, errorCode: 'PRECONDITION_FAILED' });

    const busySvc = makeService({ busyIds: new Set(['target-main']) });
    expect(await busySvc({ callerSessionId: 'caller-active', sessionId: 'target-main' })).toMatchObject({ ok: false, errorCode: 'TASK_BUSY' });

    const waitingSvc = makeService({ waitingIds: new Set(['target-main']) });
    expect(await waitingSvc({ callerSessionId: 'caller-active', sessionId: 'target-main' })).toMatchObject({ ok: false, errorCode: 'TASK_BUSY' });

    const sharedActiveSvc = makeService({ sharedActiveIds: new Set(['target-main']) });
    expect(await sharedActiveSvc({ callerSessionId: 'caller-active', sessionId: 'target-main' })).toMatchObject({ ok: false, errorCode: 'PRECONDITION_FAILED' });

    const stuckRuntimeSvc = makeService({ liveRuntimeIds: new Set(['target-main']), quiesceFailsIds: new Set(['target-main']) });
    expect(await stuckRuntimeSvc({ callerSessionId: 'caller-active', sessionId: 'target-main' })).toMatchObject({ ok: false, errorCode: 'TASK_BUSY' });

    const noSchedulerSvc = makeService({ schedulerOverride: null });
    expect(await noSchedulerSvc({ callerSessionId: 'caller-active', sessionId: 'target-main' })).toMatchObject({ ok: false, errorCode: 'HOST_NOT_READY' });
  }, 20_000);

  it('allows bound schedule on hibernatable worktree but blocks expired standalone schedules, unbound workingDir schedules, running schedule_runs, and unattributed inflight runs', async () => {
    await insertSession('caller-sched');
    const tBound = await createRepoWorktree('target-bound');
    await scheduler.create({
      name: 'Bound Watcher',
      prompt: 'watch PR',
      kind: 'cron',
      cronExpr: '*/5 * * * *',
      timezone: 'UTC',
      recurring: true,
      agentKind: 'claude-code',
      useWorktree: false,
      targetSessionId: 'target-bound',
      workingDir: tBound.worktreePath,
      notify: { desktop: false, feishu: false },
    });

    const unattributedSvc = makeService({
      schedulerOverride: {
        getInflightRunAttributions: () => [
          { runId: 'r-load', scheduleId: 's-any', phase: 'loading', scheduleAttributed: false },
        ],
        withWorkingDirFence: (_f, run) => run(),
      },
    });
    expect(await unattributedSvc({ callerSessionId: 'caller-sched', sessionId: 'target-bound' })).toMatchObject({
      ok: false,
      errorCode: 'TASK_BUSY',
    });

    const service = makeService();
    const okBound = await service({ callerSessionId: 'caller-sched', sessionId: 'target-bound' });
    expect(okBound).toMatchObject({ ok: true, sessionId: 'target-bound', restorable: true });

    const tExpired = await createRepoWorktree('target-expired-sched');
    const expiredSched = await scheduler.create({
      name: 'Expired Standalone Script',
      prompt: '',
      executionMode: 'script',
      scriptConfig: { command: 'echo hi', capabilities: [] },
      kind: 'cron',
      cronExpr: '0 * * * *',
      timezone: 'UTC',
      recurring: false,
      agentKind: 'claude-code',
      useWorktree: false,
      workingDir: tExpired.worktreePath,
      notify: { desktop: false, feishu: false },
    });
    await client.drizzle.update(schema.schedules).set({ status: 'expired' }).where(eq(schema.schedules.id, expiredSched.id));
    expect(await service({ callerSessionId: 'caller-sched', sessionId: 'target-expired-sched' })).toMatchObject({
      ok: false,
      errorCode: 'WORKTREE_REFERENCED',
    });

    const tSplit = await createRepoWorktree('target-split', { workingDir: root });
    await scheduler.create({
      name: 'Split WorkingDir Schedule',
      prompt: 'check',
      kind: 'cron',
      cronExpr: '0 * * * *',
      timezone: 'UTC',
      recurring: true,
      agentKind: 'claude-code',
      useWorktree: false,
      targetSessionId: 'target-split',
      workingDir: tSplit.worktreePath,
      notify: { desktop: false, feishu: false },
    });
    expect(await service({ callerSessionId: 'caller-sched', sessionId: 'target-split' })).toMatchObject({
      ok: false,
      errorCode: 'WORKTREE_REFERENCED',
    });

    const tRunning = await createRepoWorktree('target-running-sched');
    const runningSched = await scheduler.create({
      name: 'Running Bound Schedule',
      prompt: 'check',
      kind: 'cron',
      cronExpr: '0 * * * *',
      timezone: 'UTC',
      recurring: true,
      agentKind: 'claude-code',
      useWorktree: false,
      targetSessionId: 'target-running-sched',
      workingDir: tRunning.worktreePath,
      notify: { desktop: false, feishu: false },
    });
    await client.drizzle.insert(schema.scheduleRuns).values({
      id: 'run-live-1',
      scheduleId: runningSched.id,
      sessionId: 'target-running-sched',
      firedAt: Date.now(),
      status: 'running',
    });
    expect(await service({ callerSessionId: 'caller-sched', sessionId: 'target-running-sched' })).toMatchObject({
      ok: false,
      errorCode: 'TASK_BUSY',
    });
  }, 20_000);

  it('preserves exact hibernated branch HEAD on Desktop auto-restore even when origin/main advances, and enforces per-caller auth and requireClean on concurrent calls', async () => {
    await insertSession('caller-concurrent');
    await insertSession('caller-unauth', { orcaRole: 'worker' });

    const target = await createRepoWorktree('target-preserve');
    const remoteDir = path.join(root, `remote-preserve-${++sequence}.git`);
    git(root, 'clone', '--bare', target.repoDir, remoteDir);
    git(target.repoDir, 'remote', 'add', 'origin', remoteDir);
    git(target.repoDir, 'fetch', 'origin');
    const preservedHead = git(target.worktreePath, 'rev-parse', 'HEAD');

    const service = makeService();
    const hib = await service({ callerSessionId: 'caller-concurrent', sessionId: 'target-preserve' });
    expect(hib).toMatchObject({ ok: true, snapshotHead: preservedHead, dirtyArchived: false });

    const seedDir = path.join(root, `seed-preserve-${sequence}`);
    git(root, 'clone', remoteDir, seedDir);
    await fs.writeFile(path.join(seedDir, 'upstream-new.txt'), 'newer main\n');
    git(seedDir, 'add', 'upstream-new.txt');
    git(seedDir, 'commit', '-m', 'advance origin/main');
    git(seedDir, 'push', 'origin', 'main');
    git(target.repoDir, 'fetch', 'origin');

    const readiness = await getManagedWorktreeReadinessForSession('target-preserve', target.worktreePath);
    expect(readiness).toBe('ready');
    expect(git(target.worktreePath, 'rev-parse', 'HEAD')).toBe(preservedHead);
    expect(git(target.worktreePath, 'symbolic-ref', '--short', 'HEAD')).toBe(target.branch);
    await expect(fs.lstat(path.join(target.worktreePath, 'upstream-new.txt'))).rejects.toMatchObject({ code: 'ENOENT' });

    const dirtyTarget = await createRepoWorktree('target-concurrent-dirty');
    await fs.writeFile(path.join(dirtyTarget.worktreePath, 'dirty.txt'), 'dirty\n');
    const [permissive, strict, unauth] = await Promise.all([
      service({ callerSessionId: 'caller-concurrent', sessionId: 'target-concurrent-dirty', requireClean: false }),
      service({ callerSessionId: 'caller-concurrent', sessionId: 'target-concurrent-dirty', requireClean: true }),
      service({ callerSessionId: 'caller-unauth', sessionId: 'target-concurrent-dirty', requireClean: false }),
    ]);
    expect(permissive).toMatchObject({ ok: true, dirtyArchived: true });
    expect(strict).toMatchObject({ ok: false, errorCode: 'WORKTREE_DIRTY' });
    expect(unauth).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
  }, 20_000);
});
