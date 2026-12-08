import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentEvent, Maker, Session, SessionSendResult } from '@cindy/maker-core';
import type { FireContext, Logger, Notifier, Schedule } from '@cindy/maker-scheduler';

import { configureAppDataDir, configureUserDataDir, getAppDataDir, getUserDataDir } from '../../userDataPath';
import { hasLiveSessionReference, loadLiveSessionPathKeys } from '../../worktree/liveSessionRefs';
import { writeRecycleRecord } from '../../worktree/recycleJournal';
import { physicalWorktreeKey, worktreeResourceId } from '../../worktree/resourceLock';
import { readWorktreeRuntimePaths } from '../../worktree/runtimeLeases';
import type { WorktreeMeta } from '../../worktree/types';

const state = vi.hoisted(() => ({
  targetStatus: 'archived' as 'active' | 'archived' | 'deleted',
  worktreePath: '',
  events: [] as string[],
}));

const mocks = vi.hoisted(() => ({
  getSessionRowSnapshot: vi.fn(),
  restoreArchivedSessionForSend: vi.fn(),
  getManagedWorktreeReadinessForSession: vi.fn(),
  createMessage: vi.fn(),
  wireSessionToIpc: vi.fn(),
  resolveWorkingDir: vi.fn(),
  backfillSessionMeta: vi.fn(),
}));

vi.mock('../../localDb/ipc/messages.js', () => ({
  createMessage: mocks.createMessage,
}));
vi.mock('../../localDb/ipc/sessions.js', () => ({
  getSessionRowSnapshot: mocks.getSessionRowSnapshot,
  getSessionRowSnapshotStrict: mocks.getSessionRowSnapshot,
  restoreArchivedSessionForSend: mocks.restoreArchivedSessionForSend,
  touchUserSendInDb: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../worktree/restore', () => ({
  getManagedWorktreeReadinessForSession: mocks.getManagedWorktreeReadinessForSession,
}));
vi.mock('../../maker-ipc/register.js', () => ({
  wireSessionToIpc: mocks.wireSessionToIpc,
  isSessionInTurn: () => false,
  noteSilentStopUserSend: vi.fn(),
  onSilentStopSettled: vi.fn(() => () => {}),
}));
vi.mock('../workdir-resolver', () => ({
  resolveWorkingDir: mocks.resolveWorkingDir,
}));
vi.mock('../runners/_shared', () => ({
  backfillSessionMeta: mocks.backfillSessionMeta,
}));

import { executePreRunHook } from '../pre-run-hook';
import {
  acquireLeasedWorktreeAfterRestore,
  releaseScheduledWorktreeLease,
} from '../preRunHookWorktreeLease';
import { MakerScheduleRunner } from '../runner.desktop';
import { ScriptScheduleRunner } from '../script-runner.desktop';

async function waitForFile(filePath: string, timeoutMs = 10_000): Promise<void> {
  await vi.waitFor(async () => {
    await fs.access(filePath);
  }, { timeout: timeoutMs });
}

function makeGateCommand(startedFile: string, releaseFile: string, exitCode: number): string {
  const script = [
    `const fs=require('node:fs');`,
    `fs.writeFileSync(${JSON.stringify(startedFile)},String(process.pid));`,
    `const t=setInterval(()=>{if(fs.existsSync(${JSON.stringify(releaseFile)})||!fs.existsSync(${JSON.stringify(startedFile)})){clearInterval(t);process.exit(${exitCode});}},20);`,
  ].join('');
  return `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`;
}

function makeScriptGateCommand(startedFile: string, releaseFile: string): string {
  const script = [
    `const fs=require('node:fs');`,
    `fs.writeFileSync(${JSON.stringify(startedFile)},String(process.pid));`,
    `const t=setInterval(()=>{if(fs.existsSync(${JSON.stringify(releaseFile)})||!fs.existsSync(${JSON.stringify(startedFile)})){clearInterval(t);process.stdout.write(JSON.stringify({protocol:'cindy-script/1',type:'complete',resultText:'done'})+'\\n');process.exit(0);}},20);`,
  ].join('');
  return `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`;
}

