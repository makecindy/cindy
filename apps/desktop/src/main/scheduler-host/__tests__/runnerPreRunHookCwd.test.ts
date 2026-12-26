import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentEvent, Maker, Session, SessionSendResult } from '@cindy/maker-core';
import type { FireContext, Logger, Notifier, Schedule } from '@cindy/maker-scheduler';
import * as appSessionState from '../../appSessionState.js';
import * as dialogueRecoveryWorkspace from '../../maker-ipc/dialogueRecoveryWorkspace.js';
import { worktreeConversationFallbackDir } from '../../maker-ipc/workingDirectoryRecovery.js';
import { workingDirectoryRecovery } from '../../maker-ipc/workingDirectoryRecovery.desktop.js';
import { configureUserDataDir, getUserDataDir } from '../../userDataPath.js';

const mocks = vi.hoisted(() => ({
  executePreRunHook: vi.fn(),
  formatPreRunHookFailure: vi.fn(() => 'pre-run hook failed with exit code 1'),
  buildSkipResultText: vi.fn(() => 'skipped'),
  createMessage: vi.fn(),
  getSessionRowSnapshot: vi.fn(),
  restoreArchivedSessionForSend: vi.fn(),
  getManagedWorktreeReadinessForSession: vi.fn(),
  ensureAttachedWorktreeReadyForSession: vi.fn(async (): Promise<{ status: 'ready' } | { status: 'retry'; worktreePath?: string }> => ({ status: 'ready' })),
  ensureDialogueWorkspaceDir: vi.fn(),
  wireSessionToIpc: vi.fn(),
  resolveWorkingDir: vi.fn(),
  backfillSessionMeta: vi.fn(),
}));

