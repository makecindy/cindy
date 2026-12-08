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
  rewindPersistedUserMessageAfterClear: vi.fn(async () => undefined),
}));
vi.mock('../../localDb/ipc/sessions.js', () => ({
  getSessionRowSnapshot: mocks.getSessionRowSnapshot,
  getSessionRowSnapshotStrict: mocks.getSessionRowSnapshot,
  getSessionFsSnapshot: mocks.getSessionRowSnapshot,
  restoreArchivedSessionForSend: mocks.restoreArchivedSessionForSend,
  touchUserSendInDb: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../worktree/restore', () => ({
  getManagedWorktreeReadinessForSession: mocks.getManagedWorktreeReadinessForSession,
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

import { clearAllSessionProviders } from '../../maker-host/session-provider-store.js';
import { ScheduledModelSelectionBusyError } from '../../maker-ipc/scheduledModelSelection';
import { MakerScheduleRunner } from '../runner.desktop';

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

function createRunner(getSessionMeta: Maker['getSessionMeta']) {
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
    clearAllSessionProviders();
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

  it.each([false, true])('keeps an archived task archived when pre-run hook skips while ensuring its worktree is ready (persistent=%s)', async (persistentSession) => {
    const target = { status: 'archived', workingDir: '/repo/.cindy-worktrees/task' };
    mocks.getSessionRowSnapshot.mockImplementation(async () => ({ ...target }));
    mocks.restoreArchivedSessionForSend.mockImplementation(async () => { target.status = 'active'; });
    mocks.getManagedWorktreeReadinessForSession.mockImplementation(async () => {
      expect(target.status).toBe('archived');
      return 'ready';
    });
    mocks.executePreRunHook.mockImplementation(async () => {
      expect(target.status).toBe('archived');
      expect(mocks.getManagedWorktreeReadinessForSession).toHaveBeenCalledWith('owner', target.workingDir);
      return { decision: 'skip', exitCode: 2 };
    });
    const { runner, maker } = createRunner(vi.fn(async () => ({ workDir: target.workingDir })) as never);
    const pause = vi.fn();
    const update = vi.fn();
    runner.attachScheduler({ pause, update } as never);
    await expect(runner.fire(baseSchedule({ targetSessionId: 'owner', persistentSession }), createFireContext()))
      .resolves.toMatchObject({ skipped: true });
    expect(target.status).toBe('archived');
    expect(mocks.restoreArchivedSessionForSend).not.toHaveBeenCalled();
    expect(pause).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(maker.createSession).not.toHaveBeenCalled();
  });

  it('unarchives an archived target only after the pre-run hook passes with exit 0', async () => {
    const target = { status: 'archived', workingDir: '/repo/.cindy-worktrees/task', agentKind: 'codex' };
    const order: string[] = [];
    mocks.getSessionRowSnapshot.mockImplementation(async () => ({ ...target }));
    mocks.restoreArchivedSessionForSend.mockImplementation(async () => {
      order.push('unarchive');
      target.status = 'active';
    });
    mocks.executePreRunHook.mockImplementation(async () => {
      order.push(`hook:${target.status}`);
      return {
        status: 'passed',
        decision: 'run',
        exitCode: 0,
        timedOut: false,
        durationMs: 4,
        stdout: 'new item',
        stderr: '',
        stdoutTruncated: false,
        stderrTruncated: false,
        aborted: false,
      };
    });
    const listeners: Array<(event: AgentEvent) => void> = [];
    const session = {
      id: 'owner',
      agentKind: 'codex',
      model: 'gpt-6-astra',
      workDir: target.workingDir,
      send: vi.fn(async (_message, opts?: { onAccepted?: () => Promise<void> | void }): Promise<SessionSendResult> => {
        order.push(`send:${target.status}`);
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
    const { runner, maker } = createRunner(vi.fn(async () => ({ workDir: target.workingDir, agentKind: 'codex', model: 'gpt-6-astra' })) as never);
    vi.mocked(maker.createSession).mockResolvedValue(session);

    await runner.fire(baseSchedule({ targetSessionId: 'owner', model: 'gpt-6-astra' }), createFireContext());

    expect(order).toEqual(['hook:archived', 'unarchive', 'send:active']);
    expect(mocks.restoreArchivedSessionForSend).toHaveBeenCalledOnce();
  });

  it.each([
    'queue-restore-pending',
    'session-busy-selection',
    'agent-switch-busy',
    'moved-off-host',
  ] as const)('keeps an archived target archived when post-hook pre-dispatch check exits early (%s)', async (reason) => {
    const target: { status: string; workingDir: string; agentKind: string; remoteHostId?: string } = {
      status: 'archived',
      workingDir: '/repo/.cindy-worktrees/task',
      agentKind: 'codex',
    };
    mocks.getSessionRowSnapshot.mockImplementation(async () => ({ ...target }));
    mocks.restoreArchivedSessionForSend.mockImplementation(async () => { target.status = 'active'; });
    mocks.executePreRunHook.mockImplementation(async () => {
      if (reason === 'moved-off-host') target.remoteHostId = 'remote-host-2';
      return {
        status: 'passed',
        decision: 'run',
        exitCode: 0,
        timedOut: false,
        durationMs: 4,
        stdout: 'new item',
        stderr: '',
        stdoutTruncated: false,
        stderrTruncated: false,
        aborted: false,
      };
    });
    const notifier: Notifier = { notify: vi.fn(async () => undefined) };
    const logger: Logger = { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() };
    const maker = {
      createSession: vi.fn(),
      getSession: vi.fn(() => undefined),
      getSessionMeta: vi.fn(async () => ({ workDir: target.workingDir, agentKind: 'codex', model: 'gpt-6-astra' })),
      isSessionAlive: vi.fn(() => false),
      closeSession: vi.fn(async () => undefined),
      recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
    } as unknown as Maker;
    const schedulerQueue = {
      ensureQueueRestored: vi.fn(async () => reason !== 'queue-restore-pending'),
      isSessionBusy: vi.fn(() => reason === 'session-busy-selection'),
      hasQueuedPrompt: vi.fn(() => false),
      enqueuePrompt: vi.fn(),
    };
    const acquirePendingAgentSwitch = vi.fn(async () => {
      if (reason === 'agent-switch-busy') {
        throw new ScheduledModelSelectionBusyError('owner');
      }
      return () => undefined;
    });
    const runner = new MakerScheduleRunner({
      maker,
      getDb: () => ({}) as never,
      notifier,
      logger,
      schedulerQueue: schedulerQueue as never,
      acquirePendingAgentSwitch: acquirePendingAgentSwitch as never,
    });

    const schedule = baseSchedule({
      targetSessionId: 'owner',
      ...(reason === 'session-busy-selection' || reason === 'agent-switch-busy'
        ? { modelAgentKind: 'codex', model: 'gpt-6-astra' }
        : {}),
      ...(reason === 'moved-off-host' ? { primaryHostKey: 'primary-host-1' } : {}),
    });

    if (reason === 'moved-off-host') {
      await expect(runner.fire(schedule, createFireContext())).resolves.toMatchObject({ skipped: true });
    } else {
      await expect(runner.fire(schedule, createFireContext())).resolves.toMatchObject({ deferred: true });
    }
    expect(target.status).toBe('archived');
    expect(mocks.restoreArchivedSessionForSend).not.toHaveBeenCalled();
    expect(maker.createSession).not.toHaveBeenCalled();
  });

  it('keeps an archived target archived and closes a freshly created session when confirmDispatch rejects before send', async () => {
    const target = { status: 'archived', workingDir: '/repo/.cindy-worktrees/task', agentKind: 'codex' };
    mocks.getSessionRowSnapshot.mockImplementation(async () => ({ ...target }));
    mocks.restoreArchivedSessionForSend.mockImplementation(async () => { target.status = 'active'; });
    mocks.executePreRunHook.mockResolvedValue({
      status: 'passed',
      decision: 'run',
      exitCode: 0,
      timedOut: false,
      durationMs: 4,
      stdout: 'ok',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      aborted: false,
    });
    const session = {
      id: 'owner',
      agentKind: 'codex',
      model: 'gpt-6-astra',
      workDir: target.workingDir,
      send: vi.fn(),
      onEvent: vi.fn(() => () => {}),
      abort: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    } as unknown as Session;
    const { runner, maker } = createRunner(
      vi.fn(async () => ({ workDir: target.workingDir, agentKind: 'codex', model: 'gpt-6-astra' })) as never,
    );
    vi.mocked(maker.createSession).mockResolvedValue(session);

    let confirmCount = 0;
    const result = await runner.fire(
      baseSchedule({ targetSessionId: 'owner', model: 'gpt-6-astra' }),
      {
        ...createFireContext(),
        confirmDispatch: vi.fn(async () => {
          confirmCount += 1;
          return confirmCount === 1;
        }),
      },
    );

    expect(result).toMatchObject({ deferred: true, deferReason: 'routine-dispatch-invalidated' });
    expect(target.status).toBe('archived');
    expect(mocks.restoreArchivedSessionForSend).not.toHaveBeenCalled();
    expect(session.send).not.toHaveBeenCalled();
    expect(maker.closeSession).toHaveBeenCalledWith('owner');
  });

  it('passes routeLockHeld when unarchiving directly before send while agent switch lock is held', async () => {
    const { withSessionRouteLock } = await import('../../localDb/sessionRouteLock.js');
    const target = { status: 'archived', workingDir: '/repo/.cindy-worktrees/task', agentKind: 'codex' };
    mocks.getSessionRowSnapshot.mockImplementation(async () => ({ ...target }));
    mocks.restoreArchivedSessionForSend.mockImplementation(async (_id: string, opts?: { routeLockHeld?: boolean }) => {
      expect(opts?.routeLockHeld).toBe(true);
      target.status = 'active';
    });
    mocks.executePreRunHook.mockResolvedValue({
      status: 'passed',
      decision: 'run',
      exitCode: 0,
      timedOut: false,
      durationMs: 4,
      stdout: 'ok',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      aborted: false,
    });
    const listeners: Array<(event: AgentEvent) => void> = [];
    const session = {
      id: 'owner',
      agentKind: 'codex',
      model: 'gpt-6-astra',
      workDir: target.workingDir,
      send: vi.fn(async (_message, opts?: { onAccepted?: () => Promise<void> | void }): Promise<SessionSendResult> => {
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
      getSessionMeta: vi.fn(async () => ({ workDir: target.workingDir, agentKind: 'codex', model: 'gpt-6-astra' })),
      isSessionAlive: vi.fn(() => false),
      closeSession: vi.fn(async () => undefined),
      recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
    } as unknown as Maker;
    const acquirePendingAgentSwitch = vi.fn(async (sessionId: string) => {
      let releaseOuter!: () => void;
      const held = new Promise<void>((resolve) => {
        releaseOuter = resolve;
      });
      const acquired = new Promise<void>((resolve) => {
        void withSessionRouteLock(sessionId, async () => {
          resolve();
          await held;
        });
      });
      await acquired;
      return () => releaseOuter();
    });
    const runner = new MakerScheduleRunner({
      maker,
      getDb: () => ({}) as never,
      notifier,
      logger,
      acquirePendingAgentSwitch: acquirePendingAgentSwitch as never,
    });

    await runner.fire(baseSchedule({ targetSessionId: 'owner', model: 'gpt-6-astra' }), createFireContext());
    expect(target.status).toBe('active');
    expect(mocks.restoreArchivedSessionForSend).toHaveBeenCalledOnce();
    expect(session.send).toHaveBeenCalledOnce();
  });

  it('re-applies explicit scheduled model selection after unarchiving a deferred pre-run hook target', async () => {
    const target = { status: 'archived', workingDir: '/repo/.cindy-worktrees/task', agentKind: 'codex' };
    let currentMeta = { workDir: target.workingDir, agentKind: 'codex', model: 'gpt-5.2', sdkSessionId: 'codex-thread-1' };
    const switchEvents: string[] = [];
    mocks.getSessionRowSnapshot.mockImplementation(async () => ({ ...target }));
    mocks.restoreArchivedSessionForSend.mockImplementation(async () => {
      switchEvents.push('unarchive');
      target.status = 'active';
    });
    mocks.executePreRunHook.mockResolvedValue({
      status: 'passed',
      decision: 'run',
      exitCode: 0,
      timedOut: false,
      durationMs: 4,
      stdout: 'ok',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      aborted: false,
    });
    const listeners: Array<(event: AgentEvent) => void> = [];
    const session = {
      id: 'owner',
      agentKind: 'claude-code',
      model: 'claude-sonnet-4-6',
      workDir: target.workingDir,
      send: vi.fn(async (_message, opts?: { onAccepted?: () => Promise<void> | void }): Promise<SessionSendResult> => {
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
      getSessionMeta: vi.fn(async () => ({ ...currentMeta })),
      isSessionAlive: vi.fn(() => false),
      closeSession: vi.fn(async () => undefined),
      recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
    } as unknown as Maker;
    const acquirePendingAgentSwitch = vi.fn(async (_id: string, _signal: AbortSignal | undefined, selection?: Record<string, unknown>) => {
      switchEvents.push(`switch:${target.status}`);
      if (target.status === 'active' && selection) {
        target.agentKind = 'claude-code';
        currentMeta = { workDir: target.workingDir, agentKind: 'claude-code', model: 'claude-sonnet-4-6', sdkSessionId: undefined as unknown as string };
      }
      return {
        release: vi.fn(),
        selection: {
          agentKind: 'claude-code' as const,
          agentDeviceId: null,
          model: 'claude-sonnet-4-6',
          providerId: 'anthropic',
          effort: null,
          fastMode: false,
        },
      };
    });
    const runner = new MakerScheduleRunner({
      maker,
      getDb: () => ({}) as never,
      notifier,
      logger,
      acquirePendingAgentSwitch: acquirePendingAgentSwitch as never,
    });

    await runner.fire(
      baseSchedule({
        targetSessionId: 'owner',
        modelAgentKind: 'claude-code',
        model: 'claude-sonnet-4-6',
        providerId: 'anthropic',
      }),
      createFireContext(),
    );

    expect(switchEvents).toEqual(['switch:archived', 'unarchive', 'switch:active']);
    expect(maker.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'owner',
        agentKind: 'claude-code',
        model: 'claude-sonnet-4-6',
        resumeSessionId: undefined,
      }),
    );
  });

  it('resolves explicit model selection without providerId before unarchiving even when archived target has a different provider', async () => {
    const target = {
      status: 'archived',
      workingDir: '/repo/.cindy-worktrees/task',
      agentKind: 'codex',
      providerId: 'openai-codex',
    };
    let currentMeta = {
      workDir: target.workingDir,
      agentKind: 'codex',
      model: 'gpt-5.2',
      sdkSessionId: 'codex-thread-1',
    };
    mocks.getSessionRowSnapshot.mockImplementation(async () => ({ ...target }));
    mocks.restoreArchivedSessionForSend.mockImplementation(async () => {
      target.status = 'active';
    });
    mocks.executePreRunHook.mockResolvedValue({
      status: 'passed',
      decision: 'run',
      exitCode: 0,
      timedOut: false,
      durationMs: 4,
      stdout: 'ok',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      aborted: false,
    });
    const listeners: Array<(event: AgentEvent) => void> = [];
    const session = {
      id: 'owner',
      agentKind: 'claude-code',
      model: 'claude-sonnet-4-6',
      workDir: target.workingDir,
      send: vi.fn(async (_message, opts?: { onAccepted?: () => Promise<void> | void }): Promise<SessionSendResult> => {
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
      getSessionMeta: vi.fn(async () => ({ ...currentMeta })),
      isSessionAlive: vi.fn(() => false),
      closeSession: vi.fn(async () => undefined),
      recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
    } as unknown as Maker;
    const acquirePendingAgentSwitch = vi.fn(async (_id: string, _signal: AbortSignal | undefined, selection?: {
      agentKind: 'claude-code' | 'codex' | 'pi' | 'acp';
      agentDeviceId?: string | null;
      model: string;
      providerId: string | null;
      effort: null;
      fastMode: boolean;
    }) => {
      if (target.status === 'archived') {
        return { release: vi.fn(), selection: selection! };
      }
      target.agentKind = 'claude-code';
      target.providerId = 'anthropic';
      currentMeta = {
        workDir: target.workingDir,
        agentKind: 'claude-code',
        model: 'claude-sonnet-4-6',
        sdkSessionId: undefined as unknown as string,
      };
      return {
        release: vi.fn(),
        selection: {
          ...selection!,
          providerId: 'anthropic',
        },
      };
    });
    const resolveModelSelection = vi.fn(async (selection) => ({
      ...selection,
      providerId: 'anthropic',
    }));
    const runner = new MakerScheduleRunner({
      maker,
      getDb: () => ({}) as never,
      notifier,
      logger,
      acquirePendingAgentSwitch: acquirePendingAgentSwitch as never,
      resolveModelSelection: resolveModelSelection as never,
    });

    resolveModelSelection.mockRejectedValueOnce(new Error('model unavailable'));
    await expect(
      runner.fire(
        baseSchedule({
          targetSessionId: 'owner',
          modelAgentKind: 'claude-code',
          model: 'claude-sonnet-4-6',
          providerId: undefined,
        }),
        createFireContext(),
      ),
    ).rejects.toThrow('model unavailable');
    expect(target.status).toBe('archived');
    expect(mocks.restoreArchivedSessionForSend).not.toHaveBeenCalled();

    await runner.fire(
      baseSchedule({
        targetSessionId: 'owner',
        modelAgentKind: 'claude-code',
        model: 'claude-sonnet-4-6',
        providerId: undefined,
      }),
      createFireContext(),
    );
    expect(target.status).toBe('active');
    expect(session.send).toHaveBeenCalledOnce();
    expect(maker.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'owner',
        agentKind: 'claude-code',
        model: 'claude-sonnet-4-6',
        providerId: 'anthropic',
      }),
    );
  });

  it('captures original model preferences after unarchive and before backfilling a legacy override', async () => {
    const target = { status: 'archived', workingDir: '/repo/.cindy-worktrees/task', agentKind: 'codex' };
    const order: string[] = [];
    mocks.getSessionRowSnapshot.mockImplementation(async () => ({ ...target }));
    mocks.restoreArchivedSessionForSend.mockImplementation(async () => {
      order.push('unarchive');
      target.status = 'active';
    });
    mocks.backfillSessionMeta.mockImplementation(async () => {
      order.push(`backfill:${target.status}`);
    });
    mocks.executePreRunHook.mockImplementation(async () => {
      order.push(`hook:${target.status}`);
      return {
        status: 'passed',
        decision: 'run',
        exitCode: 0,
        timedOut: false,
        durationMs: 4,
        stdout: 'ok',
        stderr: '',
        stdoutTruncated: false,
        stderrTruncated: false,
        aborted: false,
      };
    });
    const listeners: Array<(event: AgentEvent) => void> = [];
    const session = {
      id: 'owner',
      agentKind: 'codex',
      model: 'gpt-6-astra',
      workDir: target.workingDir,
      setModel: vi.fn(async () => undefined),
      send: vi.fn(async (_message, opts?: { onAccepted?: () => Promise<void> | void }): Promise<SessionSendResult> => {
        order.push(`send:${target.status}`);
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
      getSessionMeta: vi.fn(async () => ({ workDir: target.workingDir, agentKind: 'codex', model: 'gpt-5.2' })),
      isSessionAlive: vi.fn(() => false),
      closeSession: vi.fn(async () => undefined),
      recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
    } as unknown as Maker;
    const prepareModelPreferences = vi.fn(async (_id: string, override: boolean) => {
      order.push(`prepareModelPreferences:${target.status}:override=${override}`);
    });
    const runner = new MakerScheduleRunner({
      maker,
      getDb: () => ({}) as never,
      notifier,
      logger,
      prepareModelPreferences,
    });

    await runner.fire(
      baseSchedule({ targetSessionId: 'owner', model: 'gpt-6-astra' }),
      createFireContext(),
    );

    expect(order).toEqual([
      'hook:archived',
      'unarchive',
      'prepareModelPreferences:active:override=true',
      'backfill:active',
      'send:active',
    ]);
  });

  it('rolls back archived status and closes newly created runtime when explicit-selection fails or defers before dispatch', async () => {
    const target = { status: 'archived', workingDir: '/repo/.cindy-worktrees/task', agentKind: 'codex' };
    mocks.getSessionRowSnapshot.mockImplementation(async () => ({ ...target }));
    mocks.restoreArchivedSessionForSend.mockImplementation(async () => {
      target.status = 'active';
    });
    mocks.executePreRunHook.mockResolvedValue({
      status: 'passed',
      decision: 'run',
      exitCode: 0,
      timedOut: false,
      durationMs: 4,
      stdout: 'ok',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      aborted: false,
    });
    const session = {
      id: 'owner',
      agentKind: 'claude-code',
      model: 'claude-sonnet-4-6',
      workDir: target.workingDir,
      send: vi.fn(),
      onEvent: vi.fn(() => () => {}),
      abort: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    } as unknown as Session;
    const notifier: Notifier = { notify: vi.fn(async () => undefined) };
    const logger: Logger = { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() };
    const maker = {
      createSession: vi.fn(async () => session),
      getSession: vi.fn(() => undefined),
      getSessionMeta: vi.fn(async () => ({ workDir: target.workingDir, agentKind: 'codex', model: 'gpt-5.2' })),
      isSessionAlive: vi.fn(() => false),
      closeSession: vi.fn(async () => undefined),
      recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
    } as unknown as Maker;
    const rearchiveDeferredTarget = vi.fn(async () => {
      target.status = 'archived';
    });
    const readTargetArchivedAt = vi.fn(async () => 12_345);
    const acquirePendingAgentSwitch = vi
      .fn()
      .mockImplementationOnce(async (_id: string, _signal: AbortSignal | undefined, selection: Record<string, unknown>) => ({
        release: vi.fn(),
        selection,
      }))
      .mockRejectedValueOnce(new ScheduledModelSelectionBusyError('owner'));

    const runner = new MakerScheduleRunner({
      maker,
      getDb: () => ({}) as never,
      notifier,
      logger,
      acquirePendingAgentSwitch: acquirePendingAgentSwitch as never,
      readTargetArchivedAt,
      rearchiveDeferredTarget,
    });

    const busyResult = await runner.fire(
      baseSchedule({ targetSessionId: 'owner', modelAgentKind: 'claude-code', model: 'claude-sonnet-4-6' }),
      createFireContext(),
    );
    expect(busyResult).toMatchObject({ deferred: true });
    expect(target.status).toBe('archived');
    expect(rearchiveDeferredTarget).toHaveBeenCalledExactlyOnceWith(
      'owner',
      1_700_000_000_100,
      12_345,
      expect.any(Function),
    );

    rearchiveDeferredTarget.mockClear();
    acquirePendingAgentSwitch.mockReset().mockImplementation(async (_id: string, _signal: AbortSignal | undefined, selection: Record<string, unknown>) => ({
      release: vi.fn(),
      selection,
    }));
    let confirmCalls = 0;
    const invalidatedResult = await runner.fire(
      baseSchedule({ targetSessionId: 'owner', modelAgentKind: 'claude-code', model: 'claude-sonnet-4-6' }),
      {
        ...createFireContext(),
        confirmDispatch: vi.fn(async () => {
          confirmCalls += 1;
          return confirmCalls <= 2;
        }),
      },
    );
    expect(invalidatedResult).toMatchObject({ deferred: true, deferReason: 'routine-dispatch-invalidated' });
    expect(maker.closeSession).toHaveBeenCalledWith('owner');
    expect(target.status).toBe('archived');
    expect(rearchiveDeferredTarget).toHaveBeenCalledExactlyOnceWith(
      'owner',
      1_700_000_000_100,
      12_345,
      expect.any(Function),
    );
  });

  it('refreshes restored baseline preferences before Pi route sync on a non-override archived task', async () => {
    const target: {
      status: string;
      workingDir: string;
      agentKind: string;
      providerId: string;
      scheduledModelBaseline: string | null;
    } = {
      status: 'archived',
      workingDir: '/repo/.cindy-worktrees/task',
      agentKind: 'pi',
      providerId: 'prov-override-B',
      scheduledModelBaseline: JSON.stringify({
        agentKind: 'pi',
        model: 'pi-baseline-A',
        providerId: 'prov-baseline-A',
        effort: null,
        fastMode: false,
        scopeId: 'scope-1',
      }),
    };
    let currentMeta = {
      workDir: target.workingDir,
      agentKind: 'pi' as const,
      model: 'pi-override-B',
      sdkSessionId: 'pi-sdk-1',
    };
    mocks.getSessionRowSnapshot.mockImplementation(async () => ({ ...target }));
    mocks.restoreArchivedSessionForSend.mockImplementation(async () => {
      target.status = 'active';
    });
    mocks.executePreRunHook.mockResolvedValue({
      status: 'passed',
      decision: 'run',
      exitCode: 0,
      timedOut: false,
      durationMs: 4,
      stdout: 'ok',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      aborted: false,
    });
    const listeners: Array<(event: AgentEvent) => void> = [];
    const session = {
      id: 'owner',
      agentKind: 'pi',
      model: 'pi-baseline-A',
      workDir: target.workingDir,
      send: vi.fn(async (_message, opts?: { onAccepted?: () => Promise<void> | void }): Promise<SessionSendResult> => {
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
      getSessionMeta: vi.fn(async () => ({ ...currentMeta })),
      isSessionAlive: vi.fn(() => false),
      closeSession: vi.fn(async () => undefined),
      recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
    } as unknown as Maker;
    const prepareModelPreferences = vi.fn(async (_id: string, override: boolean) => {
      expect(override).toBe(false);
      expect(target.status).toBe('active');
      target.providerId = 'prov-baseline-A';
      target.scheduledModelBaseline = null;
      currentMeta = { ...currentMeta, model: 'pi-baseline-A' };
    });
    const applyPiModelSelectionUnderLock = vi.fn(async () => ({ status: 'applied' as const }));
    const runner = new MakerScheduleRunner({
      maker,
      getDb: () => ({}) as never,
      notifier,
      logger,
      prepareModelPreferences,
      applyPiModelSelectionUnderLock,
    });

    await runner.fire(
      baseSchedule({ targetSessionId: 'owner', agentKind: 'pi', model: undefined, providerId: undefined }),
      createFireContext(),
    );

    expect(prepareModelPreferences).toHaveBeenCalledExactlyOnceWith('owner', false);
    expect(applyPiModelSelectionUnderLock).toHaveBeenCalledWith(
      'owner',
      'pi-baseline-A',
      'prov-baseline-A',
      { model: 'pi-baseline-A', providerId: 'prov-baseline-A' },
      expect.anything(),
    );
    expect(maker.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'owner',
        agentKind: 'pi',
        model: 'pi-baseline-A',
        providerId: 'prov-baseline-A',
      }),
    );
  });

  it('registers rollback on partial unarchive failure, preserves rollback on queued replyRequest failure, and fences rollback to firing account', async () => {
    const target = {
      status: 'archived',
      workingDir: '/repo/.cindy-worktrees/task',
      agentKind: 'codex',
      archivedAt: 77_000,
    };
    mocks.getSessionRowSnapshot.mockImplementation(async () => ({ ...target }));
    mocks.restoreArchivedSessionForSend.mockImplementation(async () => {
      target.status = 'active';
    });
    mocks.executePreRunHook.mockResolvedValue({
      status: 'passed',
      decision: 'run',
      exitCode: 0,
      timedOut: false,
      durationMs: 4,
      stdout: 'ok',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      aborted: false,
    });
    const session = {
      id: 'owner',
      agentKind: 'codex',
      model: 'gpt-6-astra',
      workDir: target.workingDir,
      send: vi.fn(),
      onEvent: vi.fn(() => () => {}),
      abort: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    } as unknown as Session;
    const notifier: Notifier = { notify: vi.fn(async () => undefined) };
    const logger: Logger = { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() };
    const maker = {
      createSession: vi.fn(async () => session),
      getSession: vi.fn(() => undefined),
      getSessionMeta: vi.fn(async () => ({ workDir: target.workingDir, agentKind: 'codex', model: 'gpt-6-astra' })),
      isSessionAlive: vi.fn(() => false),
      closeSession: vi.fn(async () => undefined),
      recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
    } as unknown as Maker;
    const rearchiveDeferredTarget = vi.fn(async (_id: string, _since: number, _archivedAt: number | null, assertOwner?: () => void) => {
      assertOwner?.();
      target.status = 'archived';
    });

    mocks.getManagedWorktreeReadinessForSession
      .mockResolvedValueOnce('ready')
      .mockResolvedValueOnce('retry');
    const partialRunner = new MakerScheduleRunner({
      maker,
      getDb: () => ({}) as never,
      notifier,
      logger,
      rearchiveDeferredTarget,
    });
    await expect(
      partialRunner.fire(baseSchedule({ targetSessionId: 'owner', model: 'gpt-6-astra' }), createFireContext()),
    ).rejects.toThrow(/worktree/i);
    expect(target.status).toBe('archived');
    expect(rearchiveDeferredTarget).toHaveBeenCalledExactlyOnceWith('owner', 1_700_000_000_100, 77_000, expect.any(Function));

    rearchiveDeferredTarget.mockClear();
    mocks.getManagedWorktreeReadinessForSession.mockResolvedValue('ready');
    const schedulerQueue = {
      ensureQueueRestored: vi.fn(async () => true),
      isSessionBusy: vi.fn(() => false),
      hasQueuedPrompt: vi.fn(() => false),
      enqueuePrompt: vi.fn(),
      removeQueuedPrompt: vi.fn(),
      isPromptTracked: vi.fn(() => false),
    };
    const queuedReplyFailRunner = new MakerScheduleRunner({
      maker,
      getDb: () => ({}) as never,
      notifier,
      logger,
      schedulerQueue: schedulerQueue as never,
      replyRequest: vi.fn(async () => {
        throw new Error('reply source failed');
      }),
      rearchiveDeferredTarget,
    });
    await expect(
      queuedReplyFailRunner.fire(baseSchedule({ targetSessionId: 'owner', model: 'gpt-6-astra' }), createFireContext()),
    ).rejects.toThrow('reply source failed');
    expect(maker.closeSession).toHaveBeenCalledWith('owner');
    expect(target.status).toBe('archived');
    expect(rearchiveDeferredTarget).toHaveBeenCalledExactlyOnceWith('owner', 1_700_000_000_100, 77_000, expect.any(Function));

    rearchiveDeferredTarget.mockClear();
    let ownerCurrent = true;
    const crossAccountRunner = new MakerScheduleRunner({
      maker,
      getDb: () => ({}) as never,
      notifier,
      logger,
      schedulerQueue: schedulerQueue as never,
      replyRequest: vi.fn(async () => {
        ownerCurrent = false;
        throw new Error('account switched during enqueue');
      }),
      rearchiveDeferredTarget,
    });
    await expect(
      crossAccountRunner.fire(
        baseSchedule({ targetSessionId: 'owner', model: 'gpt-6-astra' }),
        {
          ...createFireContext(),
          assertFireContext: () => {
            if (!ownerCurrent) throw new Error('Account changed');
          },
        },
      ),
    ).rejects.toThrow('account switched during enqueue');
    expect(rearchiveDeferredTarget).not.toHaveBeenCalled();
  });

  it('evaluates restored baseline without failing on disabled temporary route or leaking stale reroute provider', async () => {
    const target: {
      status: string;
      workingDir: string;
      agentKind: string;
      providerId: string;
      scheduledModelBaseline: string | null;
    } = {
      status: 'archived',
      workingDir: '/repo/.cindy-worktrees/task',
      agentKind: 'codex',
      providerId: 'prov-disabled-B',
      scheduledModelBaseline: JSON.stringify({
        agentKind: 'codex',
        model: 'gpt-baseline-A',
        providerId: 'prov-baseline-A',
        effort: null,
        fastMode: false,
        scopeId: 'scope-2',
      }),
    };
    let currentMeta = {
      workDir: target.workingDir,
      agentKind: 'codex' as const,
      model: 'gpt-temp-B',
    };
    mocks.getSessionRowSnapshot.mockImplementation(async () => ({ ...target }));
    mocks.restoreArchivedSessionForSend.mockImplementation(async () => {
      target.status = 'active';
    });
    mocks.executePreRunHook.mockResolvedValue({
      status: 'passed',
      decision: 'run',
      exitCode: 0,
      timedOut: false,
      durationMs: 4,
      stdout: 'ok',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      aborted: false,
    });
    const listeners: Array<(event: AgentEvent) => void> = [];
    const session = {
      id: 'owner',
      agentKind: 'codex',
      model: 'gpt-baseline-A',
      workDir: target.workingDir,
      stablePermissionModeState: { mode: 'ask', enabled: false },
      stablePlanModeState: { enabled: false },
      send: vi.fn(async (_message, opts?: { onAccepted?: () => Promise<void> | void; onDispatching?: () => void }): Promise<SessionSendResult> => {
        await opts?.onAccepted?.();
        opts?.onDispatching?.();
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
      getSessionMeta: vi.fn(async () => ({ ...currentMeta })),
      isSessionAlive: vi.fn(() => false),
      closeSession: vi.fn(async () => undefined),
      recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
    } as unknown as Maker;
    const prepareModelPreferences = vi.fn(async () => {
      target.providerId = 'prov-baseline-A';
      target.scheduledModelBaseline = null;
      currentMeta = { ...currentMeta, model: 'gpt-baseline-A' };
    });
    const checkModelRoute = vi.fn(async (_agent: string, _model: string, providerId: string | null) => {
      if (providerId === 'prov-disabled-B') return { kind: 'reject' as const, reason: 'model-disabled' as const };
      return { kind: 'pass' as const };
    });
    const runner = new MakerScheduleRunner({
      maker,
      getDb: () => ({}) as never,
      notifier,
      logger,
      prepareModelPreferences,
      checkModelRoute: checkModelRoute as never,
    });

    await runner.fire(
      baseSchedule({ targetSessionId: 'owner', model: undefined, providerId: undefined }),
      createFireContext(),
    );

    expect(prepareModelPreferences).toHaveBeenCalledExactlyOnceWith('owner', false);
    expect(checkModelRoute).not.toHaveBeenCalledWith('codex', 'gpt-temp-B', 'prov-disabled-B');
    expect(maker.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'owner',
        model: 'gpt-baseline-A',
        providerId: 'prov-baseline-A',
      }),
    );
  });

  it('retains and reinstates rollback when direct send or queued dispatch cancels after onAccepted', async () => {
    const target = {
      status: 'archived',
      workingDir: '/repo/.cindy-worktrees/task',
      agentKind: 'codex',
      archivedAt: 88_000,
      permissionMode: 'ask',
      planModeEnabled: false,
    };
    mocks.getSessionRowSnapshot.mockImplementation(async () => ({ ...target }));
    mocks.restoreArchivedSessionForSend.mockImplementation(async () => {
      target.status = 'active';
    });
    mocks.executePreRunHook.mockResolvedValue({
      status: 'passed',
      decision: 'run',
      exitCode: 0,
      timedOut: false,
      durationMs: 4,
      stdout: 'ok',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      aborted: false,
    });
    const rearchiveDeferredTarget = vi.fn(async () => {
      target.status = 'archived';
    });
    const cancellingSession = {
      id: 'owner',
      agentKind: 'codex',
      model: 'gpt-6-astra',
      workDir: target.workingDir,
      stablePermissionModeState: { mode: 'ask', enabled: false },
      stablePlanModeState: { enabled: false },
      send: vi.fn(async (_message, opts?: { onAccepted?: () => Promise<void> | void; onDispatching?: () => void }): Promise<SessionSendResult> => {
        await opts?.onAccepted?.();
        opts?.onDispatching?.();
        return { accepted: false, reason: 'provider-rejected-before-dispatch' } as unknown as SessionSendResult;
      }),
      onEvent: vi.fn(() => () => {}),
      abort: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    } as unknown as Session;
    const notifier: Notifier = { notify: vi.fn(async () => undefined) };
    const logger: Logger = { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() };
    const maker = {
      createSession: vi.fn(async () => cancellingSession),
      getSession: vi.fn(() => undefined),
      getSessionMeta: vi.fn(async () => ({ workDir: target.workingDir, agentKind: 'codex', model: 'gpt-6-astra' })),
      isSessionAlive: vi.fn(() => false),
      closeSession: vi.fn(async () => undefined),
      recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
    } as unknown as Maker;
    const directRunner = new MakerScheduleRunner({
      maker,
      getDb: () => ({}) as never,
      notifier,
      logger,
      rearchiveDeferredTarget,
    });

    await expect(
      directRunner.fire(
        baseSchedule({ targetSessionId: 'owner', model: 'gpt-6-astra' }),
        createFireContext(),
      ),
    ).rejects.toThrow();
    expect(maker.closeSession).toHaveBeenCalledWith('owner');
    expect(target.status).toBe('archived');
    expect(rearchiveDeferredTarget).toHaveBeenCalledExactlyOnceWith('owner', 1_700_000_000_100, 88_000, expect.any(Function));

    rearchiveDeferredTarget.mockClear();
    vi.mocked(maker.closeSession).mockClear();
    const liveQueuedSession = {
      id: 'owner',
      agentKind: 'codex',
      model: 'gpt-6-astra',
      workDir: target.workingDir,
      stablePermissionModeState: { mode: 'ask', enabled: false },
      stablePlanModeState: { enabled: false },
      getStatus: () => 'active',
      hasStartedClosing: () => false,
      manageAsyncUserQuestions: () => [],
      isTurnRunning: () => false,
      listBackgroundTasks: () => [],
      hasLiveBackgroundWork: async () => false,
      onEvent: vi.fn(() => () => {}),
      abort: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    } as unknown as Session;
    vi.mocked(maker.createSession).mockResolvedValue(liveQueuedSession);
    vi.mocked(maker.getSession).mockImplementation((id: string) => (id === 'owner' ? liveQueuedSession : undefined));
    const schedulerQueue = {
      ensureQueueRestored: vi.fn(async () => true),
      isSessionBusy: vi.fn(() => false),
      hasQueuedPrompt: vi.fn(() => false),
      enqueuePrompt: vi.fn(async (req: {
        onAccepted: (perms?: { permissionMode?: string; planMode?: boolean }) => Promise<void>;
        onAcceptedRollback?: (reason?: 'cancelled-before-dispatch') => Promise<void>;
      }) => {
        queueMicrotask(async () => {
          await req.onAccepted({ permissionMode: 'ask', planMode: false });
          await req.onAcceptedRollback?.('cancelled-before-dispatch');
        });
        return { clientId: 'queued-client-1' };
      }),
      removeQueuedPrompt: vi.fn(),
      releasePrompt: vi.fn(),
      isPromptTracked: vi.fn(() => true),
    };
    const queuedRunner = new MakerScheduleRunner({
      maker,
      getDb: () => ({}) as never,
      notifier,
      logger,
      schedulerQueue: schedulerQueue as never,
      rearchiveDeferredTarget,
    });
    const queuedResult = await queuedRunner.fire(
      baseSchedule({ targetSessionId: 'owner', model: 'gpt-6-astra' }),
      createFireContext(),
    );
    expect(queuedResult).toMatchObject({ skipped: true });
    expect(maker.closeSession).toHaveBeenCalledWith('owner');
    expect(target.status).toBe('archived');
    expect(rearchiveDeferredTarget).toHaveBeenCalledExactlyOnceWith('owner', 1_700_000_000_100, 88_000, expect.any(Function));
  });

  it('restores a saved baseline on an archived bound plugin-engine target before route admission', async () => {
    const target: {
      status: string;
      workingDir: string;
      agentKind: string;
      providerId: string;
      scheduledModelBaseline: string | null;
      permissionMode: string;
      planModeEnabled: boolean;
    } = {
      status: 'archived',
      workingDir: '/repo/.cindy-worktrees/task',
      agentKind: 'acp',
      providerId: 'plugin-temp-disabled',
      scheduledModelBaseline: JSON.stringify({
        agentKind: 'acp',
        model: 'plugin-baseline-model',
        providerId: 'plugin-baseline-provider',
        effort: null,
        fastMode: false,
        scopeId: 'scope-acp',
      }),
      permissionMode: 'ask',
      planModeEnabled: false,
    };
    let currentMeta = {
      workDir: target.workingDir,
      agentKind: 'acp' as const,
      model: 'plugin-temp-model',
    };
    mocks.getSessionRowSnapshot.mockImplementation(async () => ({ ...target }));
    mocks.restoreArchivedSessionForSend.mockImplementation(async () => {
      target.status = 'active';
    });
    mocks.executePreRunHook.mockResolvedValue({
      status: 'passed',
      decision: 'run',
      exitCode: 0,
      timedOut: false,
      durationMs: 4,
      stdout: 'ok',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      aborted: false,
    });
    const listeners: Array<(event: AgentEvent) => void> = [];
    const liveAcpSession = {
      id: 'owner',
      agentKind: 'acp',
      model: 'plugin-baseline-model',
      workDir: target.workingDir,
      stablePermissionModeState: { mode: 'ask', enabled: false },
      stablePlanModeState: { enabled: false },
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
      createSession: vi.fn(),
      getSession: vi.fn(() => liveAcpSession),
      getSessionMeta: vi.fn(async () => ({ ...currentMeta })),
      isSessionAlive: vi.fn(() => false),
      closeSession: vi.fn(async () => undefined),
      recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
    } as unknown as Maker;
    const prepareModelPreferences = vi.fn(async () => {
      target.providerId = 'plugin-baseline-provider';
      target.scheduledModelBaseline = null;
      currentMeta = { ...currentMeta, model: 'plugin-baseline-model' };
    });
    const admitPluginEngine = vi.fn(async (route: { providerId: string | null; model: string }) => {
      if (route.providerId === 'plugin-temp-disabled') {
        throw new Error('temporary plugin route disabled');
      }
      return { model: route.model, effort: '' };
    });
    const schedulerQueue = {
      ensureQueueRestored: vi.fn(async () => true),
      isSessionBusy: vi.fn(() => false),
      hasQueuedPrompt: vi.fn(() => false),
      enqueuePrompt: vi.fn(async (req: {
        onAccepted: (perms?: { permissionMode?: string; planMode?: boolean }) => Promise<void>;
      }) => {
        queueMicrotask(async () => {
          await req.onAccepted({ permissionMode: 'ask', planMode: false });
          for (const listener of [...listeners]) {
            listener({
              type: 'done',
              data: {},
              turnOrigin: { kind: 'scheduler', scheduleId: 'schedule-1', scheduleName: 'hook task', runId: 'run-1' },
            } as unknown as AgentEvent);
          }
        });
        return { clientId: 'queued-acp-1' };
      }),
      removeQueuedPrompt: vi.fn(),
      releasePrompt: vi.fn(),
      isPromptTracked: vi.fn(() => true),
    };
    const runner = new MakerScheduleRunner({
      maker,
      getDb: () => ({}) as never,
      notifier,
      logger,
      schedulerQueue: schedulerQueue as never,
      prepareModelPreferences,
      admitPluginEngine,
    });

    await runner.fire(
      baseSchedule({ targetSessionId: 'owner', model: undefined, providerId: undefined }),
      createFireContext(),
    );

    expect(prepareModelPreferences).toHaveBeenCalledExactlyOnceWith('owner', false);
    expect(admitPluginEngine).toHaveBeenCalled();
    for (const [route] of admitPluginEngine.mock.calls) {
      expect(route).toMatchObject({
        providerId: 'plugin-baseline-provider',
        model: 'plugin-baseline-model',
      });
    }
    expect(schedulerQueue.enqueuePrompt).toHaveBeenCalledOnce();
  });

  it('holds the route lock through deferred unarchive, baseline capture, and metadata backfill on queued legacy override dispatch', async () => {
    const events: string[] = [];
    let routeLockHeld = false;
    let wakeCompetingWriter: (() => void) | null = null;
    const target = {
      status: 'archived',
      workingDir: '/repo/.cindy-worktrees/task',
      agentKind: 'codex',
      providerId: 'openai-codex',
      permissionMode: 'ask',
      planModeEnabled: false,
    };
    mocks.getSessionRowSnapshot.mockImplementation(async () => ({ ...target }));
    mocks.restoreArchivedSessionForSend.mockImplementation(async (_id: string, opts?: { routeLockHeld?: boolean }) => {
      events.push(`unarchive:held=${routeLockHeld}:opt=${Boolean(opts?.routeLockHeld)}`);
      target.status = 'active';
    });
    mocks.backfillSessionMeta.mockImplementation(async () => {
      events.push(`backfill:held=${routeLockHeld}`);
    });
    mocks.executePreRunHook.mockResolvedValue({
      status: 'passed',
      decision: 'run',
      exitCode: 0,
      timedOut: false,
      durationMs: 4,
      stdout: 'ok',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      aborted: false,
    });
    const listeners: Array<(event: AgentEvent) => void> = [];
    const session = {
      id: 'owner',
      agentKind: 'codex',
      model: 'gpt-5-codex',
      workDir: target.workingDir,
      stablePermissionModeState: { mode: 'ask', enabled: false },
      stablePlanModeState: { enabled: false },
      setModel: vi.fn(async (nextModel: string) => {
        session.model = nextModel;
      }),
      setEffort: vi.fn(async () => undefined),
      onEvent(listener: (event: AgentEvent) => void) {
        listeners.push(listener);
        return () => { listeners.splice(0, listeners.length); };
      },
      abort: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    } as unknown as Session & { model: string };
    const notifier: Notifier = { notify: vi.fn(async () => undefined) };
    const logger: Logger = { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() };
    const maker = {
      createSession: vi.fn(async () => session),
      getSession: vi.fn(() => session),
      getSessionMeta: vi.fn(async () => ({
        workDir: target.workingDir,
        agentKind: 'codex' as const,
        model: 'gpt-5-codex',
        effort: 'low',
      })),
      isSessionAlive: vi.fn(() => false),
      closeSession: vi.fn(async () => undefined),
      recyclePiRuntimeIfResourcesDrifted: vi.fn(async () => false),
    } as unknown as Maker;
    const acquirePendingAgentSwitch = vi.fn(async () => {
      routeLockHeld = true;
      events.push('lock:acquired');
      return () => {
        routeLockHeld = false;
        events.push('lock:released');
        wakeCompetingWriter?.();
      };
    });
    const competingRouteWriter = new Promise<void>((resolve) => {
      wakeCompetingWriter = () => {
        events.push('competing-writer:entered');
        resolve();
      };
    });
    const prepareModelPreferences = vi.fn(async (_sessionId: string, override: boolean) => {
      events.push(`prepareModelPreferences:${override}:held=${routeLockHeld}`);
    });
    const schedulerQueue = {
      ensureQueueRestored: vi.fn(async () => true),
      isSessionBusy: vi.fn(() => false),
      hasQueuedPrompt: vi.fn(() => false),
      enqueuePrompt: vi.fn(async (req: {
        onAccepted: (perms?: { permissionMode?: string; planMode?: boolean }) => Promise<void>;
      }) => {
        events.push(`enqueue:held=${routeLockHeld}`);
        queueMicrotask(async () => {
          events.push('onAccepted:start');
          await req.onAccepted({ permissionMode: 'ask', planMode: false });
          for (const listener of [...listeners]) {
            listener({
              type: 'done',
              data: {},
              turnOrigin: { kind: 'scheduler', scheduleId: 'schedule-1', scheduleName: 'hook task', runId: 'run-1' },
            } as unknown as AgentEvent);
          }
        });
        return { clientId: 'queued-legacy-1' };
      }),
      removeQueuedPrompt: vi.fn(),
      releasePrompt: vi.fn(),
      isPromptTracked: vi.fn(() => true),
    };
    const runner = new MakerScheduleRunner({
      maker,
      getDb: () => ({}) as never,
      notifier,
      logger,
      schedulerQueue: schedulerQueue as never,
      acquirePendingAgentSwitch,
      prepareModelPreferences,
    });

    await runner.fire(
      baseSchedule({
        targetSessionId: 'owner',
        model: 'gpt-6-astra',
        effort: 'high',
      }),
      createFireContext(),
    );
    await competingRouteWriter;

    expect(events).toEqual([
      'lock:acquired',
      'unarchive:held=true:opt=true',
      'prepareModelPreferences:true:held=true',
      'backfill:held=true',
      'lock:released',
      'competing-writer:entered',
      'enqueue:held=false',
      'onAccepted:start',
      'backfill:held=false',
    ]);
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

  it.each(['archived', 'deleted'])('does not restore files when a managed target becomes %s while acquiring its route lock', async (status) => {
    const workingDir = '/repo/.cindy-worktrees/task';
    mocks.getSessionRowSnapshot.mockResolvedValueOnce({ status: 'active', workingDir })
      .mockResolvedValue({ status, workingDir });
    const { runner } = createRunner(vi.fn() as never);
    await expect(runner.fire(baseSchedule({ targetSessionId: 'owner' }), createFireContext()))
      .rejects.toThrow(/unavailable/i);
    expect(mocks.restoreArchivedSessionForSend).not.toHaveBeenCalled();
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

  it('hook 被 pause/delete abort → fire 抛错(engine 记 aborted),不走 skip 留痕', async () => {
    mocks.executePreRunHook.mockResolvedValue({
      status: 'aborted',
      decision: 'block',
      exitCode: null,
      timedOut: false,
      aborted: true,
      spawnError: undefined,
      durationMs: 300,
      stdout: '',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
    });
    const { runner } = createRunner(vi.fn(async () => null) as never);

    await expect(
      runner.fire(baseSchedule({ workingDir: '/repo/project' }), createFireContext()),
    ).rejects.toThrow(/aborted/i);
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

    expect(ctx.onPreRunHookCompleted).toHaveBeenCalledWith(hookResult);
    expect(maker.createSession).not.toHaveBeenCalled();
    expect(notifier.notify).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'schedule-1' }),
      expect.objectContaining({ status: 'failed', errorMsg: expect.stringMatching(/pre-run hook/) }),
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
  });
});
