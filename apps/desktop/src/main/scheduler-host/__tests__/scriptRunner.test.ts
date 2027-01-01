import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as appSessionState from '../../appSessionState.js';
import { workingDirectoryRecovery } from '../../maker-ipc/workingDirectoryRecovery.desktop.js';
import { configureUserDataDir, getUserDataDir } from '../../userDataPath.js';

const spawnMock = vi.fn();
const posixTerminate = vi.fn();
const executePreRunHookMock = vi.hoisted(() => vi.fn());
const restoreArchivedSessionForSend = vi.hoisted(() => vi.fn());
const getSessionRowSnapshotStrict = vi.hoisted(() => vi.fn());
const getManagedWorktreeReadinessForSession = vi.hoisted(() =>
  vi.fn<() => Promise<'ready' | 'gone' | 'retry'>>(async () => 'ready'),
);
const ensureAttachedWorktreeReadyForSession = vi.hoisted(() =>
  vi.fn<() => Promise<{ status: 'ready' } | { status: 'retry'; worktreePath?: string }>>(async () => ({ status: 'ready' })),
);
vi.mock('../../localDb/ipc/sessions', () => ({
  restoreArchivedSessionForSend,
  getSessionRowSnapshotStrict,
}));
vi.mock('../../worktree/restore', () => ({
  getManagedWorktreeReadinessForSession,
  ensureAttachedWorktreeReadyForSession,
}));
const readTaskMoveStateSafely = vi.hoisted(() => vi.fn<(id: string) => unknown>(() => null));
vi.mock('../../task-migration/moveFence', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../task-migration/moveFence')>()),
  readTaskMoveStateSafely,
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: (...args: unknown[]) => spawnMock(...args),
  };
});