function makeSchedule(overrides: Partial<Schedule> = {}): Schedule {
  return {
    id: 'sched-lease-1',
    name: 'Lease Guard Task',
    prompt: 'check state',
    jobType: 'prompt',
    source: 'user',
    kind: 'cron',
    cronExpr: '*/10 * * * *',
    timezone: 'UTC',
    recurring: true,
    manual: false,
    agentKind: 'codex',
    workspaceKind: 'project',
    useWorktree: false,
    notify: { desktop: true, feishu: false },
    status: 'active',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makeContext(): FireContext {
  return {
    runId: 'run-lease-1',
    firedAt: 1_700_000_000_100,
    signal: new AbortController().signal,
  };
}

describe('pre-run hook and script managed worktree runtime leases', () => {
  let tempRoot: string;
  let userDataDir: string;
  let appDataDir: string;
  let baseRepo: string;
  let worktreePath: string;
  let priorUserDataDir: string | null = null;
  let priorAppDataDir: string | null = null;

  beforeEach(async () => {
    vi.clearAllMocks();
    state.events = [];
    state.targetStatus = 'archived';
    try {
      priorUserDataDir = getUserDataDir();
    } catch {
      priorUserDataDir = null;
    }
    try {
      priorAppDataDir = getAppDataDir();
    } catch {
      priorAppDataDir = null;
    }
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-hook-lease-'));
    userDataDir = path.join(tempRoot, 'user-data');
    appDataDir = path.join(tempRoot, 'app-data');
    baseRepo = path.join(tempRoot, 'repo');
    worktreePath = path.join(baseRepo, '.cindy-worktrees', 'task-1');
    await fs.mkdir(path.join(userDataDir, '.dev-instances'), { recursive: true });
    await fs.mkdir(appDataDir, { recursive: true });
    await fs.mkdir(worktreePath, { recursive: true });
    configureUserDataDir(userDataDir);
    configureAppDataDir(appDataDir);
    state.worktreePath = worktreePath;

    mocks.getSessionRowSnapshot.mockImplementation(async () => ({
      status: state.targetStatus,
      workingDir: state.worktreePath,
      agentKind: 'codex',
    }));
    mocks.restoreArchivedSessionForSend.mockImplementation(async () => {
      const runtimePaths = await readWorktreeRuntimePaths();
      const physical = await physicalWorktreeKey(state.worktreePath);
      state.events.push(`unarchive:leased=${runtimePaths?.has(physical) === true}`);
      state.targetStatus = 'active';
    });
    mocks.getManagedWorktreeReadinessForSession.mockResolvedValue('ready');
  });

  afterEach(async () => {
    if (priorUserDataDir) configureUserDataDir(priorUserDataDir);
    if (priorAppDataDir) configureAppDataDir(priorAppDataDir);
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  async function isWorktreeProtectedAgainstRecycle(): Promise<boolean> {
    const physical = await physicalWorktreeKey(worktreePath);
    const meta: WorktreeMeta = {
      sessionId: 'owner',
      generation: 'gen-1',
      name: 'task-1',
      path: worktreePath,
      baseRepo,
      branch: 'cindy/task-1',
      sourceBranch: 'main',
      createdAt: '2026-12-08T00:00:00Z',
    };
    const refs = await loadLiveSessionPathKeys({
      contextPath: worktreePath,
      excludeSessionId: 'owner',
      preloadedReferences: [
        {
          id: 'owner',
          status: state.targetStatus,
          source: 'desktop',
          workingDir: worktreePath,
          worktreePath,
          hasActiveAutomation: false,
          currentDatabase: true,
        },
      ],
    });
    return hasLiveSessionReference({ ...meta, path: physical }, refs);
  }

  async function readRecordedChildPids(): Promise<number[]> {
    const dir = path.join(userDataDir, 'worktree-runtime-leases');
    let names: string[];
    try {
      names = await fs.readdir(dir);
    } catch {
      return [];
    }
    const pids: number[] = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const parsed = JSON.parse(await fs.readFile(path.join(dir, name), 'utf8')) as {
        childPids?: unknown;
      };
      if (Array.isArray(parsed.childPids)) {
        for (const pid of parsed.childPids) {
          if (typeof pid === 'number') pids.push(pid);
        }
      }
    }
    return pids;
  }

  it('executePreRunHook reports the spawned child pid via onSpawn', async () => {
    const spawned: number[] = [];
    const result = await executePreRunHook({
      command: `${JSON.stringify(process.execPath)} -e "process.exit(0)"`,
      cwd: worktreePath,
      onSpawn: (pid) => spawned.push(pid),
      stdinPayload: {
        event: 'schedule-pre-run',
        scheduleId: 'sched-1',
        scheduleName: 'Spawn Hook',
        runId: 'run-1',
        firedAt: 1_700_000_000_000,
        workingDir: worktreePath,
      },
    });
    expect(result.decision).toBe('run');
    expect(spawned).toHaveLength(1);
    expect(Number.isInteger(spawned[0]) && spawned[0] > 0).toBe(true);
  });

  it('holds a worktree runtime lease with child pid during MakerScheduleRunner preRunHook and releases after skip', async () => {
    const startedFile = path.join(tempRoot, 'maker-hook.started');
    const releaseFile = path.join(tempRoot, 'maker-hook.release');
    const notifier: Notifier = { notify: vi.fn(async () => undefined) };
    const logger: Logger = { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() };
    const maker = {
      createSession: vi.fn(),
      getSession: vi.fn(() => undefined),
      getSessionMeta: vi.fn(async () => ({ workDir: worktreePath })),
      isSessionAlive: vi.fn(() => false),
      closeSession: vi.fn(async () => undefined),
      recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
    } as unknown as Maker;
    const runner = new MakerScheduleRunner({ maker, getDb: () => ({}) as never, notifier, logger });

    const firePromise = runner.fire(
      makeSchedule({
        targetSessionId: 'owner',
        workingDir: worktreePath,
        preRunHook: { command: makeGateCommand(startedFile, releaseFile, 2) },
      }),
      makeContext(),
    );

    await waitForFile(startedFile);
    const physical = await physicalWorktreeKey(worktreePath);
    const pathsDuringHook = await readWorktreeRuntimePaths();
    expect(pathsDuringHook?.has(physical)).toBe(true);
    expect(await isWorktreeProtectedAgainstRecycle()).toBe(true);
    expect((await readRecordedChildPids()).length).toBeGreaterThan(0);

    await fs.writeFile(releaseFile, 'go');
    const result = await firePromise;
    expect(result.skipped).toBe(true);
    expect(state.targetStatus).toBe('archived');
    expect((await readWorktreeRuntimePaths())?.has(physical)).toBe(false);
    expect(await isWorktreeProtectedAgainstRecycle()).toBe(false);
  });

  it('keeps the lease held across deferred unarchive on exit 0 and releases once unarchived', async () => {
    const startedFile = path.join(tempRoot, 'maker-pass.started');
    const releaseFile = path.join(tempRoot, 'maker-pass.release');
    const listeners: Array<(event: AgentEvent) => void> = [];
    const session = {
      id: 'owner',
      agentKind: 'codex',
      model: 'gpt-6-astra',
      workDir: worktreePath,
      send: vi.fn(async (_message, opts?: { onAccepted?: () => Promise<void> | void }): Promise<SessionSendResult> => {
        const physical = await physicalWorktreeKey(worktreePath);
        const leased = (await readWorktreeRuntimePaths())?.has(physical) === true;
        state.events.push(`send:status=${state.targetStatus}:leased=${leased}`);
        await opts?.onAccepted?.();
        queueMicrotask(() => {
          for (const listener of [...listeners]) listener({ type: 'done', data: {} });
        });
        return { accepted: true };
      }),
      onEvent(listener: (event: AgentEvent) => void) {
        listeners.push(listener);
        return () => { listeners.splice(0, listeners.length); };
      },
      abort: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    } as unknown as Session;
    const notifier: Notifier = { notify: vi.fn(async () => undefined) };
    const logger: Logger = { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() };
    const maker = {
      createSession: vi.fn(async () => session),
      getSession: vi.fn(() => undefined),
      getSessionMeta: vi.fn(async () => ({ workDir: worktreePath, agentKind: 'codex', model: 'gpt-6-astra' })),
      isSessionAlive: vi.fn(() => false),
      closeSession: vi.fn(async () => undefined),
      recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
    } as unknown as Maker;
    const runner = new MakerScheduleRunner({ maker, getDb: () => ({}) as never, notifier, logger });

    const firePromise = runner.fire(
      makeSchedule({
        targetSessionId: 'owner',
        workingDir: worktreePath,
        model: 'gpt-6-astra',
        preRunHook: { command: makeGateCommand(startedFile, releaseFile, 0) },
      }),
      makeContext(),
    );

    await waitForFile(startedFile);
    const physical = await physicalWorktreeKey(worktreePath);
    expect((await readWorktreeRuntimePaths())?.has(physical)).toBe(true);

    await fs.writeFile(releaseFile, 'go');
    await firePromise;
    expect(state.events).toEqual([
      'unarchive:leased=true',
      'send:status=active:leased=false',
    ]);
    expect((await readWorktreeRuntimePaths())?.has(physical)).toBe(false);
  });

  it('holds a worktree runtime lease during ScriptScheduleRunner preRunHook and main script execution', async () => {
    const hookStarted = path.join(tempRoot, 'script-hook.started');
    const hookRelease = path.join(tempRoot, 'script-hook.release');
    const scriptStarted = path.join(tempRoot, 'script-main.started');
    const scriptRelease = path.join(tempRoot, 'script-main.release');
    const db = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [
              {
                status: state.targetStatus,
                workingDir: state.worktreePath,
                remoteHostId: null,
                source: 'desktop',
                orcaRole: null,
                orcaRemoteLead: null,
              },
            ],
          }),
        }),
      }),
    };
    const runner = new ScriptScheduleRunner({
      broker: { call: vi.fn() } as never,
      getDb: () => db as never,
      scheduler: { pause: vi.fn(async () => undefined) } as never,
      logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() },
    });

    const firePromise = runner.fire(
      makeSchedule({
        executionMode: 'script',
        targetSessionId: 'owner',
        workingDir: worktreePath,
        preRunHook: { command: makeGateCommand(hookStarted, hookRelease, 0) },
        scriptConfig: {
          command: makeScriptGateCommand(scriptStarted, scriptRelease),
          capabilities: [],
        },
      }),
      makeContext(),
    );

    await waitForFile(hookStarted);
    const physical = await physicalWorktreeKey(worktreePath);
    expect((await readWorktreeRuntimePaths())?.has(physical)).toBe(true);
    expect(await isWorktreeProtectedAgainstRecycle()).toBe(true);
    expect((await readRecordedChildPids()).length).toBeGreaterThan(0);

    await fs.writeFile(hookRelease, 'go');
    await waitForFile(scriptStarted);
    expect(state.events).toEqual(['unarchive:leased=true']);
    expect((await readWorktreeRuntimePaths())?.has(physical)).toBe(true);

    await fs.writeFile(scriptRelease, 'go');
    const result = await firePromise;
    expect(result.resultText).toBe('done');
    expect((await readWorktreeRuntimePaths())?.has(physical)).toBe(false);
    state.targetStatus = 'archived';
    expect(await isWorktreeProtectedAgainstRecycle()).toBe(false);
  });

  it('holds a scoped worktree lease during MakerScheduleRunner preRunHook even when target started active', async () => {
    state.targetStatus = 'active';
    const startedFile = path.join(tempRoot, 'active-hook.started');
    const releaseFile = path.join(tempRoot, 'active-hook.release');
    const notifier: Notifier = { notify: vi.fn(async () => undefined) };
    const logger: Logger = { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() };
    const maker = {
      createSession: vi.fn(),
      getSession: vi.fn(() => undefined),
      getSessionMeta: vi.fn(async () => ({ workDir: worktreePath })),
      isSessionAlive: vi.fn(() => false),
      closeSession: vi.fn(async () => undefined),
      recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
    } as unknown as Maker;
    const runner = new MakerScheduleRunner({ maker, getDb: () => ({}) as never, notifier, logger });

    const firePromise = runner.fire(
      makeSchedule({
        targetSessionId: 'owner',
        workingDir: worktreePath,
        preRunHook: { command: makeGateCommand(startedFile, releaseFile, 2) },
      }),
      makeContext(),
    );

    await waitForFile(startedFile);
    state.targetStatus = 'archived';
    const physical = await physicalWorktreeKey(worktreePath);
    expect((await readWorktreeRuntimePaths())?.has(physical)).toBe(true);
    expect(await isWorktreeProtectedAgainstRecycle()).toBe(true);
    expect((await readRecordedChildPids()).length).toBeGreaterThan(0);

    await fs.writeFile(releaseFile, 'go');
    await firePromise;
    expect((await readWorktreeRuntimePaths())?.has(physical)).toBe(false);
    expect(await isWorktreeProtectedAgainstRecycle()).toBe(false);
  });

  it('retries restore once when recycle removes the worktree before lease acquisition', async () => {
    const physical = await physicalWorktreeKey(worktreePath);
    const meta: WorktreeMeta = {
      sessionId: 'owner',
      generation: 'gen-toctou',
      name: 'task-1',
      path: worktreePath,
      baseRepo,
      branch: 'cindy/task-1',
      sourceBranch: 'main',
      createdAt: '2026-12-08T00:00:00Z',
    };
    await writeRecycleRecord({
      version: 1,
      id: worktreeResourceId(physical),
      generation: 'gen-toctou',
      meta,
      requestedAt: '2026-12-08T00:00:00Z',
      phase: 'removed',
      attempts: 1,
      nextAttemptAt: 0,
    });
    await fs.rm(worktreePath, { recursive: true, force: true });

    let retryRestoreCalls = 0;
    const lease = await acquireLeasedWorktreeAfterRestore('pre-run-hook:owner:run-toctou', worktreePath, async () => {
      retryRestoreCalls += 1;
      expect((await readWorktreeRuntimePaths())?.has(physical)).toBe(false);
      await fs.mkdir(worktreePath, { recursive: true });
    });

    try {
      expect(retryRestoreCalls).toBe(1);
      expect(lease).not.toBeNull();
      expect((await readWorktreeRuntimePaths())?.has(physical)).toBe(true);
    } finally {
      await releaseScheduledWorktreeLease(lease);
    }
    expect((await readWorktreeRuntimePaths())?.has(physical)).toBe(false);
  });

  it('holds a worktree runtime lease when ScriptScheduleRunner receives a relative managed worktree path', async () => {
    const relativeWorktree = path.relative(process.cwd(), worktreePath);
    expect(path.isAbsolute(relativeWorktree)).toBe(false);
    const hookStarted = path.join(tempRoot, 'rel-hook.started');
    const hookRelease = path.join(tempRoot, 'rel-hook.release');
    const scriptStarted = path.join(tempRoot, 'rel-script.started');
    const scriptRelease = path.join(tempRoot, 'rel-script.release');
    const db = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [
              {
                status: state.targetStatus,
                workingDir: state.worktreePath,
                remoteHostId: null,
                source: 'desktop',
                orcaRole: null,
                orcaRemoteLead: null,
              },
            ],
          }),
        }),
      }),
    };
    const runner = new ScriptScheduleRunner({
      broker: { call: vi.fn() } as never,
      getDb: () => db as never,
      scheduler: { pause: vi.fn(async () => undefined) } as never,
      logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() },
    });

    const firePromise = runner.fire(
      makeSchedule({
        executionMode: 'script',
        targetSessionId: 'owner',
        workingDir: relativeWorktree,
        preRunHook: { command: makeGateCommand(hookStarted, hookRelease, 0) },
        scriptConfig: {
          command: makeScriptGateCommand(scriptStarted, scriptRelease),
          capabilities: [],
        },
      }),
      makeContext(),
    );

    await waitForFile(hookStarted);
    const physical = await physicalWorktreeKey(worktreePath);
    expect((await readWorktreeRuntimePaths())?.has(physical)).toBe(true);
    expect(await isWorktreeProtectedAgainstRecycle()).toBe(true);

    await fs.writeFile(hookRelease, 'go');
    await waitForFile(scriptStarted);
    expect((await readWorktreeRuntimePaths())?.has(physical)).toBe(true);

    await fs.writeFile(scriptRelease, 'go');
    const result = await firePromise;
    expect(result.resultText).toBe('done');
    expect((await readWorktreeRuntimePaths())?.has(physical)).toBe(false);
  });

  it('logs a warning and keeps the hook running when onSpawn throws', async () => {
    const startedFile = path.join(tempRoot, 'throw-spawn.started');
    const releaseFile = path.join(tempRoot, 'throw-spawn.release');
    const lease = await acquireLeasedWorktreeAfterRestore('pre-run-hook:onspawn-throw', worktreePath, async () => undefined);
    try {
      const physical = await physicalWorktreeKey(worktreePath);
      const hookPromise = executePreRunHook({
        command: makeGateCommand(startedFile, releaseFile, 0),
        cwd: worktreePath,
        onSpawn: () => {
          throw new Error('lease child registration failed');
        },
        stdinPayload: {
          event: 'schedule-pre-run',
          scheduleId: 'sched-onspawn-throw',
          scheduleName: 'Throw Spawn Hook',
          runId: 'run-onspawn-throw',
          firedAt: 1_700_000_000_000,
          workingDir: worktreePath,
        },
      });
      await waitForFile(startedFile);
      expect((await readWorktreeRuntimePaths())?.has(physical)).toBe(true);
      await fs.writeFile(releaseFile, 'go');
      const result = await hookPromise;
      expect(result.decision).toBe('run');
      expect(result.exitCode).toBe(0);
    } finally {
      await releaseScheduledWorktreeLease(lease);
    }
  });

  it('holds a worktree runtime lease when MakerScheduleRunner receives a relative managed worktree path', async () => {
    state.targetStatus = 'active';
    const relativeWorktree = path.relative(process.cwd(), worktreePath);
    expect(path.isAbsolute(relativeWorktree)).toBe(false);
    const startedFile = path.join(tempRoot, 'maker-rel.started');
    const releaseFile = path.join(tempRoot, 'maker-rel.release');
    const notifier: Notifier = { notify: vi.fn(async () => undefined) };
    const logger: Logger = { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() };
    const maker = {
      createSession: vi.fn(),
      getSession: vi.fn(() => undefined),
      getSessionMeta: vi.fn(async () => ({ workDir: relativeWorktree })),
      isSessionAlive: vi.fn(() => false),
      closeSession: vi.fn(async () => undefined),
      recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
    } as unknown as Maker;
    const runner = new MakerScheduleRunner({ maker, getDb: () => ({}) as never, notifier, logger });

    const firePromise = runner.fire(
      makeSchedule({
        targetSessionId: 'owner',
        workingDir: relativeWorktree,
        preRunHook: { command: makeGateCommand(startedFile, releaseFile, 2) },
      }),
      makeContext(),
    );

    await waitForFile(startedFile);
    const physical = await physicalWorktreeKey(worktreePath);
    expect((await readWorktreeRuntimePaths())?.has(physical)).toBe(true);
    expect((await readRecordedChildPids()).length).toBeGreaterThan(0);

    await fs.writeFile(releaseFile, 'go');
    const result = await firePromise;
    expect(result.skipped).toBe(true);
    expect((await readWorktreeRuntimePaths())?.has(physical)).toBe(false);
  });
});
