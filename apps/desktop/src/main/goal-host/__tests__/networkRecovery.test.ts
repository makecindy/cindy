import { readFileSync } from 'node:fs';
import { ScriptTarget, transpileModule } from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, SessionSendResult } from '@cindy/maker-core';
import { GoalController } from '../controller.js';
import { isLocalSleepExecution } from '../../sleepAware.js';
import {
  GOAL_NETWORK_RECOVERY_BACKOFF_MS,
  GOAL_NETWORK_RECOVERY_MAX_WAIT_MS,
  NETWORK_OUTAGE_LAST_REASON,
  classifyTurnNetworkOutage,
} from '../usageLimit.js';
import type { GoalControllerDeps, GoalState, GoalStorageLike, SessionLike } from '../types.js';

function createMemoryStorage(): GoalStorageLike {
  const rows = new Map<string, GoalState>();
  return {
    get: async (sessionId) => rows.get(sessionId) ?? null,
    upsert: async (state) => {
      rows.set(state.sessionId, { ...state });
    },
    update: async (sessionId, patch) => {
      const existing = rows.get(sessionId);
      if (!existing) return null;
      const next = { ...existing, ...patch };
      rows.set(sessionId, next);
      return next;
    },
    clear: async (sessionId) => {
      rows.delete(sessionId);
    },
    listActive: async () => [...rows.values()].filter((g) => g.status === 'active'),
    listUsageLimited: async () => [...rows.values()].filter((g) => g.status === 'usageLimited'),
  };
}

