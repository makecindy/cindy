import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentInputCoordinator, markManualSchedulerContinuation, type AgentInputCoordinatorDeps } from '../agent-input-coordinator.js';
import { createHostSendFailure, REMOTE_STARTUP_CLEANUP } from '../../maker-host/send-outcome.js';
import { CONTINUE_AFTER_APP_EXIT_PROMPT } from '../../../shared/interruptedTurn.js';
import { probeSharedTask, readStartupRecoveryRemainingMs } from '../../../shared/sharedTaskRecovery.js';
import {
  REMOTE_STARTUP_DEFAULT_MAX_ATTEMPTS,
  REMOTE_STARTUP_RESTARTING_MAX_ATTEMPTS,
  REMOTE_STARTUP_WINDOW_MS,
  remoteStartupRestartBackoffMs,
} from '../remoteStartupRestartRecovery.js';

interface HarnessOptions {
  remoteAgentDeviceId?: string | null;
  restarting?: () => boolean;
  isTurnRunning?: () => boolean;
  getOwnerScope?: () => string | null;
  onUserEnqueue?: (sessionId: string) => void;
  emitProjection?: AgentInputCoordinatorDeps['emitProjection'];
  screenUserMessage?: AgentInputCoordinatorDeps['screenUserMessage'];
  onPeerRecovered?: (deviceId: string, wake: () => void) => () => void;
  isEligible?: (sessionId: string, signal: AbortSignal) => Promise<boolean>;
  now?: () => number;
  delayMs?: (attempt: number) => number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
  onScheduledStartupRejected?: AgentInputCoordinatorDeps['onScheduledStartupRejected'];
  onNetworkRecoverableError?: AgentInputCoordinatorDeps['onNetworkRecoverableError'];
  sendToAgent?: AgentInputCoordinatorDeps['sendToAgent'];
}

function createHarness(opts: HarnessOptions = {}) {
  const defaultSend = vi.fn<AgentInputCoordinatorDeps['sendToAgent']>(async () =>
    createHostSendFailure('LAZY_CREATE_FAILED', '[TIMEOUT] remote restarting', {
      ...(opts.remoteAgentDeviceId ? { remoteAgentDeviceId: opts.remoteAgentDeviceId } : {}),
    }),
  );
  const sendToAgent = opts.sendToAgent ?? defaultSend;
  const emitProjection = opts.emitProjection ?? vi.fn();
  const coordinator = new AgentInputCoordinator({
    closeSessionForRebuild: async () => {},
    sendToAgent,
    steerToAgent: vi.fn(async () => {}),
    abortSession: vi.fn(async () => {}),
    isTurnRunning: opts.isTurnRunning ?? (() => false),
    hasPendingInteraction: () => false,
    getAgentKind: () => 'codex',
    getSdkSessionId: async () => undefined,
    createUserMessage: vi.fn(async () => ({}) as never),
    touchUserSend: vi.fn(async () => {}),
    emitProjection,
    ...(opts.onScheduledStartupRejected ? { onScheduledStartupRejected: opts.onScheduledStartupRejected } : {}),
    ...(opts.onNetworkRecoverableError ? { onNetworkRecoverableError: opts.onNetworkRecoverableError } : {}),
    ...(opts.onUserEnqueue ? { onUserEnqueue: opts.onUserEnqueue } : {}),
    ...(opts.screenUserMessage ? { screenUserMessage: opts.screenUserMessage } : {}),
    remoteStartupRecovery: {
      isPeerRestarting: opts.restarting ?? (() => false),
      onPeerRecovered: opts.onPeerRecovered ?? (() => () => {}),
      ...(opts.getOwnerScope ? { getOwnerScope: opts.getOwnerScope } : {}),
      isEligible: opts.isEligible ?? (async () => true),
      ...(opts.now ? { now: opts.now } : {}),
      ...(opts.delayMs ? { delayMs: opts.delayMs } : {}),
      ...(opts.setTimer ? { setTimer: opts.setTimer } : {}),
      ...(opts.clearTimer ? { clearTimer: opts.clearTimer } : {}),
    },
  });
  return { coordinator, sendToAgent, emitProjection };
}

function remoteItem(clientId: string, agentDeviceId: string | null = 'share:s1', text = `prompt-${clientId}`) {
  return {
    clientId,
    text,
    persistedContent: text,
    model: 'gpt-5.4',
    effort: 'medium',
    permissionMode: 'default',
    workingDir: '/repo',
    chatMessage: {
      clientId,
      role: 'user' as const,
      content: text,
      isStreaming: false,
      createdAt: '2026-06-07T00:00:00.000Z',
    },
    createOpts: {
      agentKind: 'codex' as const,
      model: 'gpt-5.4',
      effort: 'medium',
      permissionMode: 'default',
      workingDir: '/repo',
      ...(agentDeviceId ? { agentDeviceId } : {}),
    },
  };
}

