import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentInputCoordinator } from '../agent-input-coordinator.desktop.js';
import type {
  AgentInputCoordinatorDeps,
  AgentInputSendResult,
} from '../agent-input-coordinator.desktop.js';
import { DeferredCodexRestartService } from '../deferredCodexRestart.js';
import { CodexCredentialModeSwitchBusyError } from '../../maker-host/codex-credential-switch.js';
import {
  createDeferredRestartSettledWake,
  createDeferredRestartQueueGate,
} from '../deferredRestartQueueWiring.js';
import type {
  AgentInputProjection,
  AgentInputQueuedMessage,
} from '../../../shared/agentInputQueue.js';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const mocks = vi.hoisted(() => {
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  return {
    createMessage: vi.fn(async (...args: unknown[]) => {
      void args;
      return {};
    }),
    touchUserSendInDb: vi.fn(async () => {}),
    logger,
  };
});

vi.mock('../../localDb/ipc/messages.js', () => ({
  createMessage: mocks.createMessage,
}));

vi.mock('../../localDb/ipc/sessions.js', () => ({
  touchUserSendInDb: mocks.touchUserSendInDb,
}));

vi.mock('../../logger.js', () => ({
  createLogger: () => mocks.logger,
}));

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = async () => {
  for (let i = 0; i < 24; i += 1) {
    await Promise.resolve();
  }
};

function makeItem(
  clientId: string,
  text: string,
  patch: Partial<AgentInputQueuedMessage> = {},
): AgentInputQueuedMessage {
  return {
    clientId,
    text,
    persistedContent: text,
    model: 'codex/gpt-5.5',
    effort: 'medium',
    permissionMode: 'default',
    workingDir: '/repo',
    chatMessage: {
      clientId,
      role: 'user',
      content: text,
      isStreaming: false,
      createdAt: '2026-08-12T00:00:00.000Z',
    },
    createOpts: {
      agentKind: 'codex',
      workingDir: '/repo',
      model: 'codex/gpt-5.5',
      effort: 'medium',
      permissionMode: 'default',
      userPrompt: '',
      makerMemoryEnabled: true,
      displayReasoning: 'summarized',
    },
    ...patch,
  };
}

async function persistQueuedUserMessage(
  sessionId: string,
  sendOpts: Parameters<AgentInputCoordinatorDeps['sendToAgent']>[3],
): Promise<void> {
  const persist = sendOpts.persistUserMessage;
  if (!persist) return;
  (persist as { onPersisting?: () => void }).onPersisting?.();
  await mocks.createMessage(
    sessionId,
    {
      clientId: persist.clientId,
      role: 'user',
      content: persist.content,
      agentMeta: { delivery: persist.delivery, sdkSessionId: persist.sdkSessionId },
    },
    { shouldBroadcast: persist.shouldBroadcast },
  );
  await persist.onPersisted?.();
}

function sendSuccess(source = 'test'): AgentInputSendResult {
  return { kind: 'session-dispatch', source, dispatched: true };
}

