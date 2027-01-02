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
  maskPath: (value: string) => value,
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
  const restoreRecordedWorktreeOutcome = (sessionId: string, worktreePath: string) =>
    restoreRecordedWorktreeWith(sessionId, worktreePath, {
      extractRecoveryArchive: async () => {
        throw new Error('unexpected archive');
      },
      inventoryWorktree: async () => ({}),
      verifyRecoveryArchive: async () => {},
      withRuntimeGuard: (task) => task(() => true),
    });
  return {
    restoreRecordedWorktreeOutcome,
    restoreRecordedWorktree: async (sessionId: string, worktreePath: string) => {
      const result = await restoreRecordedWorktreeOutcome(sessionId, worktreePath);
      return typeof result === 'string' ? false : result;
    },
  };
});

import { commitVolatileAppSession } from '../../appSessionState';
import { createDbClientForHandle } from '../../localDb/client/createDbClientForHandle';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current';
import * as schema from '../../localDb/schema';
import { setSessionRouteLockImplementation } from '../../localDb/sessionRouteLock';
import { DrizzleScheduleStorage } from '../../scheduler-host/storage';
import { withSendToSessionLock } from '../../maker-ipc/sendToSessionLock';
import { createWorkingDirectoryPreflight } from '../../maker-ipc/workingDirectoryPreflight';
import { createWorkingDirectoryRecovery } from '../../maker-ipc/workingDirectoryRecovery';
import { getManagedWorktreeBasePath } from '../../../shared/managedWorktreePaths';
import { configureAppDataDir, configureUserDataDir, getUserDataDir } from '../../userDataPath';
import { hibernateManagedWorktreeWith } from '../../worktree/hibernateWorktreeCore';
import {
  ensureAttachedWorktreeReadyForSession,
  ensureImWorktreeReady,
  getManagedWorktreeReadinessForSession,
  getWorktreeRestoreStatus,
  prepareMissingWorkspaceRestore,
  restoreWorktreeForSession,
} from '../../worktree/restore';
import type { WorktreeMeta } from '../../worktree/types';
import * as store from '../../worktree/worktreeStore';
import { hibernateIdleImWorktrees, hibernateIdleProjectWorktrees } from '../idleImWorktrees';
import { registerImActivityProbe } from '../../worktree/imActivity';
import { createHibernateTaskWorktreeService, type HibernateTaskWorktreePorts, type HibernateSchedulerPort } from '../hibernateTaskWorktreeCore';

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

function makePorts(overrides: Partial<{
  busyIds: Set<string>;
  waitingIds: Set<string>;
  sharedActiveIds: Set<string>;
  liveRuntimeIds: Set<string>;
  quiesceFailsIds: Set<string>;
  schedulerOverride: HibernateSchedulerPort | null;
  changed: string[];
  quiesced: string[];
}> = {}): HibernateTaskWorktreePorts {
  const busyIds = overrides.busyIds ?? new Set<string>();
  const waitingIds = overrides.waitingIds ?? new Set<string>();
  const sharedActiveIds = overrides.sharedActiveIds ?? new Set<string>();
  const liveRuntimeIds = overrides.liveRuntimeIds ?? new Set<string>();
  const quiesceFailsIds = overrides.quiesceFailsIds ?? new Set<string>();
  const changed = overrides.changed ?? [];
  const quiesced = overrides.quiesced ?? [];

  return {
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
  };
}

function makeService(overrides?: Parameters<typeof makePorts>[0]) {
  return createHibernateTaskWorktreeService(makePorts(overrides));
}

