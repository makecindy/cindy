import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';

import type { Schedule } from '@cindy/maker-scheduler';

import {
  botSessionLinks,
  messages,
  scheduleRuns,
  scheduleSessionLatestRuns,
  schedules,
  sessions,
} from '../../../desktop/src/main/localDb/schema.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { worktreeConversationFallbackDir } from '../../../desktop/src/main/maker-ipc/workingDirectoryRecovery.ts';
import {
  externalWorktreeMarkerPath,
  readExternalWorktreeMarker,
} from '../../../desktop/src/main/maker-ipc/dialogueRecoveryWorkspace.ts';
import { ownerScopedPath } from '../../../desktop/src/main/ownerContext.ts';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { ResidentSupervisor } from '../../../desktop/src/main/scheduler-host/resident-supervisor.ts';
import { configureHostOwner } from './claude-auth.mjs';
import { createInputQueue } from './input-queue.mjs';
import { createHostScheduler } from './scheduler.ts';
import { createHostWorkingDirectory, hostSchedulerWorkingDirectoryPorts } from './working-directory.ts';

const OWNER = 'owner-host-missing-workdir';

function createTableFromSchema(sqlite: Database.Database, table: Parameters<typeof getTableName>[0]) {
  const columns = Object.values(getTableColumns(table))
    .map(column => `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}`)
    .join(', ');
  sqlite.exec(`CREATE TABLE IF NOT EXISTS "${getTableName(table)}" (${columns})`);
}