function createRestartHarness() {
  let running = false;
  let live = true;
  let busyOtherSession = false;
  let pendingCredentialSwitch = false;
  const projections: AgentInputProjection[] = [];
  let loadQueueSnapshot: ((sessionId: string) => Promise<AgentInputQueuedMessage[]>) | null = null;

  const sendToAgent = vi.fn<AgentInputCoordinatorDeps['sendToAgent']>(
    async (sessionId, _message, _createOpts, sendOpts) => {
      await persistQueuedUserMessage(sessionId, sendOpts);
      running = true;
      return sendSuccess();
    },
  );
  const persistQueueSnapshot =
    vi.fn<NonNullable<AgentInputCoordinatorDeps['persistQueueSnapshot']>>();

  // eslint-disable-next-line prefer-const
  let coordinator: AgentInputCoordinator;

  const service = new DeferredCodexRestartService({
    restart: async (applyRuntime) => {
      if (!await applyRuntime()) return;
      await restartImpl();
    },
    hasBusyLocalCodexSession: () => busyOtherSession || running,
    listLocalCodexSessionIds: () => live ? [SID] : [],
    onQueueGateReleased: createDeferredRestartSettledWake({
      wakeSession: (sessionId, reason) => coordinator.wakeSession(sessionId, reason),
    }),
    retryDelayMs: 60_000,
    logger: { info: vi.fn(), warn: vi.fn() },
  });

  const SID = 'codex-deferred-restart-session';
  let restartImpl: () => Promise<void> = async () => {
    coordinator.onSessionClosed(SID);
    running = false;
  };

  coordinator = new AgentInputCoordinator({
    closeSessionForRebuild: async () => {},
    sendToAgent,
    steerToAgent: vi.fn(async () => {}),
    abortSession: vi.fn(async () => {}),
    isTurnRunning: () => running,
    getTurnGeneration: () => 0,
    hasPendingInteraction: () => false,
    getAgentKind: () => 'codex',
    getSdkSessionId: vi.fn(async () => 'sdk-session'),
    hasAssistantProgressAfter: () => Promise.resolve(false),
    hasPendingCredentialSwitch: createDeferredRestartQueueGate({
      hasPendingCredentialSwitchEntry: () => pendingCredentialSwitch,
      isSessionRestarting: (sessionId) => service.isSessionRestarting(sessionId),
    }),
    emitProjection: (projection) => {
      projections.push(projection);
    },
    persistQueueSnapshot,
    loadQueueSnapshot: (sessionId) =>
      loadQueueSnapshot ? loadQueueSnapshot(sessionId) : Promise.resolve([]),
    getPersistedClientIds: () => Promise.resolve(new Set()),
  });

  return {
    SID,
    coordinator,
    service,
    sendToAgent,
    persistQueueSnapshot,
    projections,
    beginRestart() {
      const hold = deferred<void>();
      const previousRestart = restartImpl;
      restartImpl = async () => {
        await hold.promise;
        await previousRestart();
      };
      service.schedule('memory-change');
      const attempt = service.flushBeforeLocalCodexSessionStart();
      return async () => {
        hold.resolve();
        await attempt;
        await flush();
      };
    },
    setPendingCredentialSwitch(value: boolean) {
      pendingCredentialSwitch = value;
    },
    setRunning(value: boolean) {
      running = value;
    },
    setLive(value: boolean) {
      live = value;
    },
    setBusyOtherSession(value: boolean) {
      busyOtherSession = value;
    },
    setRestartImpl(fn: () => Promise<void>) {
      restartImpl = fn;
    },
    setLoadQueueSnapshot(fn: ((sessionId: string) => Promise<AgentInputQueuedMessage[]>) | null) {
      loadQueueSnapshot = fn;
    },
  };
}

function latestProjection(projections: AgentInputProjection[]): AgentInputProjection {
  const latest = projections.at(-1);
  if (!latest) throw new Error('no projection emitted');
  return latest;
}

function latestSnapshotClientIds(
  persistQueueSnapshot: ReturnType<typeof createRestartHarness>['persistQueueSnapshot'],
): string[] {
  const latest = persistQueueSnapshot.mock.calls.at(-1);
  if (!latest) return [];
  return (latest[1] as AgentInputQueuedMessage[]).map((item) => item.clientId);
}