const TEST_SCHEMA_DDL = [
  `
    CREATE TABLE im_bindings (target_session_id TEXT);
    CREATE TABLE session_goals (session_id TEXT, status TEXT);
    CREATE TABLE shared_task_events (session_id TEXT, kind TEXT, terminal INTEGER, shared_task_id TEXT, revision INTEGER);
    CREATE TABLE agent_input_queue_snapshots (session_id TEXT, payload TEXT);
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT 'New Maker',
      title_source TEXT,
      working_dir TEXT,
      project_dir TEXT,
      workspace_kind TEXT NOT NULL DEFAULT 'project',
      model TEXT NOT NULL DEFAULT 'claude-sonnet-4-6',
      scheduled_model_baseline TEXT,
      pending_model_choice TEXT,
      effort TEXT NOT NULL DEFAULT 'high',
      permission_mode TEXT NOT NULL DEFAULT 'ask',
      status TEXT NOT NULL DEFAULT 'active',
      sdk_session_id TEXT,
      total_token_usage INTEGER NOT NULL DEFAULT 0,
      total_cost_usd REAL NOT NULL DEFAULT 0,
      total_cost_usd_is_approximate INTEGER NOT NULL DEFAULT 0,
      total_cost_amount REAL NOT NULL DEFAULT 0,
      total_cost_currency TEXT,
      total_cost_is_approximate INTEGER NOT NULL DEFAULT 0,
      context_tokens INTEGER NOT NULL DEFAULT 0,
      context_window INTEGER NOT NULL DEFAULT 0,
      context_window_runtime INTEGER,
      fast_mode INTEGER NOT NULL DEFAULT 0,
      plan_mode_enabled INTEGER NOT NULL DEFAULT 0,
      cleared_at INTEGER,
      pinned_at INTEGER,
      snoozed_until INTEGER,
      snoozed_at INTEGER,
      archived_at INTEGER,
      inbox_handled_at INTEGER,
      hidden_at INTEGER,
      notifications_muted INTEGER NOT NULL DEFAULT 0,
      summary TEXT,
      provider_id TEXT,
      user_send_at INTEGER,
      last_activity_at INTEGER,
      agent_kind TEXT NOT NULL DEFAULT 'cc',
      orca_role TEXT,
      parent_session_id TEXT,
      forked_at_message_id TEXT,
      worktree_path TEXT,
      source TEXT NOT NULL DEFAULT 'desktop',
      im_channel TEXT,
      side_chat_promoted INTEGER NOT NULL DEFAULT 0,
      side_chat_close_pending INTEGER NOT NULL DEFAULT 0,
      feishu_open_id TEXT,
      feishu_bot_app_id TEXT,
      im_bot_context_id TEXT,
      im_user_id TEXT,
      im_default_route TEXT,
      used_project_context INTEGER NOT NULL DEFAULT 0,
      codex_history_has_product_prompt INTEGER,
      codex_plan_json TEXT,
      extra_dirs TEXT NOT NULL DEFAULT '[]',
      writable_dirs TEXT NOT NULL DEFAULT '[]',
      remote_host_id TEXT,
      agent_device_id TEXT,
      orca_remote_lead TEXT,
      created_by_session TEXT,
      active_turn_started_at INTEGER,
      active_turn_pid INTEGER,
      last_turn_ended_at INTEGER,
      last_turn_inbox_policy TEXT,
      list_preview TEXT,
      list_preview_role TEXT,
      list_message_count INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `,
  `
    CREATE TABLE bot_session_links (
      id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      profile_version INTEGER NOT NULL DEFAULT 1,
      role TEXT NOT NULL,
      route_key TEXT,
      created_at INTEGER NOT NULL,
      archived_at INTEGER
    )
  `,
  `
    CREATE TABLE orca_teams (
      id TEXT PRIMARY KEY,
      lead_session_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      worker_permission_mode TEXT,
      completed_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `,
  `
    CREATE TABLE orca_workers (
      id TEXT PRIMARY KEY,
      team_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'idle',
      label TEXT,
      worktree_branch TEXT,
      role TEXT NOT NULL DEFAULT 'developer',
      focused INTEGER NOT NULL DEFAULT 0,
      idle_since INTEGER,
      execution_device_id TEXT,
      remote_session_id TEXT,
      last_bridged_message_id TEXT,
      remote_released_at INTEGER,
      pending_remote_report TEXT,
      remote_stop_confirmed_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `,
  `
    CREATE TABLE schedules (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      prompt TEXT NOT NULL,
      job_type TEXT NOT NULL DEFAULT 'prompt',
      job_config TEXT,
      execution_mode TEXT NOT NULL DEFAULT 'agent',
      script_config TEXT,
      lifecycle TEXT NOT NULL DEFAULT 'oneshot',
      resident_config TEXT,
      resident_lease TEXT,
      webhook_trigger TEXT,
      pr_trigger TEXT,
      source TEXT DEFAULT 'user',
      project_config_id TEXT,
      legacy_session_fallback INTEGER NOT NULL DEFAULT 0,
      kind TEXT NOT NULL DEFAULT 'cron',
      cron_expr TEXT NOT NULL,
      timezone TEXT NOT NULL,
      recurring INTEGER NOT NULL DEFAULT 1,
      manual INTEGER NOT NULL DEFAULT 0,
      interval_ms INTEGER,
      agent_kind TEXT NOT NULL,
      model_agent_kind TEXT,
      model_agent_device_id TEXT,
      inherited_project_dir TEXT,
      model TEXT,
      provider_id TEXT,
      agent_device_id TEXT,
      effort TEXT,
      model_group TEXT,
      fast_mode INTEGER NOT NULL DEFAULT 0,
      working_dir TEXT,
      workspace_kind TEXT NOT NULL DEFAULT 'project',
      use_worktree INTEGER NOT NULL DEFAULT 0,
      target_session_id TEXT,
      persistent_session INTEGER NOT NULL DEFAULT 0,
      silent_when_idle INTEGER NOT NULL DEFAULT 0,
      pre_run_hook_command TEXT,
      pre_run_hook_timeout_ms INTEGER,
      pre_run_plugin_id TEXT,
      primary_host_key TEXT,
      pre_run_plugin_on_failure TEXT,
      skip_log_session_id TEXT,
      notify_desktop INTEGER NOT NULL DEFAULT 1,
      notify_feishu INTEGER NOT NULL DEFAULT 0,
      notify_wecom_group INTEGER NOT NULL DEFAULT 0,
      group_delivery TEXT,
      status TEXT NOT NULL DEFAULT 'active',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      schedule_revision INTEGER NOT NULL DEFAULT 0,
      last_fired_at INTEGER,
      last_finished_at INTEGER,
      next_fire_at INTEGER,
      expire_at INTEGER
    )
  `,
  `
    CREATE TABLE schedule_runs (
      id TEXT PRIMARY KEY,
      schedule_id TEXT NOT NULL,
      session_id TEXT,
      fired_at INTEGER NOT NULL,
      finished_at INTEGER,
      status TEXT NOT NULL,
      error_msg TEXT,
      cost_usd REAL NOT NULL DEFAULT 0,
      estimated_value_usd REAL NOT NULL DEFAULT 0,
      cost_amount REAL NOT NULL DEFAULT 0,
      estimated_value_amount REAL NOT NULL DEFAULT 0,
      other_estimated_value_amount REAL NOT NULL DEFAULT 0,
      cost_currency TEXT,
      cost_is_approximate INTEGER NOT NULL DEFAULT 0,
      cost_attribution TEXT NOT NULL DEFAULT 'legacy',
      result_text TEXT,
      pre_run_hook_result TEXT,
      trigger_source TEXT,
      mr_observation TEXT,
      read_at INTEGER,
      heartbeat_at INTEGER
    )
  `,
];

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
  sqlite = new Database(dbPath);
  for (const ddl of TEST_SCHEMA_DDL) sqlite.exec(ddl);
  const db = drizzle(sqlite, { schema });
  client = createDbClientForHandle({ db: sqlite, drizzle: db });
  setCurrentDbClient(client, OWNER_ID);
  setSessionRouteLockImplementation(withSendToSessionLock);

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
  setSessionRouteLockImplementation(null);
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

  it('auto-restores a hibernated attached worktree on normal send without changing workingDir, and exposes retry banner state on restore failure', async () => {
    await insertSession('caller-attached');
    const target = await createRepoWorktree('target-attached');
    await client.drizzle
      .update(schema.sessions)
      .set({ workingDir: target.repoDir })
      .where(eq(schema.sessions.id, 'target-attached'));

    await fs.writeFile(path.join(target.worktreePath, 'attached-wip.txt'), 'attached-wip\n');
    const preservedHead = git(target.worktreePath, 'rev-parse', 'HEAD');
    const service = makeService();
    const hib = await service({ callerSessionId: 'caller-attached', sessionId: 'target-attached' });
    expect(hib).toMatchObject({
      ok: true,
      worktreePath: target.worktreePath,
      branch: target.branch,
      snapshotHead: preservedHead,
      dirtyArchived: true,
      restorable: true,
    });
    await expect(fs.lstat(target.worktreePath)).rejects.toMatchObject({ code: 'ENOENT' });

    const recovery = createWorkingDirectoryRecovery({
      stat: (dir) => fs.stat(dir),
      mkdir: (dir, options) => fs.mkdir(dir, options),
    });
    const emitMissing = vi.fn();
    const checkWorkDirExists = createWorkingDirectoryPreflight({
      workingDirectoryRecovery: recovery,
      statWorkingDirectory: (dir) => fs.stat(dir),
      readBoundWorkingDir: async () => target.repoDir,
      getUserDataPath: getUserDataDir,
      isCindyMakeWorktreePath: () => false,
      assertCindyMakeWorkspace: async () => {},
      getManagedWorktreeBasePath,
      getManagedWorktreeReadinessForSession,
      ensureAttachedWorktreeReadyForSession,
      findSimilarDirOnDisk: async () => null,
      listActiveSessions: () => [],
      emitWorkDirMissingError: emitMissing,
      workdirLog: { debug: vi.fn(), warn: vi.fn() },
      log: { debug: vi.fn(), warn: vi.fn() },
    });

    await expect(checkWorkDirExists('target-attached', target.repoDir, 'claude-code')).resolves.toBe(true);
    expect(emitMissing).not.toHaveBeenCalled();
    expect(recovery.resolve('target-attached', target.repoDir)).toBe(target.repoDir);
    const [rowAfterRestore] = await client.drizzle
      .select({ workingDir: schema.sessions.workingDir, worktreePath: schema.sessions.worktreePath })
      .from(schema.sessions)
      .where(eq(schema.sessions.id, 'target-attached'));
    expect(rowAfterRestore).toEqual({ workingDir: target.repoDir, worktreePath: target.worktreePath });
    expect(git(target.worktreePath, 'rev-parse', 'HEAD')).toBe(preservedHead);
    expect(git(target.worktreePath, 'symbolic-ref', '--short', 'HEAD')).toBe(target.branch);
    expect(git(target.repoDir, 'worktree', 'list', '--porcelain')).toContain(`branch refs/heads/${target.branch}`);
    expect(await fs.readFile(path.join(target.worktreePath, 'attached-wip.txt'), 'utf8')).toBe('attached-wip\n');
    await expect(getWorktreeRestoreStatus('target-attached')).resolves.toMatchObject({
      state: 'present',
      worktreePath: target.worktreePath,
      hasSnapshot: false,
    });

    const hib2 = await service({ callerSessionId: 'caller-attached', sessionId: 'target-attached' });
    expect(hib2).toMatchObject({ ok: true, restorable: true });
    await fs.writeFile(target.worktreePath, 'blocking-file');
    await expect(checkWorkDirExists('target-attached', target.repoDir, 'claude-code')).resolves.toBe(false);
    expect(emitMissing).toHaveBeenCalledWith('target-attached', target.worktreePath, 'claude-code', 'not-exist');
    expect(recovery.resolve('target-attached', target.repoDir)).toBe(target.repoDir);
    await expect(getWorktreeRestoreStatus('target-attached')).resolves.toMatchObject({
      state: 'restorable',
      worktreePath: target.worktreePath,
      hasSnapshot: true,
      autoRestoreFailed: true,
      autoRestoreFailureReason: 'state-changed',
    });

    await fs.rm(target.worktreePath, { force: true });
    await expect(restoreWorktreeForSession('target-attached')).resolves.toMatchObject({
      ok: true,
      snapshotApplied: true,
    });
    expect(await fs.readFile(path.join(target.worktreePath, 'attached-wip.txt'), 'utf8')).toBe('attached-wip\n');
    await expect(getWorktreeRestoreStatus('target-attached')).resolves.toMatchObject({
      state: 'present',
      worktreePath: target.worktreePath,
      hasSnapshot: false,
    });
  }, 20_000);
});

