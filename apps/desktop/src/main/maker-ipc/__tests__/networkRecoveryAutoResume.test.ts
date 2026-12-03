// Standard tier: pure state machine, real atomic ledger in tmpdir, and real coordinator wiring.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  NETWORK_RECOVERY_EVENT_DEBOUNCE_MS,
  NETWORK_RECOVERY_MAX_ONLINE_ATTEMPTS,
  NETWORK_RECOVERY_MAX_WAIT_MS,
  NETWORK_RECOVERY_PROBE_BACKOFF_MS,
  NETWORK_RECOVERY_STAGGER_STEP_MS,
  NetworkRecoveryAutoResume,
  classifyNetworkRecoveryReason,
  isHardOfflineFailure,
  type NetworkRecoveryAutoResumeDeps,
} from '../networkRecoveryAutoResume.js';
import {
  createNetworkRecoveryStore,
  type SavedNetworkRecoveryWait,
} from '../networkRecoveryStore.js';
import { AgentInputCoordinator } from '../agent-input-coordinator.js';
import {
  NETWORK_RECOVERY_AUTO_RESUME_REASON,
  type AgentInputProjection,
  type AgentInputQueuedMessage,
} from '../../../shared/agentInputQueue.js';

interface FakeTimer {
  fn: () => void;
  fireAt: number;
  delayMs: number;
  cleared: boolean;
}