async function setupHostFixture(t: test.TestContext, options: {
  sessionId: string;
  workingDir: string;
  onEnqueue?: (req: { sessionId: string; text: string }) => Promise<void>;
  onStat?: (dir: string) => Promise<{ isDirectory(): boolean; dev?: number }>;
}) {
  const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-missing-wd-'));
  const sqlite = new Database(path.join(profileDir, 'scheduler.db'));
  for (const table of [sessions, botSessionLinks, messages, schedules, scheduleRuns, scheduleSessionLatestRuns]) {
    createTableFromSchema(sqlite, table);
  }
  const db = drizzle(sqlite);
  const now = Date.now();
  sqlite.prepare(
    `INSERT INTO sessions (id, title, agent_kind, model, working_dir, workspace_kind, status, source, permission_mode, plan_mode_enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(options.sessionId, 'PR follow', 'codex', 'gpt-6-astra', options.workingDir, 'project', 'active', 'desktop', 'ask', 0, now, now);

  configureUserDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId: OWNER });
  setCurrentDbClient({ sqlite, drizzle: db } as never, OWNER);

  let held: string | null = null;
  let holdGeneration = 0;

  const createRuntime = (statOverride = options.onStat) => {
    const workingDirectory = createHostWorkingDirectory({
      stat: statOverride,
      readBoundWorkingDir: async () => [options.workingDir],
      listActiveSessions: () => [],
      isProfileHeld: () => held !== null,
      restoreManagedWorktree: async () => assert.fail('unexpected managed worktree restoration'),
      ensureAttachedWorktreeReady: async () => ({ status: 'ready' }),
      log: { debug() {}, info() {}, warn() {} },
    });
    const createdSessions: Array<{ id: string; workingDir: string }> = [];
    const queuedPrompts: Array<{ sessionId: string; text: string }> = [];
    const hostScheduler = createHostScheduler({
      profileHold: () => held,
      profileHoldGeneration: () => holdGeneration,
      workingDirectory: hostSchedulerWorkingDirectoryPorts(() => workingDirectory),
      listProviders: async () => [],
      agents: () => ['codex'],
      bootstrapSession: async (opts) => {
        createdSessions.push({ id: opts.id ?? '', workingDir: opts.workingDir });
        return {
          id: opts.id ?? options.sessionId,
          agentKind: 'codex',
          model: 'gpt-6-astra',
          workDir: opts.workingDir,
          remoteHostId: null,
          isTurnRunning: () => false,
          onEvent: () => () => {},
          abort: async () => {},
          close: async () => {},
        } as never;
      },
      onSessionCreated: () => {},
      broadcastSessionPatched: () => {},
      publish: () => {},
      logger: {},
      quietArchive: {
        getLiveSession: () => undefined,
        lastUserActionAt: () => null,
        isBusy: () => false,
        hasPendingInput: () => false,
        publish: () => {},
      },
      schedulerQueue: () => ({
        isSessionBusy: () => false,
        hasQueuedPrompt: () => false,
        isPromptTracked: () => false,
        removeQueuedPrompt: () => {},
        enqueuePrompt: async (req) => {
          queuedPrompts.push({ sessionId: req.sessionId, text: req.text });
          await options.onEnqueue?.({ sessionId: req.sessionId, text: req.text });
          await req.onAccepted?.();
          return { clientId: 'queued-1' };
        },
      }),
      modelGroupStart: {
        prepare: async () => null,
        canRoute: async () => false,
        exists: async () => false,
      },
      resolveBoundModelGroup: async () => ({ kind: 'missing' as const }),
      commitBoundModelGroupDecision: () => {},
      applyPiModelSelectionUnderLock: async () => ({ status: 'applied' as const }),
      readAutoReviewHistory: async () => [],
      scriptBroker: { call: async () => ({}) },
      restoreArchivedSessionForSend: async () => {},
      getManagedWorktreeReadinessForSession: async () => assert.fail('unexpected managed worktree readiness check'),
      ensureAttachedWorktreeReadyForSession: async () => ({ status: 'ready' }),
      createMessage: async () => ({} as never),
      rewindPersistedUserMessageAfterClear: async () => {},
      touchUserSendInDb: async () => {},
      wireSessionToIpc: () => {},
      isSessionInTurn: () => false,
      noteSilentStopUserSend: () => {},
      onSilentStopSettled: () => () => {},
      agentHandoffPending: { peek: async () => null, consume: () => {} },
    });
    return { workingDirectory, hostScheduler, createdSessions, queuedPrompts };
  };

  t.after(async () => {
    clearCurrentDbClient();
    sqlite.close();
    await fs.rm(profileDir, { recursive: true, force: true });
  });

  return {
    profileDir,
    ownerDialoguesRoot: ownerScopedPath('dialogues'),
    db,
    createRuntime,
    setHeld: (value: string | null) => {
      if ((held === null) !== (value === null)) holdGeneration += 1;
      held = value;
    },
    bumpHoldGeneration: () => {
      holdGeneration += 1;
    },
  };
}

test('Host retains the resident supervisor when shutdown fails so owner teardown can retry', async (t) => {
  const fixture = await setupHostFixture(t, { sessionId: 'resident-stop-retry', workingDir: process.cwd() });
  const { hostScheduler } = fixture.createRuntime();
  const maker = {
    getSession: () => undefined,
    getSessionMeta: async () => null,
    isSessionAlive: () => false,
    closeSession: async () => {},
    recyclePiRuntimeIfResourcesDrifted: async () => false,
  };
  await hostScheduler.start({ maker: maker as never, getDb: () => fixture.db as never });
  const shutdown = ResidentSupervisor.prototype.shutdown;
  let firstAttempt = true;
  const attempts: ResidentSupervisor[] = [];
  t.mock.method(ResidentSupervisor.prototype, 'shutdown', function (this: ResidentSupervisor, budgetMs: number) {
    attempts.push(this);
    if (firstAttempt) {
      firstAttempt = false;
      return Promise.reject(new Error('Resident lease release failed: database busy'));
    }
    return shutdown.call(this, budgetMs);
  });
  await assert.rejects(hostScheduler.stop(), /Resident lease release failed/);
  await hostScheduler.stop();
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0], attempts[1]);
  await hostScheduler.stop();
  assert.equal(attempts.length, 2);
});

test('Host runs pre-run hook in fallback for missing non-managed directory without mkdir, and returns to original after restart once recreated', async (t) => {
  const sessionId = 'host-missing-external-1';
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-ext-dir-'));
  t.after(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true });
  });
  const missingExternalDir = path.join(tempRoot, 'cindy-src-stage4-follow-pr17037');
  const fixture = await setupHostFixture(t, { sessionId, workingDir: missingExternalDir });
  const expectedFallback = worktreeConversationFallbackDir(
    fixture.ownerDialoguesRoot,
    sessionId,
    missingExternalDir,
  );
  const { workingDirectory, hostScheduler } = fixture.createRuntime();

  const maker = {
    getSession: () => undefined,
    getSessionMeta: async () => ({ workDir: missingExternalDir, agentKind: 'codex', model: 'gpt-6-astra' }),
    isSessionAlive: () => false,
    closeSession: async () => {},
    recyclePiRuntimeIfResourcesDrifted: async () => false,
  };
  await hostScheduler.start({ maker: maker as never, getDb: () => fixture.db as never });
  t.after(async () => {
    await hostScheduler.stop();
  });

  const engine = hostScheduler.mcp.getScheduler();
  const hookCommand = 'node -e "console.log(process.cwd());process.exit(2)"';
  const created = await engine.create({
    name: 'pr-follow-host',
    prompt: 'check pr',
    kind: 'cron',
    cronExpr: '*/15 * * * *',
    timezone: 'UTC',
    agentKind: 'codex',
    workspaceKind: 'project',
    useWorktree: false,
    targetSessionId: sessionId,
    preRunHook: { command: hookCommand },
    notify: { desktop: false, feishu: false },
  } as Parameters<typeof engine.create>[0]);

  const firstFire = await engine.runNow(created.id);
  const runs = await engine.listRuns(created.id);
  const run = runs.find(entry => entry.id === firstFire.runId);
  assert.equal(run?.status, 'skipped', run?.errorMsg);
  assert.equal(
    await fs.realpath(run?.preRunHookResult?.stdout.trim() ?? ''),
    await fs.realpath(expectedFallback),
  );
  assert.equal(workingDirectory.resolveRecoveredWorkingDir(sessionId, missingExternalDir), expectedFallback);
  await assert.rejects(fs.stat(missingExternalDir), { code: 'ENOENT' });

  const afterRestartWhileMissing = fixture.createRuntime().workingDirectory;
  assert.equal(await afterRestartWhileMissing.checkWorkDirExists(sessionId, missingExternalDir, 'codex'), true);
  assert.equal(afterRestartWhileMissing.resolveRecoveredWorkingDir(sessionId, missingExternalDir), expectedFallback);
  await assert.rejects(fs.stat(missingExternalDir), { code: 'ENOENT' });

  await hostScheduler.stop();
  await fs.mkdir(missingExternalDir, { recursive: true });

  const restarted = fixture.createRuntime();
  await restarted.hostScheduler.start({ maker: maker as never, getDb: () => fixture.db as never });
  t.after(async () => {
    await restarted.hostScheduler.stop();
  });
  const restartedEngine = restarted.hostScheduler.mcp.getScheduler();
  const restartedFire = await restartedEngine.runNow(created.id);
  const restartedRun = (await restartedEngine.listRuns(created.id)).find(entry => entry.id === restartedFire.runId);
  assert.equal(restartedRun?.status, 'skipped', restartedRun?.errorMsg);
  assert.equal(
    await fs.realpath(restartedRun?.preRunHookResult?.stdout.trim() ?? ''),
    await fs.realpath(missingExternalDir),
  );
});

test('Host defers recovery without writing fallback directory when profileHold activates mid-recovery', async (t) => {
  const sessionId = 'host-missing-held-1';
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-held-dir-'));
  t.after(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true });
  });
  const missingExternalDir = path.join(tempRoot, 'removed-while-held');
  const fixture = await setupHostFixture(t, { sessionId, workingDir: missingExternalDir });
  const expectedFallback = worktreeConversationFallbackDir(
    fixture.ownerDialoguesRoot,
    sessionId,
    missingExternalDir,
  );
  let statCalls = 0;
  const { workingDirectory, hostScheduler } = fixture.createRuntime(async (dir) => {
    if (path.resolve(dir) === path.resolve(missingExternalDir)) {
      statCalls += 1;
      if (statCalls === 2) {
        fixture.setHeld('HOST_PROFILE_IN_USE_BY_DESKTOP');
      }
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    }
    return fs.stat(dir);
  });

  const maker = {
    getSession: () => undefined,
    getSessionMeta: async () => ({ workDir: missingExternalDir, agentKind: 'codex', model: 'gpt-6-astra' }),
    isSessionAlive: () => false,
    closeSession: async () => {},
    recyclePiRuntimeIfResourcesDrifted: async () => false,
  };
  await hostScheduler.start({ maker: maker as never, getDb: () => fixture.db as never });
  t.after(async () => {
    await hostScheduler.stop();
  });

  const engine = hostScheduler.mcp.getScheduler();
  const created: Schedule = await engine.create({
    name: 'pr-follow-held',
    prompt: 'check pr',
    kind: 'cron',
    cronExpr: '*/15 * * * *',
    timezone: 'UTC',
    agentKind: 'codex',
    workspaceKind: 'project',
    useWorktree: false,
    targetSessionId: sessionId,
    preRunHook: { command: 'node -e "process.exit(2)"' },
    notify: { desktop: false, feishu: false },
  } as Parameters<typeof engine.create>[0]);

  const heldFire = await engine.runNow(created.id);
  assert.equal(heldFire.deferred, true);
  await assert.rejects(fs.stat(expectedFallback), { code: 'ENOENT' });
  await assert.rejects(fs.stat(missingExternalDir), { code: 'ENOENT' });
  assert.equal(workingDirectory.isWorkingDirectoryFallback(sessionId, missingExternalDir), false);
});

test('Host wakes bound session in fallback without mkdir when pre-run hook exits 0', async (t) => {
  const sessionId = 'host-missing-wake-1';
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-wake-dir-'));
  t.after(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true });
  });
  const missingExternalDir = path.join(tempRoot, 'cindy-src-stage4-follow-pr17058');
  const fixture = await setupHostFixture(t, { sessionId, workingDir: missingExternalDir });
  const expectedFallback = worktreeConversationFallbackDir(
    fixture.ownerDialoguesRoot,
    sessionId,
    missingExternalDir,
  );
  const { workingDirectory, hostScheduler, createdSessions, queuedPrompts } = fixture.createRuntime();
  const listeners: Array<(event: { type: string; data: Record<string, unknown>; turnOrigin?: unknown }) => void> = [];
  const fakeSession = {
    id: sessionId,
    agentKind: 'codex',
    model: 'gpt-6-astra',
    workDir: expectedFallback,
    permissionMode: 'ask',
    planMode: false,
    stablePermissionModeState: { mode: 'ask' as const },
    stablePlanModeState: { enabled: false },
    remoteHostId: null,
    isTurnRunning: () => false,
    onEvent(listener: (event: { type: string; data: Record<string, unknown>; turnOrigin?: unknown }) => void) {
      listeners.push(listener);
      return () => {
        const idx = listeners.indexOf(listener);
        if (idx >= 0) listeners.splice(idx, 1);
      };
    },
    abort: async () => {},
    close: async () => {},
  };
  let liveSession: typeof fakeSession | undefined;
  const maker = {
    getSession: () => liveSession,
    getSessionMeta: async () => ({ workDir: missingExternalDir, agentKind: 'codex', model: 'gpt-6-astra' }),
    isSessionAlive: () => liveSession !== undefined,
    closeSession: async () => { liveSession = undefined; },
    recyclePiRuntimeIfResourcesDrifted: async () => false,
  };
  const runtime = createHostScheduler({
    profileHold: () => null,
    profileHoldGeneration: () => 0,
    workingDirectory: hostSchedulerWorkingDirectoryPorts(() => workingDirectory),
    listProviders: async () => [],
    agents: () => ['codex'],
    bootstrapSession: async (opts) => {
      createdSessions.push({ id: opts.id ?? '', workingDir: opts.workingDir });
      liveSession = { ...fakeSession, workDir: opts.workingDir };
      return liveSession as never;
    },
    onSessionCreated: () => {},
    broadcastSessionPatched: () => {},
    publish: () => {},
    logger: {},
    quietArchive: {
      getLiveSession: () => undefined,
      lastUserActionAt: () => null,
      isBusy: () => false,
      hasPendingInput: () => false,
      publish: () => {},
    },
    schedulerQueue: () => ({
      isSessionBusy: () => false,
      hasQueuedPrompt: () => false,
      isPromptTracked: () => false,
      removeQueuedPrompt: () => {},
      enqueuePrompt: async (req) => {
        queuedPrompts.push({ sessionId: req.sessionId, text: req.text });
        assert.equal(await workingDirectory.checkWorkDirExists(sessionId, missingExternalDir, 'codex', null, { preferFallbackOnMissing: true }), true);
        assert.equal(workingDirectory.resolveRecoveredWorkingDir(sessionId, missingExternalDir), expectedFallback);
        await req.onAccepted?.({ permissionMode: 'ask', planMode: false });
        queueMicrotask(() => {
          for (const listener of [...listeners]) listener({ type: 'done', data: {}, turnOrigin: req.origin });
        });
        return { clientId: 'queued-wake-1' };
      },
    }),
    modelGroupStart: {
      prepare: async () => null,
      canRoute: async () => false,
      exists: async () => false,
    },
    resolveBoundModelGroup: async () => ({ kind: 'missing' as const }),
    commitBoundModelGroupDecision: () => {},
    applyPiModelSelectionUnderLock: async () => ({ status: 'applied' as const }),
    readAutoReviewHistory: async () => [],
    scriptBroker: { call: async () => ({}) },
    restoreArchivedSessionForSend: async () => {},
    getManagedWorktreeReadinessForSession: async () => assert.fail('unexpected managed worktree readiness check'),
    ensureAttachedWorktreeReadyForSession: async () => ({ status: 'ready' }),
    createMessage: async () => ({} as never),
    rewindPersistedUserMessageAfterClear: async () => {},
    touchUserSendInDb: async () => {},
    wireSessionToIpc: () => {},
    isSessionInTurn: () => false,
    noteSilentStopUserSend: () => {},
    onSilentStopSettled: () => () => {},
    agentHandoffPending: { peek: async () => null, consume: () => {} },
  });
  void hostScheduler;
  await runtime.start({ maker: maker as never, getDb: () => fixture.db as never });
  t.after(async () => {
    await runtime.stop();
  });

  const engine = runtime.mcp.getScheduler();
  const created = await engine.create({
    name: 'pr-follow-wake',
    prompt: 'check pr wake',
    kind: 'cron',
    cronExpr: '*/15 * * * *',
    timezone: 'UTC',
    agentKind: 'codex',
    workspaceKind: 'project',
    useWorktree: false,
    targetSessionId: sessionId,
    preRunHook: { command: 'node -e "console.log(\'ci-red\');process.exit(0)"' },
    notify: { desktop: false, feishu: false },
  } as Parameters<typeof engine.create>[0]);

  const fire = await engine.runNow(created.id);
  const run = (await engine.listRuns(created.id)).find(entry => entry.id === fire.runId);
  assert.equal(run?.status, 'success', run?.errorMsg);
  assert.equal(createdSessions.length, 1);
  assert.equal(createdSessions[0]?.workingDir, expectedFallback);
  assert.equal(queuedPrompts.length, 1);
  assert.match(workingDirectory.peekWorkingDirectoryRecoveryNote(sessionId, expectedFallback) ?? '', /does not exist on disk/);
  await assert.rejects(fs.stat(missingExternalDir), { code: 'ENOENT' });
});

test('Host real createInputQueue assembly recovers missing non-managed dir on fresh runtime, after hold release, and rejects owner change', async (t) => {
  const sessionId = 'host-input-queue-assembly-1';
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-queue-dir-'));
  t.after(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true });
  });
  const missingExternalDir = path.join(tempRoot, 'removed-before-any-queue-op');
  const fixture = await setupHostFixture(t, { sessionId, workingDir: missingExternalDir });
  const expectedFallback = worktreeConversationFallbackDir(
    fixture.ownerDialoguesRoot,
    sessionId,
    missingExternalDir,
  );
  let activeOwner: { id: string } | null = { id: OWNER };
  const maker = {
    getSession: () => undefined,
    getSessionMeta: async () => ({ workDir: missingExternalDir, agentKind: 'codex', model: 'gpt-6-astra' }),
    isSessionAlive: () => false,
    listActiveSessions: () => [],
    closeSession: async () => {},
    recyclePiRuntimeIfResourcesDrifted: async () => false,
  };
  const inputQueue = createInputQueue({
    getMaker: () => maker,
    getOwner: () => activeOwner,
    hub: { publish() {} },
    sent() {},
    readSession: async () => ({
      id: sessionId,
      source: 'desktop',
      status: 'active',
      agentKind: 'codex',
      model: 'gpt-6-astra',
      providerId: null,
      workingDir: missingExternalDir,
      permissionMode: 'ask',
      planModeEnabled: false,
    }),
    admitLocalRoute: async () => {},
  });
  t.after(() => inputQueue.dispose());

  const hostScheduler = createHostScheduler({
    profileHold: inputQueue.profileHoldReason,
    profileHoldGeneration: inputQueue.profileHoldGeneration,
    workingDirectory: hostSchedulerWorkingDirectoryPorts(() => inputQueue.workingDirectoryRecovery()),
    listProviders: async () => [],
    agents: () => ['codex'],
    bootstrapSession: async () => { throw new Error('unexpected session bootstrap'); },
    onSessionCreated: () => {},
    broadcastSessionPatched: () => {},
    publish: () => {},
    logger: {},
    quietArchive: {
      getLiveSession: () => undefined,
      lastUserActionAt: () => null,
      isBusy: () => false,
      hasPendingInput: () => false,
      publish: () => {},
    },
    schedulerQueue: () => inputQueue.schedulerQueue() as never,
    modelGroupStart: {
      prepare: async () => null,
      canRoute: async () => false,
      exists: async () => false,
    },
    resolveBoundModelGroup: async () => ({ kind: 'missing' as const }),
    commitBoundModelGroupDecision: () => {},
    applyPiModelSelectionUnderLock: async () => ({ status: 'applied' as const }),
    readAutoReviewHistory: async () => [],
    scriptBroker: { call: async () => ({}) },
    restoreArchivedSessionForSend: async () => {},
    getManagedWorktreeReadinessForSession: async () => assert.fail('unexpected managed worktree readiness check'),
    ensureAttachedWorktreeReadyForSession: async () => ({ status: 'ready' }),
    createMessage: async () => ({} as never),
    rewindPersistedUserMessageAfterClear: async () => {},
    touchUserSendInDb: async () => {},
    wireSessionToIpc: () => {},
    isSessionInTurn: () => false,
    noteSilentStopUserSend: () => {},
    onSilentStopSettled: () => () => {},
    agentHandoffPending: { peek: async () => null, consume: () => {} },
  });
  await hostScheduler.start({ maker: maker as never, getDb: () => fixture.db as never });
  t.after(async () => {
    await hostScheduler.stop();
  });

  const engine = hostScheduler.mcp.getScheduler();
  const created = await engine.create({
    name: 'pr-follow-cold-queue',
    prompt: 'check pr',
    kind: 'cron',
    cronExpr: '*/15 * * * *',
    timezone: 'UTC',
    agentKind: 'codex',
    workspaceKind: 'project',
    useWorktree: false,
    targetSessionId: sessionId,
    preRunHook: { command: 'node -e "console.log(process.cwd());process.exit(2)"' },
    notify: { desktop: false, feishu: false },
  } as Parameters<typeof engine.create>[0]);

  const firstFire = await engine.runNow(created.id);
  const firstRun = (await engine.listRuns(created.id)).find(entry => entry.id === firstFire.runId);
  assert.equal(firstRun?.status, 'skipped', firstRun?.errorMsg);
  assert.equal(
    await fs.realpath(firstRun?.preRunHookResult?.stdout.trim() ?? ''),
    await fs.realpath(expectedFallback),
  );
  await assert.rejects(fs.stat(missingExternalDir), { code: 'ENOENT' });

  inputQueue.holdForDesktop('HOST_PROFILE_IN_USE_BY_DESKTOP');
  await assert.rejects(() => engine.runNow(created.id), /HOST_PROFILE_IN_USE_BY_DESKTOP/);
  assert.equal(await inputQueue.releaseDesktopHold(), true);

  await fs.rm(expectedFallback, { recursive: true, force: true });
  const afterReleaseFire = await engine.runNow(created.id);
  const afterReleaseRun = (await engine.listRuns(created.id)).find(entry => entry.id === afterReleaseFire.runId);
  assert.equal(afterReleaseRun?.status, 'skipped', afterReleaseRun?.errorMsg);
  assert.equal(
    await fs.realpath(afterReleaseRun?.preRunHookResult?.stdout.trim() ?? ''),
    await fs.realpath(expectedFallback),
  );
  await assert.rejects(fs.stat(missingExternalDir), { code: 'ENOENT' });

  activeOwner = { id: 'different-owner' };
  assert.throws(() => inputQueue.workingDirectoryRecovery(), /input runtime owner changed/);
});

test('Host decouples cwd-independent PR gate hooks from missing bound workdirs without allocating fallback on skip', async (t) => {
  const savedNodeOptions = process.env.NODE_OPTIONS;
  delete process.env.NODE_OPTIONS;
  t.after(() => {
    if (savedNodeOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = savedNodeOptions;
  });
  const sessionId = 'host-decoupled-pr-1';
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-decoupled-pr-'));
  t.after(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true });
  });
  const missingExternalDir = path.join(tempRoot, 'removed-pr-worktree');
  const scriptDir = path.join(tempRoot, 'pr-scripts');
  await fs.mkdir(scriptDir, { recursive: true });
  const gateScript = path.join(scriptDir, 'pr-heartbeat-gate.mjs');
  const modeFile = path.join(tempRoot, 'gate-mode.txt');
  await fs.writeFile(modeFile, 'skip');
  await fs.writeFile(
    gateScript,
    [
      "import fs from 'node:fs';",
      "const stdin = fs.readFileSync(0, 'utf8');",
      "const payload = stdin ? JSON.parse(stdin) : {};",
      `const mode = fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();`,
      "console.log(JSON.stringify({ cwd: process.cwd(), hasWorkingDir: Object.prototype.hasOwnProperty.call(payload, 'workingDir') }));",
      "process.exit(mode === 'run' ? 0 : 2);",
    ].join('\n'),
  );
  const fixture = await setupHostFixture(t, { sessionId, workingDir: missingExternalDir });
  const expectedFallback = worktreeConversationFallbackDir(
    fixture.ownerDialoguesRoot,
    sessionId,
    missingExternalDir,
  );
  const { workingDirectory, createdSessions, queuedPrompts } = fixture.createRuntime();
  const listeners: Array<(event: { type: string; data: Record<string, unknown>; turnOrigin?: unknown }) => void> = [];
  let liveSession: Record<string, unknown> | undefined;
  const maker = {
    getSession: () => liveSession,
    getSessionMeta: async () => ({ workDir: missingExternalDir, agentKind: 'codex', model: 'gpt-6-astra' }),
    isSessionAlive: () => liveSession !== undefined,
    closeSession: async () => { liveSession = undefined; },
    recyclePiRuntimeIfResourcesDrifted: async () => false,
  };
  const runtime = createHostScheduler({
    profileHold: () => null,
    profileHoldGeneration: () => 0,
    workingDirectory: hostSchedulerWorkingDirectoryPorts(() => workingDirectory),
    listProviders: async () => [],
    agents: () => ['codex'],
    bootstrapSession: async (opts) => {
      createdSessions.push({ id: opts.id ?? '', workingDir: opts.workingDir });
      liveSession = {
        id: sessionId,
        agentKind: 'codex',
        model: 'gpt-6-astra',
        workDir: opts.workingDir,
        permissionMode: 'ask',
        planMode: false,
        stablePermissionModeState: { mode: 'ask' as const },
        stablePlanModeState: { enabled: false },
        remoteHostId: null,
        isTurnRunning: () => false,
        onEvent(listener: (event: { type: string; data: Record<string, unknown>; turnOrigin?: unknown }) => void) {
          listeners.push(listener);
          return () => {
            const idx = listeners.indexOf(listener);
            if (idx >= 0) listeners.splice(idx, 1);
          };
        },
        abort: async () => {},
        close: async () => {},
      };
      return liveSession as never;
    },
    onSessionCreated: () => {},
    broadcastSessionPatched: () => {},
    publish: () => {},
    logger: {},
    quietArchive: {
      getLiveSession: () => undefined,
      lastUserActionAt: () => null,
      isBusy: () => false,
      hasPendingInput: () => false,
      publish: () => {},
    },
    schedulerQueue: () => ({
      isSessionBusy: () => false,
      hasQueuedPrompt: () => false,
      isPromptTracked: () => false,
      removeQueuedPrompt: () => {},
      enqueuePrompt: async (req) => {
        queuedPrompts.push({ sessionId: req.sessionId, text: req.text });
        await req.onAccepted?.({ permissionMode: 'ask', planMode: false });
        queueMicrotask(() => {
          for (const listener of [...listeners]) listener({ type: 'done', data: {}, turnOrigin: req.origin });
        });
        return { clientId: 'queued-decoupled-1' };
      },
    }),
    modelGroupStart: {
      prepare: async () => null,
      canRoute: async () => false,
      exists: async () => false,
    },
    resolveBoundModelGroup: async () => ({ kind: 'missing' as const }),
    commitBoundModelGroupDecision: () => {},
    applyPiModelSelectionUnderLock: async () => ({ status: 'applied' as const }),
    readAutoReviewHistory: async () => [],
    scriptBroker: { call: async () => ({}) },
    restoreArchivedSessionForSend: async () => {},
    getManagedWorktreeReadinessForSession: async () => assert.fail('unexpected managed worktree readiness check'),
    ensureAttachedWorktreeReadyForSession: async () => ({ status: 'ready' }),
    createMessage: async () => ({} as never),
    rewindPersistedUserMessageAfterClear: async () => {},
    touchUserSendInDb: async () => {},
    wireSessionToIpc: () => {},
    isSessionInTurn: () => false,
    noteSilentStopUserSend: () => {},
    onSilentStopSettled: () => () => {},
    agentHandoffPending: { peek: async () => null, consume: () => {} },
  });
  await runtime.start({ maker: maker as never, getDb: () => fixture.db as never });
  t.after(async () => {
    await runtime.stop();
  });

  const engine = runtime.mcp.getScheduler();
  const quotedScript = process.platform === 'win32' ? `"${gateScript}"` : `'${gateScript}'`;
  const created = await engine.create({
    name: 'pr-decoupled-host',
    prompt: 'follow pr',
    kind: 'cron',
    cronExpr: '*/15 * * * *',
    timezone: 'UTC',
    recurring: true,
    agentKind: 'codex',
    workspaceKind: 'project',
    useWorktree: false,
    targetSessionId: sessionId,
    preRunHook: { command: `node ${quotedScript} https://github.com/makecindy/cindy/pull/17287` },
    notify: { desktop: false, feishu: false },
  } as Parameters<typeof engine.create>[0]);

  const skipFire = await engine.runNow(created.id);
  const skipRun = (await engine.listRuns(created.id)).find(entry => entry.id === skipFire.runId);
  assert.equal(skipRun?.status, 'skipped', skipRun?.errorMsg);
  const skipParsed = JSON.parse(skipRun?.preRunHookResult?.stdout.trim() ?? '{}') as { cwd?: string; hasWorkingDir?: boolean };
  assert.equal(skipParsed.hasWorkingDir, false);
  assert.equal(await fs.realpath(skipParsed.cwd ?? ''), await fs.realpath(os.tmpdir()));
  await assert.rejects(fs.stat(missingExternalDir), { code: 'ENOENT' });
  await assert.rejects(fs.stat(expectedFallback), { code: 'ENOENT' });

  await fs.writeFile(modeFile, 'run');
  const runFire = await engine.runNow(created.id);
  const runRow = (await engine.listRuns(created.id)).find(entry => entry.id === runFire.runId);
  assert.equal(runRow?.status, 'success', runRow?.errorMsg);
  assert.equal(createdSessions.length, 1);
  assert.equal(createdSessions[0]?.workingDir, expectedFallback);
  await assert.rejects(fs.stat(missingExternalDir), { code: 'ENOENT' });
});

