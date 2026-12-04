// Standard tier: Goal Mode network-outage waiting, probe-gated resume, event wake, and 24h cap.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, SessionSendResult } from '@cindy/maker-core';
import { GoalController } from '../controller.js';
import {
  GOAL_NETWORK_RECOVERY_BACKOFF_MS,
  GOAL_NETWORK_RECOVERY_MAX_WAIT_MS,
  NETWORK_OUTAGE_LAST_REASON,
  classifyTurnNetworkOutage,
} from '../usageLimit.js';
import type { GoalState, GoalStorageLike, SessionLike } from '../types.js';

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

    // Terminal network error -> usageLimited with NETWORK_OUTAGE_LAST_REASON, does not burn turnsUsed.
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

    // First timer fires while still offline: probe returns false, no notice, stays usageLimited.
    now += GOAL_NETWORK_RECOVERY_BACKOFF_MS[0];
    await vi.advanceTimersByTimeAsync(GOAL_NETWORK_RECOVERY_BACKOFF_MS[0]);
    expect(notices).toHaveLength(0);
    expect(session.sendCount).toBe(1);
    expect((await storage.get(session.id))?.status).toBe('usageLimited');

    // Connectivity returns -> event wakes Goal after settle debounce, persists network-resumed notice, resumes turn!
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

    // First timer fires: local probe is online, but remote session cannot hydrate yet -> must reschedule, not strand!
    now += GOAL_NETWORK_RECOVERY_BACKOFF_MS[0];
    await vi.advanceTimersByTimeAsync(GOAL_NETWORK_RECOVERY_BACKOFF_MS[0]);
    expect(notices).toHaveLength(0);
    expect((await storage.get(session.id))?.status).toBe('usageLimited');
    expect((await storage.get(session.id))?.usageResetAt).toBe(now + GOAL_NETWORK_RECOVERY_BACKOFF_MS[1]);

    // Remote peer comes online -> notifyConnectivityRecovered wakes the rescheduled timer and resumes!
    remoteAvailable = true;
    await controller.notifyConnectivityRecovered();
    now += 1_600;
    await vi.advanceTimersByTimeAsync(1_600);
    expect(notices).toEqual([{ sessionId: session.id, kind: 'network-resumed' }]);
    expect((await storage.get(session.id))?.status).toBe('active');
    expect(session.sendCount).toBe(2);

    await controller.dispose();
  });

  it('keeps the network recovery first failure and online attempts across a restart', async () => {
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

    // One confirmed-online retry fails; both the original start and the used attempt
    // must be persisted before the process can disappear.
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

    // Restart 23 hours later: the restored wait keeps the original 24h window.
    now = firstFailedAt + 23 * 60 * 60 * 1000;
    online = false;
    const second = createController();
    await second.resumeActiveGoals();
    expect(await storage.get(session.id)).toMatchObject({
      status: 'usageLimited',
      networkFirstFailedAt: firstFailedAt,
      networkOnlineAttempts: 1,
    });

    // Crossing the original deadline after restart stops auto-resume instead of
    // granting a fresh 24h window.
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

    // Jump clock past 24h cap -> expires cleanly to blocked without firing another send.
    const sendsBeforeExpiry = session.sendCount;
    now += GOAL_NETWORK_RECOVERY_MAX_WAIT_MS + 60_000;
    await vi.advanceTimersByTimeAsync(GOAL_NETWORK_RECOVERY_BACKOFF_MS[0] + 100);
    expect(session.sendCount).toBe(sendsBeforeExpiry);
    expect((await storage.get(session.id))?.status).toBe('blocked');

    await controller.dispose();
  });
});
