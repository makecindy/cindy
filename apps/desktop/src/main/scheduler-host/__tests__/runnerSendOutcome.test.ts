import fs from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as ownerContext from '../../ownerContext.js';
import { captureManualPiBillingRecovery, flushScheduledBillingWrites } from '../billingHolds.js';
import type { ScheduledModelSelection } from '../../maker-ipc/scheduledModelSelection';
import { describe, expect, it, vi, beforeEach, onTestFinished } from 'vitest';
import { sharedTaskGuestPeer } from '@cindy/device-link';

import type {
  AgentEvent,
  Maker,
  Session,
  SessionSendResult,
} from '@cindy/maker-core';
import type {
  FireContext,
  Logger,
  Notifier,
  Schedule,
  ScheduleRun,
} from '@cindy/maker-scheduler';

const mocks = vi.hoisted(() => ({
  createMessage: vi.fn(),
  getSessionRowSnapshot: vi.fn(),
  restoreArchivedSessionForSend: vi.fn(),
  ensureDialogueWorkspaceDir: vi.fn(),
  wireSessionToIpc: vi.fn(),
  isSessionInTurn: vi.fn(() => false),
  resolveWorkingDir: vi.fn(),
  backfillSessionMeta: vi.fn(),
}));

vi.mock('../../localDb/ipc/messages.js', () => ({
  createMessage: mocks.createMessage,
}));

vi.mock('../../localDb/ipc/sessions.js', () => ({
  getSessionRowSnapshot: mocks.getSessionRowSnapshot,
  restoreArchivedSessionForSend: mocks.restoreArchivedSessionForSend,
  touchUserSendInDb: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../localDb/dialogueWorkspace', () => ({
  ensureDialogueWorkspaceDir: mocks.ensureDialogueWorkspaceDir,
}));

vi.mock('../../maker-ipc/register.js', () => ({
  wireSessionToIpc: mocks.wireSessionToIpc,
  isSessionInTurn: mocks.isSessionInTurn,
  noteSilentStopUserSend: vi.fn(),
  onSilentStopSettled: vi.fn(() => () => {}),
}));

vi.mock('../workdir-resolver', () => ({
  resolveWorkingDir: mocks.resolveWorkingDir,
}));

vi.mock('../runners/_shared', () => ({
  backfillSessionMeta: mocks.backfillSessionMeta,
}));

import { RemoteAgentRemoteError } from '../../remote-agent/controller/runClient';
import { MakerScheduleRunner } from '../runner.desktop';
import { ChannelReplyUnavailableError, onChannelTurn, publishChannelTurn } from '../../maker-ipc/channelTurnSignal';
import { ScheduledModelSelectionBusyError } from '../../maker-ipc/scheduledModelSelection';
import { isHeadlessGhostSetupTurn } from '../../mcp-integrations/ghostSetupInteractionSurface';
import { GitSnapshotCoordinator } from '../../git-snapshot/gitSnapshotCoordinator.js';

type SessionSendOptions = Parameters<Session['send']>[1];
type SendImpl = (
  message: Parameters<Session['send']>[0],
  opts?: SessionSendOptions,
) => Promise<SessionSendResult>;

interface FakeSessionHarness {
  session: Session;
  send: ReturnType<typeof vi.fn<SendImpl>>;
  off: ReturnType<typeof vi.fn>;
  emit(event: AgentEvent): void;
  listenerCount(): number;
}

function createSessionHarness(sendImpl: SendImpl): FakeSessionHarness {
  const listeners: Array<(event: AgentEvent) => void> = [];
  const off = vi.fn(() => {
    listeners.splice(0, listeners.length);
  });
  const send = vi.fn<SendImpl>(sendImpl);
  const session = {
    id: 'scheduler-session',
    agentKind: 'codex',
    send,
    getStatus: () => 'active',
    hasStartedClosing: () => false,
    manageAsyncUserQuestions: () => ({ questions: [] }),
    onEvent(listener: (event: AgentEvent) => void) {
      listeners.push(listener);
      return off;
    },
    abort: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
  } as unknown as Session;

  return {
    session,
    send,
    off,
    emit(event: AgentEvent) {
      for (const listener of [...listeners]) listener(event);
    },
    listenerCount() {
      return listeners.length;
    },
  };
}

function createLogger(): Logger & {
  warn: ReturnType<typeof vi.fn>;
  info: ReturnType<typeof vi.fn>;
  debug: ReturnType<typeof vi.fn>;
  error: ReturnType<typeof vi.fn>;
} {
  return {
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
  };
}

function baseSchedule(overrides: Partial<Schedule> = {}): Schedule {
  return {
    id: 'schedule-1',
    name: 'review-pr unattended run',
    prompt: 'PROMPT_SECRET full user message TOKEN_VALUE file body',
    jobType: 'prompt',
    source: 'user',
    kind: 'cron',
    cronExpr: '0 9 * * *',
    timezone: 'Asia/Hong_Kong',
    recurring: true,
    manual: false,
    agentKind: 'codex',
    // 留空模型要靠默认解析(本 harness 未接),这里显式给模型。
    model: 'gpt-6-astra',
    workspaceKind: 'project',
    workingDir: 'F:\\XDMaker',
    useWorktree: false,
    notify: { desktop: true, feishu: false },
    status: 'active',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function createFireContext(): FireContext & {
  controller: AbortController;
  removeAbortListener: ReturnType<typeof vi.spyOn>;
} {
  const abortController = new AbortController();
  const removeAbortListener = vi.spyOn(abortController.signal, 'removeEventListener');
  return {
    runId: 'run-1',
    firedAt: 1_700_000_000_100,
    signal: abortController.signal,
    controller: abortController,
    onSessionBound: vi.fn(async () => undefined),
    removeAbortListener,
  };
}

function createRunnerHarness(
  session: Session,
  depsOverrides: Partial<ConstructorParameters<typeof MakerScheduleRunner>[0]> = {},
) {
  const logger = createLogger();
  const notifier: Notifier & { notify: ReturnType<typeof vi.fn> } = {
    notify: vi.fn(async () => undefined),
  };
  const maker = {
    createSession: vi.fn(async () => session),
    getSession: vi.fn((id: string) => session.id === id ? session : undefined),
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
    ...depsOverrides,
  });
  return { runner, logger, notifier, maker };
}

async function settleWithin<T>(
  promise: Promise<T>,
  ms = 50,
): Promise<
  | { status: 'resolved'; value: T }
  | { status: 'rejected'; error: unknown }
  | { status: 'timeout' }
> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<{ status: 'timeout' }>((resolve) => {
    timeoutId = setTimeout(() => resolve({ status: 'timeout' }), ms);
  });
  const result = await Promise.race([
    promise.then(
      (value) => ({ status: 'resolved' as const, value }),
      (error) => ({ status: 'rejected' as const, error }),
    ),
    timeout,
  ]);
  if (timeoutId) clearTimeout(timeoutId);
  return result;
}