function createFakeSession(id: string) {
  const listeners = new Set<(event: AgentEvent) => void>();
  let running = false;
  let sendHandler: () => Promise<SessionSendResult> = async () => {
    running = true;
    return { kind: 'session-dispatch', dispatched: true } as unknown as SessionSendResult;
  };
  const session: SessionLike & {
    emit(event: AgentEvent): void;
    setSendHandler(fn: () => Promise<SessionSendResult>): void;
    sendCount: number;
  } = {
    id,
    agentKind: 'codex',
    sendCount: 0,
    async send(_msg, opts) {
      session.sendCount += 1;
      opts?.onDispatching?.();
      await opts?.onAccepted?.();
      return sendHandler();
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    isTurnRunning: () => running,
    async abort() {
      running = false;
    },
    emit(event) {
      if (event.type === 'done' || event.type === 'error') running = false;
      for (const listener of [...listeners]) listener(event);
    },
    setSendHandler(fn) {
      sendHandler = fn;
    },
  };
  return session;
}

afterEach(() => {
  vi.useRealTimers();
});

type GoalModelRecovery = NonNullable<GoalControllerDeps['tryModelGroupRecovery']>;

function loadGoalModelRecovery(switchModel: GoalModelRecovery, isSleepHeld: () => boolean): GoalModelRecovery {
  const source = readFileSync(new URL('../../maker-ipc/register.ts', import.meta.url), 'utf8');
  const start = source.indexOf('export async function tryGoalModelGroupRecovery(');
  const end = source.indexOf('export { startSessionRuntimeFallbackTurn };', start);
  if (start < 0 || end < 0) throw new Error('Goal model-group recovery wiring not found');
  const code = transpileModule(source.slice(start + 'export '.length, end), {
    compilerOptions: { target: ScriptTarget.ES2022 },
  }).outputText;
  return new Function('tryGoalModelGroupRecoveryHolder', 'isSleepWorkHeld',
    `${code}\nreturn tryGoalModelGroupRecovery;`)(switchModel, isSleepHeld) as GoalModelRecovery;
}

describe('classifyTurnNetworkOutage', () => {
  it('classifies proxy outage, transport failures, and 503 while excluding auth/quota errors', () => {
    expect(
      classifyTurnNetworkOutage({
        message: 'Configured outbound proxy http://127.0.0.1:54620 is unreachable (ECONNREFUSED).',
      }),
    ).toBe(true);
    expect(classifyTurnNetworkOutage({ errorStatus: 503, message: 'Service Unavailable' })).toBe(
      true,
    );
    expect(classifyTurnNetworkOutage({ errorStatus: 401, message: 'Unauthorized' })).toBe(false);
    expect(
      classifyTurnNetworkOutage({ sdkError: 'rate_limit', message: 'usage limit reached' }),
    ).toBe(false);
  });
});

describe('GoalController network outage auto-recovery', () => {
  it.each([
    { name: 'local auth', route: {}, data: { errorStatus: 401, message: 'Invalid key' }, action: 'wake' },
    { name: 'local quota', route: {}, data: { errorStatus: 429, message: 'Quota exceeded' }, action: 'wake' },
    { name: 'SSH quota', route: { remoteHostId: 'ssh-host' }, data: { errorStatus: 429, message: 'Quota exceeded' }, action: 'remote' },
    { name: 'remote device auth', route: { agentDeviceId: 'other-device' }, data: { errorStatus: 401, message: 'Invalid key' }, action: 'remote' },
    { name: 'local pause', route: {}, data: { errorStatus: 429, message: 'Quota exceeded' }, action: 'pause' },
    { name: 'local restart', route: {}, data: { errorStatus: 401, message: 'Invalid key' }, action: 'restart' },
  ])('keeps one model-group recovery attempt for $name', async ({ route, data, action }) => {
    vi.useFakeTimers();
    const storage = createMemoryStorage();
    const session = createFakeSession('goal-model-group');
    const listeners = new Set<() => void>();
    const switchModel = vi.fn<GoalModelRecovery>().mockResolvedValue(true);
    let held = false;
    const wake = () => {
      held = false;
      for (const listener of listeners) listener();
    };
    const createController = () => new GoalController({
      storage,
      sleepGate: {
        isHeld: () => held,
        isEnforcing: () => true,
        subscribeAwake(listener) {
          listeners.add(listener);
          return () => { listeners.delete(listener); };
        },
      },
      isLocalSleepExecution: () => isLocalSleepExecution({ createOpts: route }, 'this-device'),
      getSession: () => session,
      ensureSession: async () => session,
      isSessionInTurn: () => session.isTurnRunning(),
      stopActiveGoalTurn: () => { void session.abort(); },
      emitStatus: () => {},
      getDefaults: () => ({ maxTurns: 5, budgetTokens: null, noProgressLimit: null }),
      logger: { info() {}, warn() {}, error() {} },
      continuationDebounceMs: 0,
      tryModelGroupRecovery: loadGoalModelRecovery(switchModel, () => held),
    });
    const failTurn = () => session.emit({
      type: 'error', source: 'codex', turnOrigin: { kind: 'goal' },
      data: { ...data, isTerminal: true },
    } as AgentEvent);
    let controller = createController();
    try {
      await controller.setGoal({ sessionId: session.id, objective: 'finish work' });
      held = true;
      failTurn();
      await vi.advanceTimersByTimeAsync(10);
      if (action !== 'remote') {
        expect(switchModel).not.toHaveBeenCalled();
        expect((await storage.get(session.id))?.status).toBe('active');
        expect(listeners.size).toBe(1);
        if (action === 'pause') await controller.pauseGoal(session.id);
        if (action === 'restart') {
          await controller.dispose();
          expect(listeners.size).toBe(0);
          held = false;
          controller = createController();
          await controller.resumeActiveGoals();
          await vi.advanceTimersByTimeAsync(10);
          expect(session.sendCount).toBe(2);
          expect(switchModel).not.toHaveBeenCalled();
          failTurn();
        }
        wake();
        wake();
        await vi.advanceTimersByTimeAsync(10);
      }
      expect(listeners.size).toBe(0);
      if (action === 'pause') {
        expect(switchModel).not.toHaveBeenCalled();
        expect(session.sendCount).toBe(1);
        expect((await storage.get(session.id))?.status).toBe('paused');
      } else {
        expect(switchModel).toHaveBeenCalledExactlyOnceWith(session.id, expect.objectContaining({
          errorData: expect.objectContaining(data),
          usageLimit: data.errorStatus === 429,
        }));
        expect(session.sendCount).toBe(action === 'restart' ? 3 : 2);
        expect(await storage.get(session.id)).toMatchObject({ status: 'active', lastReason: 'model group switched source' });
      }
    } finally {
      await controller.dispose();
    }
  });

  it.each([
    ['local', {}, true],
    ['SSH host', { remoteHostId: 'ssh-host' }, false],
    ['another device', { agentDeviceId: 'other-device' }, false],
    ['this device', { agentDeviceId: 'this-device' }, true],
  ] as const)('scopes Goal continuation and recovery to the execution route (%s)', async (_label, route, local) => {
    vi.useFakeTimers();
    const now = () => Date.now();
    let held = false;
    const storage = createMemoryStorage();
    const session = createFakeSession('goal-execution-route');
    const probe = vi.fn(async () => true);
    const controller = new GoalController({
      storage,
      sleepGate: { isHeld: () => held, isEnforcing: () => true, subscribeAwake: () => () => {} },
      isLocalSleepExecution: async () => isLocalSleepExecution({ createOpts: route }, 'this-device'),
      getSession: () => session,
      ensureSession: async () => session,
      isSessionInTurn: () => session.isTurnRunning(),
      stopActiveGoalTurn: () => { void session.abort(); },
      emitStatus: () => {},
      getDefaults: () => ({ maxTurns: 5, budgetTokens: null, noProgressLimit: null }),
      logger: { info() {}, warn() {}, error() {} },
      now, continuationDebounceMs: 0,
      probeConnectivity: probe,
    });
    try {
      await controller.setGoal({ sessionId: session.id, objective: 'finish work' });
      held = true;
      session.emit({ type: 'text', source: 'codex', data: { text: 'One step completed' } } as AgentEvent);
      session.emit({ type: 'done', source: 'codex', turnOrigin: { kind: 'goal' }, data: {} } as AgentEvent);
      await vi.advanceTimersByTimeAsync(20);
      expect(session.sendCount).toBe(local ? 1 : 2);
      if (local) {
        held = false;
        await vi.advanceTimersByTimeAsync(1_500);
        expect(session.sendCount).toBe(2);
        held = true;
      }

      session.emit({ type: 'error', source: 'codex', turnOrigin: { kind: 'goal' },
        data: { message: 'ECONNREFUSED', isTerminal: true } } as AgentEvent);
      await vi.advanceTimersByTimeAsync(10);
      const waiting = await storage.get(session.id);
      expect(waiting).toMatchObject({ status: 'usageLimited', lastReason: NETWORK_OUTAGE_LAST_REASON });
      if (local) expect(waiting?.networkFirstFailedAt).toBeNull();
      else expect(waiting?.networkFirstFailedAt).toBeGreaterThan(0);
      await controller.notifyConnectivityRecovered();
      await vi.advanceTimersByTimeAsync(1_501);
      expect(session.sendCount).toBe(local ? 2 : 3);
      expect(probe).toHaveBeenCalledTimes(local ? 0 : 1);
    } finally {
      await controller.dispose();
    }
  });

  it.each([
    { message: 'ECONNREFUSED' },
    { errorStatus: 529, message: 'Overloaded' },
  ])('parks Goal network errors during system sleep without counting them as quota (%j)', async data => {
    vi.useFakeTimers();
    let now = 1_000_000;
    let held = false;
    const storage = createMemoryStorage();
    const session = createFakeSession('goal-sleep');
    const probe = vi.fn(async () => true);
    const switchModel = vi.fn(async () => false);
    const controller = new GoalController({
      storage,
      sleepGate: { isHeld: () => held, isEnforcing: () => true, subscribeAwake: () => () => {} },
      getSession: () => session,
      ensureSession: async () => session,
      isSessionInTurn: () => session.isTurnRunning(),
      stopActiveGoalTurn: () => { void session.abort(); },
      emitStatus: () => {},
      getDefaults: () => ({ maxTurns: 5, budgetTokens: null, noProgressLimit: null }),
      logger: { info() {}, warn() {}, error() {} },
      now: () => now, continuationDebounceMs: 0,
      probeConnectivity: probe,
      tryModelGroupRecovery: switchModel,
    });
    await controller.setGoal({ sessionId: session.id, objective: 'finish work' });
    held = true;
    session.emit({ type: 'error', source: 'codex', turnOrigin: { kind: 'goal' },
      data: { ...data, isTerminal: true } } as AgentEvent);
    await vi.advanceTimersByTimeAsync(10);
    expect(await storage.get(session.id)).toMatchObject({
      status: 'usageLimited', lastReason: NETWORK_OUTAGE_LAST_REASON, networkFirstFailedAt: null,
    });
    expect(switchModel).not.toHaveBeenCalled();
    now += GOAL_NETWORK_RECOVERY_BACKOFF_MS[0];
    await vi.advanceTimersByTimeAsync(GOAL_NETWORK_RECOVERY_BACKOFF_MS[0]);
    await controller.notifyConnectivityRecovered();
    expect(probe).not.toHaveBeenCalled();
    expect(session.sendCount).toBe(1);
    expect((await storage.get(session.id))?.networkOnlineAttempts).toBe(0);
    held = false;
    await controller.notifyConnectivityRecovered();
    now += 1500;
    await vi.advanceTimersByTimeAsync(1500);
    expect(session.sendCount).toBe(2);
    expect(probe).toHaveBeenCalledOnce();
    expect((await storage.get(session.id))?.networkOnlineAttempts).toBe(1);
    await controller.dispose();
  });

  it.each([false, true])('begins the Goal outage deadline on the first retry after a sleep over 24h (restart: %s)', async restart => {
    vi.useFakeTimers();
    let now = 1_000_000;
    let held = false;
    const storage = createMemoryStorage();
    const session = createFakeSession('goal-long-sleep');
    const probe = vi.fn(async () => true);
    const createController = () => new GoalController({
      storage,
      sleepGate: { isHeld: () => held, isEnforcing: () => true, subscribeAwake: () => () => {} },
      getSession: () => session,
      ensureSession: async () => session,
      isSessionInTurn: () => session.isTurnRunning(),
      stopActiveGoalTurn: () => { void session.abort(); },
      emitStatus: () => {},
      getDefaults: () => ({ maxTurns: null, budgetTokens: null, noProgressLimit: null }),
      logger: { info() {}, warn() {}, error() {} },
      now: () => now, continuationDebounceMs: 0,
      probeConnectivity: probe,
    });
    const failTurn = () => session.emit({
      type: 'error', source: 'codex', turnOrigin: { kind: 'goal' },
      data: { message: 'ECONNREFUSED', isTerminal: true },
    } as AgentEvent);
    let controller = createController();
    try {
      await controller.setGoal({ sessionId: session.id, objective: 'survive sleep' });
      held = true;
      failTurn();
      await vi.advanceTimersByTimeAsync(10);
      expect(await storage.get(session.id)).toMatchObject({ networkFirstFailedAt: null, networkOnlineAttempts: 0 });

      now += GOAL_NETWORK_RECOVERY_MAX_WAIT_MS + 10_000;
      if (restart) {
        await controller.dispose();
        controller = createController();
        await controller.resumeActiveGoals();
      }
      await vi.advanceTimersByTimeAsync(GOAL_NETWORK_RECOVERY_BACKOFF_MS[0]);
      expect(session.sendCount).toBe(1);
      expect(probe).not.toHaveBeenCalled();
      held = false;
      await controller.notifyConnectivityRecovered();
      now += 1_500;
      await vi.advanceTimersByTimeAsync(1_501);
      const firstAwakeAttempt = now;
      expect(session.sendCount).toBe(2);
      expect(await storage.get(session.id)).toMatchObject({ status: 'active', networkFirstFailedAt: firstAwakeAttempt, networkOnlineAttempts: 1 });

      failTurn();
      await vi.advanceTimersByTimeAsync(10);
      expect(await storage.get(session.id)).toMatchObject({ status: 'usageLimited', networkFirstFailedAt: firstAwakeAttempt });
      now = firstAwakeAttempt + GOAL_NETWORK_RECOVERY_MAX_WAIT_MS;
      await controller.notifyConnectivityRecovered();
      now += 1_500;
      await vi.advanceTimersByTimeAsync(1_501);
      expect(await storage.get(session.id)).toMatchObject({ status: 'blocked', lastReason: 'network unavailable (24h wait expired)' });
      expect(probe).toHaveBeenCalledOnce();
      expect(session.sendCount).toBe(2);
    } finally {
      await controller.dispose();
    }
  });

  it('parks Goal in usageLimited on network turn error, gates resume on connectivity probe, and wakes on recovery', async () => {
    vi.useFakeTimers();
    let now = 1_000_000;
    let online = false;
    const storage = createMemoryStorage();
    const session = createFakeSession('goal-net-1');
    const notices: Array<{ sessionId: string; kind: string }> = [];

    const controller = new GoalController({
      storage,
      getSession: (id) => (id === session.id ? session : undefined),
      ensureSession: async (id) => (id === session.id ? session : undefined),
      isSessionInTurn: () => session.isTurnRunning(),
      stopActiveGoalTurn: () => {
        void session.abort();
      },
      emitStatus: () => {},
      getDefaults: () => ({ maxTurns: 5, budgetTokens: null, noProgressLimit: null }),
      logger: { info() {}, warn() {}, error() {} },
      now: () => now,
      continuationDebounceMs: 0,
      probeConnectivity: async () => online,
      persistGoalNotice: async (sessionId, kind) => {
        notices.push({ sessionId, kind });
      },
    });

    await controller.setGoal({ sessionId: session.id, objective: 'finish migration' });
    expect(session.sendCount).toBe(1);

    session.emit({
      type: 'error',
      source: 'codex',
      turnOrigin: { kind: 'goal' },
      data: {
        message: 'Configured outbound proxy http://127.0.0.1:54620 is unreachable (ECONNREFUSED).',
        isTerminal: true,
      },
    } as AgentEvent);
    await vi.advanceTimersByTimeAsync(10);

    const parked = await storage.get(session.id);
    expect(parked?.status).toBe('usageLimited');
    expect(parked?.lastReason).toBe(NETWORK_OUTAGE_LAST_REASON);
    expect(parked?.turnsUsed).toBe(0);
    expect(parked?.usageResetAt).toBe(now + GOAL_NETWORK_RECOVERY_BACKOFF_MS[0]);

    now += GOAL_NETWORK_RECOVERY_BACKOFF_MS[0];
    await vi.advanceTimersByTimeAsync(GOAL_NETWORK_RECOVERY_BACKOFF_MS[0]);
    expect(notices).toHaveLength(0);
    expect(session.sendCount).toBe(1);
    expect((await storage.get(session.id))?.status).toBe('usageLimited');

    online = true;
    await controller.notifyConnectivityRecovered();
    now += 500;
    await vi.advanceTimersByTimeAsync(500);
    expect(session.sendCount).toBe(1);
    now += 1_100;
    await vi.advanceTimersByTimeAsync(1_100);

    expect(notices).toEqual([{ sessionId: session.id, kind: 'network-resumed' }]);
    expect((await storage.get(session.id))?.status).toBe('active');
    expect(session.sendCount).toBe(2);

    await controller.dispose();
  });

  it.each([
    { type: 'text', data: { text: 'Completed one step' } },
    { type: 'tool_use', data: { name: 'read' } },
  ])('starts a new outage budget after substantive $type', async (progress) => {
    vi.useFakeTimers();
    const storage = createMemoryStorage();
    const session = createFakeSession('goal-progress');
    const controller = new GoalController({
      storage,
      getSession: () => session,
      ensureSession: async () => session,
      isSessionInTurn: () => session.isTurnRunning(),
      stopActiveGoalTurn: () => {},
      emitStatus: () => {},
      getDefaults: () => ({ maxTurns: null, budgetTokens: null, noProgressLimit: null }),
      logger: { info() {}, warn() {}, error() {} },
      continuationDebounceMs: 0,
      probeConnectivity: async () => true,
    });
    await controller.setGoal({ sessionId: session.id, objective: 'finish in stages' });

    const terminal = {
      type: 'error', source: 'codex', turnOrigin: { kind: 'goal' },
      data: { message: 'connect ECONNREFUSED', isTerminal: true },
    } as AgentEvent;
    for (let attempt = 0; attempt < 3; attempt++) {
      session.emit(terminal);
      await vi.advanceTimersByTimeAsync(10);
      await controller.notifyConnectivityRecovered();
      await vi.advanceTimersByTimeAsync(1_600);
    }
    expect(session.sendCount).toBe(4);
    session.emit({ ...terminal, ...progress } as AgentEvent);
    session.emit(terminal);
    await vi.advanceTimersByTimeAsync(10);
    expect(await storage.get(session.id)).toMatchObject({ status: 'usageLimited', lastReason: NETWORK_OUTAGE_LAST_REASON });
    await controller.dispose();
  });

  it('reschedules network-waiting Goal instead of stranding it when ensureSession returns null (e.g. remote device offline)', async () => {
    vi.useFakeTimers();
    let now = 3_000_000;
    let remoteAvailable = true;
    const storage = createMemoryStorage();
    const session = createFakeSession('goal-remote-net');
    const notices: Array<{ sessionId: string; kind: string }> = [];

    const controller = new GoalController({
      storage,
      getSession: (id) => (id === session.id ? session : undefined),
      ensureSession: async (id) => (id === session.id && remoteAvailable ? session : undefined),
      isSessionInTurn: () => session.isTurnRunning(),
      stopActiveGoalTurn: () => {},
      emitStatus: () => {},
      getDefaults: () => ({ maxTurns: 5, budgetTokens: null, noProgressLimit: null }),
      logger: { info() {}, warn() {}, error() {} },
      now: () => now,
      continuationDebounceMs: 0,
      probeConnectivity: async () => true,
      persistGoalNotice: async (sessionId, kind) => {
        notices.push({ sessionId, kind });
      },
    });

    await controller.setGoal({ sessionId: session.id, objective: 'remote job' });
    expect(session.sendCount).toBe(1);
    remoteAvailable = false;

    session.emit({
      type: 'error',
      source: 'codex',
      turnOrigin: { kind: 'goal' },
      data: {
        message: 'connect ECONNREFUSED 127.0.0.1:54620',
        isTerminal: true,
      },
    } as AgentEvent);
    await vi.advanceTimersByTimeAsync(10);
    expect((await storage.get(session.id))?.status).toBe('usageLimited');

    now += GOAL_NETWORK_RECOVERY_BACKOFF_MS[0];
    await vi.advanceTimersByTimeAsync(GOAL_NETWORK_RECOVERY_BACKOFF_MS[0]);
    expect(notices).toHaveLength(0);
    expect((await storage.get(session.id))?.status).toBe('usageLimited');
    expect((await storage.get(session.id))?.usageResetAt).toBe(now + GOAL_NETWORK_RECOVERY_BACKOFF_MS[1]);

    remoteAvailable = true;
    await controller.notifyConnectivityRecovered();
    now += 1_600;
    await vi.advanceTimersByTimeAsync(1_600);
    expect(notices).toEqual([{ sessionId: session.id, kind: 'network-resumed' }]);
    expect((await storage.get(session.id))?.status).toBe('active');
    expect(session.sendCount).toBe(2);

    await controller.dispose();
  });

  it.each([false, true])('keeps the ordinary recovery deadline and attempts across a restart (legacy row: %s)', async legacy => {
    vi.useFakeTimers();
    const firstFailedAt = 5_000_000;
    let now = firstFailedAt;
    let online = false;
    const storage = createMemoryStorage();
    const session = createFakeSession('goal-restart-budget');
    session.setSendHandler(async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:54620');
    });
    const createController = () =>
      new GoalController({
        storage,
        getSession: (id) => (id === session.id ? session : undefined),
        ensureSession: async (id) => (id === session.id ? session : undefined),
        isSessionInTurn: () => session.isTurnRunning(),
        stopActiveGoalTurn: () => {},
        emitStatus: () => {},
        getDefaults: () => ({ maxTurns: null, budgetTokens: null, noProgressLimit: null }),
        logger: { info() {}, warn() {}, error() {} },
        now: () => now,
        continuationDebounceMs: 0,
        probeConnectivity: async () => online,
      });

    const first = createController();
    await first.setGoal({ sessionId: session.id, objective: 'survive restart' });
    await vi.advanceTimersByTimeAsync(10);
    expect(await storage.get(session.id)).toMatchObject({
      status: 'usageLimited',
      networkFirstFailedAt: firstFailedAt,
      networkOnlineAttempts: 0,
    });

    online = true;
    await first.notifyConnectivityRecovered();
    now += 1_600;
    await vi.advanceTimersByTimeAsync(1_600);
    expect(await storage.get(session.id)).toMatchObject({
      status: 'usageLimited',
      networkFirstFailedAt: firstFailedAt,
      networkOnlineAttempts: 1,
    });
    await first.dispose();
    if (legacy) await storage.update(session.id, { networkFirstFailedAt: null, updatedAt: firstFailedAt });

    now = firstFailedAt + 23 * 60 * 60 * 1000;
    online = false;
    const second = createController();
    await second.resumeActiveGoals();
    expect(await storage.get(session.id)).toMatchObject({
      status: 'usageLimited',
      networkFirstFailedAt: legacy ? null : firstFailedAt,
      networkOnlineAttempts: 1,
    });

    now = firstFailedAt + GOAL_NETWORK_RECOVERY_MAX_WAIT_MS + 1_000;
    const sendsBeforeExpiry = session.sendCount;
    await vi.advanceTimersByTimeAsync(1);
    expect(session.sendCount).toBe(sendsBeforeExpiry);
    expect(await storage.get(session.id)).toMatchObject({
      status: 'blocked',
      networkFirstFailedAt: null,
      networkOnlineAttempts: 0,
    });
    await second.dispose();
  });

  it('defers dispatch-time network failures into usageLimited instead of marking blocked, and stops after 24h cap', async () => {
    vi.useFakeTimers();
    let now = 2_000_000;
    const storage = createMemoryStorage();
    const session = createFakeSession('goal-net-2');
    session.setSendHandler(async () => {
      throw new Error('fetch failed: ECONNREFUSED');
    });

    const controller = new GoalController({
      storage,
      getSession: (id) => (id === session.id ? session : undefined),
      ensureSession: async (id) => (id === session.id ? session : undefined),
      isSessionInTurn: () => session.isTurnRunning(),
      stopActiveGoalTurn: () => {},
      emitStatus: () => {},
      getDefaults: () => ({ maxTurns: null, budgetTokens: null, noProgressLimit: null }),
      logger: { info() {}, warn() {}, error() {} },
      now: () => now,
      continuationDebounceMs: 0,
      probeConnectivity: async () => true,
    });

    await controller.setGoal({ sessionId: session.id, objective: 'nightly check' });
    await vi.advanceTimersByTimeAsync(10);

    const parked = await storage.get(session.id);
    expect(parked?.status).toBe('usageLimited');
    expect(parked?.lastReason).toBe(NETWORK_OUTAGE_LAST_REASON);

    const sendsBeforeExpiry = session.sendCount;
    now += GOAL_NETWORK_RECOVERY_MAX_WAIT_MS + 60_000;
    await vi.advanceTimersByTimeAsync(GOAL_NETWORK_RECOVERY_BACKOFF_MS[0] + 100);
    expect(session.sendCount).toBe(sendsBeforeExpiry);
    expect((await storage.get(session.id))?.status).toBe('blocked');

    await controller.dispose();
  });
});