function drainBlockedLogs(): Array<Record<string, unknown>> {
  return mocks.logger.debug.mock.calls
    .filter(([message]) => message === 'drain blocked')
    .map(([, meta]) => meta as Record<string, unknown>);
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('deferred Codex restart × input queue drain (#2506)', () => {
  it.each(['Codex Browser capability routing changed', 'memory-change', 'subagent-spawn-config-change'])(
    'dispatches an idle session follow-up while another session delays %s', async (reason) => {
      const h = createRestartHarness();
      await h.coordinator.ensureQueueRestored(h.SID);
      h.setBusyOtherSession(true);
      h.service.schedule(reason);
      await h.service.flushBeforeLocalCodexSessionStart();

      expect(h.coordinator.shouldQueueNewTurn(h.SID)).toBe(false);
      h.coordinator.enqueue(h.SID, makeItem('idle-follow-up', 'continue the completed task'));
      await flush();

      expect(h.service.isPending()).toBe(true);
      expect(h.sendToAgent).toHaveBeenCalledOnce();
      expect(mocks.createMessage).toHaveBeenCalledOnce();
      expect(latestSnapshotClientIds(h.persistQueueSnapshot)).toEqual([]);

      h.setRunning(false);
      h.coordinator.onTurnEvent(h.SID, 'done');
      h.service.onSessionSettled();
      h.coordinator.enqueue(h.SID, makeItem('next-follow-up', 'keep going'));
      await flush();
      expect(h.service.isPending()).toBe(true);
      expect(h.sendToAgent).toHaveBeenCalledTimes(2);
      expect(mocks.createMessage).toHaveBeenCalledTimes(2);
      expect(latestSnapshotClientIds(h.persistQueueSnapshot)).toEqual([]);
      h.service.clear();
    },
  );

  it('still waits for this session credential switch after a global restart settles', async () => {
    const h = createRestartHarness();
    await h.coordinator.ensureQueueRestored(h.SID);
    h.setPendingCredentialSwitch(true);
    const finishRestart = h.beginRestart();
    h.coordinator.enqueue(h.SID, makeItem('credential-follow-up', 'use the selected account'));
    await finishRestart();
    expect(h.sendToAgent).not.toHaveBeenCalled();
    expect(latestSnapshotClientIds(h.persistQueueSnapshot)).toEqual(['credential-follow-up']);

    h.setPendingCredentialSwitch(false);
    h.coordinator.wakeSession(h.SID, 'credential-switch-applied');
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledOnce();
    expect(mocks.createMessage).toHaveBeenCalledOnce();
  });

  it('端到端:实际重启期间的后续消息在收口后恰好派发一次并落库', async () => {
    const h = createRestartHarness();
    await h.coordinator.ensureQueueRestored(h.SID);
    mocks.logger.debug.mockClear();

    const finishRestart = h.beginRestart();
    expect(h.service.isPending()).toBe(true);

    h.coordinator.enqueue(h.SID, makeItem('m-1', 'follow-up after restart gate'));
    await flush();
    expect(h.sendToAgent).not.toHaveBeenCalled();
    expect(mocks.createMessage).not.toHaveBeenCalled();
    expect(latestSnapshotClientIds(h.persistQueueSnapshot)).toEqual(['m-1']);
    expect(
      drainBlockedLogs().some((meta) => meta.gate === 'credential-switch-gate'),
    ).toBe(true);

    await finishRestart();

    expect(h.service.isPending()).toBe(false);
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(h.sendToAgent.mock.calls[0]?.[1]).toEqual({
      type: 'user',
      content: 'follow-up after restart gate',
    });
    expect(mocks.createMessage).toHaveBeenCalledTimes(1);
    expect(latestSnapshotClientIds(h.persistQueueSnapshot)).toEqual([]);
    expect(latestProjection(h.projections).pendingQueue).toEqual([]);
  });

  it.each(['busy', 'bridge-failure', 'new-runtime', 'new-mcp-config'])(
    'wakes a preserved queue after a closed session disappears during %s retry', async (failure) => {
      const h = createRestartHarness();
      await h.coordinator.ensureQueueRestored(h.SID);
      h.service.schedule('memory-change');
      const hold = deferred<void>();
      let first = true;
      h.setRestartImpl(async () => {
        h.coordinator.onSessionClosed(h.SID);
        h.setLive(false);
        if (!first) return;
        first = false;
        await hold.promise;
        if (failure === 'busy') throw new CodexCredentialModeSwitchBusyError([]);
        if (failure === 'bridge-failure') throw new Error('bridge preparation failed');
        h.service.schedule(failure, failure === 'new-runtime' ? async () => {} : undefined);
      });
      const attempt = h.service.flushBeforeLocalCodexSessionStart();
      await flush();
      h.coordinator.enqueue(h.SID, makeItem('retry-message', 'resume after retry'));
      await flush();
      expect(h.service.isSessionRestarting(h.SID)).toBe(true);
      expect(h.sendToAgent).not.toHaveBeenCalled();
      hold.resolve();
      await attempt;
      await flush();
      expect(h.service.isPending()).toBe(true);
      expect(h.service.listGatedSessionIds()).toEqual([h.SID]);
      expect(h.service.isSessionRestarting(h.SID)).toBe(false);
      expect(h.sendToAgent).toHaveBeenCalledOnce();
      expect(mocks.createMessage).toHaveBeenCalledOnce();
      expect(latestSnapshotClientIds(h.persistQueueSnapshot)).toEqual([]);
      h.setRunning(false);
      await h.service.flushBeforeLocalCodexSessionStart();
      expect(h.service.isPending()).toBe(false);
    },
  );

  it('竞态 a:wake 在队列恢复读取期间到达 → 被 gate 挡下并留痕;安静恢复进入暂停态同样可诊断', async () => {
    const h = createRestartHarness();
    const restore = deferred<AgentInputQueuedMessage[]>();
    h.setLoadQueueSnapshot(() => restore.promise);

    const restoring = h.coordinator.ensureQueueRestored(h.SID);
    h.coordinator.wakeSession(h.SID, 'deferred-codex-restart-applied');
    await flush();
    expect(h.sendToAgent).not.toHaveBeenCalled();
    expect(
      drainBlockedLogs().some((meta) => meta.gate === 'queue-restore-in-progress'),
    ).toBe(true);

    restore.resolve([makeItem('m-restored', 'prompt from crash snapshot')]);
    await restoring;
    await flush();
    expect(h.sendToAgent).not.toHaveBeenCalled();

    mocks.logger.debug.mockClear();
    h.coordinator.wakeSession(h.SID, 'deferred-codex-restart-applied');
    await flush();
    expect(h.sendToAgent).not.toHaveBeenCalled();
    expect(
      drainBlockedLogs().some((meta) => meta.gate === 'queue-paused-by-restore'),
    ).toBe(true);

    h.coordinator.enqueue(h.SID, makeItem('m-user', 'user follow-up'), {
      resumeRestorePausedQueue: true,
    });
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(h.sendToAgent.mock.calls[0]?.[1]).toEqual({
      type: 'user',
      content: 'prompt from crash snapshot',
    });
    expect(
      latestProjection(h.projections).pendingQueue.map((item) => item.clientId),
    ).toEqual(['m-user']);
  });

  it('竞态 b:close cleanup 吞掉已排程的 wake-drain → 必须由后续 wake 补救(锁住「先关后唤」时序前提)', async () => {
    const h = createRestartHarness();
    await h.coordinator.ensureQueueRestored(h.SID);

    const finishRestart = h.beginRestart();
    h.coordinator.enqueue(h.SID, makeItem('m-1', 'queued before close race'));
    await flush();
    expect(h.sendToAgent).not.toHaveBeenCalled();

    h.service.clear();
    await finishRestart();
    h.coordinator.wakeSession(h.SID, 'deferred-codex-restart-applied');
    h.coordinator.onSessionClosed(h.SID);
    await flush();
    expect(h.sendToAgent).not.toHaveBeenCalled();

    h.coordinator.wakeSession(h.SID, 'deferred-codex-restart-applied');
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(mocks.createMessage).toHaveBeenCalledTimes(1);
  });

  it('竞态 c:迟到与重复 wake 保持恰好一次派发;清空后的迟到 wake 是 no-op', async () => {
    const h = createRestartHarness();
    await h.coordinator.ensureQueueRestored(h.SID);

    const finishRestart = h.beginRestart();
    h.coordinator.enqueue(h.SID, makeItem('m-1', 'exactly once'));
    await flush();

    await finishRestart();
    h.coordinator.wakeSession(h.SID, 'deferred-codex-restart-superseded');
    h.coordinator.wakeSession(h.SID, 'deferred-codex-restart-applied');
    await flush();
    expect(h.sendToAgent).toHaveBeenCalledTimes(1);
    expect(mocks.createMessage).toHaveBeenCalledTimes(1);

    const h2 = createRestartHarness();
    await h2.coordinator.ensureQueueRestored(h2.SID);
    const finishSecondRestart = h2.beginRestart();
    h2.coordinator.enqueue(h2.SID, makeItem('m-2', 'cleared before wake'));
    await flush();
    h2.coordinator.remove(h2.SID, 'm-2');
    h2.service.clear();
    h2.coordinator.wakeSession(h2.SID, 'deferred-codex-restart-applied');
    await flush();
    expect(h2.sendToAgent).not.toHaveBeenCalled();
    await finishSecondRestart();
    expect(h2.sendToAgent).not.toHaveBeenCalled();
  });
});

describe('register.ts 真实接线经由共享工厂(源码断言,#2506)', () => {
  const registerSource = readFileSync(
    fileURLToPath(new URL('../register.ts', import.meta.url)),
    'utf8',
  );

  it('coordinator 的 hasPendingCredentialSwitch 经由 createDeferredRestartQueueGate', () => {
    expect(registerSource).toMatch(
      /hasPendingCredentialSwitch:\s*createDeferredRestartQueueGate\(\{/,
    );
    const gateBlock = registerSource.slice(
      registerSource.indexOf('hasPendingCredentialSwitch: createDeferredRestartQueueGate'),
    );
    const gateHead = gateBlock.slice(0, 600);
    expect(gateHead).toContain('pendingCredentialSwitchHolder?.has(sessionId) === true');
    expect(gateHead).toContain('deferredCodexRestartHolder?.isSessionRestarting(sessionId) === true');
  });

  it('DeferredCodexRestartService releases the queue after every settled attempt', () => {
    expect(registerSource).toMatch(/onQueueGateReleased:\s*createDeferredRestartSettledWake\(\{/);
    const wakeBlock = registerSource.slice(
      registerSource.indexOf('onQueueGateReleased: createDeferredRestartSettledWake'),
    );
    expect(wakeBlock.slice(0, 300)).toContain('inputCoordinator.wakeSession(sessionId, reason)');
  });
});