describe('restoring a workspace from a card button', () => {
  it('brings back the same branch, commits and unsaved files, and only when the workspace is missing', async () => {
    const { worktreePath, branch } = await createRepoWorktree('card-play');
    await insertSession('caller-card-play');
    expect(await prepareMissingWorkspaceRestore('card-play')).toBeNull();
    await fs.writeFile(path.join(worktreePath, 'game.json'), 'unsaved game');
    const service = createHibernateTaskWorktreeService(makePorts());
    expect(await service({ callerSessionId: 'caller-card-play', sessionId: 'card-play' })).toMatchObject({ ok: true, restorable: true });
    await expect(fs.lstat(worktreePath)).rejects.toMatchObject({ code: 'ENOENT' });

    const restore = await prepareMissingWorkspaceRestore('card-play');
    expect(restore).toBeTypeOf('function');
    await expect(fs.lstat(worktreePath)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await Promise.all([restore!(), restore!()])).toEqual([true, true]);
    expect(await fs.readFile(path.join(worktreePath, 'game.json'), 'utf8')).toBe('unsaved game');
    expect(git(worktreePath, 'branch', '--show-current')).toBe(branch);
    expect(await prepareMissingWorkspaceRestore('card-play')).toBeNull();
  }, 20_000);

  it('leaves archived, remote and ordinary folders alone', async () => {
    for (const [id, options] of [['card-archived', { status: 'archived' }], ['card-remote', { remoteHostId: 'ssh-host' }]] as const) {
      const { repoDir, worktreePath } = await createRepoWorktree(id, options);
      git(repoDir, 'worktree', 'remove', '--force', worktreePath);
      expect(await prepareMissingWorkspaceRestore(id)).toBeNull();
    }
    await insertSession('card-plain', { workingDir: path.join(root, 'folder-the-user-moved') });
    expect(await prepareMissingWorkspaceRestore('card-plain')).toBeNull();
    expect(await prepareMissingWorkspaceRestore('unknown-task')).toBeNull();
  }, 20_000);
});