function latestNotifiedRun(notifier: Notifier & { notify: ReturnType<typeof vi.fn> }): ScheduleRun {
  return notifier.notify.mock.calls.at(-1)?.[1] as ScheduleRun;
}

function expectSafeSendFailureLog(
  logger: ReturnType<typeof createLogger>,
  expected: {
    source: string;
    reason: string;
    action?: string;
  },
): void {
  expect(logger.warn).toHaveBeenCalledWith(
    '[runner] session send failed before dispatch',
    expect.objectContaining({
      kind: 'session-dispatch',
      source: expected.source,
      owner: 'scheduler-host',
      entrypoint: 'scheduler-host.runner.fire',
      sessionId: 'scheduler-session',
      action: expected.action ?? 'send-user-prompt',
      reason: expected.reason,
      context: expect.stringContaining('scheduler-host.runner.fire'),
    }),
  );
  const loggedPayload = JSON.stringify(logger.warn.mock.calls);
  expect(loggedPayload).not.toContain('PROMPT_SECRET');
  expect(loggedPayload).not.toContain('full user message');
  expect(loggedPayload).not.toContain('TOKEN_VALUE');
  expect(loggedPayload).not.toContain('file body');
}

describe('MakerScheduleRunner send outcome policy', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.createMessage.mockResolvedValue(undefined);
    mocks.backfillSessionMeta.mockResolvedValue(undefined);
    mocks.resolveWorkingDir.mockResolvedValue({ ok: true, path: 'F:\\XDMaker' });
    mocks.isSessionInTurn.mockReturnValue(false);
    mocks.getSessionRowSnapshot.mockResolvedValue({
      status: 'active',
    });
  });

  // Unit: missing original channel input is a visible failed run, before provider dispatch.
  // Existing send-error tests do not cover rejection by the channel provenance resolver.
  it('reports unavailable reply provenance without dispatching the scheduled prompt', async () => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    const { runner, notifier } = createRunnerHarness(h.session, {
      replyRequest: async () => { throw new ChannelReplyUnavailableError(); },
    });
    await expect(runner.fire(baseSchedule(), createFireContext())).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
    expect(h.send).not.toHaveBeenCalled();
    expect(latestNotifiedRun(notifier)).toMatchObject({ status: 'failed', errorMsg: expect.stringContaining('CHANNEL_REPLY_SOURCE_UNAVAILABLE') });
  });

  // Unit: the Desktop launcher must install the exact source before provider dispatch.
  // The shared Host script test alone cannot catch a missing channel port in Desktop.
  it.each([undefined, { sessionId: 'original-task', clientId: 'accepted-input' }])('marks legacy and input-bound Desktop dispatches as scheduled followups (%j)', async (request) => {
    const listener = vi.fn();
    const stop = onChannelTurn(listener);
    onTestFinished(stop);
    const h = createSessionHarness(async () => {
      await publishChannelTurn(h.session, 'starting');
      return { accepted: false, reason: 'cancelled-before-dispatch' };
    });
    const { runner } = createRunnerHarness(h.session, { replyRequest: async () => request });
    await expect(runner.fire(baseSchedule(), createFireContext())).rejects.toThrow('cancelled-before-dispatch');
    expect(listener).toHaveBeenCalledWith(h.session, 'starting', 'scheduled-followup', request);
  });

  it('marks accepted:false scheduler runs failed without waiting for terminal events; review-pr inherits this runner policy', async () => {
    const h = createSessionHarness(async () => ({
      accepted: false,
      reason: 'cancelled-before-dispatch',
    }));
    const { runner, logger, notifier } = createRunnerHarness(h.session);
    const ctx = createFireContext();
    const firePromise = runner.fire(baseSchedule(), ctx);

    const settled = await settleWithin(firePromise);

    expect(settled.status).toBe('rejected');
    const run = latestNotifiedRun(notifier);
    expect(run.status).toBe('failed');
    expect(run.status).not.toBe('skipped');
    expect(run.errorMsg).toContain('cancelled-before-dispatch');
    expectSafeSendFailureLog(logger, {
      source: 'scheduler-runner',
      reason: 'cancelled-before-dispatch',
    });
    expect(h.off).toHaveBeenCalledTimes(1);
    expect(ctx.removeAbortListener).toHaveBeenCalledTimes(1);
    expect(h.session.close).not.toHaveBeenCalled();
  });

  it('treats a cancelled send result as an abort when the fire is cancelled', async () => {
    const ctx = createFireContext();
    const h = createSessionHarness(async () => {
      ctx.controller.abort();
      return { accepted: false, reason: 'cancelled-before-dispatch' };
    });
    const { runner, notifier } = createRunnerHarness(h.session);

    await expect(runner.fire(baseSchedule(), ctx)).rejects.toThrow(/schedule fire aborted/);
    expect(notifier.notify).not.toHaveBeenCalled();
    expect(h.off).toHaveBeenCalledTimes(1);
    expect(ctx.removeAbortListener).toHaveBeenCalledTimes(1);
  });

  it('closes an accepted ephemeral turn before propagating an abort', async () => {
    const ctx = createFireContext();
    const h = createSessionHarness(async (_message, opts) => {
      await opts?.onAccepted?.();
      ctx.controller.abort();
      throw new Error('send interrupted by abort');
    });
    const { runner, maker, notifier } = createRunnerHarness(h.session);

    await expect(runner.fire(baseSchedule(), ctx)).rejects.toThrow(/send interrupted by abort/);
    expect(maker.closeSession).toHaveBeenCalledTimes(1);
    expect(maker.closeSession).toHaveBeenCalledWith('scheduler-session');
    expect(notifier.notify).not.toHaveBeenCalled();
  });

  it.each([false, true])('applies the route before heartbeat meta lookup (explicit selection: %s)', async (explicit) => {
    const order: string[] = [];
    const h = createSessionHarness(async () => {
      order.push('send');
      return {
        accepted: false,
        reason: 'cancelled-before-dispatch',
      };
    });
    const releaseAgentSwitchLock = vi.fn(() => {
      order.push('release');
    });
    const acquirePendingAgentSwitch = vi.fn(async (_id: string, _signal?: AbortSignal, selection?: ScheduledModelSelection) => {
      order.push('apply');
      return selection ? { release: releaseAgentSwitchLock, selection } : releaseAgentSwitchLock;
    });
    const { runner, maker } = createRunnerHarness(h.session, { acquirePendingAgentSwitch });
    vi.mocked(maker.getSessionMeta).mockImplementation(async () => {
      order.push('meta');
      return {
        id: 'scheduler-session',
        agentKind: 'codex',
        workDir: 'F:\\XDMaker',
        model: 'gpt-5.5-codex',
        effort: 'high',
        permissionMode: 'bypassPermissions',
        fastMode: true,
      } as never;
    });
    mocks.getSessionRowSnapshot.mockResolvedValue({
      status: 'active',
      userSendAt: null,
      providerId: null,
    });
    const ctx = createFireContext();

    await expect(
      runner.fire(
        baseSchedule({
          targetSessionId: 'scheduler-session',
          agentKind: 'claude-code',
          model: explicit ? 'gpt-5.5-codex' : undefined,
          ...(explicit ? { modelAgentKind: 'codex' as const, providerId: 'xd', effort: 'high', fastMode: true } : {}),
        }),
        ctx,
      ),
    ).rejects.toThrow(/cancelled-before-dispatch/);

    expect(order.slice(0, 2)).toEqual(['apply', 'meta']);
    if (explicit) {
      expect(acquirePendingAgentSwitch).toHaveBeenCalledWith('scheduler-session', ctx.signal, {
        agentKind: 'codex', model: 'gpt-5.5-codex', providerId: 'xd', effort: 'high', fastMode: true,
      }, undefined, expect.any(Function));
    } else {
      expect(acquirePendingAgentSwitch).toHaveBeenCalledWith('scheduler-session', ctx.signal);
    }
    expect(maker.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'scheduler-session',
        agentKind: 'codex',
        model: 'gpt-5.5-codex',
      }),
    );
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['apply', 'meta', 'send', 'release']);
  });


  it('defers an explicit selection when the target is busy without dispatching', async () => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    const { runner, maker } = createRunnerHarness(h.session, {
      acquirePendingAgentSwitch: vi.fn(async () => { throw new ScheduledModelSelectionBusyError('busy'); }),
    });
    const result = await runner.fire(baseSchedule({ targetSessionId: 'scheduler-session',
      modelAgentKind: 'pi', model: 'grok-4.6' }), createFireContext());
    expect(result).toMatchObject({ deferred: true, sessionId: 'scheduler-session' });
    expect(maker.createSession).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
  });

  it('releases the heartbeat route lock before deferring to recent user activity', async () => {
    const order: string[] = [];
    const h = createSessionHarness(async () => ({ accepted: true }));
    const releaseAgentSwitchLock = vi.fn(() => {
      order.push('release');
    });
    const acquirePendingAgentSwitch = vi.fn(async () => releaseAgentSwitchLock);
    const { runner, maker } = createRunnerHarness(h.session, { acquirePendingAgentSwitch });
    vi.mocked(maker.getSessionMeta).mockResolvedValue({
      id: 'scheduler-session',
      agentKind: 'codex',
      workDir: 'F:\\XDMaker',
      model: 'gpt-5.5-codex',
      effort: 'high',
      permissionMode: 'bypassPermissions',
      fastMode: false,
    } as never);
    mocks.getSessionRowSnapshot.mockResolvedValue({
      status: 'active',
      userSendAt: Date.now(),
      providerId: null,
    });
    mocks.isSessionInTurn.mockReturnValue(true);

    const result = await runner.fire(
      baseSchedule({ targetSessionId: 'scheduler-session' }),
      createFireContext(),
    );

    expect(result).toMatchObject({
      sessionId: 'scheduler-session',
      deferred: true,
    });
    expect(order).toEqual(['release']);
    expect(releaseAgentSwitchLock).toHaveBeenCalledTimes(1);
    expect(h.send).not.toHaveBeenCalled();
  });

  it.each([
    { racing: false, target: { status: 'deleted' } },
    { racing: true, target: { status: 'deleted' } },
    { racing: false, target: { status: 'archived', orcaRole: 'worker' } },
    { racing: true, target: { status: 'archived', orcaRole: 'worker' } },
  ])('retires an unavailable managed/deleted target and releases its lock: %j', async ({ racing, target }) => {
    const order: string[] = [];
    const h = createSessionHarness(async () => ({ accepted: true }));
    const releaseAgentSwitchLock = vi.fn(() => {
      order.push('release');
    });
    const acquirePendingAgentSwitch = vi.fn(async () => releaseAgentSwitchLock);
    const { runner, notifier } = createRunnerHarness(h.session, { acquirePendingAgentSwitch });
    notifier.notify.mockImplementation(async () => {
      order.push('notify');
    });
    mocks.getSessionRowSnapshot.mockResolvedValue({
      ...target,
      userSendAt: null,
      providerId: null,
    });
    if (racing) mocks.getSessionRowSnapshot.mockResolvedValueOnce({ status: 'active', userSendAt: null, providerId: null });
    const pause = vi.fn(async () => { order.push('pause'); });
    runner.attachScheduler({ pause } as never);

    await expect(
      runner.fire(
        baseSchedule({ targetSessionId: 'scheduler-session' }),
        createFireContext(),
      ),
    ).resolves.toMatchObject({ skipped: true });

    expect(order).toEqual(racing ? ['release', 'pause'] : ['pause']);
    expect(acquirePendingAgentSwitch).toHaveBeenCalledTimes(racing ? 1 : 0);
    expect(pause).toHaveBeenCalledWith('schedule-1', { exemptRunId: 'run-1' });
    expect(notifier.notify).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
  });

  // Scheduled input must keep both the business task and native history after
  // restoration; the old archived-target test only covered pausing. Unit fixture.
  it.each([false, true])('restores and completes in the original task without rearchiving (persistent=%s)', async (persistentSession) => {
    const target = { status: 'archived', providerId: null, agentDeviceId: 'other-computer' };
    mocks.getSessionRowSnapshot.mockImplementation(async () => ({ ...target }));
    mocks.restoreArchivedSessionForSend.mockImplementation(async () => { target.status = 'active'; });
    const h = createSessionHarness(async (_message, options) => {
      await options?.onAccepted?.();
      h.emit({ type: 'done', sessionId: h.session.id, data: {} } as AgentEvent);
      return { accepted: true };
    });
    const { runner, maker } = createRunnerHarness(h.session, {
      acquirePendingAgentSwitch: async () => {
        expect(target.status).toBe('active');
        return vi.fn();
      },
    });
    vi.mocked(maker.getSessionMeta).mockResolvedValue({ workDir: '/work', sdkSessionId: 'native-history', model: 'gpt-6-astra' } as never);
    const pause = vi.fn();
    const update = vi.fn();
    runner.attachScheduler({ pause, update, isRunSilenced: () => false } as never);
    await expect(runner.fire(baseSchedule({ targetSessionId: h.session.id, persistentSession }), createFireContext()))
      .resolves.toMatchObject({ sessionId: h.session.id });
    expect(maker.createSession).toHaveBeenCalledWith(expect.objectContaining({
      id: h.session.id, resumeSessionId: 'native-history', agentDeviceId: 'other-computer',
    }));
    expect(h.send).toHaveBeenCalledOnce();
    expect(target.status).toBe('active');
    expect(mocks.restoreArchivedSessionForSend).toHaveBeenCalledOnce();
    expect(pause).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  // A plugin-engine (ACP) task runs a linked automation on its own engine/location or via explicit
  // modelAgentKind switch (docs/plans/acp-plugin-bridge.md). Legacy model-only overrides, SSH
  // targets, and raw wire-peer device ids must still fail visibly before restore or switch. Unit fixture.
  it.each([
    [{}, {}, 'uses the task\'s own model'],
    [{ model: undefined }, { remoteHostId: 'ssh-host' }, 'SSH automation targets'],
    [{ model: undefined }, { agentDeviceId: sharedTaskGuestPeer('task-1', 'member-1', 'peer-1') }, 'cannot be used for scheduled tasks'],
  ] as const)('refuses an unsupported plugin-engine target before restoring or switching it', async (scheduleOverrides, rowOverrides, reason) => {
    mocks.getSessionRowSnapshot.mockResolvedValue({ status: 'archived', agentKind: 'acp', ...rowOverrides });
    const h = createSessionHarness(async () => ({ accepted: true }));
    const acquirePendingAgentSwitch = vi.fn();
    const { runner, maker, notifier } = createRunnerHarness(h.session, { acquirePendingAgentSwitch });
    const error = await runner.fire(baseSchedule({ targetSessionId: h.session.id, ...scheduleOverrides }), createFireContext())
      .catch((refusal: unknown) => refusal);
    expect(error).toMatchObject({
      code: 'PLUGIN_ENGINE_UNSUPPORTED',
      message: expect.stringContaining(reason),
    });
    expect(latestNotifiedRun(notifier)).toMatchObject({ status: 'failed', errorMsg: (error as Error).message });
    expect(mocks.restoreArchivedSessionForSend).not.toHaveBeenCalled();
    expect(acquirePendingAgentSwitch).not.toHaveBeenCalled();
    expect(maker.createSession).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
  });

  it('keeps the schedule active when the target is archived again during preparation', async () => {
    const h = createSessionHarness(async () => ({ accepted: true }));
    mocks.getSessionRowSnapshot.mockResolvedValueOnce({ status: 'active' })
      .mockResolvedValue({ status: 'archived' });
    const release = vi.fn();
    const { runner } = createRunnerHarness(h.session, { acquirePendingAgentSwitch: async () => release });
    const pause = vi.fn();
    const update = vi.fn();
    runner.attachScheduler({ pause, update } as never);
    await expect(runner.fire(baseSchedule({ targetSessionId: h.session.id, persistentSession: true }), createFireContext()))
      .resolves.toMatchObject({ skipped: true, sessionId: h.session.id });
    expect(release).toHaveBeenCalledOnce();
    expect(pause).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
  });

  it.each(['archived', 'deleted'])('keeps unavailable %s bot targets in the routine failure lifecycle', async (status) => {
    const order: string[] = [];
    const h = createSessionHarness(async () => ({ accepted: true }));
    const acquirePendingAgentSwitch = vi.fn(async () => () => { order.push('release'); });
    const { runner, notifier } = createRunnerHarness(h.session, { acquirePendingAgentSwitch });
    notifier.notify.mockImplementation(async () => { order.push('notify'); });
    mocks.getSessionRowSnapshot.mockResolvedValue({ status, userSendAt: null, providerId: null });
    const pause = vi.fn(async () => { order.push('pause'); throw new Error('Schedule not found: schedule-1'); });
    runner.attachScheduler({ pause } as never);
    await expect(runner.fire(baseSchedule({ source: 'bot', manual: true, targetSessionId: 'scheduler-session' }),
      createFireContext())).rejects.toThrow(`target session not available (${status})`);
    expect(order).toEqual(['release', 'pause', 'notify']);
    expect(pause).toHaveBeenCalledWith('schedule-1', { exemptRunId: 'run-1' });
    expect(h.send).not.toHaveBeenCalled();
  });

  it('captures the scheduler git baseline after the user row exists and aborts it when send is rejected', async () => {
    const order: string[] = [];
    let releaseBaseline: (() => void) | undefined;
    mocks.createMessage.mockImplementation(async () => {
      order.push('persist');
    });
    const beforeDispatchUserTurn = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseBaseline = () => {
            order.push('baseline');
            resolve();
          };
        }),
    );
    const onUndispatchedUserTurn = vi.fn(() => {
      order.push('abort');
    });
    const h = createSessionHarness(async (_message, opts) => {
      order.push('send');
      await opts?.onAccepted?.();
      order.push('after-accepted');
      return {
        accepted: false,
        reason: 'cancelled-before-dispatch',
      };
    });
    const { runner } = createRunnerHarness(h.session, {
      beforeDispatchUserTurn,
      onUndispatchedUserTurn,
    });
    const ctx = createFireContext();

    const firePromise = runner.fire(baseSchedule(), ctx);

    await vi.waitFor(() => expect(h.send).toHaveBeenCalled());
    await vi.waitFor(() => expect(beforeDispatchUserTurn).toHaveBeenCalledWith('scheduler-session', undefined));
    expect(order).toEqual(['send', 'persist']);

    releaseBaseline?.();
    const settled = await settleWithin(firePromise);

    expect(settled.status).toBe('rejected');
    expect(order).toEqual(['send', 'persist', 'baseline', 'after-accepted', 'abort']);
    expect(onUndispatchedUserTurn).toHaveBeenCalledWith('scheduler-session');
  });

  it('marks thrown send errors failed without waiting for terminal events and logs sanitized metadata', async () => {
    const sendError = new Error('PROMPT_SECRET full user message TOKEN_VALUE file body');
    const h = createSessionHarness(async (_message, opts) => {
      await opts?.onAccepted?.();
      throw sendError;
    });
    const { runner, logger, notifier } = createRunnerHarness(h.session);
    const ctx = createFireContext();

    const settled = await settleWithin(runner.fire(baseSchedule(), ctx));

    expect(settled.status).toBe('rejected');
    const run = latestNotifiedRun(notifier);
    expect(run.status).toBe('failed');
    expect(run.errorMsg).not.toContain('PROMPT_SECRET');
    expectSafeSendFailureLog(logger, {
      source: 'session.send',
      reason: 'Error',
    });
    expect(h.off).toHaveBeenCalledTimes(1);
    expect(ctx.removeAbortListener).toHaveBeenCalledTimes(1);
  });

  it('marks onAccepted rejection failed without waiting for terminal events and records the source', async () => {
    mocks.createMessage.mockRejectedValue(
      new Error('PROMPT_SECRET full user message TOKEN_VALUE file body'),
    );
    const h = createSessionHarness(async (_message, opts) => {
      await opts?.onAccepted?.();
      return { accepted: true };
    });
    const { runner, logger, notifier } = createRunnerHarness(h.session);
    const ctx = createFireContext();

    const settled = await settleWithin(runner.fire(baseSchedule(), ctx));

    expect(settled.status).toBe('rejected');
    const run = latestNotifiedRun(notifier);
    expect(run.status).toBe('failed');
    expect(run.errorMsg).toContain('onAccepted');
    expect(run.errorMsg).not.toContain('PROMPT_SECRET');
    expectSafeSendFailureLog(logger, {
      source: 'onAccepted',
      reason: 'onAccepted-rejected',
    });
    expect(h.off).toHaveBeenCalledTimes(1);
    expect(ctx.removeAbortListener).toHaveBeenCalledTimes(1);
  });

  it('marks SESSION_RUNNING failed without waiting for terminal events and records the reason', async () => {
    const err = new Error('SESSION_RUNNING: existing turn') as Error & { code?: string };
    err.code = 'SESSION_RUNNING';
    const h = createSessionHarness(async () => {
      throw err;
    });
    const { runner, logger, notifier } = createRunnerHarness(h.session);
    const ctx = createFireContext();

    const settled = await settleWithin(runner.fire(baseSchedule(), ctx));

    expect(settled.status).toBe('rejected');
    const run = latestNotifiedRun(notifier);
    expect(run.status).toBe('failed');
    expect(run.errorMsg).toContain('SESSION_RUNNING');
    expectSafeSendFailureLog(logger, {
      source: 'session-state',
      reason: 'SESSION_RUNNING',
    });
    expect(h.off).toHaveBeenCalledTimes(1);
    expect(ctx.removeAbortListener).toHaveBeenCalledTimes(1);
  });

  it('waits for the terminal event when send is accepted', async () => {
    const h = createSessionHarness(async (_message, opts) => {
      await opts?.onAccepted?.();
      return { accepted: true };
    });
    const { runner, notifier } = createRunnerHarness(h.session);
    const ctx = createFireContext();
    const firePromise = runner.fire(baseSchedule(), ctx);

    expect(await settleWithin(firePromise, 25)).toEqual({ status: 'timeout' });
    expect(notifier.notify).not.toHaveBeenCalled();
    expect(h.listenerCount()).toBe(1);

    h.emit({ type: 'text', data: { text: 'done text', isFinal: true } });
    h.emit({ type: 'done', data: {} });

    await expect(firePromise).resolves.toEqual({
      sessionId: 'scheduler-session',
      resultText: 'done text',
    });
    const run = latestNotifiedRun(notifier);
    expect(run.status).toBe('success');
    expect(run.resultText).toBe('done text');
    expect(ctx.removeAbortListener).toHaveBeenCalledTimes(1);
  });

  // #10161 / unit: the idle scheduler goes straight through this runner.
  // Its generic error sanitization used to erase the safe, typed send diagnosis.
  it('keeps the dispatch intent diagnosis in an idle scheduled run', async () => {
    vi.useFakeTimers();
    const receipt = Promise.withResolvers<{ attemptId: string }>();
    const entered = Promise.withResolvers<void>();
    const snapshots = new GitSnapshotCoordinator({
      snapshotTimeoutMs: 50,
      recordTurnAttempt: () => { entered.resolve(); return receipt.promise; },
      readAutoSnapshotEnabled: () => true,
      getSessionContext: vi.fn(), detectRepoRoot: vi.fn(),
      createShadowSavepoint: vi.fn(), createShadowMarker: vi.fn(),
      oneShot: vi.fn(), logger: createLogger(),
    });
    const dispatch = vi.fn();
    const h = createSessionHarness(async (_message, opts) => {
      await opts?.onAccepted?.();
      dispatch();
      return { accepted: true };
    });
    const { runner, notifier } = createRunnerHarness(h.session, {
      beforeDispatchUserTurn: (id, signal) => snapshots.onTurnStart(id, signal),
    });
    try {
      const result = runner.fire(baseSchedule(), createFireContext()).catch(error => error);
      await entered.promise;
      await vi.advanceTimersByTimeAsync(50);
      const errorMsg = expect.stringMatching(/^\[SNAPSHOT_DISPATCH_INTENT_TIMEOUT\]/);
      expect(await result).toMatchObject({ message: errorMsg });
      expect(latestNotifiedRun(notifier)).toMatchObject({ status: 'failed', errorMsg });
      expect(mocks.createMessage).toHaveBeenCalledOnce();
      expect(dispatch).not.toHaveBeenCalled();
    } finally {
      receipt.resolve({ attemptId: 'late' });
      vi.useRealTimers();
    }
  });

  // Unit regression for the idle shared reconnect: after acceptance, a confirmed
  // startup failure still closes out this occurrence through the normal runner.
  // The allocator/runtime suite drives the real reconnect and token delivery.
  it('fails the scheduled occurrence once when an accepted send cannot reopen the old remote run', async () => {
    const error = new RemoteAgentRemoteError({
      name: 'AgentStartupStoppedError',
      code: 'SUBSCRIPTION_ACCOUNT_LIMITED',
      message: '[SUBSCRIPTION_ACCOUNT_LIMITED] The task subscription account is waiting for its usage window to reset',
    }, 'start');
    const h = createSessionHarness(async (_message, opts) => {
      await opts?.onAccepted?.();
      throw error;
    });
    const { runner, notifier, maker } = createRunnerHarness(h.session);
    await expect(runner.fire(baseSchedule(), createFireContext())).rejects.toThrow(/Session send failed before dispatch/);
    expect(latestNotifiedRun(notifier)).toMatchObject({ status: 'failed' });
    expect(notifier.notify).toHaveBeenCalledOnce();
    expect(mocks.createMessage).toHaveBeenCalledOnce();
    expect(maker.createSession).toHaveBeenCalledOnce();
    expect(h.send).toHaveBeenCalledOnce();
    expect(h.listenerCount()).toBe(0);
  });

  // #12353 / unit: two independent fires on one pinned Pi connection. The existing
  // single-session recovery tests cannot detect a second upstream generation.
  // PR #13553: the accepted notification must retain and persist a rejection even when the first atomic rename fails.
  it.each([0, 1, 2])('skips the next pinned Pi schedule after an explicit Grok billing rejection (failed writes=%i)', async writeFailures => {
    const dir = await mkdtemp(join(tmpdir(), 'cindy-billing-'));
    let owner = 1;
    vi.spyOn(ownerContext, 'ownerScopedPath').mockImplementation((...parts) => join(dir, String(owner), ...parts));
    vi.spyOn(ownerContext, 'ownerGeneration').mockImplementation(() => owner);
    vi.spyOn(ownerContext, 'isOwnerBoundaryPending').mockReturnValue(false);
    const billing = 'HTTP 403: You have run out of credits or need a Grok subscription.';
    const generation = vi.fn();
    const { runner, maker, notifier } = createRunnerHarness({} as Session);
    async function fire(id: string, providerId: string, error?: string, wait?: Promise<void>) {
      const h = createSessionHarness(async (_input, opts) => {
        await opts?.onAccepted?.();
        generation(id);
        await wait;
        h.emit(error ? { type: 'error', data: { message: error, isTerminal: true } }
          : { type: 'done', data: { result: 'done' } });
        return { accepted: true };
      });
      Object.assign(h.session, { id, agentKind: 'pi', model: 'grok-4.6' });
      vi.mocked(maker.createSession).mockResolvedValueOnce(h.session);
      return runner.fire(baseSchedule({ id, agentKind: 'pi', model: 'grok-4.6', providerId }), { ...createFireContext(), runId: id });
    }
    let release!: () => void;
    try {
      const gate = new Promise<void>(resolve => { release = resolve; });
      const inflight = expect(fire('inflight', 'xai', billing, gate)).rejects.toThrow(billing);
      await vi.waitFor(() => expect(generation).toHaveBeenCalledWith('inflight'));
      let failedWrites = 0;
      if (writeFailures) {
        const rename = fs.renameSync;
        vi.spyOn(fs, 'renameSync').mockImplementation((src, dst) => {
          if (failedWrites < writeFailures && dst === join(dir, '1', 'scheduled-billing-holds.json')) {
            failedWrites++;
            throw new Error('simulated atomic rename failure');
          }
          return rename(src, dst);
        });
      }
      await expect(fire('first', 'xai', billing)).rejects.toThrow(billing);
      await flushScheduledBillingWrites();
      expect(failedWrites).toBe(writeFailures);
      await expect(fire('after-notice', 'xai')).rejects.toThrow('Waiting for credits');
      await flushScheduledBillingWrites();
      const persisted = JSON.parse(await readFile(join(dir, '1', 'scheduled-billing-holds.json'), 'utf8'));
      expect(persisted.holds.xai).toEqual({ version: expect.any(String), notified: true });
      const stale = captureManualPiBillingRecovery('xai');
      release();
      await inflight;
      const success = { type: 'done', source: 'pi', data: { status: 'completed', result: 'ok' } } as const;
      stale?.(success);
      await expect(fire('second', 'xai')).rejects.toThrow('Waiting for credits');
      expect(notifier.notify).toHaveBeenCalledTimes(1);
      await expect(fire('ordinary', 'other', 'HTTP 403: forbidden')).rejects.toThrow('forbidden');
      await expect(fire('other-allowed', 'other')).resolves.toMatchObject({ resultText: 'done' });
      await expect(fire('rate', 'other', 'HTTP 429: Too many requests')).rejects.toThrow('429');
      await expect(fire('after-rate', 'other')).resolves.toMatchObject({ resultText: 'done' });
      await expect(fire('timed', 'other', billing + ' Retry after 5 minutes.')).rejects.toThrow('Retry after');
      await expect(fire('after-timed', 'other')).resolves.toMatchObject({ resultText: 'done' });
      await flushScheduledBillingWrites();
      const stored = JSON.parse(await readFile(join(dir, '1', 'scheduled-billing-holds.json'), 'utf8'));
      expect(stored.holds.xai).toEqual({ version: expect.any(String), notified: true });
      owner = 2;
      await expect(fire('another-owner', 'xai')).resolves.toMatchObject({ resultText: 'done' });
      owner = 1;
      const recovered = captureManualPiBillingRecovery('xai');
      expect(recovered).toBeDefined();
      recovered?.({ ...success, data: { status: 'cancelled', result: 'partial' } });
      await expect(fire('still-waiting', 'xai')).rejects.toThrow('Waiting for credits');
      recovered?.(success);
      // A different writer records a newer rejection before our queued recovery acquires the lock.
      const newerHold = { version: '00000000-0000-4000-8000-000000012353', notified: true };
      fs.writeFileSync(join(dir, '1', 'scheduled-billing-holds.json'), JSON.stringify({ holds: { xai: newerHold } }));
      await flushScheduledBillingWrites();
      await expect(fire('after-competing-rejection', 'xai')).rejects.toThrow('Waiting for credits');
      captureManualPiBillingRecovery('xai')?.(success);
      await expect(fire('recovered', 'xai')).resolves.toMatchObject({ resultText: 'done' });
      expect(generation.mock.calls.flat()).toEqual(['inflight', 'first', 'ordinary', 'other-allowed', 'rate', 'after-rate', 'timed', 'after-timed', 'another-owner', 'recovered']);
    } finally {
      release?.();
      await flushScheduledBillingWrites();
      vi.restoreAllMocks();
      await rm(dir, { recursive: true, force: true });
    }
  });

  // #14021 / unit: capture the failed run through fire(), including its terminal-event origin.
  it.each([
    ['pi', 'peer', '404 status code (no body)', true],
    ['pi', null, '404 status code (no body)', false],
    ['pi', 'peer', '429 status code (no body)', false],
    ['codex', 'peer', '404 status code (no body)', false],
  ] as const)('records remote Pi context selectively (%s, %s, %s)', async (agentKind, agentDeviceId, message, addHint) => {
    const h = createSessionHarness(async (_input, opts) => {
      await opts?.onAccepted?.();
      h.emit({ type: 'error', data: { message, isTerminal: true } });
      return { accepted: true };
    });
    Object.assign(h.session, { agentKind, agentDeviceId });
    const { runner, notifier } = createRunnerHarness(h.session, {
      resolveModelSelection: async selection => selection,
    });
    const schedule = baseSchedule({ agentKind, modelAgentDeviceId: agentDeviceId ?? '' });
    await expect(runner.fire(schedule, createFireContext())).rejects.toThrow(message);
    const run = latestNotifiedRun(notifier);
    expect(run.status).toBe('failed');
    if (addHint) {
      expect(run.errorMsg).toMatch(/^404 status code \(no body\)\nThe Pi session on the selected remote computer/);
    } else {
      expect(run.errorMsg).toBe(message);
    }
  });

  it('keeps quota failures in scheduler notifications free of IM recovery instructions', async () => {
    const h = createSessionHarness(async (_message, opts) => {
      await opts?.onAccepted?.();
      return { accepted: true };
    });
    const { runner, notifier } = createRunnerHarness(h.session);
    const message = 'You hit your spend cap set by the owner of your workspace.';
    const firePromise = runner.fire(baseSchedule(), createFireContext());
    const rejected = expect(firePromise).rejects.toThrow(message);

    await vi.waitFor(() => expect(h.listenerCount()).toBe(1));
    h.emit({ type: 'error', data: { message, isTerminal: true } });

    await rejected;
    const run = latestNotifiedRun(notifier);
    expect(run.status).toBe('failed');
    expect(run.errorMsg).toBe(message);
  });

  it('projects tool-loop terminal errors to a safe scheduler notification', async () => {
    // 终止原因文案随界面语言（imBot.text.shared.*），这里固定中文以核对投影内容。
    const { setMainLocale } = await import('../../i18n.desktop');
    setMainLocale('zh-CN');
    onTestFinished(() => setMainLocale('en'));
    const h = createSessionHarness(async (_message, opts) => {
      await opts?.onAccepted?.();
      return { accepted: true };
    });
    const { runner, notifier } = createRunnerHarness(h.session);
    const firePromise = runner.fire(baseSchedule(), createFireContext());

    await vi.waitFor(() => expect(h.listenerCount()).toBe(1));
    h.emit({
      type: 'error',
      data: {
        message: '上游模型疑似陷入死循环: missing_required_field',
        isTerminal: true,
        reason: 'tool_use_loop_detected',
        toolLoop: { kind: 'contract', count: 3 },
      },
    });

    await expect(firePromise).rejects.toThrow(/连续触发了无效的工具调用/);
    const run = latestNotifiedRun(notifier);
    expect(run.status).toBe('failed');
    expect(run.errorMsg).toContain('连续触发了无效的工具调用');
    expect(run.errorMsg).not.toContain('missing_required_field');
    expect(run.errorMsg).not.toContain('tool_use_loop_detected');
  });

  it('marks a direct scheduler turn headless only after acceptance and releases it at terminal', async () => {
    let releaseSend!: (result: SessionSendResult) => void;
    let onAccepted: NonNullable<SessionSendOptions>['onAccepted'];
    const sendGate = new Promise<SessionSendResult>((resolve) => {
      releaseSend = resolve;
    });
    const h = createSessionHarness(async (_message, opts) => {
      onAccepted = opts?.onAccepted;
      return sendGate;
    });
    const { runner } = createRunnerHarness(h.session);
    const firePromise = runner.fire(baseSchedule(), createFireContext());

    await vi.waitFor(() => expect(h.send).toHaveBeenCalledTimes(1));
    expect(isHeadlessGhostSetupTurn('scheduler-session')).toBe(false);

    await onAccepted?.();
    expect(isHeadlessGhostSetupTurn('scheduler-session')).toBe(true);
    releaseSend({ accepted: true });
    await vi.waitFor(() => expect(h.listenerCount()).toBe(1));

    h.emit({ type: 'done', data: {} });
    await expect(firePromise).resolves.toEqual({
      sessionId: 'scheduler-session',
      resultText: undefined,
    });
    expect(isHeadlessGhostSetupTurn('scheduler-session')).toBe(false);
  });

  it('broadcasts a newly accepted schedule session after its user row is durable', async () => {
    const order: string[] = [];
    mocks.createMessage.mockImplementation(async () => {
      order.push('persist');
    });
    const onSessionCreated = vi.fn(() => {
      order.push('broadcast');
    });
    const h = createSessionHarness(async (_message, opts) => {
      await opts?.onAccepted?.();
      return { accepted: true };
    });
    const { runner } = createRunnerHarness(h.session, { onSessionCreated });
    const firePromise = runner.fire(baseSchedule(), createFireContext());

    await vi.waitFor(() => expect(onSessionCreated).toHaveBeenCalledWith('scheduler-session'));
    expect(order).toEqual(['persist', 'broadcast']);

    h.emit({ type: 'done', data: {} });
    await expect(firePromise).resolves.toEqual({
      sessionId: 'scheduler-session',
      resultText: undefined,
    });
  });

  it('does not reacquire headless state when acceptance arrives after send cleanup', async () => {
    let lateOnAccepted: NonNullable<SessionSendOptions>['onAccepted'];
    const h = createSessionHarness(async (_message, opts) => {
      lateOnAccepted = opts?.onAccepted;
      return { accepted: false, reason: 'cancelled-before-dispatch' };
    });
    const { runner } = createRunnerHarness(h.session);

    await expect(runner.fire(baseSchedule(), createFireContext())).rejects.toThrow(
      /cancelled-before-dispatch/,
    );
    expect(isHeadlessGhostSetupTurn('scheduler-session')).toBe(false);

    await lateOnAccepted?.();
    expect(isHeadlessGhostSetupTurn('scheduler-session')).toBe(false);
    expect(mocks.createMessage).not.toHaveBeenCalled();
  });

  it('rebuilds a recycled runtime in place and dispatches on the rebuilt instance (direct-send degradation)', async () => {
    // 回归(MagicLizi P1):直发降级的「漂移回收 → 就地重建 → wireSessionToIpc 重接」
    // 分支此前零覆盖;换实例不重接会让本轮回复与工具记录不进聊天页(两次踩中的隐性契约)。
    const h = createSessionHarness(async () => ({ accepted: true }));
    const rebuilt = createSessionHarness(async () => ({ accepted: true }));
    const { runner, maker, logger, notifier } = createRunnerHarness(h.session);
    (maker.recyclePiRuntimeIfResourcesDrifted as ReturnType<typeof vi.fn>).mockResolvedValue(true);
    let created = 0;
    (maker.createSession as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      created += 1;
      return created === 1 ? h.session : rebuilt.session;
    });
    const ctx = createFireContext();
    const firePromise = runner.fire(baseSchedule(), ctx);
    await vi.waitFor(() => expect(rebuilt.send).toHaveBeenCalled());
    // accepted 后 fire 等 turn 终态:重建实例上发出 done 收口本轮。
    rebuilt.emit({ type: 'done', data: {} } as AgentEvent);
    await firePromise;

    expect(maker.recyclePiRuntimeIfResourcesDrifted).toHaveBeenCalledWith(h.session);
    expect(logger.info).toHaveBeenCalledWith(
      '[runner] project resources drifted, recycled runtime before dispatch',
      { sessionId: 'scheduler-session' },
    );
    // 投递必须落在重建实例上;旧实例已关闭,打到它只会得到误导性的失败。
    expect(mocks.wireSessionToIpc).toHaveBeenCalledWith(rebuilt.session);
    expect(rebuilt.send).toHaveBeenCalledTimes(1);
    expect(h.send).not.toHaveBeenCalled();
    expect(latestNotifiedRun(notifier).status).toBe('success');
  });

  it('surfaces rebuild failure loudly after a successful recycle instead of sending to a closed instance', async () => {
    // 回归(fe45afa803 语义):回收成功(旧实例已关)后的重建失败必须上抛原始原因,
    // 继续用已关闭实例只会把真实原因换成误导性的「会话已关闭」。
    const h = createSessionHarness(async () => ({ accepted: true }));
    const { runner, maker, notifier } = createRunnerHarness(h.session);
    (maker.recyclePiRuntimeIfResourcesDrifted as ReturnType<typeof vi.fn>).mockResolvedValue(true);
    (maker.createSession as ReturnType<typeof vi.fn>)
      .mockImplementationOnce(async () => h.session)
      .mockRejectedValueOnce(new Error('pi startup failed: model catalog unavailable'));
    const ctx = createFireContext();

    // 重建失败在 run 组装前裸上抛(不产出 failed run):大声失败正是修复语义。
    await expect(runner.fire(baseSchedule(), ctx)).rejects.toThrow(/pi startup failed/);
    expect(h.send).not.toHaveBeenCalled();
    expect(notifier.notify).not.toHaveBeenCalled();
  });
});