function createHarness(overrides: Partial<NetworkRecoveryAutoResumeDeps> = {}) {
  let now = 1_000_000;
  let tokenSeq = 0;
  const timers: FakeTimer[] = [];
  const current = new Set<number>();

  const deps: NetworkRecoveryAutoResumeDeps = {
    now: () => now,
    random: () => 0,
    setTimer: (fn, delayMs) => {
      const timer: FakeTimer = { fn, fireAt: now + delayMs, delayMs, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimer: (handle) => {
      (handle as FakeTimer).cleared = true;
    },
    isEligible: vi.fn(async () => true),
    isLocallyOffline: () => false,
    probeConnectivity: vi.fn(async () => false),
    arm: vi.fn((_sessionId, token) => {
      current.add(token);
      return true;
    }),
    isCurrent: (_sessionId, token) => current.has(token),
    cancel: vi.fn((_sessionId, token) => {
      current.delete(token);
    }),
    continueSession: vi.fn(async () => 'resumed' as const),
    log: () => {},
    ...overrides,
  };

  const service = new NetworkRecoveryAutoResume(deps);
  const nextToken = () => ++tokenSeq;

  const flushMicrotasks = async () => {
    for (let i = 0; i < 8; i += 1) {
      await Promise.resolve();
    }
  };

  const advanceBy = async (ms: number) => {
    const target = now + ms;
    for (;;) {
      const due = timers
        .filter((t) => !t.cleared && t.fireAt <= target)
        .sort((a, b) => a.fireAt - b.fireAt)[0];
      if (!due) break;
      due.cleared = true;
      now = Math.max(now, due.fireAt);
      due.fn();
      await flushMicrotasks();
    }
    now = target;
  };

  const activeTimers = () => timers.filter((t) => !t.cleared);

  return {
    service,
    deps,
    timers,
    activeTimers,
    current,
    nextToken,
    getNow: () => now,
    setNow: (value: number) => {
      now = value;
    },
    advanceBy,
    flushMicrotasks,
  };
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('classifyNetworkRecoveryReason', () => {
  it('classifies proxy outage, transport timeouts, 502/503/504, and remote device loss', () => {
    expect(
      classifyNetworkRecoveryReason({
        message: 'Configured outbound proxy http://127.0.0.1:54620 is unreachable (ECONNREFUSED).',
      }),
    ).toBe('network');
    expect(
      classifyNetworkRecoveryReason({
        message: 'fetch failed: ETIMEDOUT',
        reason: 'acp-request-failed',
      }),
    ).toBe('network');
    expect(classifyNetworkRecoveryReason({ errorStatus: 503, message: 'Service Unavailable' })).toBe(
      'network',
    );
    expect(
      classifyNetworkRecoveryReason({
        code: 'REMOTE_AGENT_DEVICE_UNREACHABLE',
        message: '[REMOTE_AGENT_DEVICE_UNREACHABLE] The computer that would run the agent is not reachable.',
      }),
    ).toBe('remote-device');
    expect(
      classifyNetworkRecoveryReason({
        code: 'MODEL_SELECTION_UNAVAILABLE',
        message: '[MODEL_SELECTION_UNAVAILABLE] Model catalog unavailable',
        isOffline: true,
      }),
    ).toBe('network');
  });

  it('rejects auth, billing, 4xx, usage-limit, safety, oauth-pool, and online model-selection errors', () => {
    expect(classifyNetworkRecoveryReason({ errorStatus: 401, message: 'Unauthorized' })).toBeNull();
    expect(
      classifyNetworkRecoveryReason({ sdkError: 'authentication_failed', message: 'Invalid API key' }),
    ).toBeNull();
    expect(
      classifyNetworkRecoveryReason({
        sdkError: 'billing_error',
        message: 'Credit balance is too low',
      }),
    ).toBeNull();
    expect(
      classifyNetworkRecoveryReason({
        sdkError: 'rate_limit',
        message: "You've hit your session limit",
      }),
    ).toBeNull();
    expect(
      classifyNetworkRecoveryReason({
        message: 'No available OAuth accounts',
      }),
    ).toBeNull();
    expect(
      classifyNetworkRecoveryReason({
        code: 'MODEL_SELECTION_UNAVAILABLE',
        message: '[MODEL_SELECTION_UNAVAILABLE] Model not enabled',
        isOffline: false,
      }),
    ).toBeNull();
    expect(
      classifyNetworkRecoveryReason({
        toolLoop: { reason: 'loop' } as never,
        message: 'ECONNREFUSED',
      }),
    ).toBeNull();
  });

  it('distinguishes hard local offline errors from online transient failures', () => {
    expect(
      isHardOfflineFailure({
        message: 'Configured outbound proxy http://127.0.0.1:54620 is unreachable (ECONNREFUSED).',
      }),
    ).toBe(true);
    expect(
      isHardOfflineFailure({
        code: 'REMOTE_AGENT_DEVICE_UNREACHABLE',
        message: '[REMOTE_AGENT_DEVICE_UNREACHABLE] offline',
      }),
    ).toBe(true);
    expect(isHardOfflineFailure({ errorStatus: 503, message: 'Service Unavailable' })).toBe(false);
  });
});

describe('NetworkRecoveryAutoResume', () => {
  it('runs a single shared probe with exponential backoff and zero idle probes', async () => {
    let online = false;
    const probeConnectivity = vi.fn(async () => online);
    const h = createHarness({ probeConnectivity });

    expect(h.activeTimers()).toHaveLength(0);

    const t1 = h.nextToken();
    const t2 = h.nextToken();
    expect(
      await h.service.onRecoverableError(
        'session-1',
        { message: 'Configured outbound proxy http://127.0.0.1:54620 is unreachable (ECONNREFUSED).' },
        t1,
      ),
    ).toBe(true);
    expect(
      await h.service.onRecoverableError(
        'session-2',
        { message: 'fetch failed: ECONNREFUSED' },
        t2,
      ),
    ).toBe(true);
    expect(h.service.waitingCount).toBe(2);

    // Step 0: 15s -> single shared probe for both sessions.
    await h.advanceBy(NETWORK_RECOVERY_PROBE_BACKOFF_MS[0]);
    expect(probeConnectivity).toHaveBeenCalledTimes(1);
    expect(h.deps.continueSession).not.toHaveBeenCalled();

    // Step 1: 30s -> still offline.
    await h.advanceBy(NETWORK_RECOVERY_PROBE_BACKOFF_MS[1] - 1);
    expect(probeConnectivity).toHaveBeenCalledTimes(1);
    await h.advanceBy(1);
    expect(probeConnectivity).toHaveBeenCalledTimes(2);

    // Network returns; step 2 (60s) detects recovery and stagger-wakes session-1 then session-2.
    online = true;
    await h.advanceBy(NETWORK_RECOVERY_PROBE_BACKOFF_MS[2]);
    expect(probeConnectivity).toHaveBeenCalledTimes(3);
    expect(h.deps.continueSession).toHaveBeenCalledTimes(1);
    expect(h.deps.continueSession).toHaveBeenNthCalledWith(
      1,
      'session-1',
      t1,
      expect.objectContaining({
        reason: NETWORK_RECOVERY_AUTO_RESUME_REASON,
        attempt: 1,
        maxAttempts: NETWORK_RECOVERY_MAX_ONLINE_ATTEMPTS,
      }),
    );

    await h.advanceBy(NETWORK_RECOVERY_STAGGER_STEP_MS);
    expect(h.deps.continueSession).toHaveBeenCalledTimes(2);
    expect(h.deps.continueSession).toHaveBeenNthCalledWith(
      2,
      'session-2',
      t2,
      expect.objectContaining({ reason: NETWORK_RECOVERY_AUTO_RESUME_REASON }),
    );
    expect(h.service.waitingCount).toBe(0);
    // Zero idle background timers after queue drains.
    expect(h.activeTimers()).toHaveLength(0);
  });

  it('wakes immediately on network change or remote device online signal', async () => {
    let remoteOnline = false;
    const h = createHarness({
      probeConnectivity: vi.fn(async () => true),
      getAgentDeviceId: vi.fn(async () => 'device-b'),
      isRemoteDeviceReachable: (deviceId) => deviceId === 'device-b' && remoteOnline,
    });

    const t1 = h.nextToken();
    expect(
      await h.service.onRecoverableError(
        'remote-session',
        { code: 'REMOTE_AGENT_DEVICE_UNREACHABLE', message: '[REMOTE_AGENT_DEVICE_UNREACHABLE]' },
        t1,
      ),
    ).toBe(true);

    // Even before first 15s backoff, remote device comes online -> wakes within 500ms without probing internet.
    remoteOnline = true;
    h.service.notifyRemoteDeviceOnline('device-b');
    await h.advanceBy(500);
    expect(h.deps.continueSession).toHaveBeenCalledTimes(1);
    expect(h.deps.probeConnectivity).not.toHaveBeenCalled();

    // Network-change event wakes a network wait after the short settle debounce.
    const t2 = h.nextToken();
    await h.service.onRecoverableError('net-session', { message: 'ECONNREFUSED' }, t2);
    h.service.notifyNetworkChanged('system-resume');
    await h.advanceBy(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS);
    expect(h.deps.continueSession).toHaveBeenCalledTimes(2);
  });

  it('enforces the 24-hour cap across restarts and stops after 3 online failures without progress', async () => {
    const h = createHarness({
      probeConnectivity: vi.fn(async () => true),
    });

    // 1. 24-hour expiry preserved via restore().
    const restoredToken = h.nextToken();
    const expiredAt = h.getNow() + 10_000;
    expect(
      h.service.restore('restored-session', restoredToken, {
        reason: 'network',
        firstFailedAt: expiredAt - NETWORK_RECOVERY_MAX_WAIT_MS,
        expiresAt: expiredAt,
        onlineAttempts: 0,
      }),
    ).toBe(true);
    // Jump clock past 24h cap (e.g. laptop slept for 2 days) before probe fires.
    h.setNow(expiredAt + 60_000);
    await h.advanceBy(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS);
    expect(h.deps.continueSession).not.toHaveBeenCalled();
    expect(h.deps.cancel).toHaveBeenCalledWith('restored-session', restoredToken);

    // 2. Online 503 stop-loss: 3 attempts allowed, 4th without progress stops.
    for (let i = 0; i < NETWORK_RECOVERY_MAX_ONLINE_ATTEMPTS; i += 1) {
      const tok = h.nextToken();
      expect(
        await h.service.onRecoverableError('flaky-session', { errorStatus: 503, message: '503' }, tok),
      ).toBe(true);
      await h.advanceBy(NETWORK_RECOVERY_PROBE_BACKOFF_MS[0]);
    }
    expect(h.deps.continueSession).toHaveBeenCalledTimes(NETWORK_RECOVERY_MAX_ONLINE_ATTEMPTS);

    const blockedTok = h.nextToken();
    expect(
      await h.service.onRecoverableError('flaky-session', { errorStatus: 503, message: '503' }, blockedTok),
    ).toBe(false);
    expect(h.deps.cancel).toHaveBeenCalledWith('flaky-session', blockedTok);

    // Substantive progress resets the budget.
    h.service.noteProgress('flaky-session');
    const freshTok = h.nextToken();
    expect(
      await h.service.onRecoverableError('flaky-session', { errorStatus: 503, message: '503' }, freshTok),
    ).toBe(true);
  });

  it('retains wait without burning attempts on capacity-wait and cancels on user action', async () => {
    let returnOutcome: 'capacity-wait' | 'resumed' = 'capacity-wait';
    const h = createHarness({
      probeConnectivity: vi.fn(async () => true),
      continueSession: vi.fn(async () => returnOutcome),
    });

    const tok = h.nextToken();
    await h.service.onRecoverableError('sched-session', { message: 'ECONNREFUSED' }, tok);
    await h.advanceBy(NETWORK_RECOVERY_PROBE_BACKOFF_MS[0]);
    expect(h.deps.continueSession).toHaveBeenCalledTimes(1);
    expect(h.service.hasWaitingSession('sched-session')).toBe(true);

    returnOutcome = 'resumed';
    await h.advanceBy(NETWORK_RECOVERY_PROBE_BACKOFF_MS[0]);
    expect(h.deps.continueSession).toHaveBeenCalledTimes(2);
    expect(h.service.hasWaitingSession('sched-session')).toBe(false);

    // User takeover clears wait and stops probing.
    const tok2 = h.nextToken();
    await h.service.onRecoverableError('user-session', { message: 'ECONNREFUSED' }, tok2);
    h.service.noteUserAction('user-session');
    expect(h.service.waitingCount).toBe(0);
    expect(h.activeTimers()).toHaveLength(0);
  });
});

describe('createNetworkRecoveryStore', () => {
  it('persists, isolates by owner, preserves unreadable files, and claims atomically once', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cindy-net-wait-'));
    dirs.push(root);
    let owner = 'owner-a';
    const makeStore = () =>
      createNetworkRecoveryStore({
        filePath: () => join(root, `${owner}.json`),
        scopeKey: () => owner,
        log: { info() {}, warn() {} },
      });

    const record: SavedNetworkRecoveryWait = {
      id: 'nw-1',
      sessionId: 'session-1',
      reason: 'network',
      agentDeviceId: null,
      firstFailedAt: 1000,
      expiresAt: 1000 + NETWORK_RECOVERY_MAX_WAIT_MS,
      onlineAttempts: 0,
      savedAt: 1000,
      route: '["codex","openai","gpt-5",null,null]',
      kind: 'queue-head',
      error: 'ECONNREFUSED',
      item: {
        clientId: 'input-1',
        text: 'finish task',
        persistedContent: 'finish task',
        model: 'gpt-5',
        effort: 'medium',
        permissionMode: 'default',
        workingDir: '/tmp',
        chatMessage: { role: 'user', content: 'finish task', clientId: 'input-1' },
        createOpts: { agentKind: 'codex', model: 'gpt-5', workingDir: '/tmp' },
      },
    };

    const store = makeStore();
    expect(await store.save(record)).toBe(true);
    expect(makeStore().readAll()).toEqual([record]);

    // Owner isolation.
    owner = 'owner-b';
    expect(store.readAll()).toEqual([]);
    owner = 'owner-a';

    // Single-consumer atomic claim.
    const claimed = await Promise.all([
      makeStore().take('session-1', 'nw-1'),
      makeStore().take('session-1', 'nw-1'),
    ]);
    expect(claimed.sort()).toEqual([false, true]);
    expect(makeStore().readAll()).toEqual([]);

    // Corrupt file is preserved rather than overwritten on tolerant read.
    writeFileSync(join(root, 'owner-a.json'), '{corrupt');
    expect(makeStore().readAll()).toEqual([]);
    expect(readFileSync(join(root, 'owner-a.json'), 'utf8')).toBe('{corrupt');
  });
});

function makeQueuedItem(clientId: string, text = 'continue work'): AgentInputQueuedMessage {
  return {
    clientId,
    text,
    persistedContent: text,
    model: 'gpt-5',
    effort: 'medium',
    permissionMode: 'default',
    workingDir: '/tmp/project',
    chatMessage: { role: 'user', content: text, clientId },
    createOpts: { agentKind: 'codex', model: 'gpt-5', workingDir: '/tmp/project' },
  };
}

function createCoordinatorDeps(overrides: Partial<ConstructorParameters<typeof AgentInputCoordinator>[0]> = {}) {
  return {
    emitProjection: () => {},
    isTurnRunning: () => false,
    hasPendingInteraction: () => false,
    getAgentKind: () => 'codex' as const,
    getSdkSessionId: async () => undefined,
    createUserMessage: async () => ({}) as never,
    touchUserSend: async () => undefined,
    sendToAgent: async (_sid, _wireMsg, _createOpts, sendOpts) => {
      await sendOpts?.persistUserMessage?.onPersisted?.(sendOpts.signal);
      return { kind: 'session-dispatch' as const, source: 'test', dispatched: true as const };
    },
    steerToAgent: async () => {},
    abortSession: async () => {},
    ...overrides,
  } satisfies ConstructorParameters<typeof AgentInputCoordinator>[0];
}

describe('AgentInputCoordinator networkRecoveryWait integration', () => {
  it('arms networkRecoveryWait on pre-accept remote-device unreachable failure and clears on user cancel', async () => {
    const projections: AgentInputProjection[] = [];
    const onNetworkRecoverableError = vi.fn();
    let sendCalls = 0;

    const coordinator = new AgentInputCoordinator(
      createCoordinatorDeps({
        emitProjection: (p) => projections.push(p),
        sendToAgent: async (_sid, _wireMsg, _createOpts, sendOpts) => {
          sendCalls += 1;
          if (sendCalls === 1) {
            throw new Error(
              '[REMOTE_AGENT_DEVICE_UNREACHABLE] The computer that would run the agent is not reachable.',
            );
          }
          await sendOpts?.persistUserMessage?.onPersisted?.(sendOpts.signal);
          return { kind: 'session-dispatch', source: 'test', dispatched: true };
        },
        onNetworkRecoverableError,
      }),
    );

    await coordinator.enqueue('s-remote', makeQueuedItem('c1', 'run remote build'));
    await vi.waitFor(() => expect(onNetworkRecoverableError).toHaveBeenCalledTimes(1));

    const [sid, signals, _item, token] = onNetworkRecoverableError.mock.calls[0];
    expect(sid).toBe('s-remote');
    expect(signals.code).toBe('REMOTE_AGENT_DEVICE_UNREACHABLE');

    const expiresAt = Date.now() + NETWORK_RECOVERY_MAX_WAIT_MS;
    expect(coordinator.armNetworkRecoveryWait('s-remote', token, expiresAt, 'remote-device')).toBe(
      true,
    );
    expect(coordinator.getProjection('s-remote').networkRecoveryWait).toEqual({
      expiresAt,
      reason: 'remote-device',
    });

    // Reusing existing cancelUsageLimitWait() without token cancels networkRecoveryWait while preserving Retry.
    const afterCancel = coordinator.cancelUsageLimitWait('s-remote');
    expect(afterCancel.networkRecoveryWait).toBeNull();
    expect(afterCancel.recovery).toEqual({ kind: 'queue-head', clientId: 'c1' });
    expect(afterCancel.error).toContain('REMOTE_AGENT_DEVICE_UNREACHABLE');
  });

  it('restores networkRecoveryWait across queuePausedByRestore and continues without unpausing trailing queue items', async () => {
    const dispatchedTexts: string[] = [];
    const trailing = makeQueuedItem('c-trailing', 'later message');
    const failed = makeQueuedItem('c-failed', 'interrupted task');

    const coordinator = new AgentInputCoordinator(
      createCoordinatorDeps({
        hasAssistantProgressAfter: async () => true,
        loadQueueSnapshot: async () => [trailing],
        sendToAgent: async (_sid, wireMsg, _createOpts, sendOpts) => {
          await sendOpts?.persistUserMessage?.onPersisted?.(sendOpts.signal);
          dispatchedTexts.push(typeof wireMsg === 'string' ? wireMsg : JSON.stringify(wireMsg));
          return { kind: 'session-dispatch', source: 'test', dispatched: true };
        },
      }),
    );

    const gen = coordinator.getGeneration('s-restore');
    const token = coordinator.restoreNetworkRecovery(
      's-restore',
      {
        kind: 'active-turn',
        item: failed,
        error: 'Configured outbound proxy http://127.0.0.1:54620 is unreachable (ECONNREFUSED).',
      },
      gen,
    );
    expect(token).not.toBeNull();
    await coordinator.ensureQueueRestored('s-restore');
    expect(coordinator.getProjection('s-restore').queuePaused).toBe(true);

    const expiresAt = Date.now() + NETWORK_RECOVERY_MAX_WAIT_MS;
    expect(coordinator.armNetworkRecoveryWait('s-restore', token!, expiresAt, 'network')).toBe(true);

    const outcome = await coordinator.continueAfterNetworkRecovery('s-restore', token!, {
      reason: NETWORK_RECOVERY_AUTO_RESUME_REASON,
      attempt: 1,
      maxAttempts: NETWORK_RECOVERY_MAX_ONLINE_ATTEMPTS,
      sessionTotal: 0,
    });
    expect(outcome).toBe('resumed');
    await vi.waitFor(() => expect(dispatchedTexts).toHaveLength(1));
    expect(dispatchedTexts[0]).toContain('[UI_ACTION_TRIGGER]');
    // Ordinary trailing queue item stays paused behind queuePausedByRestore.
    expect(coordinator.getProjection('s-restore').queuePaused).toBe(true);
    expect(coordinator.getProjection('s-restore').pendingQueue.map((q) => q.clientId)).toEqual([
      'c-trailing',
    ]);
  });

  it('snapshots in-flight short auto-resume backoff for quit persistence via listPendingAutoResumeSnapshots', async () => {
    let dispatched = false;
    const coordinator = new AgentInputCoordinator(
      createCoordinatorDeps({
        sendToAgent: async (_sid, _wireMsg, _createOpts, sendOpts) => {
          await sendOpts?.persistUserMessage?.onPersisted?.(sendOpts.signal);
          dispatched = true;
          return { kind: 'session-dispatch', source: 'test', dispatched: true };
        },
        isResumableTurnErrorCandidate: () => true,
        onResumableTurnError: () => ({
          error: 'fetch failed: ECONNREFUSED',
          reason: 'acp-request-failed',
          attempt: 1,
          maxAttempts: 5,
          sessionTotal: 1,
        }),
      }),
    );

    await coordinator.enqueue('s-backoff', makeQueuedItem('c-backoff', 'long task'));
    await vi.waitFor(() => expect(dispatched).toBe(true));
    // Flush drain continuation after sendToAgent resolves so dispatchLifecycle reaches 'dispatched'.
    await Promise.resolve();
    await Promise.resolve();

    coordinator.onTurnEvent('s-backoff', 'error', 'fetch failed: ECONNREFUSED', {
      reason: 'acp-request-failed',
    });

    const snapshots = coordinator.listPendingAutoResumeSnapshots();
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]).toMatchObject({
      sessionId: 's-backoff',
      errorReason: 'acp-request-failed',
      snapshot: {
        kind: 'active-turn',
        error: 'fetch failed: ECONNREFUSED',
      },
    });
  });
});