vi.mock('../pre-run-hook', () => ({
  executePreRunHook: mocks.executePreRunHook,
  formatPreRunHookFailure: mocks.formatPreRunHookFailure,
  buildSkipResultText: mocks.buildSkipResultText,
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
  ensureAttachedWorktreeReadyForSession: mocks.ensureAttachedWorktreeReadyForSession,
}));
vi.mock('../../localDb/dialogueWorkspace', () => ({
  ensureDialogueWorkspaceDir: mocks.ensureDialogueWorkspaceDir,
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

import { MakerScheduleRunner } from '../runner.desktop';
import { resolveNeutralPreRunHookCwd, type MakerScheduleRunnerDeps } from '../runner';
import type { PreRunHookInput } from '../pre-run-hook';
import { MainProcessWorkdirProbeClient } from '../../workdir-probe-host/MainProcessWorkdirProbeClient';

function baseSchedule(overrides: Partial<Schedule> = {}): Schedule {
  return {
    id: 'schedule-1',
    name: 'hook task',
    prompt: 'do the thing',
    jobType: 'prompt',
    source: 'user',
    kind: 'cron',
    cronExpr: '*/10 * * * *',
    timezone: 'Asia/Shanghai',
    recurring: true,
    manual: false,
    agentKind: 'codex',
    workspaceKind: 'project',
    useWorktree: false,
    notify: { desktop: true, feishu: false },
    status: 'active',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    preRunHook: { command: 'node scripts/check.mjs' },
    ...overrides,
  };
}

function createFireContext(): FireContext {
  return {
    runId: 'run-1',
    firedAt: 1_700_000_000_100,
    signal: new AbortController().signal,
    onPreRunHookCompleted: vi.fn(async () => undefined),
  };
}

function createRunner(
  getSessionMeta: Maker['getSessionMeta'],
  options: Pick<MakerScheduleRunnerDeps, 'onPreRunHookReport' | 'hookEnv'> = {},
) {
  const notifier: Notifier = { notify: vi.fn(async () => undefined) };
  const logger: Logger = { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() };
  const maker = {
    createSession: vi.fn(),
    getSession: vi.fn(() => undefined),
    getSessionMeta,
    isSessionAlive: vi.fn(() => false),
    closeSession: vi.fn(async () => undefined),
    recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
  } as unknown as Maker;
  const runner = new MakerScheduleRunner({
    maker,
    getDb: () => ({}) as never,
    notifier,
    logger,
    ...options,
  });
  return { runner, maker, notifier };
}

describe('MakerScheduleRunner pre-run hook cwd 解析', () => {
  it.each(['deleted'])('stops a %s heartbeat before running any hook', async (status) => {
    mocks.getSessionRowSnapshot.mockResolvedValueOnce({ status });
    const { runner, notifier } = createRunner(vi.fn() as never);
    const pause = vi.fn(async () => undefined);
    runner.attachScheduler({ pause } as never);
    const result = await runner.fire(baseSchedule({ targetSessionId: 'retired-session' }), createFireContext());
    expect(result).toMatchObject({ skipped: true });
    expect(pause).toHaveBeenCalledWith('schedule-1', { exemptRunId: 'run-1' });
    expect(mocks.executePreRunHook).not.toHaveBeenCalled();
    expect(notifier.notify).not.toHaveBeenCalled();
  });
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getSessionRowSnapshot.mockReset();
    mocks.restoreArchivedSessionForSend.mockReset();
    mocks.getManagedWorktreeReadinessForSession.mockResolvedValue('ready');
    mocks.executePreRunHook.mockResolvedValue({
      status: 'skipped',
      decision: 'skip',
      exitCode: 2,
      timedOut: false,
      spawnError: undefined,
      durationMs: 5,
      stdout: '',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      aborted: false,
    });
    mocks.buildSkipResultText.mockReturnValue('skipped');
  });

  it.each([false, true])('restores the same archived task and its worktree before the hook (persistent=%s)', async (persistentSession) => {
    const target = { status: 'archived', workingDir: '/repo/.cindy-worktrees/task' };
    mocks.getSessionRowSnapshot.mockImplementation(async () => ({ ...target }));
    mocks.restoreArchivedSessionForSend.mockImplementation(async () => { target.status = 'active'; });
    mocks.getManagedWorktreeReadinessForSession.mockImplementation(async () => {
      expect(target.status).toBe('active');
      return 'ready';
    });
    mocks.executePreRunHook.mockImplementation(async () => {
      expect(target.status).toBe('active');
      expect(mocks.getManagedWorktreeReadinessForSession).toHaveBeenCalledWith('owner', target.workingDir);
      return { decision: 'skip', exitCode: 2 };
    });
    const { runner, maker } = createRunner(vi.fn(async () => ({ workDir: target.workingDir })) as never);
    const pause = vi.fn();
    const update = vi.fn();
    runner.attachScheduler({ pause, update } as never);
    await expect(runner.fire(baseSchedule({ targetSessionId: 'owner', persistentSession }), createFireContext()))
      .resolves.toMatchObject({ skipped: true });
    expect(target.status).toBe('active');
    expect(pause).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(maker.createSession).not.toHaveBeenCalled();
  });

  it.each([
    { source: 'bot' },
    { orcaRole: 'worker' },
    { orcaRemoteLead: '{"leadSessionId":"lead"}' },
    { source: 'review' },
  ])('retires an archived managed target before hooks: %j', async (managed) => {
    const target = { status: 'archived', ...managed };
    mocks.getSessionRowSnapshot.mockResolvedValue(target);
    const { runner, maker } = createRunner(vi.fn() as never);
    const pause = vi.fn();
    runner.attachScheduler({ pause } as never);
    await expect(runner.fire(baseSchedule({ targetSessionId: 'owner' }), createFireContext()))
      .resolves.toMatchObject({ skipped: true });
    expect(pause).toHaveBeenCalledWith('schedule-1', { exemptRunId: 'run-1' });
    expect(target.status).toBe('archived');
    expect(mocks.restoreArchivedSessionForSend).not.toHaveBeenCalled();
    expect(mocks.executePreRunHook).not.toHaveBeenCalled();
    expect(maker.createSession).not.toHaveBeenCalled();
  });

  it('does not run the hook with an unrestored worktree snapshot', async () => {
    const target = { status: 'archived', workingDir: '/repo/.cindy-worktrees/task' };
    mocks.getSessionRowSnapshot.mockImplementation(async () => ({ ...target }));
    mocks.restoreArchivedSessionForSend.mockImplementation(async () => { target.status = 'active'; });
    mocks.getManagedWorktreeReadinessForSession.mockResolvedValue('retry');
    const { runner } = createRunner(vi.fn(async () => ({ workDir: target.workingDir })) as never);
    await expect(runner.fire(baseSchedule({ targetSessionId: 'owner' }), createFireContext()))
      .rejects.toThrow(/worktree/i);
    expect(mocks.executePreRunHook).not.toHaveBeenCalled();
  });

  it('restores a hibernated attached worktree before running a scheduled hook on the repo directory', async () => {
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-runner-attached-repo-'));
    try {
      const worktreePath = path.join(repoDir, '.cindy-worktrees', 'attached-task');
      mocks.getSessionRowSnapshot.mockResolvedValue({
        status: 'active',
        workingDir: repoDir,
        worktreePath,
      });
      mocks.ensureAttachedWorktreeReadyForSession.mockResolvedValueOnce({ status: 'retry', worktreePath });
      const { runner } = createRunner(vi.fn(async () => ({ workDir: repoDir })) as never);
      await expect(runner.fire(baseSchedule({ targetSessionId: 'owner', workingDir: repoDir }), createFireContext()))
        .rejects.toThrow(/worktree/i);
      expect(mocks.ensureAttachedWorktreeReadyForSession).toHaveBeenCalledWith('owner', repoDir);
      expect(mocks.executePreRunHook).not.toHaveBeenCalled();

      mocks.ensureAttachedWorktreeReadyForSession.mockResolvedValueOnce({ status: 'ready' });
      const result = await runner.fire(baseSchedule({ targetSessionId: 'owner', workingDir: repoDir }), createFireContext());
      expect(result.skipped).toBe(true);
      expect(mocks.executePreRunHook).toHaveBeenCalledWith(
        expect.objectContaining({ cwd: repoDir }),
      );
    } finally {
      await fs.rm(repoDir, { recursive: true, force: true });
    }
  });

  it.each([
    { kind: 'archived while acquiring its route lock', admittedStatus: 'active' },
    { kind: 'already archived when admitted', admittedStatus: 'archived' },
  ])('restores a managed target $kind and reports when it was archived', async ({ admittedStatus }) => {
    const workingDir = '/repo/.cindy-worktrees/task';
    const target: { status: string; workingDir: string; archivedAt: number | null } =
      { status: 'archived', workingDir, archivedAt: 4_242 };
    mocks.getSessionRowSnapshot
      .mockImplementationOnce(async () => ({ ...target, status: admittedStatus }))
      .mockImplementation(async () => ({ ...target }));
    mocks.restoreArchivedSessionForSend.mockImplementation(async () => {
      Object.assign(target, { status: 'active', archivedAt: null });
    });
    const onTargetRestoredFromArchive = vi.fn();
    const { runner } = createRunner(vi.fn(async () => ({ workDir: workingDir })) as never);
    await expect(runner.fire(
      baseSchedule({ targetSessionId: 'owner' }),
      { ...createFireContext(), onTargetRestoredFromArchive },
    )).resolves.toMatchObject({ skipped: true });
    expect(mocks.restoreArchivedSessionForSend).toHaveBeenCalledOnce();
    expect(mocks.restoreArchivedSessionForSend).toHaveBeenCalledWith('owner', expect.objectContaining({ routeLockHeld: true }));
    expect(onTargetRestoredFromArchive).toHaveBeenCalledOnce();
    expect(onTargetRestoredFromArchive).toHaveBeenCalledWith('owner', 4_242);
    expect(mocks.getManagedWorktreeReadinessForSession).toHaveBeenCalledWith('owner', workingDir);
    expect(mocks.executePreRunHook).toHaveBeenCalledOnce();
    expect(target.status).toBe('active');
  });

  it.each(['cancelled', 'manually restored'])('does not claim a restore if %s during the locked read', async (change) => {
    const workingDir = '/repo/.cindy-worktrees/task';
    const controller = new AbortController();
    mocks.getSessionRowSnapshot.mockResolvedValueOnce({ status: 'archived', workingDir, archivedAt: 500 })
      .mockImplementation(async () => {
        if (change === 'cancelled') controller.abort();
        return { status: change === 'cancelled' ? 'archived' : 'active', workingDir };
      });
    const onTargetRestoredFromArchive = vi.fn();
    const { runner } = createRunner(vi.fn(async () => ({ workDir: workingDir })) as never);
    const run = runner.fire(baseSchedule({ targetSessionId: 'owner' }), {
      ...createFireContext(), signal: controller.signal, onTargetRestoredFromArchive,
    });
    if (change === 'cancelled') await expect(run).rejects.toThrow(/abort/i);
    else await expect(run).resolves.toMatchObject({ skipped: true });
    expect(mocks.executePreRunHook).toHaveBeenCalledTimes(change === 'cancelled' ? 0 : 1);
    expect(mocks.restoreArchivedSessionForSend).not.toHaveBeenCalled();
    expect(onTargetRestoredFromArchive).not.toHaveBeenCalled();
  });

  it('fails without restoring files when a managed target becomes deleted while acquiring its route lock', async () => {
    const workingDir = '/repo/.cindy-worktrees/task';
    mocks.getSessionRowSnapshot.mockResolvedValueOnce({ status: 'active', workingDir })
      .mockResolvedValue({ status: 'deleted', workingDir });
    const { runner } = createRunner(vi.fn() as never);
    await expect(runner.fire(baseSchedule({ targetSessionId: 'owner' }), createFireContext()))
      .rejects.toThrow(/unavailable/i);
    expect(mocks.restoreArchivedSessionForSend).not.toHaveBeenCalled();
    expect(mocks.getManagedWorktreeReadinessForSession).not.toHaveBeenCalled();
    expect(mocks.executePreRunHook).not.toHaveBeenCalled();
  });

  it('fails when restoring an already-archived managed target leaves it archived', async () => {
    const workingDir = '/repo/.cindy-worktrees/task';
    mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'archived', workingDir });
    const { runner } = createRunner(vi.fn() as never);
    await expect(runner.fire(baseSchedule({ targetSessionId: 'owner' }), createFireContext()))
      .rejects.toThrow(/unavailable/i);
    expect(mocks.restoreArchivedSessionForSend).toHaveBeenCalledTimes(1);
    expect(mocks.getManagedWorktreeReadinessForSession).not.toHaveBeenCalled();
    expect(mocks.executePreRunHook).not.toHaveBeenCalled();
  });

  it('no change starts no model and emits no chat or completion notification', async () => {
    const { runner, maker, notifier } = createRunner(vi.fn(async () => null) as never);
    const context = createFireContext();
    const result = await runner.fire(baseSchedule({ silentWhenIdle: true }), context);
    expect(result.skipped).toBe(true);
    expect(maker.createSession).not.toHaveBeenCalled();
    expect(mocks.createMessage).not.toHaveBeenCalled();
    expect(notifier.notify).not.toHaveBeenCalled();
    expect(context.onPreRunHookCompleted).toHaveBeenCalledOnce();
  });

  it('heartbeat 任务(workingDir 空)→ 先解析绑定会话 meta.workDir 再跑 hook', async () => {
    const getSessionMeta = vi.fn(async () => ({ workDir: '/bound/project' }) as never);
    const { runner } = createRunner(getSessionMeta as never);

    const result = await runner.fire(
      baseSchedule({ targetSessionId: 'sess-bound', workingDir: undefined }),
      createFireContext(),
    );

    expect(result.skipped).toBe(true);
    expect(result.sessionId).toBe('');
    expect(getSessionMeta).toHaveBeenCalledWith('sess-bound');
    expect(mocks.executePreRunHook).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: '/bound/project',
        stdinPayload: expect.objectContaining({ workingDir: '/bound/project' }),
      }),
    );
  });

  it('heartbeat 任务带过期 workingDir(改绑前的 project 目录)→ 仍以会话 meta.workDir 为准', async () => {
    const getSessionMeta = vi.fn(async () => ({ workDir: '/bound/project' }) as never);
    const { runner } = createRunner(getSessionMeta as never);

    await runner.fire(
      baseSchedule({ targetSessionId: 'sess-bound', workingDir: '/stale/project' }),
      createFireContext(),
    );

    expect(mocks.executePreRunHook).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: '/bound/project' }),
    );
  });

  it('批准快照中的执行目录变化时，在运行前拒绝前置命令', async () => {
    const getSessionMeta = vi.fn(async () => ({ workDir: '/changed/project' }) as never);
    const { runner } = createRunner(getSessionMeta as never);

    await expect(
      runner.fire(
        baseSchedule({ targetSessionId: 'sess-bound', workingDir: undefined }),
        { ...createFireContext(), expectedPreRunWorkingDir: '/approved/project' },
      ),
    ).rejects.toThrow(/execution directory changed/i);

    expect(mocks.executePreRunHook).not.toHaveBeenCalled();
  });

  it('heartbeat meta 读取失败 → 回落原值(undefined),hook 仍按结果协议执行', async () => {
    const getSessionMeta = vi.fn(async () => {
      throw new Error('session missing');
    });
    const { runner } = createRunner(getSessionMeta as never);

    const result = await runner.fire(
      baseSchedule({ targetSessionId: 'sess-gone', workingDir: undefined }),
      createFireContext(),
    );

    expect(result.skipped).toBe(true);
    expect(mocks.executePreRunHook).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: undefined }),
    );
  });

  it.each([
    { status: 'aborted', decision: 'block', aborted: true },
    { status: 'aborted', decision: 'skip', aborted: false },
    { status: 'skipped', decision: 'skip', aborted: true },
  ])('hook cancellation takes precedence over decision: %j', async (outcome) => {
    mocks.executePreRunHook.mockResolvedValue({
      ...outcome,
      exitCode: null,
      timedOut: false,
      spawnError: undefined,
      durationMs: 300,
      stdout: '',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
    });
    const { runner, maker } = createRunner(vi.fn(async () => null) as never);

    await expect(
      runner.fire(baseSchedule({ workingDir: '/repo/project' }), createFireContext()),
    ).rejects.toThrow(/aborted/i);
    expect(maker.createSession).not.toHaveBeenCalled();
  });

  it('hook 异常会持久化结果并在创建 session 前阻止执行', async () => {
    const hookResult = {
      status: 'failed' as const,
      decision: 'block' as const,
      exitCode: 1,
      timedOut: false,
      aborted: false,
      durationMs: 8,
      stdout: '',
      stderr: 'syntax error',
      stdoutTruncated: false,
      stderrTruncated: false,
    };
    mocks.executePreRunHook.mockResolvedValue(hookResult);
    const { runner, maker, notifier } = createRunner(vi.fn(async () => null) as never);
    const ctx = createFireContext();

    await expect(
      runner.fire(baseSchedule({ workingDir: '/repo/project' }), ctx),
    ).rejects.toThrow(/pre-run hook failed/i);

    const diagnosed = { ...hookResult, precheckContext: { script: 'check.mjs', code: 'exit 1' } };
    expect(ctx.onPreRunHookCompleted).toHaveBeenCalledWith(diagnosed);
    expect(maker.createSession).not.toHaveBeenCalled();
    expect(notifier.notify).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'schedule-1' }),
      expect.objectContaining({
        status: 'failed', errorMsg: expect.stringMatching(/pre-run hook/), preRunHookResult: diagnosed,
      }),
    );
  });

  it.each(['user', 'project'] as const)('显式 workingDir 任务 (%s) → 直接用任务目录,不查 session meta', async (source) => {
    const getSessionMeta = vi.fn(async () => null);
    const { runner } = createRunner(getSessionMeta as never);

    await runner.fire(
      baseSchedule({ workingDir: '/repo/project', source }),
      createFireContext(),
    );

    expect(getSessionMeta).not.toHaveBeenCalled();
    expect(mocks.executePreRunHook).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: '/repo/project',
        stdinPayload: expect.objectContaining({ workingDir: '/repo/project' }),
      }),
    );
  });

  it('passes the host trigger to the hook input only when the run was triggered', async () => {
    const { runner } = createRunner(vi.fn(async () => null) as never);
    const trigger = { kind: 'watch' as const, source: 'pr-status', detail: 'https://github.com/o/r/pull/1' };
    await runner.fire(baseSchedule({ workingDir: '/repo/project' }), { ...createFireContext(), trigger });
    await runner.fire(baseSchedule({ workingDir: '/repo/project' }), createFireContext());
    const payloads = mocks.executePreRunHook.mock.calls.map(([options]) => (options as { stdinPayload: Record<string, unknown> }).stdinPayload);
    expect(payloads[0]).toMatchObject({ trigger });
    expect(payloads[1]).not.toHaveProperty('trigger');
  });

  it.each(['timer', 'pr-status'] as const)('delivers PR terminal reports during a busy Worker %s fire and defers the agent turn', async (source) => {
    const sessionId = 'busy-worker';
    const prUrl = 'https://github.com/o/r/pull/42';
    const launcher = path.join(os.tmpdir(), 'cindy-github--pr', 'scripts', 'pr-node.cjs');
    const schedule = baseSchedule({
      targetSessionId: sessionId,
      prTrigger: { url: prUrl, change: 'any' },
      preRunHook: { command: `node "${launcher}" pr-heartbeat-gate.mjs ${prUrl}` },
    });
    const report = { type: 'pr.merged', summary: 'PR #42 merged', occurredAt: 1_700_000_000_100 };
    const onPreRunHookReport = vi.fn(async () => undefined);
    mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', orcaRole: 'worker' });
    mocks.executePreRunHook.mockImplementation(async ({ env }: PreRunHookInput) => {
      await fs.writeFile(env!.CINDY_REPORT_FILE!, JSON.stringify(report));
      return {
        status: 'passed', decision: 'run', exitCode: 0, stdout: 'terminal', stderr: '',
        aborted: false, timedOut: false, durationMs: 5, stdoutTruncated: false, stderrTruncated: false,
      };
    });
    const { runner, maker } = createRunner(vi.fn(), { onPreRunHookReport, hookEnv: () => ({}) });
    vi.mocked(maker.getSession).mockReturnValue({ isTurnRunning: () => true } as never);
    const ctx = createFireContext();
    if (source === 'pr-status') ctx.trigger = { kind: 'watch', source, detail: prUrl };

    await expect(runner.fire(schedule, ctx)).resolves.toMatchObject({
      deferred: true, sessionId, deferReason: 'session-running',
    });
    expect(onPreRunHookReport).toHaveBeenCalledExactlyOnceWith(schedule, ctx, report);
    expect(ctx.onPreRunHookCompleted).toHaveBeenCalledOnce();
    expect(maker.createSession).not.toHaveBeenCalled();
    expect(maker.getSessionMeta).not.toHaveBeenCalled();
  });

  it('uses the runner hook and target checks for early PR watch admission', async () => {
    const prUrl = 'https://github.com/o/r/pull/42';
    const launcher = path.join(os.tmpdir(), 'cindy-github--pr', 'scripts', 'pr-node.cjs');
    const schedule = baseSchedule({
      targetSessionId: 'worker',
      prTrigger: { url: prUrl, change: 'any' },
      preRunHook: { command: `node "${launcher}" pr-heartbeat-gate.mjs ${prUrl}` },
    });
    const localWorker = { status: 'active', orcaRole: 'worker' };
    mocks.getSessionRowSnapshot.mockResolvedValue(localWorker);
    const { runner } = createRunner(vi.fn(), { onPreRunHookReport: vi.fn(async () => undefined), hookEnv: () => ({}) });

    await expect(runner.canPrecheckBusyPrWatch(schedule)).resolves.toBe(true);
    for (const variant of [
      { ...schedule, effectiveWorkingDir: '/project' },
      { ...schedule, workingDir: '/project' },
      { ...schedule, executionMode: 'script' as const },
      { ...schedule, preRunHook: { command: 'node custom.mjs' } },
    ]) {
      await expect(runner.canPrecheckBusyPrWatch(variant)).resolves.toBe(false);
    }
    for (const target of [
      { ...localWorker, status: 'archived' },
      { ...localWorker, orcaRole: null },
      { ...localWorker, remoteHostId: 'remote' },
    ]) {
      mocks.getSessionRowSnapshot.mockResolvedValue(target);
      await expect(runner.canPrecheckBusyPrWatch(schedule)).resolves.toBe(false);
    }
  });

  it.each(['ordinary task', 'custom Worker check'] as const)('keeps the existing busy check before the hook for a %s', async (target) => {
    const sessionId = 'busy-task';
    const prUrl = 'https://github.com/o/r/pull/42';
    const launcher = path.join(os.tmpdir(), 'cindy-github--pr', 'scripts', 'pr-node.cjs');
    const ordinary = target === 'ordinary task';
    const schedule = baseSchedule({
      targetSessionId: sessionId,
      prTrigger: { url: prUrl, change: 'any' },
      preRunHook: { command: ordinary ? `node "${launcher}" pr-heartbeat-gate.mjs ${prUrl}` : 'node scripts/custom-check.mjs' },
    });
    mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', orcaRole: ordinary ? null : 'worker' });
    const { runner, maker } = createRunner(vi.fn(), { onPreRunHookReport: vi.fn(), hookEnv: () => ({}) });
    vi.mocked(maker.getSession).mockReturnValue({ isTurnRunning: () => true } as never);

    await expect(runner.fire(schedule, createFireContext())).resolves.toMatchObject({
      deferred: true, sessionId, deferReason: 'session-running',
    });
    expect(mocks.executePreRunHook).not.toHaveBeenCalled();
  });

  describe('bound target with permanently gone managed worktree', () => {
    const tempRoots: string[] = [];
    let priorUserDataDir: string;
    let ownerPathSpy: { mockRestore(): void } | null = null;

    async function setupOwnerRoot(): Promise<{ tempRoot: string; ownerRoot: string }> {
      priorUserDataDir = getUserDataDir();
      const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-sched-wt-fallback-'));
      tempRoots.push(tempRoot);
      const ownerRoot = path.join(tempRoot, 'owners', 'owner-1');
      await fs.mkdir(ownerRoot, { recursive: true });
      configureUserDataDir(tempRoot);
      ownerPathSpy = vi.spyOn(appSessionState, 'ownerScopedUserDataPath').mockImplementation((...parts: string[]) =>
        path.join(ownerRoot, ...parts),
      );
      return { tempRoot, ownerRoot };
    }

    afterEach(async () => {
      workingDirectoryRecovery.clear();
      ownerPathSpy?.mockRestore();
      ownerPathSpy = null;
      if (priorUserDataDir) configureUserDataDir(priorUserDataDir);
      await Promise.all(tempRoots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
    });

    it('falls back to the unrestored-worktree conversation workspace for hooks and stays on it in the same runtime', async () => {
      const { tempRoot, ownerRoot } = await setupOwnerRoot();
      const sessionId = 'gone-hook-owner';
      const missingWorktree = path.join(tempRoot, 'repo', '.cindy-worktrees', 'calm-panini');
      const expectedFallback = worktreeConversationFallbackDir(
        path.join(ownerRoot, 'dialogues'),
        sessionId,
        missingWorktree,
      );
      const target = { status: 'active', workingDir: missingWorktree };
      mocks.getSessionRowSnapshot.mockImplementation(async () => ({ ...target }));
      mocks.getManagedWorktreeReadinessForSession.mockResolvedValue('gone');

      const { runner, maker } = createRunner(vi.fn(async () => ({ workDir: missingWorktree })) as never);

      await expect(
        runner.fire(baseSchedule({ targetSessionId: sessionId }), createFireContext()),
      ).resolves.toMatchObject({ skipped: true });
      expect(mocks.executePreRunHook).toHaveBeenCalledWith(
        expect.objectContaining({
          cwd: expectedFallback,
          stdinPayload: expect.objectContaining({ workingDir: expectedFallback }),
        }),
      );
      expect((await fs.stat(expectedFallback)).isDirectory()).toBe(true);
      await expect(fs.stat(missingWorktree)).rejects.toMatchObject({ code: 'ENOENT' });

      await expect(
        runner.fire(baseSchedule({ targetSessionId: sessionId }), createFireContext()),
      ).resolves.toMatchObject({ skipped: true });
      expect(mocks.getManagedWorktreeReadinessForSession).toHaveBeenCalledTimes(1);
      expect(mocks.executePreRunHook).toHaveBeenLastCalledWith(
        expect.objectContaining({ cwd: expectedFallback }),
      );
      expect(maker.createSession).not.toHaveBeenCalled();
    });

    it('starts the bound session in the fallback dir, prepends the recovery note once, and consumes it on accept', async () => {
      const { tempRoot, ownerRoot } = await setupOwnerRoot();
      const sessionId = 'gone-send-owner';
      const missingWorktree = path.join(tempRoot, 'repo', '.cindy-worktrees', 'gone-send');
      const expectedFallback = worktreeConversationFallbackDir(
        path.join(ownerRoot, 'dialogues'),
        sessionId,
        missingWorktree,
      );
      const target = { status: 'active', workingDir: missingWorktree };
      mocks.getSessionRowSnapshot.mockImplementation(async () => ({ ...target }));
      mocks.getManagedWorktreeReadinessForSession.mockResolvedValue('gone');
      mocks.executePreRunHook.mockResolvedValue({
        status: 'passed',
        decision: 'run',
        exitCode: 0,
        timedOut: false,
        aborted: false,
        durationMs: 4,
        stdout: 'changed',
        stderr: '',
        stdoutTruncated: false,
        stderrTruncated: false,
      });

      const sentContents: string[] = [];
      const listeners: Array<(event: AgentEvent) => void> = [];
      const fakeSession = {
        id: sessionId,
        agentKind: 'codex',
        model: 'gpt-6-astra',
        workDir: expectedFallback,
        send: vi.fn(async (msg: { content: string }, opts?: { onAccepted?: () => Promise<void> }): Promise<SessionSendResult> => {
          sentContents.push(msg.content);
          await opts?.onAccepted?.();
          queueMicrotask(() => {
            for (const listener of [...listeners]) listener({ type: 'done', data: {} });
          });
          return { accepted: true };
        }),
        onEvent(listener: (event: AgentEvent) => void) {
          listeners.push(listener);
          return () => {
            const idx = listeners.indexOf(listener);
            if (idx >= 0) listeners.splice(idx, 1);
          };
        },
        abort: vi.fn(async () => undefined),
        close: vi.fn(async () => undefined),
      } as unknown as Session;

      const { runner, maker } = createRunner(
        vi.fn(async () => ({ workDir: missingWorktree, agentKind: 'codex', model: 'gpt-6-astra' })) as never,
      );
      (maker.createSession as ReturnType<typeof vi.fn>).mockResolvedValue(fakeSession);

      const schedule = baseSchedule({ targetSessionId: sessionId, model: 'gpt-6-astra' });
      await runner.fire(schedule, createFireContext());

      expect(maker.createSession).toHaveBeenCalledWith(
        expect.objectContaining({ id: sessionId, workingDir: expectedFallback }),
      );
      expect(sentContents).toHaveLength(1);
      expect(sentContents[0]).toContain('[Working directory recovery]');
      expect(sentContents[0]).toContain(JSON.stringify(missingWorktree));
      expect(sentContents[0]).toContain(JSON.stringify(expectedFallback));

      await runner.fire(schedule, createFireContext());
      expect(sentContents).toHaveLength(2);
      expect(sentContents[1]).not.toContain('[Working directory recovery]');
    });

    it('closes and rebuilds an idle live session on the gone worktree in direct-send mode, and defers while busy', async () => {
      const { tempRoot, ownerRoot } = await setupOwnerRoot();
      const sessionId = 'gone-live-owner';
      const missingWorktree = path.join(tempRoot, 'repo', '.cindy-worktrees', 'gone-live');
      const expectedFallback = worktreeConversationFallbackDir(
        path.join(ownerRoot, 'dialogues'),
        sessionId,
        missingWorktree,
      );
      mocks.getSessionRowSnapshot.mockImplementation(async () => ({
        status: 'active',
        workingDir: missingWorktree,
      }));
      mocks.getManagedWorktreeReadinessForSession.mockResolvedValue('gone');
      mocks.executePreRunHook.mockResolvedValue({
        status: 'passed',
        decision: 'run',
        exitCode: 0,
        timedOut: false,
        aborted: false,
        durationMs: 4,
        stdout: 'changed',
        stderr: '',
        stdoutTruncated: false,
        stderrTruncated: false,
      });

      let staleTurnRunning = true;
      const sentByDir: Array<{ workDir: string; content: string }> = [];
      const makeSession = (workDir: string, isTurnRunning = () => false): Session => {
        const listeners: Array<(event: AgentEvent) => void> = [];
        return {
          id: sessionId,
          agentKind: 'codex',
          model: 'gpt-6-astra',
          workDir,
          remoteHostId: null,
          isTurnRunning,
          send: vi.fn(async (msg: { content: string }, opts?: { onAccepted?: () => Promise<void> }): Promise<SessionSendResult> => {
            sentByDir.push({ workDir, content: msg.content });
            await opts?.onAccepted?.();
            queueMicrotask(() => {
              for (const listener of [...listeners]) listener({ type: 'done', data: {} });
            });
            return { accepted: true };
          }),
          onEvent(listener: (event: AgentEvent) => void) {
            listeners.push(listener);
            return () => {
              const idx = listeners.indexOf(listener);
              if (idx >= 0) listeners.splice(idx, 1);
            };
          },
          abort: vi.fn(async () => undefined),
          close: vi.fn(async () => undefined),
        } as unknown as Session;
      };

      const activeSessions = new Map<string, Session>([
        [sessionId, makeSession(missingWorktree, () => staleTurnRunning)],
      ]);
      const notifier: Notifier = { notify: vi.fn(async () => undefined) };
      const logger: Logger = { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() };
      const closeSession = vi.fn(async (id: string) => {
        activeSessions.delete(id);
      });
      const createSession = vi.fn(async (opts: { id: string; workingDir: string }) => {
        const existing = activeSessions.get(opts.id);
        if (existing) return existing;
        const created = makeSession(opts.workingDir);
        activeSessions.set(opts.id, created);
        return created;
      });
      const maker = {
        createSession,
        getSessionMeta: vi.fn(async () => ({
          workDir: missingWorktree,
          agentKind: 'codex',
          model: 'gpt-6-astra',
        })),
        getSession: vi.fn((id: string) => activeSessions.get(id)),
        isSessionAlive: vi.fn((id: string) => activeSessions.has(id)),
        listActiveSessions: vi.fn(() => [...activeSessions.values()]),
        closeSession,
        recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
      } as unknown as Maker;
      const runner = new MakerScheduleRunner({
        maker,
        getDb: () => ({}) as never,
        notifier,
        logger,
      });

      const schedule = baseSchedule({ targetSessionId: sessionId, model: 'gpt-6-astra' });

      const busyResult = await runner.fire(schedule, createFireContext());
      expect(busyResult).toMatchObject({ deferred: true });
      expect(closeSession).not.toHaveBeenCalled();
      expect(sentByDir).toHaveLength(0);
      expect(workingDirectoryRecovery.peek(sessionId, missingWorktree)).toContain('[Working directory recovery]');

      staleTurnRunning = false;
      await runner.fire(schedule, createFireContext());
      expect(closeSession).toHaveBeenCalledTimes(1);
      expect(closeSession).toHaveBeenCalledWith(sessionId, 'runtime-refresh');
      expect(createSession).toHaveBeenCalledWith(
        expect.objectContaining({ id: sessionId, workingDir: expectedFallback }),
      );
      expect(sentByDir).toHaveLength(1);
      expect(sentByDir[0]!.workDir).toBe(expectedFallback);
      expect(sentByDir[0]!.content).toContain('[Working directory recovery]');

      await runner.fire(schedule, createFireContext());
      expect(closeSession).toHaveBeenCalledTimes(1);
      expect(sentByDir).toHaveLength(2);
      expect(sentByDir[1]!.workDir).toBe(expectedFallback);
      expect(sentByDir[1]!.content).not.toContain('[Working directory recovery]');
    });

    it('fails closed when fallback allocation fails, and checks expectedPreRunWorkingDir against the persisted path', async () => {
      const { tempRoot, ownerRoot } = await setupOwnerRoot();
      const missingWorktree = path.join(tempRoot, 'repo', '.cindy-worktrees', 'gone-fail');
      mocks.getSessionRowSnapshot.mockImplementation(async () => ({ status: 'active', workingDir: missingWorktree }));
      mocks.getManagedWorktreeReadinessForSession.mockResolvedValue('gone');

      const allocSpy = vi.spyOn(dialogueRecoveryWorkspace, 'allocateDialogueRecoveryWorkspace')
        .mockRejectedValueOnce(Object.assign(new Error('disk full'), { code: 'ENOSPC' }));
      const { runner } = createRunner(vi.fn(async () => ({ workDir: missingWorktree })) as never);

      await expect(
        runner.fire(baseSchedule({ targetSessionId: 'gone-alloc-fail' }), createFireContext()),
      ).rejects.toThrow(/worktree could not be restored/i);
      expect(mocks.executePreRunHook).not.toHaveBeenCalled();

      allocSpy.mockRestore();

      const sessionId = 'gone-approval-owner';
      const expectedFallback = worktreeConversationFallbackDir(
        path.join(ownerRoot, 'dialogues'),
        sessionId,
        missingWorktree,
      );
      await expect(
        runner.fire(baseSchedule({ targetSessionId: sessionId }), {
          ...createFireContext(),
          expectedPreRunWorkingDir: path.join(tempRoot, 'other-project'),
        }),
      ).rejects.toThrow(/execution directory changed/i);
      expect(mocks.executePreRunHook).not.toHaveBeenCalled();

      await expect(
        runner.fire(baseSchedule({ targetSessionId: sessionId }), {
          ...createFireContext(),
          expectedPreRunWorkingDir: missingWorktree,
        }),
      ).resolves.toMatchObject({ skipped: true });
      expect(mocks.executePreRunHook).toHaveBeenCalledWith(
        expect.objectContaining({ cwd: expectedFallback }),
      );
    });

    it('remaps a missing cross-instance plugin skill hook path to the active owner projection before running', async () => {
      const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-runner-hook-remap-'));
      try {
        const owner = 'abae59844621cadf5062';
        const skillsRoot = path.join(tempRoot, 'CindyGlobal', 'owners', owner, 'ghost-install-state', 'agent-skills', 'skills');
        const installedScript = path.join(skillsRoot, 'cindy-github--pr', 'scripts', 'pr-node.cjs');
        await fs.mkdir(path.dirname(installedScript), { recursive: true });
        await fs.writeFile(installedScript, '// ok\n', 'utf8');

        const missingFromDev = path.join(
          tempRoot,
          'CindyGlobal-dev2-personal',
          'owners',
          owner,
          'ghost-install-state',
          'agent-skills',
          'skills',
          '_root__cindy-github--pr',
          'scripts',
          'pr-node.cjs',
        );
        const notifier: Notifier = { notify: vi.fn(async () => undefined) };
        const logger: Logger = { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() };
        const maker = {
          createSession: vi.fn(),
          getSessionMeta: vi.fn(async () => null),
          isSessionAlive: vi.fn(() => false),
          closeSession: vi.fn(async () => undefined),
          recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
        } as unknown as Maker;
        const runner = new MakerScheduleRunner({
          maker,
          getDb: () => ({}) as never,
          notifier,
          logger,
          resolvePluginSkillProjection: () => ({
            skillsRoot,
            resolveStoragePart: ({ namespace, ghostId }) =>
              ghostId === 'cindy-github' && namespace === null ? 'cindy-github' : null,
          }),
        });

        await expect(
          runner.fire(
            baseSchedule({
              workingDir: tempRoot,
              preRunHook: { command: `node "${missingFromDev}" pr-heartbeat-gate.mjs https://github.com/o/r/pull/84` },
            }),
            createFireContext(),
          ),
        ).resolves.toMatchObject({ skipped: true });

        const expectedQuoted = process.platform === 'win32'
          ? `"${installedScript}"`
          : `'${installedScript.replace(/'/g, `'\\''`)}'`;
        expect(mocks.executePreRunHook).toHaveBeenCalledWith(
          expect.objectContaining({
            command: `node ${expectedQuoted} pr-heartbeat-gate.mjs https://github.com/o/r/pull/84`,
          }),
        );
      } finally {
        await fs.rm(tempRoot, { recursive: true, force: true });
      }
    });

    it('falls back to a temporary workspace for a missing non-managed directory without mkdir on the original path', async () => {
      const { tempRoot, ownerRoot } = await setupOwnerRoot();
      const sessionId = 'missing-external-dir-owner';
      const missingExternalDir = path.join(tempRoot, 'external-pr-worktree-17037');
      const expectedFallback = worktreeConversationFallbackDir(
        path.join(ownerRoot, 'dialogues'),
        sessionId,
        missingExternalDir,
      );
      mocks.getSessionRowSnapshot.mockImplementation(async () => ({
        status: 'active',
        workingDir: missingExternalDir,
      }));

      const { runner, maker } = createRunner(
        vi.fn(async () => ({ workDir: missingExternalDir })) as never,
      );

      await expect(
        runner.fire(baseSchedule({ targetSessionId: sessionId }), createFireContext()),
      ).resolves.toMatchObject({ skipped: true });

      expect(mocks.executePreRunHook).toHaveBeenCalledWith(
        expect.objectContaining({
          cwd: expectedFallback,
          stdinPayload: expect.objectContaining({ workingDir: expectedFallback }),
        }),
      );
      expect((await fs.stat(expectedFallback)).isDirectory()).toBe(true);
      await expect(fs.stat(missingExternalDir)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(maker.createSession).not.toHaveBeenCalled();

      await fs.mkdir(missingExternalDir, { recursive: true });
      await expect(
        runner.fire(baseSchedule({ targetSessionId: sessionId }), createFireContext()),
      ).resolves.toMatchObject({ skipped: true });
      expect(mocks.executePreRunHook).toHaveBeenLastCalledWith(
        expect.objectContaining({ cwd: expectedFallback }),
      );

      workingDirectoryRecovery.clear();
      await expect(
        runner.fire(baseSchedule({ targetSessionId: sessionId }), createFireContext()),
      ).resolves.toMatchObject({ skipped: true });
      expect(mocks.executePreRunHook).toHaveBeenLastCalledWith(
        expect.objectContaining({ cwd: missingExternalDir }),
      );
    });

    it('keeps expectedPreRunWorkingDir enforcement against the persisted non-managed path and wakes bound sessions in fallback without mkdir', async () => {
      const { tempRoot, ownerRoot } = await setupOwnerRoot();
      const sessionId = 'missing-external-send-owner';
      const missingExternalDir = path.join(tempRoot, 'external-pr-worktree-17058');
      const expectedFallback = worktreeConversationFallbackDir(
        path.join(ownerRoot, 'dialogues'),
        sessionId,
        missingExternalDir,
      );
      mocks.getSessionRowSnapshot.mockImplementation(async () => ({
        status: 'active',
        workingDir: missingExternalDir,
      }));
      mocks.executePreRunHook.mockResolvedValue({
        status: 'passed',
        decision: 'run',
        exitCode: 0,
        timedOut: false,
        aborted: false,
        durationMs: 4,
        stdout: 'ci failed',
        stderr: '',
        stdoutTruncated: false,
        stderrTruncated: false,
      });

      const sentContents: string[] = [];
      const listeners: Array<(event: AgentEvent) => void> = [];
      const fakeSession = {
        id: sessionId,
        agentKind: 'codex',
        model: 'gpt-6-astra',
        workDir: expectedFallback,
        send: vi.fn(async (msg: { content: string }, opts?: { onAccepted?: () => Promise<void> }): Promise<SessionSendResult> => {
          sentContents.push(msg.content);
          await opts?.onAccepted?.();
          queueMicrotask(() => {
            for (const listener of [...listeners]) listener({ type: 'done', data: {} });
          });
          return { accepted: true };
        }),
        onEvent(listener: (event: AgentEvent) => void) {
          listeners.push(listener);
          return () => {
            const idx = listeners.indexOf(listener);
            if (idx >= 0) listeners.splice(idx, 1);
          };
        },
        abort: vi.fn(async () => undefined),
        close: vi.fn(async () => undefined),
      } as unknown as Session;

      const { runner, maker } = createRunner(
        vi.fn(async () => ({ workDir: missingExternalDir, agentKind: 'codex', model: 'gpt-6-astra' })) as never,
      );
      (maker.createSession as ReturnType<typeof vi.fn>).mockResolvedValue(fakeSession);

      await expect(
        runner.fire(baseSchedule({ targetSessionId: sessionId, model: 'gpt-6-astra' }), {
          ...createFireContext(),
          expectedPreRunWorkingDir: path.join(tempRoot, 'different-approved-dir'),
        }),
      ).rejects.toThrow(/execution directory changed/i);
      expect(mocks.executePreRunHook).not.toHaveBeenCalled();

      await runner.fire(baseSchedule({ targetSessionId: sessionId, model: 'gpt-6-astra' }), {
        ...createFireContext(),
        expectedPreRunWorkingDir: missingExternalDir,
      });

      expect(mocks.executePreRunHook).toHaveBeenCalledWith(
        expect.objectContaining({ cwd: expectedFallback }),
      );
      expect(maker.createSession).toHaveBeenCalledWith(
        expect.objectContaining({ id: sessionId, workingDir: expectedFallback }),
      );
      expect(sentContents).toHaveLength(1);
      expect(sentContents[0]).toContain('[Working directory recovery]');
      expect(sentContents[0]).toContain(JSON.stringify(missingExternalDir));
      expect(sentContents[0]).toContain(JSON.stringify(expectedFallback));
      await expect(fs.stat(missingExternalDir)).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('re-reads refreshed remoteHostId and workingDir under route lock so remote targets are not locally recovered', async () => {
      const { tempRoot } = await setupOwnerRoot();
      const sessionId = 'became-remote-owner';
      const missingExternalDir = path.join(tempRoot, 'external-dir-now-remote');
      mocks.getSessionRowSnapshot
        .mockResolvedValueOnce({ status: 'active', workingDir: missingExternalDir, remoteHostId: null })
        .mockResolvedValue({ status: 'active', workingDir: '/remote/only/path', remoteHostId: 'ssh-box' });

      const { runner } = createRunner(
        vi.fn(async () => ({ workDir: '/remote/only/path' })) as never,
      );

      await expect(
        runner.fire(baseSchedule({ targetSessionId: sessionId }), createFireContext()),
      ).resolves.toMatchObject({ skipped: true });

      expect(workingDirectoryRecovery.isFallback(sessionId, '/remote/only/path')).toBe(false);
      expect(workingDirectoryRecovery.isFallback(sessionId, missingExternalDir)).toBe(false);
      expect(mocks.executePreRunHook).toHaveBeenCalledWith(
        expect.objectContaining({ cwd: '/remote/only/path' }),
      );
    });

    it('decouples cwd-independent PR gate hooks from missing bound workdirs on skip and restores target only after exit 0', async () => {
      const savedNodeOptions = process.env.NODE_OPTIONS;
      delete process.env.NODE_OPTIONS;
      try {
      const { tempRoot, ownerRoot } = await setupOwnerRoot();
      const sessionId = 'pr-decoupled-owner';
      const missingExternalDir = path.join(tempRoot, 'removed-pr-worktree-17287');
      const expectedFallback = worktreeConversationFallbackDir(
        path.join(ownerRoot, 'dialogues'),
        sessionId,
        missingExternalDir,
      );
      const prUrl = 'https://github.com/makecindy/cindy/pull/17287';
      const gateLauncher = path.join(tempRoot, 'skills', 'cindy-github--pr', 'scripts', 'pr-node.cjs');
      const prSchedule = baseSchedule({
        targetSessionId: sessionId,
        workingDir: undefined,
        prTrigger: { url: prUrl, change: 'any' },
        preRunHook: { command: `node "${gateLauncher}" pr-heartbeat-gate.mjs ${prUrl}` },
        model: 'gpt-6-astra',
      });
      mocks.getSessionRowSnapshot.mockImplementation(async () => ({
        status: 'active',
        workingDir: missingExternalDir,
        remoteHostId: null,
      }));
      const getSessionMeta = vi.fn(async () => ({
        workDir: missingExternalDir,
        agentKind: 'codex',
        model: 'gpt-6-astra',
      }));
      const { runner, maker } = createRunner(getSessionMeta as never);

      await expect(runner.fire(prSchedule, createFireContext())).resolves.toMatchObject({ skipped: true });
      const skipCall = mocks.executePreRunHook.mock.calls.at(-1)?.[0] as {
        cwd?: string;
        stdinPayload: Record<string, unknown>;
      };
      expect(skipCall.cwd).toBe(os.tmpdir());
      expect(skipCall.stdinPayload).not.toHaveProperty('workingDir');
      expect(getSessionMeta).not.toHaveBeenCalled();
      expect(workingDirectoryRecovery.isFallback(sessionId, missingExternalDir)).toBe(false);
      await expect(fs.stat(expectedFallback)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(fs.stat(missingExternalDir)).rejects.toMatchObject({ code: 'ENOENT' });

      const genericPrSchedule = baseSchedule({
        targetSessionId: sessionId,
        workingDir: undefined,
        prTrigger: { url: prUrl, change: 'any' },
        preRunHook: { command: `node scripts/custom-pr-check.mjs ${prUrl}` },
      });
      await expect(runner.fire(genericPrSchedule, createFireContext())).resolves.toMatchObject({ skipped: true });
      expect(mocks.executePreRunHook).toHaveBeenLastCalledWith(
        expect.objectContaining({ cwd: expectedFallback }),
      );
      expect(maker.createSession).not.toHaveBeenCalled();
      } finally {
        if (savedNodeOptions === undefined) delete process.env.NODE_OPTIONS;
        else process.env.NODE_OPTIONS = savedNodeOptions;
      }
    });

    it('re-validates decoupled PR target admission after hook exit 0 before restoring or waking the bound session', async () => {
      const savedNodeOptions = process.env.NODE_OPTIONS;
      delete process.env.NODE_OPTIONS;
      try {
      const { tempRoot } = await setupOwnerRoot();
      const sessionId = 'pr-decoupled-retired-mid-hook';
      const missingExternalDir = path.join(tempRoot, 'removed-pr-worktree-mid-hook');
      const prUrl = 'https://github.com/makecindy/cindy/pull/17288';
      const gateLauncher = path.join(tempRoot, 'skills', 'cindy-github--pr', 'scripts', 'pr-node.cjs');
      let targetRow: Record<string, unknown> = {
        status: 'active',
        workingDir: missingExternalDir,
        remoteHostId: null,
      };
      mocks.getSessionRowSnapshot.mockImplementation(async () => ({ ...targetRow }));
      mocks.executePreRunHook.mockImplementation(async () => {
        targetRow = {
          status: 'active',
          workingDir: missingExternalDir,
          remoteHostId: 'moved-to-remote-host',
        };
        return {
          status: 'passed',
          decision: 'run',
          exitCode: 0,
          timedOut: false,
          aborted: false,
          durationMs: 5,
          stdout: 'event',
          stderr: '',
          stdoutTruncated: false,
          stderrTruncated: false,
        };
      });
      const { runner, maker } = createRunner(vi.fn(async () => ({ workDir: missingExternalDir })) as never);
      const prSchedule = baseSchedule({
        targetSessionId: sessionId,
        workingDir: undefined,
        primaryHostKey: 'primary-host',
        prTrigger: { url: prUrl, change: 'any' },
        preRunHook: { command: `node "${gateLauncher}" pr-heartbeat-gate.mjs ${prUrl}` },
      });

      await expect(runner.fire(prSchedule, createFireContext())).resolves.toMatchObject({ skipped: true });
      expect(workingDirectoryRecovery.isFallback(sessionId, missingExternalDir)).toBe(false);
      expect(maker.createSession).not.toHaveBeenCalled();
      } finally {
        if (savedNodeOptions === undefined) delete process.env.NODE_OPTIONS;
        else process.env.NODE_OPTIONS = savedNodeOptions;
      }
    });

    it('bounds and deduplicates neutral hook cwd stat probes across aborted and timed-out callers', async () => {
      const client = new MainProcessWorkdirProbeClient({
        log: { warn: vi.fn() },
        maxInFlight: 2,
      });
      const runBounded = client.runBounded.bind(client);
      const pendingResolvers: Array<() => void> = [];
      let statCalls = 0;
      const hungStat = () => {
        statCalls += 1;
        return new Promise<{ isDirectory(): boolean }>((resolve) => {
          pendingResolvers.push(() => resolve({ isDirectory: () => true }));
        });
      };

      try {
        for (let batch = 0; batch < 3; batch += 1) {
          const controller = new AbortController();
          const pending = Promise.all(
            Array.from({ length: 8 }, () =>
              resolveNeutralPreRunHookCwd(controller.signal, {
                candidateDir: '/mnt/hung-tmpdir',
                fallbackDir: '/fallback/home',
                timeoutMs: 25,
                statDir: hungStat,
                runBounded,
              }),
            ),
          );
          controller.abort();
          const resolved = await pending;
          expect(resolved).toEqual(Array(8).fill('/fallback/home'));
        }
        expect(statCalls).toBe(1);

        const distinct = await Promise.all([
          resolveNeutralPreRunHookCwd(undefined, {
            candidateDir: '/mnt/hung-tmpdir-a',
            fallbackDir: '/fallback/home',
            timeoutMs: 25,
            statDir: hungStat,
            runBounded,
          }),
          resolveNeutralPreRunHookCwd(undefined, {
            candidateDir: '/mnt/hung-tmpdir-b',
            fallbackDir: '/fallback/home',
            timeoutMs: 25,
            statDir: hungStat,
            runBounded,
          }),
          resolveNeutralPreRunHookCwd(undefined, {
            candidateDir: '/mnt/hung-tmpdir-c',
            fallbackDir: '/fallback/home',
            timeoutMs: 25,
            statDir: hungStat,
            runBounded,
          }),
        ]);
        expect(distinct).toEqual(['/fallback/home', '/fallback/home', '/fallback/home']);
        expect(statCalls).toBeLessThanOrEqual(2);
      } finally {
        for (const release of pendingResolvers) release();
        client.dispose();
      }
    });
  });

  describe('delivery preparation ordering relative to pre-run hook', () => {
    it.each(['skip', 'block', 'slot-deferred'] as const)(
      'does not resolve Cindy group or Feishu delivery before pre-run hook passes (%s)',
      async (outcome) => {
        const cindyDelivery = await import('../cindyGroupDelivery.js');
        const feishuDelivery = await import('../feishuDelivery.js');
        const groupTargetSpy = vi.spyOn(cindyDelivery, 'scheduledCindyGroupTarget');
        const beginGroupSpy = vi.spyOn(cindyDelivery, 'beginScheduledCindyGroupDelivery');
        const feishuTargetSpy = vi.spyOn(feishuDelivery, 'scheduledFeishuTarget');
        const beginFeishuSpy = vi.spyOn(feishuDelivery, 'beginScheduledFeishuDelivery');
        try {
          mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', workingDir: '/repo' });
          mocks.executePreRunHook.mockResolvedValueOnce({
            status: outcome === 'skip' ? 'skipped' : outcome === 'block' ? 'failed' : 'passed',
            decision: outcome === 'skip' ? 'skip' : outcome === 'block' ? 'block' : 'run',
            exitCode: outcome === 'skip' ? 2 : outcome === 'block' ? 1 : 0,
            timedOut: false,
            spawnError: undefined,
            durationMs: 5,
            stdout: '',
            stderr: '',
            stdoutTruncated: false,
            stderrTruncated: false,
            aborted: false,
          });
          const { runner } = createRunner(vi.fn(async () => ({ workDir: '/repo' })) as never);
          runner.attachScheduler({ get: async () => null } as never);
          const schedule = baseSchedule({ targetSessionId: 'target-session-1', persistentSession: true });
          const ctx: FireContext = {
            ...createFireContext(),
            acquireExecutionSlot: outcome === 'slot-deferred' ? () => false : () => true,
          };

          if (outcome === 'block') {
            await expect(runner.fire(schedule, ctx)).rejects.toThrow(/pre-run hook failed/);
          } else {
            const result = await runner.fire(schedule, ctx);
            expect(result).toMatchObject(outcome === 'skip' ? { skipped: true } : { deferred: true, deferReason: 'concurrency-gate' });
          }

          expect(mocks.executePreRunHook).toHaveBeenCalledTimes(1);
          expect(groupTargetSpy).not.toHaveBeenCalled();
          expect(beginGroupSpy).not.toHaveBeenCalled();
          expect(feishuTargetSpy).not.toHaveBeenCalled();
          expect(beginFeishuSpy).not.toHaveBeenCalled();
        } finally {
          groupTargetSpy.mockRestore();
          beginGroupSpy.mockRestore();
          feishuTargetSpy.mockRestore();
          beginFeishuSpy.mockRestore();
        }
      },
    );

    it('resolves Cindy group delivery after pre-run hook passes and aborts promptly if signal fires while pending', async () => {
      const cindyDelivery = await import('../cindyGroupDelivery.js');
      const order: string[] = [];
      let releaseGroupProbe!: () => void;
      const probeStarted = new Promise<void>((resolve) => {
        releaseGroupProbe = resolve;
      });
      const groupTargetSpy = vi.spyOn(cindyDelivery, 'scheduledCindyGroupTarget').mockImplementation(async () => {
        order.push('group-target');
        releaseGroupProbe();
        return await new Promise<null>(() => {});
      });
      try {
        mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'active', workingDir: '/repo' });
        mocks.executePreRunHook.mockImplementationOnce(async () => {
          order.push('pre-run-hook');
          return {
            status: 'passed',
            decision: 'run',
            exitCode: 0,
            timedOut: false,
            spawnError: undefined,
            durationMs: 5,
            stdout: '',
            stderr: '',
            stdoutTruncated: false,
            stderrTruncated: false,
            aborted: false,
          };
        });
        const { runner } = createRunner(vi.fn(async () => ({ workDir: '/repo' })) as never);
        runner.attachScheduler({ get: async () => null } as never);
        const controller = new AbortController();
        const schedule = baseSchedule({ targetSessionId: 'target-session-2', persistentSession: true });
        const fire = runner.fire(schedule, {
          ...createFireContext(),
          signal: controller.signal,
          acquireExecutionSlot: () => true,
        });

        await probeStarted;
        expect(order).toEqual(['pre-run-hook', 'group-target']);
        controller.abort();
        await expect(fire).rejects.toThrow(/aborted before delivery preparation/);
      } finally {
        groupTargetSpy.mockRestore();
      }
    });
  });
});