test('Host ordinary interactive send uses fallback without mkdir for a missing external linked git worktree', async (t) => {
  const sessionId = 'host-ordinary-ext-wt-1';
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-ord-ext-wt-'));
  t.after(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true });
  });
  const repoDir = path.join(tempRoot, 'cindy-src');
  const externalWorktree = path.join(tempRoot, 'cindy-src-stage4-pr17037');
  await fs.mkdir(path.join(repoDir, '.git', 'worktrees', 'pr17037'), { recursive: true });
  await fs.writeFile(
    path.join(repoDir, '.git', 'worktrees', 'pr17037', 'gitdir'),
    `${path.join(externalWorktree, '.git')}\n`,
  );

  const fixture = await setupHostFixture(t, { sessionId, workingDir: externalWorktree });
  const expectedFallback = worktreeConversationFallbackDir(
    fixture.ownerDialoguesRoot,
    sessionId,
    externalWorktree,
  );
  const maker = {
    getSession: () => undefined,
    getSessionMeta: async () => ({ workDir: externalWorktree, agentKind: 'codex', model: 'gpt-6-astra' }),
    isSessionAlive: () => false,
    listActiveSessions: () => [],
    closeSession: async () => {},
    recyclePiRuntimeIfResourcesDrifted: async () => false,
  };
  const owner = { id: OWNER };
  const inputQueue = createInputQueue({
    getMaker: () => maker,
    getOwner: () => owner,
    hub: { publish() {} },
    sent() {},
    readSession: async () => ({
      id: sessionId,
      source: 'desktop',
      status: 'active',
      agentKind: 'codex',
      model: 'gpt-6-astra',
      providerId: null,
      workingDir: externalWorktree,
      projectDir: repoDir,
      worktreePath: null,
      permissionMode: 'ask',
      planModeEnabled: false,
    }),
    admitLocalRoute: async () => {},
  });
  t.after(() => inputQueue.dispose());

  const wd = inputQueue.workingDirectoryRecovery();
  assert.equal(await wd.checkWorkDirExists(sessionId, externalWorktree, 'codex'), true);
  assert.equal(wd.resolveRecoveredWorkingDir(sessionId, externalWorktree), expectedFallback);
  assert.match(
    wd.peekWorkingDirectoryRecoveryNote(sessionId, expectedFallback) ?? '',
    /does not exist on disk and was not recreated at the original path/,
  );
  await assert.rejects(fs.stat(externalWorktree), { code: 'ENOENT' });
});