describe('idle IM worktrees', () => {
  const old = Date.now() - 15 * 86_400_000;
  it('retains the active task and restores the same branch and contents before concurrent IM sends', async () => {
    const id = 'auto-im-idle';
    const { worktreePath, branch } = await createRepoWorktree(id, { source: 'feishu' });
    const head = git(worktreePath, 'rev-parse', 'HEAD');
    const file = path.join(worktreePath, 'app.txt');
    const content = await fs.readFile(file);
    await client.drizzle.update(schema.sessions).set({
      inboxHandledAt: old, lastActivityAt: old, userSendAt: old, sdkSessionId: 'prior-history',
      snoozedAt: old - 1, snoozedUntil: Date.now() + 86_400_000,
    }).where(eq(schema.sessions.id, id));
    const release = registerImActivityProbe(() => false);
    try {
      const options = {
        client, hibernation: makePorts(), assertCurrent() {}, policy: () => ({ enabled: true, idleDays: 14 }),
        hasBinding: (sessionId: string) => sessionId === id,
      };
      expect(await hibernateIdleImWorktrees(options)).toBe(1);
      await expect(fs.lstat(worktreePath)).rejects.toMatchObject({ code: 'ENOENT' });
      const [row] = await client.drizzle.select().from(schema.sessions).where(eq(schema.sessions.id, id));
      expect(row).toMatchObject({ status: 'active', sdkSessionId: 'prior-history', worktreePath, workingDir: worktreePath });
      expect(await hibernateIdleImWorktrees(options)).toBe(0);
      expect(await Promise.all([ensureImWorktreeReady(id, worktreePath), ensureImWorktreeReady(id, worktreePath)])).toEqual([true, true]);
      expect(git(worktreePath, 'rev-parse', 'HEAD')).toBe(head);
      expect(git(worktreePath, 'branch', '--show-current')).toBe(branch);
      expect(await fs.readFile(file)).toEqual(content);
    } finally { release(); }
  }, 20_000);

  it('requires opt-in, continuous idleness, a binding, and an exclusive clean checkout', async () => {
    const id = 'auto-im-protected';
    const { worktreePath } = await createRepoWorktree(id, { source: 'feishu' });
    const mark = (handled: number, activity: number) => client.drizzle.update(schema.sessions)
      .set({ inboxHandledAt: handled, lastActivityAt: activity }).where(eq(schema.sessions.id, id));
    let queued = false;
    const release = registerImActivityProbe(() => queued);
    const waitingIds = new Set<string>();
    const hibernation = makePorts({ waitingIds });
    const eligible = { client, hibernation, assertCurrent() {}, policy: () => ({ enabled: true, idleDays: 14 }), hasBinding: () => true };
    try {
      await mark(old, old);
      expect(await hibernateIdleImWorktrees({ ...eligible, policy: () => ({ enabled: false, idleDays: 14 }) })).toBe(0);
      expect(await hibernateIdleImWorktrees({ ...eligible, policy: () => ({ enabled: true, idleDays: 30 }) })).toBe(0);
      expect(await hibernateIdleImWorktrees({ ...eligible, hasBinding: () => false })).toBe(0);
      await mark(old, old + 1);
      expect(await hibernateIdleImWorktrees(eligible)).toBe(0);
      await mark(old, old);
      waitingIds.add(id);
      expect(await hibernateIdleImWorktrees(eligible)).toBe(0);
      waitingIds.clear();
      liveRefsMock.paths = new Set([worktreePath]);
      expect(await hibernateIdleImWorktrees(eligible)).toBe(0);
      liveRefsMock.paths = new Set();
      const original = hibernation.hibernateWorktree;
      hibernation.hibernateWorktree = async (meta, params) => {
        queued = true;
        return original(meta, params);
      };
      expect(await hibernateIdleImWorktrees(eligible)).toBe(0);
      expect(queued).toBe(true);
      queued = false;
      hibernation.hibernateWorktree = original;
      const note = path.join(worktreePath, 'unsaved.txt');
      await fs.writeFile(note, 'pending');
      expect(await hibernateIdleImWorktrees(eligible)).toBe(0);
      expect(await fs.readFile(note, 'utf8')).toBe('pending');
    } finally { release(); }
  }, 20_000);
});

