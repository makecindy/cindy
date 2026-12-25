import { describe, expect, it } from 'vitest';

import {
  hasUnpausedQueuedInput,
  resolveComposerBackgroundWork,
  resolveComposerRuntimeStatus,
  resolveWorkdirBlockedQueueHeadClientId,
} from '@/features/cc-agent/lib/queuedInputStatus';

describe('resolveWorkdirBlockedQueueHeadClientId', () => {
  const workdirError = 'WORKDIR_MISSING: working directory is missing for session s1';

  it('returns the queue head clientId only when WORKDIR_MISSING blocks the active front row', () => {
    expect(resolveWorkdirBlockedQueueHeadClientId({
      inputRecovery: { kind: 'queue-head', clientId: 'msg-1' },
      queueHeadClientId: 'msg-1',
      error: workdirError,
      recoverableError: null,
    })).toBe('msg-1');

    expect(resolveWorkdirBlockedQueueHeadClientId({
      inputRecovery: { kind: 'queue-head', clientId: 'msg-1' },
      queueHeadClientId: 'msg-2',
      error: workdirError,
      recoverableError: null,
    })).toBeNull();

    expect(resolveWorkdirBlockedQueueHeadClientId({
      inputRecovery: { kind: 'queue-head', clientId: 'msg-1' },
      queueHeadClientId: 'msg-1',
      error: 'LAZY_CREATE_FAILED: transient startup error',
      recoverableError: null,
    })).toBeNull();

    expect(resolveWorkdirBlockedQueueHeadClientId({
      inputRecovery: { kind: 'queue-head', clientId: 'msg-1' },
      queueHeadClientId: 'msg-1',
      error: workdirError,
      recoverableError: 'reconnecting',
    })).toBeNull();

    expect(resolveWorkdirBlockedQueueHeadClientId({
      inputRecovery: { kind: 'active-turn', clientId: 'msg-1' },
      queueHeadClientId: 'msg-1',
      error: workdirError,
      recoverableError: null,
    })).toBeNull();
  });
});

describe('hasUnpausedQueuedInput', () => {
  it('treats an execution pause or blocked queue head like a non-draining queue and ignores temporary interaction locks', () => {
    const queued = { queuedCount: 1, queuePaused: false, queueInteractionLocks: [] };
    expect(hasUnpausedQueuedInput(queued)).toBe(true);
    expect(hasUnpausedQueuedInput({ ...queued, queuedCount: 0 })).toBe(false);
    expect(hasUnpausedQueuedInput({ ...queued, queuePaused: true })).toBe(false);
    expect(hasUnpausedQueuedInput({ ...queued, queueHeadBlocked: true })).toBe(false);
    expect(hasUnpausedQueuedInput({ ...queued, queueInteractionLocks: ['execution-pause'] })).toBe(false);
    expect(hasUnpausedQueuedInput({ ...queued, queueInteractionLocks: ['drag'] })).toBe(true);
  });
});

describe('resolveComposerRuntimeStatus', () => {
  const idle = {
    pendingPlanReview: false,
    isRunning: false,
    reconnecting: false,
    waitingRemoteStart: false,
    backgroundTasksActive: false,
    hasRunningWorkflow: false,
    hasQueuedInput: false,
  };

  it('keeps the status bar visible while a queued message waits, and hides it when idle', () => {
    expect(resolveComposerRuntimeStatus(idle).visible).toBe(false);
    expect(resolveComposerRuntimeStatus({ ...idle, hasQueuedInput: true }).visible).toBe(true);
    expect(resolveComposerRuntimeStatus({ ...idle, isRunning: true }).visible).toBe(true);
    expect(resolveComposerRuntimeStatus({ ...idle, waitingRemoteStart: true }).visible).toBe(true);
    expect(resolveComposerRuntimeStatus({ ...idle, backgroundTasksActive: true }).visible).toBe(true);
    expect(resolveComposerRuntimeStatus({ ...idle, hasRunningWorkflow: true }).visible).toBe(true);
    expect(resolveComposerRuntimeStatus({ ...idle, pendingPlanReview: true, hasQueuedInput: true }).visible).toBe(false);
  });

  it('keeps the recovery status when another input is queued', () => {
    expect(resolveComposerRuntimeStatus({ ...idle, reconnecting: true, hasQueuedInput: true }))
      .toEqual({ visible: true, queuedWaiting: false });
  });
});

describe('resolveComposerBackgroundWork', () => {
  const ended = {
    hasSession: true,
    foregroundRunning: false,
    modelActive: false,
    bashTaskCount: 0,
    pluginEngine: false,
    agentOnAnotherComputer: false,
    commandWorkActive: false,
  };

  it.each([
    ['nothing in the background', ended, { active: false, pluginEngineWork: false, executorWork: false, continuingWork: false }],
    ['a plugin engine on another computer still running a cindy_exec command',
      { ...ended, pluginEngine: true, agentOnAnotherComputer: true, commandWorkActive: true },
      { active: true, pluginEngineWork: false, executorWork: true, continuingWork: true }],
    ['Claude Code on another computer still running a cindy_exec command',
      { ...ended, agentOnAnotherComputer: true, commandWorkActive: true },
      { active: true, pluginEngineWork: false, executorWork: true, continuingWork: true }],
    ['a local task whose only signal is the command-work broadcast',
      { ...ended, commandWorkActive: true },
      { active: false, pluginEngineWork: false, executorWork: false, continuingWork: false }],
    ['a local Claude Code background Bash task',
      { ...ended, bashTaskCount: 1, commandWorkActive: true },
      { active: true, pluginEngineWork: false, executorWork: false, continuingWork: false }],
    ['a plugin engine still working after its answer',
      { ...ended, modelActive: true, pluginEngine: true },
      { active: true, pluginEngineWork: true, executorWork: false, continuingWork: true }],
    ['a running turn (the wake-up turn has started)',
      { ...ended, foregroundRunning: true, agentOnAnotherComputer: true, commandWorkActive: true },
      { active: false, pluginEngineWork: false, executorWork: false, continuingWork: false }],
  ] as const)('%s', (_label, input, expected) => {
    expect(resolveComposerBackgroundWork(input)).toEqual(expected);
  });
});