async function flushMicrotasks(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

describe('remoteStartupRestartRecovery (coordinator-owned queue-head lease)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('clamps pure backoff delay to the remaining deadline budget', () => {
    expect(remoteStartupRestartBackoffMs(1, 1_000, () => 5_000)).toBe(1_000);
    expect(remoteStartupRestartBackoffMs(1, 0, () => 5_000)).toBe(0);
    expect(remoteStartupRestartBackoffMs(1, 10_000, () => 5_000)).toBe(5_000);
  });

  it.each(['REMOTE_AGENT_TIMEOUT', 'REMOTE_AGENT_UNRESPONSIVE', 'REMOTE_AGENT_OFFLINE'])(
    'surfaces manual %s immediately and keeps both messages in order', async code => {
      vi.useFakeTimers();
      const sendToAgent = vi.fn<AgentInputCoordinatorDeps['sendToAgent']>(async () =>
        createHostSendFailure('LAZY_CREATE_FAILED', `[${code}] peer unavailable`, { remoteAgentDeviceId: 'peer' }));
      const { coordinator } = createHarness({ sendToAgent, restarting: () => true });
      coordinator.enqueue('manual', remoteItem('first', 'peer'), { manualUiSend: true });
      coordinator.enqueue('manual', remoteItem('second', 'peer'), { manualUiSend: true });
      await vi.advanceTimersByTimeAsync(0);
      const projection = coordinator.getProjection('manual');
      expect(projection.error).toContain(code);
      expect(projection.autoResumePending).toBeUndefined();
      expect(projection.pendingQueue.map(item => item.clientId)).toEqual(['first', 'second']);
      await vi.advanceTimersByTimeAsync(REMOTE_STARTUP_WINDOW_MS);
      expect(sendToAgent).toHaveBeenCalledTimes(1);
    },
  );

  it('preserves the attachment and sends the original input once on concurrent manual retries', async () => {
    vi.useFakeTimers();
    const file = { id: 'f', name: 'plan.txt', path: '/repo/plan.txt', ext: 'txt', category: 'file' as const,
      size: 5, mimeType: 'text/plain', textContent: 'build' };
    const inline = { ...file, id: 'inline', name: 'notes.txt', path: '/repo/notes.txt', base64: 'YnVpbGQ=' };
    const input = { ...remoteItem('first', 'peer'), files: [file, inline] };
    const original = structuredClone(input);
    const sendToAgent = vi.fn<AgentInputCoordinatorDeps['sendToAgent']>()
      .mockResolvedValueOnce(createHostSendFailure('LAZY_CREATE_FAILED', '[REMOTE_AGENT_OFFLINE] offline',
        { remoteAgentDeviceId: 'peer' }))
      .mockResolvedValue({ kind: 'session-dispatch', source: 'test', dispatched: true });
    const onPeerRecovered = vi.fn(() => () => {});
    const onNetworkRecoverableError = vi.fn();
    const { coordinator } = createHarness({ sendToAgent, onPeerRecovered, onNetworkRecoverableError });
    coordinator.enqueue('manual', input, { manualUiSend: true });
    await vi.advanceTimersByTimeAsync(0);
    const failed = coordinator.getProjection('manual');
    expect(failed.pendingQueue).toMatchObject([original]);
    expect(failed.recovery).toMatchObject({ kind: 'queue-head', clientId: 'first' });
    expect(onPeerRecovered).not.toHaveBeenCalled();
    expect(onNetworkRecoverableError).not.toHaveBeenCalled();
    await Promise.all([coordinator.retryLastError('manual'), coordinator.retryLastError('manual')]);
    await vi.advanceTimersByTimeAsync(REMOTE_STARTUP_WINDOW_MS);
    expect(sendToAgent).toHaveBeenCalledTimes(2);
    expect(sendToAgent.mock.calls[1][1]).toEqual(sendToAgent.mock.calls[0][1]);
    expect(sendToAgent.mock.calls[1][1]).toHaveProperty('content', [
      { type: 'text', text: original.text },
      { type: 'file', path: file.path, mimeType: file.mimeType },
      { type: 'file', base64: inline.base64, mimeType: inline.mimeType },
    ]);
    expect(coordinator.getProjection('manual')).toMatchObject({ error: null, pendingQueue: [] });
  });

  it('automatically resumes a scheduled input when its device returns', async () => {
    vi.useFakeTimers();
    const sendToAgent = vi.fn<AgentInputCoordinatorDeps['sendToAgent']>()
      .mockResolvedValueOnce(createHostSendFailure('LAZY_CREATE_FAILED', '[REMOTE_AGENT_OFFLINE] offline',
        { remoteAgentDeviceId: 'peer' }))
      .mockResolvedValue({ kind: 'session-dispatch', source: 'test', dispatched: true });
    const onPeerRecovered = vi.fn<NonNullable<HarnessOptions['onPeerRecovered']>>(() => () => {});
    const { coordinator } = createHarness({ sendToAgent, onPeerRecovered });
    coordinator.enqueue('scheduled', { ...remoteItem('job', 'peer'),
      origin: { kind: 'scheduler', scheduleId: 'schedule', scheduleName: 'nightly', runId: 'run' } }, { manualUiSend: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(coordinator.getProjection('scheduled').autoResumePending).toMatchObject({ attempt: 1 });
    onPeerRecovered.mock.calls[0][1]();
    await vi.advanceTimersByTimeAsync(REMOTE_STARTUP_WINDOW_MS);
    expect(sendToAgent).toHaveBeenCalledTimes(2);
    expect(coordinator.getProjection('scheduled')).toMatchObject({ error: null, pendingQueue: [] });
  });

  it('keeps a manually continued schedule actionable on startup failure', async () => {
    vi.useFakeTimers();
    const { coordinator, sendToAgent } = createHarness();
    coordinator.enqueue('manual', markManualSchedulerContinuation({ ...remoteItem('job', 'peer'),
      origin: { kind: 'scheduler', scheduleId: 'schedule', scheduleName: 'nightly', runId: 'run' } }), { manualUiSend: true });
    await vi.advanceTimersByTimeAsync(REMOTE_STARTUP_WINDOW_MS);
    expect(coordinator.getProjection('manual').error).toContain('[TIMEOUT]');
    expect(sendToAgent).toHaveBeenCalledTimes(1);
  });

  it.each(['desktop', 'scheduler'])('surfaces startup failure immediately for explicit %s continuation', async source => {
    vi.useFakeTimers();
    const { coordinator, sendToAgent } = createHarness();
    const input = remoteItem('job', 'peer', CONTINUE_AFTER_APP_EXIT_PROMPT);
    coordinator.enqueue('manual', source === 'scheduler' ? markManualSchedulerContinuation({
      ...input, origin: { kind: 'scheduler', scheduleId: 'schedule', scheduleName: 'nightly', runId: 'run' },
    }) : input, { manualUiSend: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(coordinator.getProjection('manual').error).toContain('[TIMEOUT]');
    await vi.advanceTimersByTimeAsync(REMOTE_STARTUP_WINDOW_MS);
    expect(coordinator.getProjection('manual').error).toContain('[TIMEOUT]');
    expect(sendToAgent).toHaveBeenCalledTimes(1);
  });

  it.each(['confirmed', 'rejected', 'stopped', 'expired', 'manual', 'orca', 'unrelated', 'held-rejected', 'held-confirmed'])(
    'fences recovery on remote startup cleanup: %s', async scenario => {
      const mode = scenario.replace(/^held-/, '');
      vi.useFakeTimers();
      const cleanup = Promise.withResolvers<void>();
      const failure = createHostSendFailure('LAZY_CREATE_FAILED', '[REMOTE_AGENT_TIMEOUT] deadline',
        { remoteAgentDeviceId: 'peer', startupAdmission: 'no-automatic-replay' });
      if (mode !== 'unrelated') Object.defineProperty(failure, REMOTE_STARTUP_CLEANUP, { value: cleanup.promise });
      const sendToAgent = vi.fn<AgentInputCoordinatorDeps['sendToAgent']>()
        .mockResolvedValueOnce(failure)
        .mockResolvedValue({ kind: 'session-dispatch', source: 'test', dispatched: true });
      const onPeerRecovered = vi.fn(() => () => {});
      const onScheduledStartupRejected = vi.fn();
      const { coordinator } = createHarness({ sendToAgent, onPeerRecovered, onScheduledStartupRejected, delayMs: () => 100 });
      if (scenario.startsWith('held-')) {
        coordinator.enqueue('task', remoteItem('paused', 'peer'), { deferDrain: true });
        coordinator.hold('task', 'paused');
      }
      const input = remoteItem('input', 'peer');
      coordinator.enqueue('task', mode === 'manual' ? input : {
        ...input, origin: mode === 'orca' ? { kind: 'orca', senderLabel: 'lead' }
          : { kind: 'scheduler', scheduleId: 'schedule', scheduleName: 'nightly', runId: 'run' },
      }, { manualUiSend: mode !== 'orca' });
      await vi.advanceTimersByTimeAsync(500);
      expect(onPeerRecovered).not.toHaveBeenCalled();
      expect(sendToAgent).toHaveBeenCalledTimes(1);
      if (mode === 'stopped') coordinator.stop('task');
      if (mode === 'expired') await vi.advanceTimersByTimeAsync(REMOTE_STARTUP_WINDOW_MS);
      if (mode === 'rejected') cleanup.reject(new Error('not stopped'));
      else cleanup.resolve();
      await vi.advanceTimersByTimeAsync(REMOTE_STARTUP_WINDOW_MS);
      const resumed = mode === 'confirmed' || mode === 'orca';
      expect(sendToAgent).toHaveBeenCalledTimes(resumed ? 2 : 1);
      const projection = coordinator.getProjection('task');
      expect(projection.autoResumePending).toBeUndefined();
      expect(onScheduledStartupRejected).toHaveBeenCalledTimes(['rejected', 'expired', 'unrelated'].includes(mode) ? 1 : 0);
      if (scenario.startsWith('held-')) {
        expect(projection.pendingQueue[0]).toMatchObject({ clientId: 'paused', held: true });
        expect(projection.pendingQueue.map(row => row.clientId)).toEqual(resumed ? ['paused'] : ['paused', 'input']);
        if (!resumed) expect(projection.recovery).toMatchObject({ kind: 'queue-head', clientId: 'input' });
      } else if (resumed) expect(projection.pendingQueue).toEqual([]);
      if (['manual', 'rejected', 'expired'].includes(mode)) expect(projection.error).toContain('REMOTE_AGENT_TIMEOUT');
    },
  );

  it('schedules silent retry without notice (up to 5 attempts) and wakes immediately when peer recovers', async () => {
    vi.useFakeTimers();
    let wakeCb: (() => void) | null = null;
    const unsubSpy = vi.fn();
    let calls = 0;
    const observedRemaining: Array<number | undefined> = [];
    const { coordinator } = createHarness({
      remoteAgentDeviceId: 'dev-remote',
      restarting: () => false,
      delayMs: () => 5_000,
      onPeerRecovered: (_id, wake) => {
        wakeCb = wake;
        return () => {
          unsubSpy();
          if (wakeCb === wake) wakeCb = null;
        };
      },
      sendToAgent: async (_sid, _msg, createOpts) => {
        calls += 1;
        observedRemaining.push(readStartupRecoveryRemainingMs(createOpts));
        if (calls <= REMOTE_STARTUP_DEFAULT_MAX_ATTEMPTS) {
          return createHostSendFailure('LAZY_CREATE_FAILED', '[DEVICE_OFFLINE] peer offline', {
            remoteAgentDeviceId: 'dev-remote',
          });
        }
        return createHostSendFailure('LAZY_CREATE_FAILED', '[DEVICE_OFFLINE] still offline', {
          remoteAgentDeviceId: 'dev-remote',
        });
      },
    });

    coordinator.enqueue('sess-1', remoteItem('c1', 'dev-remote'));
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    const firstProj = coordinator.getProjection('sess-1');
    expect(firstProj.autoResumePending).toMatchObject({
      reason: 'remote-startup-restart-recovery',
      attempt: 1,
      maxAttempts: REMOTE_STARTUP_DEFAULT_MAX_ATTEMPTS,
    });
    expect(firstProj.autoResumePending?.providerRestarting).toBeUndefined();
    expect(firstProj.error).toBeNull();
    expect(firstProj.pendingQueue[0]?.waitingForRemoteAccount).toBe(true);
    expect(wakeCb).toBeTypeOf('function');

    wakeCb!();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(2);
    expect(observedRemaining[1]).toBeTypeOf('number');
    expect(observedRemaining[1]!).toBeLessThanOrEqual(REMOTE_STARTUP_WINDOW_MS);
    expect(coordinator.getProjection('sess-1').autoResumePending).toMatchObject({ attempt: 2, maxAttempts: 5 });

    for (let next = 3; next <= REMOTE_STARTUP_DEFAULT_MAX_ATTEMPTS + 1; next += 1) {
      await vi.advanceTimersByTimeAsync(5_000);
      expect(calls).toBe(next);
    }
    expect(coordinator.getProjection('sess-1').autoResumePending).toBeUndefined();
    expect(coordinator.getProjection('sess-1').error).toContain('still offline');
    expect(coordinator.getProjection('sess-1').pendingQueue[0]?.waitingForRemoteAccount).toBeUndefined();
    expect(unsubSpy).toHaveBeenCalledTimes(REMOTE_STARTUP_DEFAULT_MAX_ATTEMPTS);
    coordinator.disposeRemoteStartupRecoveries();
  });

  it('sets providerRestarting=true and allows 6 attempts when a restart notice was received', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const { coordinator } = createHarness({
      remoteAgentDeviceId: 'share:s1',
      restarting: () => true,
      delayMs: () => 1_000,
      sendToAgent: async () => {
        calls += 1;
        return createHostSendFailure('LAZY_CREATE_FAILED', '[LINK_CLOSED] restarting', {
          remoteAgentDeviceId: 'share:s1',
        });
      },
    });

    coordinator.enqueue('sess-r', remoteItem('c-r', 'share:s1'));
    await vi.advanceTimersByTimeAsync(0);
    expect(coordinator.getProjection('sess-r').autoResumePending).toMatchObject({
      attempt: 1,
      maxAttempts: REMOTE_STARTUP_RESTARTING_MAX_ATTEMPTS,
      providerRestarting: true,
    });

    for (let i = 2; i <= REMOTE_STARTUP_RESTARTING_MAX_ATTEMPTS; i += 1) {
      await vi.advanceTimersByTimeAsync(1_000);
      expect(coordinator.getProjection('sess-r').autoResumePending).toMatchObject({
        attempt: i,
        maxAttempts: REMOTE_STARTUP_RESTARTING_MAX_ATTEMPTS,
        providerRestarting: true,
      });
    }
    await vi.advanceTimersByTimeAsync(1_000);
    expect(calls).toBe(REMOTE_STARTUP_RESTARTING_MAX_ATTEMPTS + 1);
    expect(coordinator.getProjection('sess-r').autoResumePending).toBeUndefined();
    expect(coordinator.getProjection('sess-r').error).toContain('[LINK_CLOSED]');
    coordinator.disposeRemoteStartupRecoveries();
  });

  it.each([
    ['[ACCESS_REVOKED] access revoked', undefined],
    ['[REMOTE_DISABLED] remote disabled', undefined],
    ['[REMOTE_AGENT_SHARE_PAUSED] share paused', undefined],
    ['[REMOTE_AGENT_SHARE_REMOVED] share removed', undefined],
    ['[SHARED_TASK_RECOVERY_denied] [SHARED_TASK_STAGE_authorization]', undefined],
    ['[SHARED_TASK_RECOVERY_history] [SHARED_TASK_STAGE_allocation]', undefined],
    ['[SHARED_TASK_RECOVERY_budget] [SHARED_TASK_STAGE_allocation]', undefined],
    ['[SHARED_TASK_RECOVERY_capacity] [SHARED_TASK_STAGE_allocation]', undefined],
    ['[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] unavailable', undefined],
    ['[SHARED_TASK_RECOVERY_timeout] [SHARED_TASK_STAGE_allocation] allocate timed out', undefined],
    ['[SHARED_TASK_RECOVERY_timeout] [SHARED_TASK_STAGE_executor] post-allocate timeout', undefined],
    ['[TIMEOUT] non-replayable write', 'none' as const],
  ])('fails fast without retrying terminal or non-replayable error: %s', async (errorText, replayScope) => {
    vi.useFakeTimers();
    const { coordinator } = createHarness({
      remoteAgentDeviceId: 'share:s1',
      restarting: () => true,
      sendToAgent: async () => createHostSendFailure('LAZY_CREATE_FAILED', errorText, {
        remoteAgentDeviceId: 'share:s1',
        ...(replayScope ? { startupReplayScope: replayScope } : {}),
      }),
    });

    coordinator.enqueue('sess-term', remoteItem('c-term', 'share:s1'));
    await vi.advanceTimersByTimeAsync(0);
    expect(coordinator.getProjection('sess-term').autoResumePending).toBeUndefined();
    expect(coordinator.getProjection('sess-term').error).toContain(errorText);
    expect(coordinator.getProjection('sess-term').pendingQueue[0]?.waitingForRemoteAccount).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    coordinator.disposeRemoteStartupRecoveries();
  });

  it('retries read-only owner stage failures and skips local sessions', async () => {
    vi.useFakeTimers();
    const { coordinator: localCoord } = createHarness({
      remoteAgentDeviceId: null,
      sendToAgent: async () => createHostSendFailure('LAZY_CREATE_FAILED', '[TIMEOUT] local fail'),
    });
    localCoord.enqueue('sess-local', remoteItem('c-local', null));
    await vi.advanceTimersByTimeAsync(0);
    expect(localCoord.getProjection('sess-local').autoResumePending).toBeUndefined();
    expect(localCoord.getProjection('sess-local').error).toContain('[TIMEOUT]');

    const { coordinator: ownerCoord } = createHarness({
      remoteAgentDeviceId: 'share:s1',
      restarting: () => true,
      sendToAgent: async () => createHostSendFailure(
        'LAZY_CREATE_FAILED',
        '[SHARED_TASK_RECOVERY_timeout] [SHARED_TASK_STAGE_owner] owner restarting',
        { remoteAgentDeviceId: 'share:s1', startupReplayScope: 'full-bootstrap' },
      ),
    });
    ownerCoord.enqueue('sess-owner', remoteItem('c-owner', 'share:s1'));
    await vi.advanceTimersByTimeAsync(0);
    expect(ownerCoord.getProjection('sess-owner').autoResumePending).toMatchObject({
      attempt: 1,
      providerRestarting: true,
    });
    ownerCoord.disposeRemoteStartupRecoveries();
  });

  it('bounds slow startup failures to a fixed 3-minute deadline instead of resetting attempt to 1', async () => {
    vi.useFakeTimers();
    let clock = 1_000;
    let calls = 0;
    const { coordinator } = createHarness({
      remoteAgentDeviceId: 'share:s1',
      restarting: () => true,
      now: () => clock,
      delayMs: () => 500,
      sendToAgent: async () => {
        calls += 1;
        if (calls === 2) clock += 240_000;
        return createHostSendFailure('LAZY_CREATE_FAILED', '[SHARED_TASK_RECOVERY_timeout] [SHARED_TASK_STAGE_owner]', {
          remoteAgentDeviceId: 'share:s1',
        });
      },
    });

    coordinator.enqueue('sess-slow', remoteItem('c-slow', 'share:s1'));
    await vi.advanceTimersByTimeAsync(0);
    expect(coordinator.getProjection('sess-slow').autoResumePending).toMatchObject({ attempt: 1 });

    clock += 500;
    await vi.advanceTimersByTimeAsync(500);
    expect(calls).toBe(2);
    expect(coordinator.getProjection('sess-slow').autoResumePending).toBeUndefined();
    expect(coordinator.getProjection('sess-slow').error).toContain('SHARED_TASK_RECOVERY_timeout');
    coordinator.disposeRemoteStartupRecoveries();
  });

  it('abandons without retrying when 1h sleep, boundary clamp, or slow isEligible crosses the 3-minute deadline', async () => {
    vi.useFakeTimers();

    let clockA = 0;
    let timerCbA: (() => void) | null = null;
    const isEligibleA = vi.fn(async () => true);
    let callsA = 0;
    const { coordinator: coordA } = createHarness({
      remoteAgentDeviceId: 'share:s1',
      now: () => clockA,
      delayMs: () => 5_000,
      setTimer: (fn) => {
        timerCbA = fn;
        return 1 as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: () => {},
      isEligible: isEligibleA,
      sendToAgent: async () => {
        callsA += 1;
        return createHostSendFailure('LAZY_CREATE_FAILED', '[TIMEOUT] sleep', { remoteAgentDeviceId: 'share:s1' });
      },
    });
    coordA.enqueue('sess-sleep', remoteItem('c-sleep', 'share:s1'));
    await flushMicrotasks();
    expect(callsA).toBe(1);
    clockA = 3_600_000;
    timerCbA!();
    await flushMicrotasks();
    expect(isEligibleA).not.toHaveBeenCalled();
    expect(callsA).toBe(1);
    expect(coordA.getProjection('sess-sleep').autoResumePending).toBeUndefined();
    expect(coordA.getProjection('sess-sleep').error).toContain('[TIMEOUT] sleep');

    let clockB = 0;
    let callsB = 0;
    const { coordinator: coordB } = createHarness({
      remoteAgentDeviceId: 'share:s1',
      now: () => clockB,
      delayMs: () => 5_000,
      sendToAgent: async () => {
        callsB += 1;
        if (callsB === 2) clockB = 179_000;
        return createHostSendFailure('LAZY_CREATE_FAILED', '[TIMEOUT] boundary', { remoteAgentDeviceId: 'share:s1' });
      },
    });
    coordB.enqueue('sess-boundary', remoteItem('c-boundary', 'share:s1'));
    await vi.advanceTimersByTimeAsync(0);
    expect(callsB).toBe(1);
    clockB = 5_000;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(callsB).toBe(2);
    expect(coordB.getProjection('sess-boundary').autoResumePending).toMatchObject({ attempt: 2 });
    clockB = 180_000;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(callsB).toBe(2);
    expect(coordB.getProjection('sess-boundary').autoResumePending).toBeUndefined();
    expect(coordB.getProjection('sess-boundary').error).toContain('[TIMEOUT] boundary');

    let clockC = 0;
    let resolveEligibleC: ((ok: boolean) => void) | null = null;
    let callsC = 0;
    const { coordinator: coordC } = createHarness({
      remoteAgentDeviceId: 'share:s1',
      now: () => clockC,
      delayMs: () => 500,
      isEligible: () => new Promise<boolean>((resolve) => { resolveEligibleC = resolve; }),
      sendToAgent: async () => {
        callsC += 1;
        return createHostSendFailure('LAZY_CREATE_FAILED', '[TIMEOUT] slow-elig', { remoteAgentDeviceId: 'share:s1' });
      },
    });
    coordC.enqueue('sess-slow-elig', remoteItem('c-slow-elig', 'share:s1'));
    await vi.advanceTimersByTimeAsync(0);
    clockC = 179_500;
    await vi.advanceTimersByTimeAsync(500);
    expect(resolveEligibleC).toBeTypeOf('function');
    clockC = 180_100;
    resolveEligibleC!(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(callsC).toBe(1);
    expect(coordC.getProjection('sess-slow-elig').autoResumePending).toBeUndefined();
    expect(coordC.getProjection('sess-slow-elig').error).toContain('[TIMEOUT] slow-elig');

    coordA.disposeRemoteStartupRecoveries();
    coordB.disposeRemoteStartupRecoveries();
    coordC.disposeRemoteStartupRecoveries();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('isolates newer generation lease & listeners when stale isEligible settles after Stop + new enqueue', async () => {
    vi.useFakeTimers();
    const eligibleResolvers: Array<(ok: boolean) => void> = [];
    const eligibleSignals: AbortSignal[] = [];
    const unsubs: Array<ReturnType<typeof vi.fn>> = [];
    let calls = 0;

    const { coordinator } = createHarness({
      remoteAgentDeviceId: 'share:s1',
      delayMs: () => 500,
      onPeerRecovered: () => {
        const unsub = vi.fn();
        unsubs.push(unsub);
        return unsub;
      },
      isEligible: (_sid, signal) => {
        eligibleSignals.push(signal);
        return new Promise<boolean>((resolve) => {
          eligibleResolvers.push(resolve);
        });
      },
      sendToAgent: async () => {
        calls += 1;
        return createHostSendFailure('LAZY_CREATE_FAILED', '[TIMEOUT] race', { remoteAgentDeviceId: 'share:s1' });
      },
    });

    coordinator.enqueue('sess-gen', remoteItem('c-gen1', 'share:s1'));
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(500);
    expect(eligibleResolvers).toHaveLength(1);
    expect(eligibleSignals[0]!.aborted).toBe(false);

    coordinator.stop('sess-gen');
    expect(eligibleSignals[0]!.aborted).toBe(true);
    expect(unsubs[0]).toHaveBeenCalledOnce();

    coordinator.enqueue('sess-gen', remoteItem('c-gen2', 'share:s1'));
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(2);
    expect(coordinator.getProjection('sess-gen').autoResumePending).toMatchObject({ attempt: 1 });
    expect(unsubs).toHaveLength(2);
    expect(unsubs[1]).not.toHaveBeenCalled();

    eligibleResolvers[0]!(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(coordinator.getProjection('sess-gen').autoResumePending).toMatchObject({ attempt: 1 });
    expect(unsubs[1]).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(500);
    expect(eligibleResolvers).toHaveLength(2);
    eligibleResolvers[1]!(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(3);

    coordinator.disposeRemoteStartupRecoveries();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cancels lease and unsubscribes listener cleanly on head removal, reorder, or dispatch acceptance', async () => {
    vi.useFakeTimers();
    const unsubs: Array<ReturnType<typeof vi.fn>> = [];
    let shouldSucceed = false;
    let running = false;

    const { coordinator } = createHarness({
      remoteAgentDeviceId: 'share:s1',
      isTurnRunning: () => running,
      delayMs: () => 5_000,
      onPeerRecovered: () => {
        const unsub = vi.fn();
        unsubs.push(unsub);
        return unsub;
      },
      sendToAgent: async () => {
        if (shouldSucceed) {
          return { kind: 'session-dispatch', source: 'test', dispatched: true };
        }
        return createHostSendFailure('LAZY_CREATE_FAILED', '[TIMEOUT] transient', { remoteAgentDeviceId: 'share:s1' });
      },
    });

    coordinator.enqueue('sess-clean', remoteItem('c-rem', 'share:s1'));
    await vi.advanceTimersByTimeAsync(0);
    expect(coordinator.getProjection('sess-clean').autoResumePending).toMatchObject({ attempt: 1 });
    coordinator.remove('sess-clean', 'c-rem');
    expect(unsubs[0]).toHaveBeenCalledOnce();
    expect(coordinator.getProjection('sess-clean').autoResumePending).toBeUndefined();

    running = true;
    coordinator.enqueue('sess-move', remoteItem('c-head', 'share:s1'));
    coordinator.enqueue('sess-move', remoteItem('c-second', 'share:s1'));
    running = false;
    coordinator.wakeSession('sess-move', 'idle');
    await vi.advanceTimersByTimeAsync(0);
    expect(coordinator.getProjection('sess-move').autoResumePending).toMatchObject({ attempt: 1 });
    expect(coordinator.getProjection('sess-move').pendingQueue.map(item => [item.clientId, item.waitingForRemoteAccount]))
      .toEqual([['c-head', true], ['c-second', undefined]]);
    expect(unsubs).toHaveLength(2);
    expect(unsubs[1]).not.toHaveBeenCalled();
    shouldSucceed = true;
    coordinator.move('sess-move', 'c-second', 0);
    expect(unsubs[1]).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(0);
    expect(coordinator.getProjection('sess-move').autoResumePending).toBeUndefined();
    expect(coordinator.getProjection('sess-move').pendingQueue.map((item) => item.clientId)).toEqual(['c-head']);
    expect(coordinator.getProjection('sess-move').pendingQueue[0]?.waitingForRemoteAccount).toBeUndefined();
    coordinator.clearSession('sess-move');

    shouldSucceed = false;
    coordinator.enqueue('sess-ok', remoteItem('c-ok', 'share:s1'));
    await vi.advanceTimersByTimeAsync(0);
    expect(coordinator.getProjection('sess-ok').autoResumePending).toMatchObject({ attempt: 1 });
    shouldSucceed = true;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(unsubs[2]).toHaveBeenCalledOnce();
    expect(coordinator.getProjection('sess-ok').autoResumePending).toBeUndefined();
    expect(coordinator.getProjection('sess-ok').error).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    coordinator.disposeRemoteStartupRecoveries();
  });

  it('cancels remote startup lease and dispatches the next message when hold or releaseHold displaces the leased head', async () => {
    vi.useFakeTimers();
    const unsubs: Array<ReturnType<typeof vi.fn>> = [];
    let shouldSucceed = false;
    let running = true;
    const sentClientIds: string[] = [];

    const { coordinator } = createHarness({
      remoteAgentDeviceId: 'share:s1',
      isTurnRunning: () => running,
      delayMs: () => 5_000,
      onPeerRecovered: () => {
        const unsub = vi.fn();
        unsubs.push(unsub);
        return unsub;
      },
      sendToAgent: async (_sid, _msg, _create, opts) => {
        if (shouldSucceed) {
          sentClientIds.push(opts.persistUserMessage?.clientId ?? '');
          return { kind: 'session-dispatch', source: 'test', dispatched: true };
        }
        return createHostSendFailure('LAZY_CREATE_FAILED', '[TIMEOUT] transient', { remoteAgentDeviceId: 'share:s1' });
      },
    });

    coordinator.enqueue('sess-release', remoteItem('c-held', 'share:s1'));
    coordinator.enqueue('sess-release', remoteItem('c-head', 'share:s1'));
    coordinator.hold('sess-release', 'c-held');
    running = false;
    coordinator.wakeSession('sess-release', 'idle');
    await vi.advanceTimersByTimeAsync(0);
    coordinator.move('sess-release', 'c-held', 0);
    const waiting = coordinator.getProjection('sess-release');
    expect(waiting.autoResumePending).toMatchObject({ attempt: 1 });
    expect(waiting.pendingQueue.map(item => [item.clientId, item.waitingForRemoteAccount]))
      .toEqual([['c-held', undefined], ['c-head', true]]);
    expect(unsubs).toHaveLength(1);
    shouldSucceed = true;
    coordinator.releaseHold('sess-release', 'c-held');
    expect(unsubs[0]).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(0);
    const released = coordinator.getProjection('sess-release');
    expect(released.autoResumePending).toBeUndefined();
    expect(released.recovery).toBeNull();
    expect(released.pendingQueue.map(item => [item.clientId, item.waitingForRemoteAccount]))
      .toEqual([['c-head', undefined]]);
    expect(sentClientIds).toEqual(['c-held']);
    coordinator.clearSession('sess-release');

    shouldSucceed = false;
    running = true;
    coordinator.enqueue('sess-hold-next', remoteItem('c-lease', 'share:s1'));
    coordinator.enqueue('sess-hold-next', remoteItem('c-next', 'share:s1'));
    running = false;
    coordinator.wakeSession('sess-hold-next', 'idle');
    await vi.advanceTimersByTimeAsync(0);
    expect(coordinator.getProjection('sess-hold-next').autoResumePending).toMatchObject({ attempt: 1 });
    expect(unsubs).toHaveLength(2);
    shouldSucceed = true;
    coordinator.hold('sess-hold-next', 'c-lease');
    expect(unsubs[1]).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(0);
    expect(coordinator.getProjection('sess-hold-next').autoResumePending).toBeUndefined();
    expect(coordinator.getProjection('sess-hold-next').recovery).toBeNull();
    expect(sentClientIds).toEqual(['c-held', 'c-next']);
    coordinator.clearSession('sess-hold-next');

    shouldSucceed = false;
    coordinator.enqueue('sess-hold-only', remoteItem('c-only', 'share:s1'));
    await vi.advanceTimersByTimeAsync(0);
    expect(coordinator.getProjection('sess-hold-only').autoResumePending).toMatchObject({ attempt: 1 });
    expect(unsubs).toHaveLength(3);
    coordinator.hold('sess-hold-only', 'c-only');
    expect(unsubs[2]).toHaveBeenCalledOnce();
    expect(coordinator.getProjection('sess-hold-only').autoResumePending).toBeUndefined();
    expect(coordinator.getProjection('sess-hold-only').recovery).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    coordinator.disposeRemoteStartupRecoveries();
  });

  it('keeps an in-flight remote startup lease intact when holding or releasing another queued message', async () => {
    vi.useFakeTimers();
    const unsubs: Array<ReturnType<typeof vi.fn>> = [];
    let attempt = 0;
    let releaseRetrySend!: () => void;
    let running = true;

    const { coordinator } = createHarness({
      remoteAgentDeviceId: 'share:s1',
      isTurnRunning: () => running,
      delayMs: () => 5_000,
      onPeerRecovered: () => {
        const unsub = vi.fn();
        unsubs.push(unsub);
        return unsub;
      },
      sendToAgent: async () => {
        attempt += 1;
        if (attempt === 2) {
          await new Promise<void>((resolve) => {
            releaseRetrySend = resolve;
          });
        }
        return createHostSendFailure('LAZY_CREATE_FAILED', '[TIMEOUT] transient', { remoteAgentDeviceId: 'share:s1' });
      },
    });

    coordinator.enqueue('sess-inflight', remoteItem('c-lease', 'share:s1'));
    coordinator.enqueue('sess-inflight', remoteItem('c-tail', 'share:s1'));
    running = false;
    coordinator.wakeSession('sess-inflight', 'idle');
    await vi.advanceTimersByTimeAsync(0);
    expect(coordinator.getProjection('sess-inflight').autoResumePending).toMatchObject({ attempt: 1 });
    expect(unsubs).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(5_000);
    expect(attempt).toBe(2);
    expect(unsubs[0]).toHaveBeenCalledOnce();
    const inFlightToken = coordinator.getAutoResumeAttemptToken('sess-inflight');
    expect(inFlightToken).not.toBeNull();

    coordinator.hold('sess-inflight', 'c-tail');
    coordinator.releaseHold('sess-inflight', 'c-tail');
    expect(unsubs[0]).toHaveBeenCalledOnce();
    expect(coordinator.getAutoResumeAttemptToken('sess-inflight')).toBe(inFlightToken);

    releaseRetrySend();
    await vi.advanceTimersByTimeAsync(0);
    expect(coordinator.getProjection('sess-inflight').autoResumePending).toMatchObject({ attempt: 2 });
    coordinator.disposeRemoteStartupRecoveries();
  });

  it('clears autoResumeAttemptToken and lease on dispatch acceptance, catch, and screening block without bleeding sessionTotal', async () => {
    vi.useFakeTimers();
    let mode: 'fail' | 'dispatch' | 'throw' | 'block' = 'fail';
    const { coordinator } = createHarness({
      remoteAgentDeviceId: 'share:s1',
      delayMs: () => 1_000,
      screenUserMessage: async () => (mode === 'block' ? { action: 'block', ghostId: 'g1', ghostName: 'guard', reason: 'blocked' } : { action: 'allow' }),
      sendToAgent: async () => {
        if (mode === 'dispatch') return { kind: 'session-dispatch', source: 'test', dispatched: true };
        if (mode === 'throw') throw new Error('unexpected beforeSend throw');
        return createHostSendFailure('LAZY_CREATE_FAILED', '[TIMEOUT] transient', { remoteAgentDeviceId: 'share:s1' });
      },
    });

    coordinator.enqueue('sess-tok-1', remoteItem('c-tok-1', 'share:s1'));
    await vi.advanceTimersByTimeAsync(0);
    const token1 = coordinator.getAutoResumeAttemptToken('sess-tok-1');
    expect(token1).toBeTypeOf('number');
    expect(token1!).toBeLessThan(0);
    expect(coordinator.getProjection('sess-tok-1').autoResumePending).toMatchObject({ attempt: 1, sessionTotal: 1 });

    mode = 'dispatch';
    await vi.advanceTimersByTimeAsync(1_000);
    expect(coordinator.getAutoResumeAttemptToken('sess-tok-1')).toBeNull();
    expect(coordinator.getProjection('sess-tok-1').autoResumePending).toBeUndefined();

    mode = 'fail';
    coordinator.enqueue('sess-tok-2', remoteItem('c-tok-2', 'share:s1'));
    await vi.advanceTimersByTimeAsync(0);
    expect(coordinator.getProjection('sess-tok-2').autoResumePending).toMatchObject({ attempt: 1, sessionTotal: 1 });
    mode = 'throw';
    await vi.advanceTimersByTimeAsync(1_000);
    expect(coordinator.getAutoResumeAttemptToken('sess-tok-2')).toBeNull();
    expect(coordinator.getProjection('sess-tok-2').autoResumePending).toBeUndefined();

    mode = 'fail';
    coordinator.enqueue('sess-tok-3', remoteItem('c-tok-3', 'share:s1'));
    await vi.advanceTimersByTimeAsync(0);
    expect(coordinator.getAutoResumeAttemptToken('sess-tok-3')).not.toBeNull();
    mode = 'block';
    await vi.advanceTimersByTimeAsync(1_000);
    expect(coordinator.getAutoResumeAttemptToken('sess-tok-3')).toBeNull();
    expect(coordinator.getProjection('sess-tok-3').autoResumePending).toBeUndefined();
    coordinator.disposeRemoteStartupRecoveries();
  });

  it('silently drops pending lease across ownerScope change without emitting cross-account projections', async () => {
    vi.useFakeTimers();
    let ownerScope: string | null = 'cloud:acct-a:1';
    let calls = 0;
    const emitProjection = vi.fn();
    const { coordinator } = createHarness({
      remoteAgentDeviceId: 'share:s1',
      delayMs: () => 2_000,
      getOwnerScope: () => ownerScope,
      emitProjection,
      sendToAgent: async () => {
        calls += 1;
        return createHostSendFailure('LAZY_CREATE_FAILED', '[TIMEOUT] transient', { remoteAgentDeviceId: 'share:s1' });
      },
    });

    coordinator.enqueue('sess-owner-a', remoteItem('c-a', 'share:s1'));
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    emitProjection.mockClear();

    ownerScope = 'cloud:acct-a:2';
    await vi.advanceTimersByTimeAsync(2_000);
    expect(calls).toBe(1);
    expect(emitProjection).not.toHaveBeenCalled();
    expect(coordinator.getAutoResumeAttemptToken('sess-owner-a')).toBeNull();
    expect(coordinator.getProjection('sess-owner-a').autoResumePending).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('invokes onUserEnqueue when the user removes a recovering remote startup queue-head', async () => {
    vi.useFakeTimers();
    const onUserEnqueue = vi.fn();
    const { coordinator } = createHarness({
      remoteAgentDeviceId: 'share:s1',
      delayMs: () => 5_000,
      onUserEnqueue,
    });

    coordinator.enqueue('sess-rm-hook', remoteItem('c-rm-hook', 'share:s1'));
    await vi.advanceTimersByTimeAsync(0);
    onUserEnqueue.mockClear();
    coordinator.remove('sess-rm-hook', 'c-rm-hook');
    expect(onUserEnqueue).toHaveBeenCalledOnce();
    expect(onUserEnqueue).toHaveBeenCalledWith('sess-rm-hook');
    coordinator.disposeRemoteStartupRecoveries();
  });

  it('fails fast before attempt 0 in probeSharedTask when parent deadlineAt has already elapsed', async () => {
    const probe = vi.fn(async () => 'should-not-run');
    const expiredDeadline = performance.now();
    await expect(
      probeSharedTask('capability', probe, () => {}, undefined, { deadlineAt: expiredDeadline }),
    ).rejects.toThrow('[SHARED_TASK_RECOVERY_timeout]');
    expect(probe).not.toHaveBeenCalled();

    const probeOk = vi.fn(async () => 'ok');
    await expect(
      probeSharedTask('capability', probeOk, () => {}, undefined, { deadlineAt: performance.now() + 60_000 }),
    ).resolves.toBe('ok');
    expect(probeOk).toHaveBeenCalledOnce();
  });
});