it('suspends an old exclusive ordinary project and restores before direct input, protecting activity and pending work', async () => {
  const id = 'ordinary-project';
  const { worktreePath, branch } = await createRepoWorktree(id);
  const head = git(worktreePath, 'rev-parse', 'HEAD');
  const content = await fs.readFile(path.join(worktreePath, 'app.txt'));
  const ports = {
    client, hibernation: makePorts(), assertCurrent() {}, policy: () => ({ enabled: true, idleDays: 14 }),
    hasBinding: () => false, projectProtected: () => false, hasDraft: async () => false,
  };
  expect(await hibernateIdleProjectWorktrees(ports)).toBe(0);
  const later = Date.now() + 16 * 86_400_000;
  const scan = () => hibernateIdleProjectWorktrees(ports, later);
  expect(await hibernateIdleProjectWorktrees({ ...ports, hasBinding: () => true }, later)).toBe(0);
  const mockHibernation = {
    ...ports.hibernation,
    getWorktreeForSession: async () => ({ ...store.get(id)!, pendingCommit: head }),
  };
  expect(await hibernateIdleProjectWorktrees({ ...ports, hibernation: mockHibernation }, later)).toBe(0);
  expect(await hibernateIdleProjectWorktrees({ ...ports, projectProtected: () => true }, later)).toBe(0);
  expect(await hibernateIdleProjectWorktrees({ ...ports, hasDraft: async () => true }, later)).toBe(0);
  expect(await hibernateIdleProjectWorktrees({ ...ports, hibernation: makePorts({ liveRuntimeIds: new Set([id]) }) }, later)).toBe(0);
  sqlite.prepare("UPDATE sessions SET pinned_at=1 WHERE id=?").run(id);
  expect(await scan()).toBe(0);
  sqlite.prepare("UPDATE sessions SET pinned_at=NULL WHERE id=?").run(id);
  sqlite.prepare("INSERT INTO agent_input_queue_snapshots VALUES (?, 'pending')").run(id);
  expect(await scan()).toBe(0);
  sqlite.prepare('DELETE FROM agent_input_queue_snapshots WHERE session_id=?').run(id);
  sqlite.prepare("INSERT INTO session_goals VALUES (?, 'running')").run(id);
  expect(await scan()).toBe(0);
  sqlite.prepare('DELETE FROM session_goals WHERE session_id=?').run(id);
  expect(await scan()).toBe(1);
  await expect(fs.stat(worktreePath)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(sqlite.prepare('SELECT status FROM sessions WHERE id=?').get(id)).toEqual({ status: 'active' });
  expect(await getManagedWorktreeReadinessForSession(id, worktreePath)).toBe('ready');
  expect(git(worktreePath, 'rev-parse', 'HEAD')).toBe(head);
  expect(git(worktreePath, 'branch', '--show-current')).toBe(branch);
  expect(await fs.readFile(path.join(worktreePath, 'app.txt'))).toEqual(content);
}, 30_000);