vi.mock('../posix-scoped-process.js', () => ({
  spawnPosixScopedProcess: (options: { file: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; launcher: string }) => {
    expect(options.file).toBe('/bin/sh');
    expect(options.args[0]).toBe('-c');
    expect(options.launcher).toBe(posixScopeLauncher);
    const child = spawnMock(options.args[1], { shell: true, cwd: options.cwd, windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'], env: options.env, detached: true });
    let empty = false;
    let exited = false;
    child.once('exit', () => { exited = true; });
    return { child, scopeEmpty: () => empty, terminate: (settled: (confirmed: boolean) => void) => {
      posixTerminate();
      if (!exited) child.kill('SIGKILL');
      empty = true;
      settled(true);
    } };
  },
}));

vi.mock('../windows-background-process.js', () => ({
  spawnWindowsJobProcess: (options: { shellCommand: string; cwd: string; env: NodeJS.ProcessEnv }) => {
    const child = spawnMock(options.shellCommand, { shell: true, cwd: options.cwd, windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'], env: options.env, detached: false });
    let exited = false;
    child.once('exit', () => { exited = true; });
    return { child, scopeEmpty: () => exited, terminate: (settled: (confirmed: boolean) => void) => {
      if (!exited) child.kill('SIGKILL');
      settled(exited);
    } };
  },
}));

vi.mock('../pre-run-hook', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../pre-run-hook')>()),
  executePreRunHook: executePreRunHookMock,
  buildSkipResultText: (hook: { exitCode?: number | null }) => `exit ${hook.exitCode ?? '?'}`,
  formatPreRunHookFailure: (hook: { error?: string; exitCode?: number | null }) =>
    hook.error
      ? `pre-run hook failed: ${hook.error}`
      : `pre-run hook failed with exit code ${hook.exitCode ?? 'unknown'}`,
}));

vi.mock('../../localDb/schema', () => ({
  sessions: {
    id: 'id',
    status: 'status',
    workingDir: 'workingDir',
    worktreePath: 'worktreePath',
    remoteHostId: 'remoteHostId',
    source: 'source',
    orcaRole: 'orcaRole',
    orcaRemoteLead: 'orcaRemoteLead',
  },
}));


import { ScriptScheduleRunner as DesktopScriptScheduleRunner, buildScriptEnv, type ScriptScheduleRunnerDeps } from '../script-runner.desktop';
import { posixScopeLauncher } from './posix-launcher-fixture';
import { windowsJobAddon } from './windows-job-fixture';

class ScriptScheduleRunner extends DesktopScriptScheduleRunner {
  constructor(deps: ScriptScheduleRunnerDeps) {
    super({ ...deps, posixScopeLauncher, windowsProcessJobAddon: windowsJobAddon });
  }
}
import { ScheduleNotifier } from '../notifier';

function childProcess() {
  const child = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn();
  return child;
}

function schedule() {
  return {
    id: 'script-schedule',
    name: 'script schedule',
    prompt: '',
    executionMode: 'script' as const,
    scriptConfig: {
      command: 'python auto.py',
      capabilities: ['jira.read' as const],
    },
    kind: 'cron' as const,
    cronExpr: '0 9 * * *',
    timezone: 'Asia/Shanghai',
    recurring: true,
    manual: false,
    agentKind: 'codex' as const,
    workspaceKind: 'project' as const,
    workingDir: 'C:\\project',
    useWorktree: false,
    persistentSession: false,
    silentWhenIdle: false,
    notify: { desktop: true, feishu: false },
    status: 'active' as const,
    createdAt: 1,
    updatedAt: 1,
  };
}

describe('ScriptScheduleRunner', () => {
  beforeEach(() => {
    configureUserDataDir(path.join(os.tmpdir(), 'cindy-script-runner-test'));
    spawnMock.mockReset();
    posixTerminate.mockReset();
    executePreRunHookMock.mockReset();
    restoreArchivedSessionForSend.mockReset();
    getSessionRowSnapshotStrict.mockReset();
    getManagedWorktreeReadinessForSession.mockReset();
    getManagedWorktreeReadinessForSession.mockResolvedValue('ready');
    ensureAttachedWorktreeReadyForSession.mockReset();
    ensureAttachedWorktreeReadyForSession.mockResolvedValue({ status: 'ready' });
  });

  it.each([
    ['before-hook', false], ['after-hook', false], ['before-hook', true], ['after-hook', true],
  ] as const)('settles an invalidated script dispatch (%s, manual project %s)', async (boundary, manual) => {
    let allowed = boundary === 'after-hook';
    executePreRunHookMock.mockImplementation(async () => {
      allowed = false;
      return { decision: 'allow', exitCode: 0, durationMs: 1, stdout: '', stderr: '', timedOut: false };
    });
    spawnMock.mockImplementation(() => { throw new Error('script must not start'); });
    const runner = new ScriptScheduleRunner({ broker: { call: vi.fn() }, logger: {} });
    await expect(runner.fire({ ...schedule(), ...(manual ? { manual, source: 'project' } as const : {}),
      preRunHook: { command: 'check' } }, {
      runId: 'run-deadline', firedAt: 1, signal: new AbortController().signal,
      canDispatch: () => allowed,
      ...(manual ? { confirmDispatch: async () => allowed } : {}),
    })).resolves.toMatchObject(manual ? { sessionId: '', skipped: true } : { sessionId: '', deferred: true });
    expect(executePreRunHookMock).toHaveBeenCalledTimes(boundary === 'after-hook' ? 1 : 0);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it.each(['deleted', 'missing'])('pauses a bound script with a %s owner before any hook or process', async (status) => {
    const pause = vi.fn(async () => undefined);
    const db = { select: () => ({ from: () => ({ where: () => ({
      limit: async () => status === 'missing' ? [] : [{ status }],
    }) }) }) };
    const runner = new ScriptScheduleRunner({ broker: { call: vi.fn() }, logger: {},
      getDb: () => db as never, scheduler: { pause } as never });
    await expect(runner.fire({ ...schedule(), targetSessionId: 'owner',
      preRunHook: { command: 'broken-or-idle-hook' } }, {
      runId: 'run-owner', firedAt: 1, signal: new AbortController().signal,
    })).resolves.toMatchObject({ skipped: true, resultText: `Script stopped: target session ${status}` });
    expect(pause).toHaveBeenCalledWith('script-schedule', { exemptRunId: 'run-owner' });
    expect(executePreRunHookMock).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it.each(['deleted', 'missing', 'moving', 'moved', 'archived'] as const)('checks warm resident admission for a %s owner', async (status) => {
    const pause = vi.fn();
    const owner = { status: status === 'archived' ? 'archived' : status === 'deleted' ? 'deleted' : 'active' };
    const db = { select: () => ({ from: () => ({ where: () => ({
      limit: async () => status === 'missing' ? [] : [owner],
    }) }) }) };
    const runner = new ScriptScheduleRunner({ broker: { call: vi.fn() }, logger: {},
      getDb: () => db as never, scheduler: { pause } as never });
    if (status === 'moving' || status === 'moved') {
      readTaskMoveStateSafely.mockReturnValue({ state: status, deviceId: 'other', sessionId: 'target' });
    }
    restoreArchivedSessionForSend.mockImplementation(async () => { owner.status = 'active'; });
    getSessionRowSnapshotStrict.mockImplementation(async () => ({ ...owner }));
    try {
      const outcome = await runner.admitResidentExecutor({ ...schedule(), lifecycle: 'resident', targetSessionId: 'owner' }, {
        signal: new AbortController().signal,
      });
      if (status === 'archived') {
        expect(outcome).toBeNull();
        expect(owner.status).toBe('active');
      } else {
        expect(outcome).toMatchObject(status === 'moving' ? { deferred: true, deferReason: 'task-moving' } : { skipped: true });
        expect(restoreArchivedSessionForSend).not.toHaveBeenCalled();
      }
    } finally {
      readTaskMoveStateSafely.mockReturnValue(null);
    }
    expect(pause).not.toHaveBeenCalled();
    expect(executePreRunHookMock).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('notifies once for a delivered resident event and stays silent for quiet, deferred or skipped results', async () => {
    const notifier = { notify: vi.fn(async () => undefined) };
    const deliver = vi.fn(async (): Promise<{
      sessionId: string;
      resultText: string;
      quiet?: boolean;
      deferred?: boolean;
      skipped?: boolean;
    }> => ({ sessionId: 'sess-1', resultText: 'delivered' }));
    const runner = new ScriptScheduleRunner({ broker: { call: vi.fn() }, logger: {}, notifier,
      residentSupervisor: { deliver } });
    const fire = (runId: string) => runner.fire({ ...schedule(), lifecycle: 'resident' as const }, {
      runId, firedAt: 1, signal: new AbortController().signal,
    });
    await expect(fire('run-delivered')).resolves.toMatchObject({ sessionId: 'sess-1' });
    expect(notifier.notify).toHaveBeenCalledTimes(1);
    expect(notifier.notify).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'script-schedule' }),
      expect.objectContaining({
        id: 'run-delivered',
        status: 'success',
        sessionId: 'sess-1',
        resultText: 'delivered',
      }),
    );
    for (const [runId, outcome] of [
      ['run-quiet', { sessionId: 'sess-1', resultText: 'delivered', quiet: true }],
      ['run-deferred', { sessionId: '', resultText: '', deferred: true }],
      ['run-skipped', { sessionId: '', resultText: '', skipped: true }],
    ] as const) {
      deliver.mockResolvedValueOnce(outcome);
      await expect(fire(runId)).resolves.toMatchObject(outcome);
    }
    expect(notifier.notify).toHaveBeenCalledTimes(1);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it.each([
    ['moved at fire', 'moved', 'fire', { skipped: true, resultText: expect.stringMatching(/^TASK_MOVED: .*other::moved-copy/) }],
    ['moving at fire', 'moving', 'fire', { deferred: true, deferReason: 'task-moving' }],
    ['moved during the hook', 'moved', 'hook', { skipped: true, resultText: expect.stringMatching(/^TASK_MOVED: /) }],
  ] as const)('starts no script for a bound task %s', async (_case, state, when, outcome) => {
    const move = { state, deviceId: 'other', sessionId: 'moved-copy' };
    let movedNow = when === 'fire';
    readTaskMoveStateSafely.mockImplementation((id) => (id === 'owner' && movedNow ? move : null));
    executePreRunHookMock.mockImplementation(async () => {
      movedNow = true;
      return { decision: 'allow', exitCode: 0, durationMs: 1, stdout: '', stderr: '', timedOut: false };
    });
    spawnMock.mockImplementation(() => { throw new Error('script must not start'); });
    const db = { select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ status: 'active' }] }) }) }) };
    const runner = new ScriptScheduleRunner({ broker: { call: vi.fn() }, logger: {},
      getDb: () => db as never, scheduler: { pause: vi.fn() } as never });
    try {
      await expect(runner.fire({ ...schedule(), targetSessionId: 'owner', preRunHook: { command: 'check' } }, {
        runId: 'run-owner', firedAt: 1, signal: new AbortController().signal,
      })).resolves.toMatchObject(outcome);
    } finally {
      readTaskMoveStateSafely.mockReturnValue(null);
    }
    expect(executePreRunHookMock).toHaveBeenCalledTimes(when === 'hook' ? 1 : 0);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it.each([
    ['moving', { deferred: true, deferReason: 'task-moving' }],
    ['moved', { skipped: true, resultText: expect.stringMatching(/^TASK_MOVED: /) }],
  ] as const)('hands no resident event to the executor for a bound task that turns %s during the hook', async (state, outcome) => {
    const move = { state, deviceId: 'other', sessionId: 'moved-copy' };
    let movedNow = false;
    readTaskMoveStateSafely.mockImplementation((id) => (id === 'owner' && movedNow ? move : null));
    executePreRunHookMock.mockImplementation(async () => {
      movedNow = true;
      return { decision: 'allow', exitCode: 0, durationMs: 1, stdout: '', stderr: '', timedOut: false };
    });
    const deliver = vi.fn(async () => ({ sessionId: '', resultText: 'delivered' }));
    const db = { select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ status: 'active' }] }) }) }) };
    const runner = new ScriptScheduleRunner({ broker: { call: vi.fn() }, logger: {},
      getDb: () => db as never, scheduler: { pause: vi.fn() } as never,
      residentSupervisor: { deliver } });
    try {
      await expect(runner.fire({ ...schedule(), lifecycle: 'resident' as const, targetSessionId: 'owner',
        preRunHook: { command: 'check' } }, {
        runId: 'run-owner', firedAt: 1, signal: new AbortController().signal,
      })).resolves.toMatchObject(outcome);
    } finally {
      readTaskMoveStateSafely.mockReturnValue(null);
    }
    expect(executePreRunHookMock).toHaveBeenCalledTimes(1);
    expect(deliver).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it.each([
    { source: 'bot' },
    { orcaRole: 'worker' },
    { orcaRemoteLead: '{"leadSessionId":"lead"}' },
    { source: 'review' },
  ])('pauses an archived managed script owner before hooks: %j', async (managed) => {
    const owner = { status: 'archived', ...managed };
    const db = { select: () => ({ from: () => ({ where: () => ({ limit: async () => [owner] }) }) }) };
    const pause = vi.fn();
    const runner = new ScriptScheduleRunner({ broker: { call: vi.fn() }, logger: {},
      getDb: () => db as never, scheduler: { pause } as never });
    await expect(runner.fire({ ...schedule(), targetSessionId: 'owner', preRunHook: { command: 'check' } }, {
      runId: 'run-owner', firedAt: 1, signal: new AbortController().signal,
    })).resolves.toMatchObject({ skipped: true });
    expect(pause).toHaveBeenCalledWith('script-schedule', { exemptRunId: 'run-owner' });
    expect(owner.status).toBe('archived');
    expect(restoreArchivedSessionForSend).not.toHaveBeenCalled();
    expect(executePreRunHookMock).not.toHaveBeenCalled();
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('does not retire a live owner or treat a database outage as a missing owner', async () => {
    const pause = vi.fn();
    const limit = vi.fn().mockResolvedValue([{ status: 'active' }]);
    const db = { select: () => ({ from: () => ({ where: () => ({ limit }) }) }) };
    executePreRunHookMock.mockResolvedValue({ decision: 'skip', exitCode: 2, durationMs: 1,
      stdout: '', stderr: '', timedOut: false });
    const runner = new ScriptScheduleRunner({ broker: { call: vi.fn() }, logger: {},
      getDb: () => db as never, scheduler: { pause } as never });
    const input = { ...schedule(), targetSessionId: 'owner', preRunHook: { command: 'idle' } };
    const ctx = { runId: 'run-owner', firedAt: 1, signal: new AbortController().signal };
    await expect(runner.fire(input, ctx)).resolves.toMatchObject({ skipped: true });
    expect(executePreRunHookMock).toHaveBeenCalledOnce();
    limit.mockRejectedValue(new Error('database unavailable'));
    await expect(runner.fire(input, ctx)).rejects.toThrow('database unavailable');
    expect(pause).not.toHaveBeenCalled();
  });

  it.each(['active', 'archived', 'deleted'])('rechecks durable %s owner after a dispatch NOT_FOUND race', async (status) => {
    const child = childProcess();
    spawnMock.mockReturnValue(child);
    const pause = vi.fn(async () => undefined);
    const limit = vi.fn().mockResolvedValueOnce([{ status: 'active' }]).mockResolvedValue([{ status }]);
    const db = { select: () => ({ from: () => ({ where: () => ({ limit }) }) }) };
    const call = vi.fn().mockRejectedValue(Object.assign(new Error('owner not available'), { code: 'NOT_FOUND' }));
    const runner = new ScriptScheduleRunner({ broker: { call }, logger: {},
      getDb: () => db as never, scheduler: { pause } as never });
    const result = runner.fire({ ...schedule(), targetSessionId: 'owner' }, {
      runId: 'run-owner', firedAt: 1, signal: new AbortController().signal,
    });
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalled());
    child.stdout.write(JSON.stringify({ protocol: 'cindy-script/1', type: 'call', id: 'send',
      method: 'sessions.dispatch', params: { target_session_id: 'owner', message: 'update' } }) + '\n');
    await vi.waitFor(() => expect(limit).toHaveBeenCalledTimes(2));
    child.stdout.write(JSON.stringify({ protocol: 'cindy-script/1', type: 'complete', resultText: 'not delivered' }) + '\n');
    child.emit('close', 0);
    await result;
    expect(pause).toHaveBeenCalledTimes(status === 'deleted' ? 1 : 0);
  });

  it('restores an archived script owner and leaves it active after an idle check', async () => {
    const owner = { status: 'archived' };
    const db = { select: () => ({ from: () => ({ where: () => ({ limit: async () => [owner] }) }) }) };
    getSessionRowSnapshotStrict.mockImplementation(async () => ({ ...owner }));
    restoreArchivedSessionForSend.mockImplementation(async () => { owner.status = 'active'; });
    executePreRunHookMock.mockImplementation(async () => {
      expect(owner.status).toBe('active');
      return { decision: 'skip', exitCode: 2 };
    });
    const pause = vi.fn();
    const runner = new ScriptScheduleRunner({ broker: { call: vi.fn() }, logger: {},
      getDb: () => db as never, scheduler: { pause } as never });
    await expect(runner.fire({ ...schedule(), targetSessionId: 'owner', preRunHook: { command: 'idle' } }, {
      runId: 'run-owner', firedAt: 1, signal: new AbortController().signal,
    })).resolves.toMatchObject({ skipped: true });
    expect(owner.status).toBe('active');
    expect(pause).not.toHaveBeenCalled();
  });

  it('restores an owner archived during script preparation before invoking the hook', async () => {
    const workingDir = '/repo/.cindy-worktrees/task';
    const owner = { status: 'active', workingDir };
    const db = { select: () => ({ from: () => ({ where: () => ({ limit: async () => [owner] }) }) }) };
    getSessionRowSnapshotStrict.mockResolvedValueOnce({ status: 'archived', workingDir, archivedAt: 500 })
      .mockResolvedValue(owner);
    const onTargetRestoredFromArchive = vi.fn();
    executePreRunHookMock.mockResolvedValue({ decision: 'skip', exitCode: 2 });
    const pause = vi.fn();
    const runner = new ScriptScheduleRunner({ broker: { call: vi.fn() }, logger: {},
      getDb: () => db as never, scheduler: { pause } as never });
    await expect(runner.fire({ ...schedule(), targetSessionId: 'owner', preRunHook: { command: 'idle' } }, {
      runId: 'run-owner', firedAt: 1, signal: new AbortController().signal, onTargetRestoredFromArchive,
    })).resolves.toMatchObject({ skipped: true });
    expect(pause).not.toHaveBeenCalled();
    expect(restoreArchivedSessionForSend).toHaveBeenCalledOnce();
    expect(onTargetRestoredFromArchive).toHaveBeenCalledExactlyOnceWith('owner', 500);
    expect(getManagedWorktreeReadinessForSession).toHaveBeenCalledWith('owner', workingDir);
    expect(executePreRunHookMock).toHaveBeenCalledOnce();
    expect(restoreArchivedSessionForSend).toHaveBeenCalledBefore(executePreRunHookMock);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('pre-run hook exit 2 skips without creating a session or spawning the script', async () => {
    executePreRunHookMock.mockResolvedValue({
      decision: 'skip',
      exitCode: 2,
      timedOut: false,
      spawnError: undefined,
      durationMs: 5,
      stdout: 'no changes',
      stderr: '',
    });
    const runner = new ScriptScheduleRunner({
      broker: { call: vi.fn() },
      logger: {},
      getDb: vi.fn(),
    });

    await expect(
      runner.fire(
        { ...schedule(), preRunHook: { command: 'node check.mjs' } },
        { runId: 'run-skip', firedAt: 1, signal: new AbortController().signal },
      ),
    ).resolves.toEqual({
      sessionId: '',
      skipped: true,
      resultText: expect.stringContaining('exit 2'),
    });
    expect(spawnMock).not.toHaveBeenCalled();
    expect(executePreRunHookMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    { status: 'aborted', decision: 'block', aborted: true },
    { status: 'aborted', decision: 'skip', aborted: false },
    { status: 'skipped', decision: 'skip', aborted: true },
  ])('hook cancellation takes precedence over decision: %j', async (outcome) => {
    executePreRunHookMock.mockResolvedValue({
      ...outcome,
      exitCode: null,
      timedOut: false,
      durationMs: 5,
      stdout: '',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
    });
    const runner = new ScriptScheduleRunner({ broker: { call: vi.fn() }, logger: {} });
    await expect(runner.fire(
      { ...schedule(), preRunHook: { command: 'node check.mjs' } },
      { runId: 'run-aborted-hook', firedAt: 1, signal: new AbortController().signal },
    )).rejects.toThrow('fire aborted during pre-run hook');
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('services host calls and returns the terminal summary without an agent session', async () => {
    const child = childProcess();
    spawnMock.mockReturnValue(child);
    const hostFrames: string[] = [];
    child.stdin.on('data', (chunk) => hostFrames.push(String(chunk)));
    const broker = { call: vi.fn(async () => ({ key: 'DING-1' })) };
    const runner = new ScriptScheduleRunner({ broker, logger: {} });
    const resultPromise = runner.fire(schedule(), {
      runId: 'run-1',
      firedAt: 1,
      signal: new AbortController().signal,
    });

    child.stdout.write(`${JSON.stringify({
      protocol: 'xdt-maker-script/1',
      type: 'call',
      id: 'py-1',
      method: 'jira.get',
      params: { issue_key: 'DING-1' },
    })}\n`);
    await vi.waitFor(() => expect(broker.call).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(hostFrames.join('')).toContain('"type":"call_result"'));
    const legacyResponse = hostFrames
      .flatMap((chunk) => chunk.trim().split('\n'))
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((frame) => frame.type === 'call_result');
    expect(legacyResponse?.protocol).toBe('xdt-maker-script/1');
    expect(broker.call).toHaveBeenCalledWith(
      { method: 'jira.get', params: { issue_key: 'DING-1' } },
      new Set(['jira.read']),
      { schedule: expect.objectContaining({ id: 'script-schedule' }), runId: 'run-1' },
    );
    child.stdout.write(`${JSON.stringify({
      protocol: 'xdt-maker-script/1',
      type: 'complete',
      resultText: 'done',
      primarySessionId: null,
    })}\n`);
    child.emit('close', 0);

    await expect(resultPromise).resolves.toEqual({ sessionId: '', resultText: 'done' });
    expect(spawnMock).toHaveBeenCalledWith(
      'python auto.py',
      expect.objectContaining({ shell: true, cwd: 'C:\\project' }),
    );
  });

  it('starts with the legacy protocol, then responds with the Cindy protocol selected by a new client', async () => {
    const child = childProcess();
    spawnMock.mockReturnValue(child);
    const hostFrames: string[] = [];
    child.stdin.on('data', (chunk) => hostFrames.push(String(chunk)));
    const broker = { call: vi.fn(async () => ({ key: 'DING-1' })) };
    const runner = new ScriptScheduleRunner({ broker, logger: {} });
    const resultPromise = runner.fire(schedule(), {
      runId: 'run-new-protocol',
      firedAt: 1,
      signal: new AbortController().signal,
    });

    const startFrame = JSON.parse(hostFrames.join('').trim()) as Record<string, unknown>;
    expect(startFrame).toMatchObject({ protocol: 'xdt-maker-script/1', type: 'start' });

    child.stdout.write(`${JSON.stringify({
      protocol: 'cindy-script/1',
      type: 'call',
      id: 'py-1',
      method: 'jira.get',
      params: { issue_key: 'DING-1' },
    })}\n`);
    await vi.waitFor(() => expect(hostFrames.join('')).toContain('"type":"call_result"'));
    const responseFrames = hostFrames
      .flatMap((chunk) => chunk.trim().split('\n'))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(responseFrames.find((frame) => frame.type === 'call_result')?.protocol).toBe('cindy-script/1');

    child.stdout.write(`${JSON.stringify({
      protocol: 'cindy-script/1',
      type: 'complete',
      resultText: 'done',
    })}\n`);
    child.emit('close', 0);

    await expect(resultPromise).resolves.toEqual({ sessionId: '', resultText: 'done' });
  });

  it('keeps the legacy protocol in capabilities payloads for legacy clients', async () => {
    const child = childProcess();
    spawnMock.mockReturnValue(child);
    const hostFrames: string[] = [];
    child.stdin.on('data', (chunk) => hostFrames.push(String(chunk)));
    const broker = {
      call: vi.fn(async () => ({ protocol: 'cindy-script/1', granted: ['jira.read'], methods: [] })),
    };
    const runner = new ScriptScheduleRunner({ broker, logger: {} });
    const resultPromise = runner.fire(schedule(), {
      runId: 'run-legacy-protocol',
      firedAt: 1,
      signal: new AbortController().signal,
    });

    child.stdout.write(`${JSON.stringify({
      protocol: 'xdt-maker-script/1',
      type: 'call',
      id: 'py-1',
      method: 'host.capabilities',
      params: {},
    })}\n`);
    await vi.waitFor(() => expect(hostFrames.join('')).toContain('"type":"call_result"'));
    const responseFrames = hostFrames
      .flatMap((chunk) => chunk.trim().split('\n'))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const callResult = responseFrames.find((frame) => frame.type === 'call_result');
    expect(callResult).toMatchObject({
      protocol: 'xdt-maker-script/1',
      result: { protocol: 'xdt-maker-script/1' },
    });

    child.stdout.write(`${JSON.stringify({
      protocol: 'xdt-maker-script/1',
      type: 'complete',
      resultText: 'done',
    })}\n`);
    child.emit('close', 0);
    await expect(resultPromise).resolves.toEqual({ sessionId: '', resultText: 'done' });
  });

  it('pre-run hook 失败时保存检查结果、阻止主脚本并发送失败通知', async () => {
    executePreRunHookMock.mockResolvedValue({
      status: 'failed',
      decision: 'block',
      exitCode: 1,
      timedOut: false,
      aborted: false,
      durationMs: 8,
      stdout: '',
      stderr: 'dependency unavailable',
      stdoutTruncated: false,
      stderrTruncated: false,
    });
    const notifier = { notify: vi.fn(async () => undefined) };
    const onPreRunHookCompleted = vi.fn(async () => undefined);
    const runner = new ScriptScheduleRunner({
      broker: { call: vi.fn() },
      logger: {},
      notifier,
    });
    const resultPromise = runner.fire(
      { ...schedule(), preRunHook: { command: 'node check.mjs' } },
      {
        runId: 'run-hook-failed',
        firedAt: 2,
        signal: new AbortController().signal,
        onPreRunHookCompleted,
      },
    );

    await expect(resultPromise).rejects.toThrow('pre-run hook failed with exit code 1');
    expect(onPreRunHookCompleted).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failed',
        decision: 'block',
        exitCode: 1,
        stderr: 'dependency unavailable',
      }),
    );
    expect(spawnMock).not.toHaveBeenCalled();
    expect(notifier.notify).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'script-schedule' }),
      expect.objectContaining({
        id: 'run-hook-failed',
        status: 'failed',
        errorMsg: 'pre-run hook failed with exit code 1',
      }),
    );
  });

  it.each([
    { name: 'skips external notification when quietFailure is true', quietFailure: true },
    { name: 'notifies with preRunHookResult when quietFailure is false', quietFailure: false },
  ])('pre-run hook transient block in script mode: $name', async ({ quietFailure }) => {
    const rateLimitHook = {
      status: 'failed' as const,
      decision: 'block' as const,
      exitCode: 1,
      timedOut: false,
      aborted: false,
      durationMs: 8,
      stdout: '',
      stderr: 'GitHub API rate limit reached',
      stdoutTruncated: false,
      stderrTruncated: false,
      prCheckDiagnosis: { kind: 'rate-limit', device: 'Mac', failures: 1, retryAt: 50_000 },
    };
    executePreRunHookMock.mockResolvedValue(rateLimitHook);
    const notifier = { notify: vi.fn(async () => undefined) };
    const onPreRunHookCompleted = vi.fn(async () => ({ quietFailure }));
    const runner = new ScriptScheduleRunner({
      broker: { call: vi.fn() },
      logger: {},
      notifier,
    });

    await expect(
      runner.fire(
        { ...schedule(), preRunHook: { command: 'node check.mjs' } },
        {
          runId: quietFailure ? 'run-hook-quiet' : 'run-hook-escalated',
          firedAt: 100,
          signal: new AbortController().signal,
          onPreRunHookCompleted,
        },
      ),
    ).rejects.toThrow('pre-run hook failed with exit code 1');

    expect(spawnMock).not.toHaveBeenCalled();
    expect(onPreRunHookCompleted).toHaveBeenCalledTimes(1);
    if (quietFailure) {
      expect(notifier.notify).not.toHaveBeenCalled();
    } else {
      expect(notifier.notify).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'script-schedule' }),
        expect.objectContaining({
          id: 'run-hook-escalated',
          status: 'failed',
          preRunHookResult: { ...rateLimitHook, precheckContext: { script: 'check.mjs', code: 'exit 1' } },
        }),
      );
    }
  });

  it('does not finalize a run while a host call is still in flight (codex review #966)', async () => {
    const child = childProcess();
    spawnMock.mockReturnValue(child);
    let resolveCall: (value: unknown) => void = () => {};
    const broker = {
      call: vi.fn(() => new Promise((resolve) => { resolveCall = resolve; })),
    };
    const runner = new ScriptScheduleRunner({ broker, logger: {} });
    const resultPromise = runner.fire(schedule(), {
      runId: 'run-1',
      firedAt: 1,
      signal: new AbortController().signal,
    });

    child.stdout.write(`${JSON.stringify({
      protocol: 'xdt-maker-script/1',
      type: 'call',
      id: 'py-1',
      method: 'sessions.dispatch',
      params: { message: 'hi' },
    })}\n`);
    await vi.waitFor(() => expect(broker.call).toHaveBeenCalledTimes(1));

    child.stdout.write(`${JSON.stringify({
      protocol: 'xdt-maker-script/1',
      type: 'complete',
      resultText: 'done',
    })}\n`);
    await Promise.resolve();
    await Promise.resolve();
    expect(child.stdin.writable).toBe(true);

    resolveCall({ ok: true });
    await vi.waitFor(() => expect(child.stdin.writable).toBe(false));
    child.emit('close', 0);

    await expect(resultPromise).resolves.toEqual({ sessionId: '', resultText: 'done' });
  });

  it('waits for a call still in flight when child process exits right after complete (codex review 第三次发现)', async () => {
    const child = childProcess();
    spawnMock.mockReturnValue(child);
    let resolveCall: (value: unknown) => void = () => {};
    const broker = {
      call: vi.fn(() => new Promise((resolve) => { resolveCall = resolve; })),
    };
    const runner = new ScriptScheduleRunner({ broker, logger: {} });
    const resultPromise = runner.fire(schedule(), {
      runId: 'run-1',
      firedAt: 1,
      signal: new AbortController().signal,
    });

    child.stdout.write(`${JSON.stringify({
      protocol: 'xdt-maker-script/1',
      type: 'call',
      id: 'py-1',
      method: 'sessions.dispatch',
      params: { message: 'hi' },
    })}\n`);
    await vi.waitFor(() => expect(broker.call).toHaveBeenCalledTimes(1));
    child.stdout.write(`${JSON.stringify({
      protocol: 'xdt-maker-script/1',
      type: 'complete',
      resultText: 'done',
    })}\n`);
    child.emit('close', 0);
    await Promise.resolve();
    await Promise.resolve();

    resolveCall({ ok: true });
    await expect(resultPromise).resolves.toEqual({ sessionId: '', resultText: 'done' });
  });

  it('fails the whole run when a call in flight at complete-time later rejects (codex review #966 second pass)', async () => {
    const child = childProcess();
    spawnMock.mockReturnValue(child);
    let rejectCall: (err: unknown) => void = () => {};
    const broker = {
      call: vi.fn(() => new Promise((_resolve, reject) => { rejectCall = reject; })),
    };
    const runner = new ScriptScheduleRunner({ broker, logger: {} });
    const resultPromise = runner.fire(schedule(), {
      runId: 'run-1',
      firedAt: 1,
      signal: new AbortController().signal,
    });

    child.stdout.write(`${JSON.stringify({
      protocol: 'xdt-maker-script/1',
      type: 'call',
      id: 'py-1',
      method: 'sessions.dispatch',
      params: { message: 'hi' },
    })}\n`);
    await vi.waitFor(() => expect(broker.call).toHaveBeenCalledTimes(1));
    child.stdout.write(`${JSON.stringify({
      protocol: 'xdt-maker-script/1',
      type: 'complete',
      resultText: 'done',
    })}\n`);

    rejectCall(Object.assign(new Error('session archived'), { code: 'NOT_FOUND' }));
    await vi.waitFor(() => expect(child.stdin.writable).toBe(false));
    child.emit('close', 0);

    await expect(resultPromise).rejects.toThrow('session archived');
  });

  it('fire 终结的统一收口调用 broker.finalizeActiveCalls(残留写盘授权不跨 run 存活,review P1)', async () => {
    const child = childProcess();
    spawnMock.mockReturnValue(child);
    const finalizeActiveCalls = vi.fn();
    const broker = {
      call: vi.fn(async () => ({ ok: true })),
      finalizeActiveCalls,
    };
    const runner = new ScriptScheduleRunner({ broker, logger: {} });
    const resultPromise = runner.fire(schedule(), {
      runId: 'run-1',
      firedAt: 1,
      signal: new AbortController().signal,
    });

    child.stdout.write(`${JSON.stringify({
      protocol: 'xdt-maker-script/1',
      type: 'call',
      id: 'py-1',
      method: 'sessions.dispatch',
      params: { message: 'hi' },
    })}\n`);
    await vi.waitFor(() => expect(broker.call).toHaveBeenCalledTimes(1));
    child.stdout.write(`${JSON.stringify({
      protocol: 'xdt-maker-script/1',
      type: 'complete',
      resultText: 'done',
    })}\n`);
    await vi.waitFor(() => expect(child.stdin.writable).toBe(false));
    child.emit('close', 0);

    await expect(resultPromise).resolves.toEqual({ sessionId: '', resultText: 'done' });
    expect(finalizeActiveCalls).toHaveBeenCalledTimes(1);
    expect(finalizeActiveCalls).toHaveBeenCalledWith('run-1');
  });

  it('does not hang past pause/delete when a call is still in flight after the child has already exited (codex review 第七轮)', async () => {
    const child = childProcess();
    spawnMock.mockReturnValue(child);
    let resolveCall: (value: unknown) => void = () => {};
    const broker = {
      call: vi.fn(() => new Promise((resolve) => { resolveCall = resolve; })),
    };
    const runner = new ScriptScheduleRunner({ broker, logger: {} });
    const controller = new AbortController();
    const resultPromise = runner.fire(schedule(), {
      runId: 'run-1',
      firedAt: 1,
      signal: controller.signal,
    });

    child.stdout.write(`${JSON.stringify({
      protocol: 'xdt-maker-script/1',
      type: 'call',
      id: 'py-1',
      method: 'sessions.dispatch',
      params: { message: 'hi' },
    })}\n`);
    await vi.waitFor(() => expect(broker.call).toHaveBeenCalledTimes(1));
    child.stdout.write(`${JSON.stringify({
      protocol: 'xdt-maker-script/1',
      type: 'complete',
      resultText: 'done',
    })}\n`);
    child.emit('exit', 0, null);
    child.emit('close', 0);
    await Promise.resolve();
    await Promise.resolve();

    controller.abort();
    await expect(resultPromise).rejects.toThrow('script execution aborted');
    expect(child.kill).not.toHaveBeenCalled();
    if (process.platform !== 'win32') expect(posixTerminate).toHaveBeenCalledTimes(1);

    resolveCall({ ok: true });
  });

  it('does not hang past the configured timeout when a call is still in flight after the child has already exited (codex review 第七轮)', async () => {
    const child = childProcess();
    spawnMock.mockReturnValue(child);
    let resolveCall: (value: unknown) => void = () => {};
    const broker = {
      call: vi.fn(() => new Promise((resolve) => { resolveCall = resolve; })),
    };
    const runner = new ScriptScheduleRunner({ broker, logger: {} });
    const baseSchedule = schedule();
    const resultPromise = runner.fire(
      { ...baseSchedule, scriptConfig: { ...baseSchedule.scriptConfig, timeoutMs: 20 } },
      { runId: 'run-1', firedAt: 1, signal: new AbortController().signal },
    );

    child.stdout.write(`${JSON.stringify({
      protocol: 'xdt-maker-script/1',
      type: 'call',
      id: 'py-1',
      method: 'sessions.dispatch',
      params: { message: 'hi' },
    })}\n`);
    await vi.waitFor(() => expect(broker.call).toHaveBeenCalledTimes(1));
    child.stdout.write(`${JSON.stringify({
      protocol: 'xdt-maker-script/1',
      type: 'complete',
      resultText: 'done',
    })}\n`);
    child.emit('exit', 0, null);
    child.emit('close', 0);

    await expect(resultPromise).rejects.toThrow('script execution timed out after 20ms');
    expect(child.kill).not.toHaveBeenCalled();
    if (process.platform !== 'win32') expect(posixTerminate).toHaveBeenCalledTimes(1);

    resolveCall({ ok: true });
  });

  it('drains an in-flight side-effecting call before surfacing a timeout terminal state (codex review 第八轮)', async () => {
    const child = childProcess();
    spawnMock.mockReturnValue(child);
    let resolveCall: (value: unknown) => void = () => {};
    const broker = {
      call: vi.fn(() => new Promise((resolve) => { resolveCall = resolve; })),
    };
    const runner = new ScriptScheduleRunner({ broker, logger: {} });
    const baseSchedule = schedule();
    const resultPromise = runner.fire(
      { ...baseSchedule, scriptConfig: { ...baseSchedule.scriptConfig, timeoutMs: 20 } },
      { runId: 'run-1', firedAt: 1, signal: new AbortController().signal },
    );
    const assertion = expect(resultPromise).rejects.toThrow('script execution timed out after 20ms');

    child.stdout.write(`${JSON.stringify({
      protocol: 'xdt-maker-script/1',
      type: 'call',
      id: 'py-1',
      method: 'sessions.dispatch',
      params: { message: 'hi' },
    })}\n`);
    await vi.waitFor(() => expect(broker.call).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(child.kill).toHaveBeenCalled());
    child.emit('close', null);

    let settled = false;
    void resultPromise.catch(() => {}).finally(() => { settled = true; });
    await new Promise((r) => setTimeout(r, 30));
    expect(settled).toBe(false);

    resolveCall({ ok: true });
    await assertion;
  });

  it.each([0, 1])('bounds output drain without a script timeout after physical exit code %i', async (code) => {
    vi.useFakeTimers();
    try {
      const child = childProcess();
      spawnMock.mockReturnValue(child);
      const runner = new ScriptScheduleRunner({ broker: { call: vi.fn() }, logger: {} });
      const result = runner.fire(schedule(), {
        runId: 'run-drain', firedAt: 1, signal: new AbortController().signal,
      });
      const assertion = code === 0
        ? expect(result).resolves.toEqual({ sessionId: '', resultText: 'done' })
        : expect(result).rejects.toThrow('script exited with code 1: final diagnostic');
      child.emit('exit', code, null);
      await vi.advanceTimersByTimeAsync(500);
      child.stdout.write(`${JSON.stringify({ protocol: 'xdt-maker-script/1', type: 'complete', resultText: 'done' })}\n`);
      child.stderr.write('final diagnostic');
      expect(child.stdout.destroyed).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      await assertion;
      expect(child.stdout.destroyed).toBe(true);
      expect(child.stderr.destroyed).toBe(true);
      expect(child.kill).not.toHaveBeenCalled();
      if (process.platform !== 'win32') expect(posixTerminate).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('caps the post-exit in-flight-call wait at a host deadline even without a configured timeoutMs (Greptile 五轮发现)', async () => {
    vi.useFakeTimers();
    try {
      const child = childProcess();
      spawnMock.mockReturnValue(child);
      const broker = { call: vi.fn(() => new Promise(() => {})) };
      const runner = new ScriptScheduleRunner({ broker, logger: {} });
      const resultPromise = runner.fire(schedule(), {
        runId: 'run-1',
        firedAt: 1,
        signal: new AbortController().signal,
      });

      child.stdout.write(`${JSON.stringify({
        protocol: 'xdt-maker-script/1',
        type: 'call',
        id: 'py-1',
        method: 'sessions.dispatch',
        params: { message: 'hi' },
      })}\n`);
      await vi.waitFor(() => expect(broker.call).toHaveBeenCalledTimes(1));
      child.stdout.write(`${JSON.stringify({
        protocol: 'xdt-maker-script/1',
        type: 'complete',
        resultText: 'done',
      })}\n`);
      child.emit('close', 0);
      const assertion = expect(resultPromise).rejects.toThrow(
        'host call did not settle within 30000ms after script exit',
      );

      await vi.advanceTimersByTimeAsync(30_000);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it('decodes a multibyte UTF-8 character split across stdout chunks instead of corrupting it (codex review 第七轮)', async () => {
    const child = childProcess();
    spawnMock.mockReturnValue(child);
    const runner = new ScriptScheduleRunner({ broker: { call: vi.fn() }, logger: {} });
    const resultPromise = runner.fire(schedule(), {
      runId: 'run-1',
      firedAt: 1,
      signal: new AbortController().signal,
    });

    const frame = Buffer.from(
      `${JSON.stringify({ protocol: 'xdt-maker-script/1', type: 'complete', resultText: '中文结果' })}\n`,
      'utf8',
    );
    const splitAt = frame.indexOf(Buffer.from('结', 'utf8')) + 1;
    child.stdout.write(frame.subarray(0, splitAt));
    child.stdout.write(frame.subarray(splitAt));
    child.emit('close', 0);

    await expect(resultPromise).resolves.toEqual({ sessionId: '', resultText: '中文结果' });
  });

  it('rejects a call frame that arrives after complete (protocol violation)', async () => {
    const child = childProcess();
    spawnMock.mockReturnValue(child);
    const broker = { call: vi.fn(async () => ({ ok: true })) };
    const runner = new ScriptScheduleRunner({ broker, logger: {} });
    const resultPromise = runner.fire(schedule(), {
      runId: 'run-1',
      firedAt: 1,
      signal: new AbortController().signal,
    });

    child.stdout.write(`${JSON.stringify({ protocol: 'xdt-maker-script/1', type: 'complete', resultText: 'done' })}\n`);
    await vi.waitFor(() => expect(child.stdin.writable).toBe(false));
    child.stdout.write(`${JSON.stringify({
      protocol: 'xdt-maker-script/1', type: 'call', id: 'py-late', method: 'jira.get', params: {},
    })}\n`);
    child.emit('close', 1);

    await expect(resultPromise).rejects.toThrow('call frame received after complete');
    expect(broker.call).not.toHaveBeenCalled();
    expect(child.kill).toHaveBeenCalled();
  });

  it('explains that plain stdout must be JSONL protocol frames and logs belong on stderr', async () => {
    const child = childProcess();
    spawnMock.mockReturnValue(child);
    const runner = new ScriptScheduleRunner({ broker: { call: vi.fn() }, logger: {} });
    const resultPromise = runner.fire(schedule(), {
      runId: 'run-1',
      firedAt: 1,
      signal: new AbortController().signal,
    });

    child.stdout.write('ordinary debug output\n');
    child.emit('close', 0);

    await expect(resultPromise).rejects.toThrow('script stdout must contain JSONL protocol frames only');
    await expect(resultPromise).rejects.toThrow('logs belong on stderr');
    expect(child.kill).toHaveBeenCalled();
  });

  it('rejects protocol JSON with an unknown or missing frame type', async () => {
    const child = childProcess();
    spawnMock.mockReturnValue(child);
    const runner = new ScriptScheduleRunner({ broker: { call: vi.fn() }, logger: {} });
    const resultPromise = runner.fire(schedule(), {
      runId: 'run-1',
      firedAt: 1,
      signal: new AbortController().signal,
    });

    child.stdout.write(`${JSON.stringify({ protocol: 'xdt-maker-script/1', type: 'progress' })}\n`);
    child.emit('close', 0);

    await expect(resultPromise).rejects.toThrow(
      'invalid or missing type; expected "call" or "complete"',
    );
    expect(child.kill).toHaveBeenCalled();
  });

  it('explains that a successful exit still requires a complete protocol frame', async () => {
    const child = childProcess();
    spawnMock.mockReturnValue(child);
    const runner = new ScriptScheduleRunner({ broker: { call: vi.fn() }, logger: {} });
    const resultPromise = runner.fire(schedule(), {
      runId: 'run-1',
      firedAt: 1,
      signal: new AbortController().signal,
    });

    child.emit('close', 0);

    await expect(resultPromise).rejects.toThrow('script exited without a complete frame');
  });

  it('kills immediately when the abort signal is already aborted before fire() attaches its listener (codex review #966)', async () => {
    const child = childProcess();
    spawnMock.mockReturnValue(child);
    const controller = new AbortController();
    controller.abort();
    const notifier = { notify: vi.fn(async () => {}) };
    const runner = new ScriptScheduleRunner({ broker: { call: vi.fn() }, logger: {}, notifier });
    const resultPromise = runner.fire(schedule(), { runId: 'run-1', firedAt: 1, signal: controller.signal });

    await vi.waitFor(() => expect(child.kill).toHaveBeenCalled());
    child.emit('close', null);
    await expect(resultPromise).rejects.toThrow('script execution aborted');
    expect(notifier.notify).not.toHaveBeenCalled();
  });

  it('arms the real force-settle timer for a pre-aborted signal, not the initial no-op (codex review 第三轮)', async () => {
    vi.useFakeTimers();
    try {
      const child = childProcess();
      spawnMock.mockReturnValue(child);
      const controller = new AbortController();
      controller.abort();
      const broker = { call: vi.fn() };
      const runner = new ScriptScheduleRunner({ broker, logger: {} });
      const resultPromise = runner.fire(schedule(), { runId: 'run-1', firedAt: 1, signal: controller.signal });
      const assertion = expect(resultPromise).rejects.toThrow('script execution aborted');

      await vi.advanceTimersByTimeAsync(1_500);
      await assertion;
      child.stdout.write(`${JSON.stringify({ protocol: 'cindy-script/1', type: 'call', id: 'late', method: 'jira.get' })}\n`);
      expect(broker.call).not.toHaveBeenCalled();
      child.emit('close', null);
      expect(child.kill).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('still notifies failure for a genuine (non-abort) error', async () => {
    const child = childProcess();
    spawnMock.mockReturnValue(child);
    const notifier = { notify: vi.fn(async () => {}) };
    const runner = new ScriptScheduleRunner({ broker: { call: vi.fn() }, logger: {}, notifier });
    const resultPromise = runner.fire(schedule(), {
      runId: 'run-1',
      firedAt: 1,
      signal: new AbortController().signal,
    });

    child.emit('close', 1);
    await expect(resultPromise).rejects.toThrow('script exited with code 1');
    await vi.waitFor(() => expect(notifier.notify).toHaveBeenCalledTimes(1));
    expect(notifier.notify).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ status: 'failed' }),
    );
  });

  it('reports the end of stderr when debug output exceeds the collection limit', async () => {
    const child = childProcess();
    spawnMock.mockReturnValue(child);
    const notifier = { notify: vi.fn(async () => {}) };
    const runner = new ScriptScheduleRunner({ broker: { call: vi.fn() }, logger: {}, notifier });
    const resultPromise = runner.fire(schedule(), {
      runId: 'run-1', firedAt: 1, signal: new AbortController().signal,
    });

    child.stderr.write('DEBUG log\n'.repeat(7_000));
    const error = Buffer.from('fatal: 连接失败\n');
    child.stderr.write(error.subarray(0, 8));
    child.stderr.write(error.subarray(8));
    child.emit('close', 1);

    await expect(resultPromise).rejects.toThrow('fatal: 连接失败');
    expect(notifier.notify).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ status: 'failed', errorMsg: expect.stringContaining('fatal: 连接失败') }),
    );
    expect(notifier.notify).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ errorMsg: expect.stringMatching(/^[\s\S]{0,1030}$/) }),
    );
  });

  it('delivers the script error tail to Feishu and WeCom', async () => {
    const child = childProcess();
    spawnMock.mockReturnValue(child);
    const sendMarkdownText = vi.fn(async (_owner: string, _text: string) => ({}));
    const publishMarkdown = vi.fn(async (_text: string) => undefined);
    const notifier = new ScheduleNotifier({
      feishuIm: { getOwnerOpenId: () => 'owner', sendMarkdownText } as never,
      wecomGroupPublisher: { publishMarkdown } as never,
      logger: {}, shouldNotifyDesktop: () => false, isRunAlertShownElsewhere: () => false,
    }, {
      getMobileNotifyGeneration: () => 0, isSessionNotificationsMutedSync: () => false,
      showSessionNotification: () => {}, sendMobileSessionNotify: () => {},
    });
    const runner = new ScriptScheduleRunner({ broker: { call: vi.fn() }, logger: {}, notifier });
    const result = runner.fire({ ...schedule(), notify: { desktop: false, feishu: true, wecomGroup: true } }, {
      runId: 'run-1', firedAt: 1, signal: new AbortController().signal,
    });
    child.stderr.write('DEBUG log\n'.repeat(7000) + 'fatal: connection failed\n');
    child.emit('close', 1);
    await expect(result).rejects.toThrow('fatal: connection failed');
    await vi.waitFor(() => expect(publishMarkdown).toHaveBeenCalledOnce());
    expect(sendMarkdownText.mock.calls[0]?.[1]).toContain('fatal: connection failed');
    expect(publishMarkdown.mock.calls[0]?.[0]).toContain('fatal: connection failed');
  });

  it('still notifies when a genuine failure message happens to contain the word "abort" (codex review 三次发现)', async () => {
    const child = childProcess();
    spawnMock.mockReturnValue(child);
    const notifier = { notify: vi.fn(async () => {}) };
    const runner = new ScriptScheduleRunner({ broker: { call: vi.fn() }, logger: {}, notifier });
    const resultPromise = runner.fire(schedule(), {
      runId: 'run-1',
      firedAt: 1,
      signal: new AbortController().signal,
    });

    child.stderr.write('fatal: operation aborted by remote server\n');
    child.emit('close', 1);

    await expect(resultPromise).rejects.toThrow('script exited with code 1');
    await vi.waitFor(() => expect(notifier.notify).toHaveBeenCalledTimes(1));
    expect(notifier.notify).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ status: 'failed' }),
    );
  });

  it('does not crash when the script closes stdin before any frame is written (EPIPE, codex review #966)', async () => {
    const child = childProcess();
    spawnMock.mockReturnValue(child);
    const runner = new ScriptScheduleRunner({ broker: { call: vi.fn() }, logger: {} });
    const resultPromise = runner.fire(schedule(), {
      runId: 'run-1',
      firedAt: 1,
      signal: new AbortController().signal,
    });

    expect(() => child.stdin.emit('error', new Error('EPIPE'))).not.toThrow();

    child.emit('close', 1);
    await expect(resultPromise).rejects.toThrow('script exited with code 1');
  });

  it('drops an unknown script-reported primarySessionId instead of letting it hit the sessions FK (codex review 第九轮)', async () => {
    const child = childProcess();
    spawnMock.mockReturnValue(child);
    const fakeDb = {
      select: () => ({
        from: () => ({
          where: () => ({ limit: () => Promise.resolve([]) }),
        }),
      }),
    };
    const runner = new ScriptScheduleRunner({
      broker: { call: vi.fn() },
      logger: {},
      getDb: () => fakeDb as never,
    });
    const resultPromise = runner.fire(schedule(), {
      runId: 'run-1',
      firedAt: 1,
      signal: new AbortController().signal,
    });

    child.stdout.write(`${JSON.stringify({
      protocol: 'xdt-maker-script/1',
      type: 'complete',
      resultText: 'done',
      primarySessionId: 'sess-typo-does-not-exist',
    })}\n`);
    child.emit('close', 0);

    await expect(resultPromise).resolves.toEqual({ sessionId: '', resultText: 'done' });
  });

  it('keeps a script-reported primarySessionId that exists in the sessions table', async () => {
    const child = childProcess();
    spawnMock.mockReturnValue(child);
    const fakeDb = {
      select: () => ({
        from: () => ({
          where: () => ({ limit: () => Promise.resolve([{ id: 'sess-real' }]) }),
        }),
      }),
    };
    const notifier = { notify: vi.fn(async () => undefined) };
    const onSessionBound = vi.fn(async () => undefined);
    const runner = new ScriptScheduleRunner({
      broker: { call: vi.fn() },
      logger: {},
      getDb: () => fakeDb as never,
      notifier,
    });
    const resultPromise = runner.fire(schedule(), {
      runId: 'run-1',
      firedAt: 1,
      signal: new AbortController().signal,
      onSessionBound,
    });

    child.stdout.write(`${JSON.stringify({
      protocol: 'xdt-maker-script/1',
      type: 'complete',
      resultText: 'done',
      primarySessionId: 'sess-real',
    })}\n`);
    child.emit('close', 0);

    await expect(resultPromise).resolves.toEqual({ sessionId: 'sess-real', resultText: 'done' });
    expect(onSessionBound).toHaveBeenCalledWith('sess-real');
    expect(onSessionBound.mock.invocationCallOrder[0]).toBeLessThan(
      notifier.notify.mock.invocationCallOrder[0],
    );
  });

  it('passes only a minimal non-secret environment to the script child', async () => {
    const child = childProcess();
    spawnMock.mockReturnValue(child);
    const runner = new ScriptScheduleRunner({ broker: { call: vi.fn() }, logger: {} });
    const resultPromise = runner.fire(schedule(), {
      runId: 'run-1',
      firedAt: 1,
      signal: new AbortController().signal,
    });

    child.stdout.write(`${JSON.stringify({
      protocol: 'xdt-maker-script/1',
      type: 'complete',
      resultText: 'done',
    })}\n`);
    child.emit('close', 0);

    await expect(resultPromise).resolves.toEqual({ sessionId: '', resultText: 'done' });
    const options = spawnMock.mock.calls[0]?.[1] as { env?: NodeJS.ProcessEnv };
    expect(options.env).toBeDefined();
    expect(options.env).not.toBe(process.env);
    expect(Object.keys(options.env ?? {})).not.toEqual(
      expect.arrayContaining(['XDT_TEST_TOKEN', 'ATLASSIAN_SECRET', 'API_KEY', 'AUTH_HEADER']),
    );
  });

  it('filters secret-looking names even if they are otherwise allowlisted env vars', () => {
    const env = buildScriptEnv({
      PATH: '/bin',
      HOME: '/home/user',
      USERPROFILE: 'C:\\Users\\X',
      SystemDrive: 'D:',
      ProgramData: 'D:\\ProgramData',
      APPDATA_TOKEN: 'secret',
      PATH_KEY: 'secret',
      XDT_TEST_TOKEN: 'secret',
      ATLASSIAN_SECRET: 'secret',
      API_KEY: 'secret',
      AUTH_HEADER: 'secret',
      RANDOM_SAFE: 'not-allowlisted',
    });

    expect(env).toEqual({
      PATH: '/bin',
      HOME: '/home/user',
      USERPROFILE: 'C:\\Users\\X',
      SystemDrive: 'D:',
      ProgramData: 'D:\\ProgramData',
      CINDY_SCRIPT_PROTOCOL: '1',
      XDT_MAKER_SCRIPT_PROTOCOL: '1',
      PYTHONUTF8: '1',
    });
  });

  it('rejects script schedules without a local project workspace', async () => {
    const runner = new ScriptScheduleRunner({ broker: { call: vi.fn() }, logger: {} });
    await expect(
      runner.fire({ ...schedule(), workspaceKind: 'dialogue', workingDir: undefined }, {
        runId: 'run-1',
        firedAt: 1,
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow('local project workspace');
    expect(spawnMock).not.toHaveBeenCalled();
  });

  describe('bound script owner with permanently gone managed worktree', () => {
    const tempRoots: string[] = [];
    let priorUserDataDir: string;
    let ownerPathSpy: { mockRestore(): void } | null = null;

    afterEach(async () => {
      workingDirectoryRecovery.clear();
      ownerPathSpy?.mockRestore();
      ownerPathSpy = null;
      if (priorUserDataDir) configureUserDataDir(priorUserDataDir);
      await Promise.all(tempRoots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
    });

    it.each([
      { relation: 'separate-project', expectsFallback: true },
      { relation: 'same-worktree', expectsFallback: false },
      { relation: 'worktree-child', expectsFallback: false },
    ] as const)('handles gone owner worktree for $relation', async ({ relation, expectsFallback }) => {
      priorUserDataDir = getUserDataDir();
      const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-script-wt-fallback-'));
      tempRoots.push(tempRoot);
      const ownerRoot = path.join(tempRoot, 'owners', 'owner-1');
      await fs.mkdir(ownerRoot, { recursive: true });
      configureUserDataDir(tempRoot);
      ownerPathSpy = vi.spyOn(appSessionState, 'ownerScopedUserDataPath').mockImplementation((...parts: string[]) =>
        path.join(ownerRoot, ...parts),
      );

      const repoDir = path.join(tempRoot, 'repo');
      const goneWorktree = path.join(repoDir, '.cindy-worktrees', 'gone-task');
      const scriptWorkingDir =
        relation === 'separate-project'
          ? repoDir
          : relation === 'same-worktree'
            ? goneWorktree
            : path.join(goneWorktree, 'packages', 'app');

      const owner = { status: 'active', workingDir: goneWorktree, remoteHostId: null };
      const db = { select: () => ({ from: () => ({ where: () => ({ limit: async () => [owner] }) }) }) };
      getSessionRowSnapshotStrict.mockResolvedValue(owner);
      getManagedWorktreeReadinessForSession.mockResolvedValue('gone');
      executePreRunHookMock.mockResolvedValue({
        decision: 'skip',
        exitCode: 2,
        durationMs: 1,
        stdout: '',
        stderr: '',
        timedOut: false,
      });

      const runner = new ScriptScheduleRunner({
        broker: { call: vi.fn() },
        logger: {},
        getDb: () => db as never,
        scheduler: { pause: vi.fn() } as never,
      });

      const call = runner.fire(
        {
          ...schedule(),
          targetSessionId: `script-owner-${relation}`,
          workingDir: scriptWorkingDir,
          preRunHook: { command: 'node check.mjs' },
        },
        { runId: `run-${relation}`, firedAt: 1, signal: new AbortController().signal },
      );

      if (expectsFallback) {
        await expect(call).resolves.toMatchObject({ skipped: true });
        expect(executePreRunHookMock).toHaveBeenCalledWith(
          expect.objectContaining({ cwd: scriptWorkingDir }),
        );
      } else {
        await expect(call).rejects.toThrow(/worktree could not be restored/i);
        expect(executePreRunHookMock).not.toHaveBeenCalled();
      }
      expect(spawnMock).not.toHaveBeenCalled();
    });

    it.each([
      { status: 'ready' as const, expectsRun: true },
      { status: 'retry' as const, expectsRun: false },
    ])('restores an attached managed worktree before script pre-run hook (status=$status)', async ({ status, expectsRun }) => {
      const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-script-attached-'));
      tempRoots.push(tempRoot);
      const repoDir = path.join(tempRoot, 'repo');
      await fs.mkdir(repoDir, { recursive: true });
      const attachedWorktree = path.join(repoDir, '.cindy-worktrees', 'attached-task');
      const fullOwnerRow: Record<string, unknown> = {
        status: 'active',
        workingDir: repoDir,
        worktreePath: attachedWorktree,
        remoteHostId: null,
        source: null,
        orcaRole: null,
        orcaRemoteLead: null,
      };
      const db = {
        select: (fields: Record<string, string>) => ({
          from: () => ({
            where: () => ({
              limit: async () => [
                Object.fromEntries(Object.entries(fields).map(([key, col]) => [key, fullOwnerRow[col]])),
              ],
            }),
          }),
        }),
      };
      getSessionRowSnapshotStrict.mockResolvedValue(fullOwnerRow);
      ensureAttachedWorktreeReadyForSession.mockResolvedValue(
        status === 'ready' ? { status: 'ready' } : { status: 'retry', worktreePath: attachedWorktree },
      );
      executePreRunHookMock.mockResolvedValue({
        decision: 'skip',
        exitCode: 2,
        durationMs: 1,
        stdout: '',
        stderr: '',
        timedOut: false,
      });

      const runner = new ScriptScheduleRunner({
        broker: { call: vi.fn() },
        logger: {},
        getDb: () => db as never,
        scheduler: { pause: vi.fn() } as never,
      });

      const call = runner.fire(
        {
          ...schedule(),
          targetSessionId: `script-attached-${status}`,
          workingDir: repoDir,
          preRunHook: { command: 'node check.mjs' },
        },
        { runId: `run-attached-${status}`, firedAt: 1, signal: new AbortController().signal },
      );

      if (expectsRun) {
        await expect(call).resolves.toMatchObject({ skipped: true });
        expect(ensureAttachedWorktreeReadyForSession).toHaveBeenCalledWith(`script-attached-${status}`, repoDir);
        expect(executePreRunHookMock).toHaveBeenCalledWith(expect.objectContaining({ cwd: repoDir }));
      } else {
        await expect(call).rejects.toThrow(/worktree could not be restored/i);
        expect(ensureAttachedWorktreeReadyForSession).toHaveBeenCalledWith(`script-attached-${status}`, repoDir);
        expect(executePreRunHookMock).not.toHaveBeenCalled();
      }
      expect(spawnMock).not.toHaveBeenCalled();
    });

    it.each([
      { relation: 'separate-project', expectsFallback: true },
      { relation: 'same-dir', expectsFallback: false },
      { relation: 'child-dir', expectsFallback: false },
    ] as const)('handles missing non-managed owner directory for $relation without mkdir', async ({ relation, expectsFallback }) => {
      priorUserDataDir = getUserDataDir();
      const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-script-ext-fallback-'));
      tempRoots.push(tempRoot);
      const ownerRoot = path.join(tempRoot, 'owners', 'owner-1');
      await fs.mkdir(ownerRoot, { recursive: true });
      configureUserDataDir(tempRoot);
      ownerPathSpy = vi.spyOn(appSessionState, 'ownerScopedUserDataPath').mockImplementation((...parts: string[]) =>
        path.join(ownerRoot, ...parts),
      );

      const separateDir = path.join(tempRoot, 'separate-project');
      await fs.mkdir(separateDir, { recursive: true });
      const missingExternalDir = path.join(tempRoot, 'removed-external-worktree');
      const scriptWorkingDir =
        relation === 'separate-project'
          ? separateDir
          : relation === 'same-dir'
            ? missingExternalDir
            : path.join(missingExternalDir, 'packages', 'app');

      const owner = { status: 'active', workingDir: missingExternalDir, remoteHostId: null };
      const db = { select: () => ({ from: () => ({ where: () => ({ limit: async () => [owner] }) }) }) };
      getSessionRowSnapshotStrict.mockResolvedValue(owner);
      executePreRunHookMock.mockResolvedValue({
        decision: 'skip',
        exitCode: 2,
        durationMs: 1,
        stdout: '',
        stderr: '',
        timedOut: false,
      });

      const runner = new ScriptScheduleRunner({
        broker: { call: vi.fn() },
        logger: {},
        getDb: () => db as never,
        scheduler: { pause: vi.fn() } as never,
      });

      const call = runner.fire(
        {
          ...schedule(),
          targetSessionId: `script-ext-owner-${relation}`,
          workingDir: scriptWorkingDir,
          preRunHook: { command: 'node check.mjs' },
        },
        { runId: `run-ext-${relation}`, firedAt: 1, signal: new AbortController().signal },
      );

      if (expectsFallback) {
        await expect(call).resolves.toMatchObject({ skipped: true });
        expect(executePreRunHookMock).toHaveBeenCalledWith(
          expect.objectContaining({ cwd: scriptWorkingDir }),
        );
      } else {
        await expect(call).rejects.toThrow(/working directory does not exist/i);
        expect(executePreRunHookMock).not.toHaveBeenCalled();
      }
      await expect(fs.stat(missingExternalDir)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(spawnMock).not.toHaveBeenCalled();
    });

    it('diagnoses script spawn ENOENT as missing working directory instead of spawn /bin/sh ENOENT', async () => {
      const missingDir = path.join(os.tmpdir(), `cindy-script-missing-cwd-${process.pid}-${Date.now()}`);
      const child = childProcess();
      spawnMock.mockReturnValue(child);
      const runner = new ScriptScheduleRunner({ broker: { call: vi.fn() }, logger: {} });
      const pending = runner.fire(
        { ...schedule(), workingDir: missingDir },
        { runId: 'run-missing-cwd', firedAt: 1, signal: new AbortController().signal },
      );
      await vi.waitFor(() => expect(spawnMock).toHaveBeenCalled());
      child.emit('error', Object.assign(new Error('spawn /bin/sh ENOENT'), { code: 'ENOENT' }));
      child.emit('close', null);
      await expect(pending).rejects.toThrow(`script spawn failed: working directory does not exist: ${missingDir}`);
    });
  });

});