test('Host persists linked worktree markers across restart, retries after profileHold release, clears stale markers on main-repo replacement, and preserves ordinary project recreation', async (t) => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-marker-restart-'));
  t.after(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true });
  });
  const gitDir = path.join(tempRoot, 'separate-repo', '.git', 'worktrees', 'direct-wt');
  const directWorktree = path.join(tempRoot, 'projects', 'direct-wt');
  const heldWorktree = path.join(tempRoot, 'projects', 'held-wt');
  const replacedSlot = path.join(tempRoot, 'projects', 'replaced-slot');
  const ordinaryProject = path.join(tempRoot, 'projects', 'ordinary-dir');
  await Promise.all([
    fs.mkdir(gitDir, { recursive: true }),
    fs.mkdir(directWorktree, { recursive: true }),
    fs.mkdir(heldWorktree, { recursive: true }),
    fs.mkdir(replacedSlot, { recursive: true }),
    fs.mkdir(ordinaryProject, { recursive: true }),
  ]);
  await fs.writeFile(path.join(directWorktree, '.git'), `gitdir: ${gitDir}\n`);
  await fs.writeFile(path.join(heldWorktree, '.git'), `gitdir: ${gitDir}\n`);
  await fs.writeFile(path.join(replacedSlot, '.git'), `gitdir: ${gitDir}\n`);

  const fixture = await setupHostFixture(t, { sessionId: 'host-wt-direct', workingDir: directWorktree });
  const expectedDirectFallback = worktreeConversationFallbackDir(
    fixture.ownerDialoguesRoot,
    'host-wt-direct',
    directWorktree,
  );
  const expectedHeldFallback = worktreeConversationFallbackDir(
    fixture.ownerDialoguesRoot,
    'host-wt-held',
    heldWorktree,
  );

  const dirForSession = (sid: string): string => {
    if (sid === 'host-wt-direct') return directWorktree;
    if (sid === 'host-wt-held') return heldWorktree;
    if (sid === 'host-wt-replaced') return replacedSlot;
    return ordinaryProject;
  };
  let held = false;
  const makeHostWd = () => createHostWorkingDirectory({
    readBoundWorkingDir: async (sid) => [dirForSession(sid)],
    readSessionWorktreeMeta: async (sid) => ({
      worktreePath: null,
      projectDir: dirForSession(sid),
    }),
    listActiveSessions: () => [],
    isProfileHeld: () => held,
    restoreManagedWorktree: async () => assert.fail('unexpected managed worktree restoration'),
    ensureAttachedWorktreeReady: async () => ({ status: 'ready' }),
    log: { debug() {}, info() {}, warn() {} },
  });

  const beforeRestart = makeHostWd();
  assert.equal(await beforeRestart.checkWorkDirExists('host-wt-direct', directWorktree, 'codex'), true);
  assert.deepEqual(await readExternalWorktreeMarker('host-wt-direct'), {
    status: 'ok',
    worktreeRoot: await fs.realpath(directWorktree),
    observedWorkingDir: path.resolve(directWorktree),
    observedIsWorktreeRoot: true,
  });

  held = true;
  assert.equal(await beforeRestart.checkWorkDirExists('host-wt-held', heldWorktree, 'codex'), true);
  assert.deepEqual(await readExternalWorktreeMarker('host-wt-held'), { status: 'missing' });
  await assert.rejects(fs.stat(externalWorktreeMarkerPath('host-wt-held')), { code: 'ENOENT' });
  held = false;

  assert.equal(await beforeRestart.checkWorkDirExists('host-wt-held', heldWorktree, 'codex'), true);
  assert.deepEqual(await readExternalWorktreeMarker('host-wt-held'), {
    status: 'ok',
    worktreeRoot: await fs.realpath(heldWorktree),
    observedWorkingDir: path.resolve(heldWorktree),
    observedIsWorktreeRoot: true,
  });

  assert.equal(await beforeRestart.checkWorkDirExists('host-wt-replaced', replacedSlot, 'codex'), true);
  assert.deepEqual(await readExternalWorktreeMarker('host-wt-replaced'), {
    status: 'ok',
    worktreeRoot: await fs.realpath(replacedSlot),
    observedWorkingDir: path.resolve(replacedSlot),
    observedIsWorktreeRoot: true,
  });

  assert.equal(await beforeRestart.checkWorkDirExists('host-ordinary', ordinaryProject, 'codex'), true);
  assert.deepEqual(await readExternalWorktreeMarker('host-ordinary'), { status: 'missing' });

  await fs.rm(directWorktree, { recursive: true, force: true });
  await fs.rm(heldWorktree, { recursive: true, force: true });
  await fs.rm(ordinaryProject, { recursive: true, force: true });
  await fs.rm(replacedSlot, { recursive: true, force: true });
  await fs.mkdir(path.join(replacedSlot, '.git'), { recursive: true });

  const afterRestart = makeHostWd();
  assert.equal(await afterRestart.checkWorkDirExists('host-wt-direct', directWorktree, 'codex'), true);
  assert.equal(afterRestart.resolveRecoveredWorkingDir('host-wt-direct', directWorktree), expectedDirectFallback);
  await assert.rejects(fs.stat(directWorktree), { code: 'ENOENT' });

  assert.equal(await afterRestart.checkWorkDirExists('host-wt-held', heldWorktree, 'codex'), true);
  assert.equal(afterRestart.resolveRecoveredWorkingDir('host-wt-held', heldWorktree), expectedHeldFallback);
  await assert.rejects(fs.stat(heldWorktree), { code: 'ENOENT' });

  assert.equal(await afterRestart.checkWorkDirExists('host-wt-replaced', replacedSlot, 'codex'), true);
  assert.deepEqual(await readExternalWorktreeMarker('host-wt-replaced'), { status: 'missing' });

  await fs.rm(replacedSlot, { recursive: true, force: true });
  const afterThirdRestart = makeHostWd();
  assert.equal(await afterThirdRestart.checkWorkDirExists('host-wt-replaced', replacedSlot, 'codex'), true);
  assert.equal(afterThirdRestart.isWorkingDirectoryFallback('host-wt-replaced', replacedSlot), false);
  assert.equal((await fs.stat(replacedSlot)).isDirectory(), true);

  assert.equal(await afterRestart.checkWorkDirExists('host-ordinary', ordinaryProject, 'codex'), true);
  assert.equal(afterRestart.isWorkingDirectoryFallback('host-ordinary', ordinaryProject), false);
  assert.equal((await fs.stat(ordinaryProject)).isDirectory(), true);
});
