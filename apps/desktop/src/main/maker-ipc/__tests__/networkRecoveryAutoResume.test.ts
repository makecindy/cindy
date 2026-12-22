import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { setCurrentDbClient, clearCurrentDbClient } from '../../localDb/client/current.js';
import { createDbClientForHandle } from '../../localDb/client/createDbClientForHandle.js';
import * as schema from '../../localDb/schema.js';
import { readRemoteWorkerInputBoundary } from '../remoteReadMessageRecovery.js';
import { CONTINUE_AFTER_REMOTE_RUN_ENDED_PROMPT, REMOTE_RUN_ENDED_REASON } from '@cindy/maker-shared/synthetic-trigger';
import { parseProviderSharePeer, providerShareGuestPeer, providerShareHostPeer, type ProviderShareReceived } from '@cindy/device-link';
import { createRemoteRunReader, readRemoteRunResume, remoteReadShareIdentity } from '../../remote-agent/controller/readRecovery.js';
import { EventEmitter } from 'node:events';
import { loadStartupInterruptedEntry } from './startupInterruptedEntry.fixture.js';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ScriptTarget, transpileModule } from 'typescript';
import { CONTINUE_AFTER_APP_EXIT_PROMPT } from '@cindy/maker-shared/synthetic-trigger';
import { startupContinueQueuedItem } from '../startupResumeRules.js';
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
  resolveQuitSnapshotBudget,
  type NetworkRecoveryAutoResumeDeps,
} from '../networkRecoveryAutoResume.js';
import {
  createNetworkRecoveryStore,
  type SavedNetworkRecoveryWait,
} from '../networkRecoveryStore.js';
import { parseProviderShareAgentDeviceId } from '../../device-link/providerShareGuestCore.js';
import { AgentInputCoordinator, markManualSchedulerContinuation, sameRemoteTurnRecoveryOwner, type RemoteTurnRecoveryOwner } from '../agent-input-coordinator.js';
import { createOrcaTeamService, type OrcaTeamServiceDeps, type OrcaManualInterruptSnapshot, type WorkerTerminalTurnCapture } from '../orcaTeamService.js';
import { isStartupResumableBotSession } from '../automaticContinueEligibility.js';
import { readHostAutoContinueInterruption } from '../../localDb/sessionInterruptionBoot.js';
import { createSleepAware, isLocalSleepExecution } from '../../sleepAware.js';
import * as sendDiagnostics from '../../remote-agent/sendDiagnostics.js';
import type { SchedulerQueuedPromptRequest } from '../schedulerQueueBridge.js';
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
        reason: 'upstream-server-error',
        message: 'The upstream model service returned a server error.',
        isOffline: true,
      }),
    ).toBe('network');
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
    expect(
      classifyNetworkRecoveryReason({
        code: 'LAZY_CREATE_FAILED',
        message: '[REMOTE_AGENT_TIMEOUT] [INVOKE_TIMEOUT] no link-accept within 30000ms after first socket write',
      }),
    ).toBe('remote-device');
    expect(
      classifyNetworkRecoveryReason({
        reason: 'REHYDRATE_FAILED',
        message: 'no link-accept within 30000ms after first socket write',
      }),
    ).toBe('remote-device');
    expect(
      classifyNetworkRecoveryReason({
        code: 'LAZY_CREATE_FAILED',
        message: '[REMOTE_AGENT_TIMEOUT] [INVOKE_TIMEOUT] no invoke-result within 30000ms after first socket write',
      }),
    ).toBeNull();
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
        reason: 'upstream-server-error',
        message: 'The upstream model service returned a server error.',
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
    expect(
      isHardOfflineFailure({
        reason: 'upstream-server-error',
        message: 'The upstream model service returned a server error.',
      }),
    ).toBe(false);
  });
});

describe('NetworkRecoveryAutoResume', () => {
  it('shares completed probe results across staggered Goal and ordinary waits', async () => {
    let online = false;
    const probeConnectivity = vi.fn(async () => online);
    const h = createHarness({ probeConnectivity });
    const token = h.nextToken();
    await h.service.onRecoverableError('ordinary', { message: 'ECONNREFUSED' }, token);

    h.service.notifyNetworkChanged();
    await h.advanceBy(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS);
    for (let offset = 0; offset < 20; offset += 1) {
      expect(await h.service.probeWaitingConnectivity()).toBe(false);
      await h.advanceBy(NETWORK_RECOVERY_STAGGER_STEP_MS);
    }
    expect(probeConnectivity).toHaveBeenCalledTimes(2);
    expect(h.deps.continueSession).not.toHaveBeenCalled();

    online = true;
    h.service.notifyNetworkChanged('system-resume');
    await h.advanceBy(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS);
    expect(h.deps.continueSession).toHaveBeenCalledTimes(1);
    for (let offset = 0; offset <= 20; offset += 1) {
      expect(await h.service.probeWaitingConnectivity()).toBe(true);
      await h.advanceBy(NETWORK_RECOVERY_STAGGER_STEP_MS);
    }
    expect(probeConnectivity).toHaveBeenCalledTimes(3);
    expect(h.activeTimers()).toHaveLength(0);
  });

  it('discards a completed probe that started before the network changed', async () => {
    const oldProbe = Promise.withResolvers<boolean>();
    const probeConnectivity = vi.fn(async () => true).mockReturnValueOnce(oldProbe.promise);
    const h = createHarness({ probeConnectivity });
    const beforeChange = h.service.probeWaitingConnectivity();
    h.service.notifyNetworkChanged();
    oldProbe.resolve(true);
    expect(await beforeChange).toBe(false);
    expect(await h.service.probeWaitingConnectivity()).toBe(true);
    expect(probeConnectivity).toHaveBeenCalledTimes(2);
    expect(h.activeTimers()).toHaveLength(0);
  });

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

    await h.advanceBy(NETWORK_RECOVERY_PROBE_BACKOFF_MS[0]);
    expect(probeConnectivity).toHaveBeenCalledTimes(1);
    expect(h.deps.continueSession).not.toHaveBeenCalled();

    await h.advanceBy(NETWORK_RECOVERY_PROBE_BACKOFF_MS[1] - 1);
    expect(probeConnectivity).toHaveBeenCalledTimes(1);
    await h.advanceBy(1);
    expect(probeConnectivity).toHaveBeenCalledTimes(2);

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
      expect.any(Number),
    );

    await h.advanceBy(NETWORK_RECOVERY_STAGGER_STEP_MS);
    expect(h.deps.continueSession).toHaveBeenCalledTimes(2);
    expect(h.deps.continueSession).toHaveBeenNthCalledWith(
      2,
      'session-2',
      t2,
      expect.objectContaining({ reason: NETWORK_RECOVERY_AUTO_RESUME_REASON }),
      expect.any(Number),
    );
    expect(h.service.waitingCount).toBe(0);
    expect(h.activeTimers()).toHaveLength(0);
  });

  it('observes resume and online attempts without deferring network recovery in shadow', async () => {
    const observeSleepDecision = vi.fn();
    const h = createHarness({ observeSleepDecision, probeConnectivity: vi.fn(async () => true) });
    const token = h.nextToken();
    expect(await h.service.onRecoverableError('session', { message: 'ECONNREFUSED' }, token)).toBe(true);
    h.service.notifyNetworkChanged('system-resume');
    expect(observeSleepDecision).toHaveBeenCalledWith('would-defer', { source: 'system-resume', waitingCount: 1 });
    await h.advanceBy(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS);
    expect(observeSleepDecision).toHaveBeenCalledWith('would-defer', { sessionId: 'session', source: 'online-attempt', attempt: 1 });
    expect(h.deps.continueSession).toHaveBeenCalledOnce();
    expect(h.service.getRecoveryBudget('session')?.onlineAttempts).toBe(1);
  });

  it('requires both confirmed wake and original host reachability for an ended run', async () => {
    let held = true;
    let reachable = false;
    let deferAtClaim = true;
    const continueSession = vi.fn(async () => deferAtClaim ? 'capacity-wait' as const : 'resumed' as const);
    const h = createHarness({
      remoteWakeGate: { isHeld: () => held, subscribeAwake: () => () => {} },
      isEndedRemoteRun: () => true,
      getAgentDeviceId: async () => 'original-host',
      isRemoteDeviceReachable: peer => reachable && peer === 'original-host',
      continueSession,
    });
    const token = h.nextToken();
    expect(await h.service.onRecoverableError('session', { reason: REMOTE_RUN_ENDED_REASON }, token)).toBe(true);
    reachable = true;
    h.service.notifyNetworkChanged('system-resume');
    h.service.notifyRemoteDeviceOnline('original-host');
    await h.advanceBy(5_400);
    expect(continueSession).not.toHaveBeenCalled();
    reachable = false;
    held = false;
    h.service.notifyRemoteWake();
    await h.advanceBy(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS);
    expect(h.service.canContinueEndedRun('session', token)).toBe(false);
    expect(continueSession).not.toHaveBeenCalled();
    reachable = true;
    h.service.notifyRemoteDeviceOnline('original-host');
    await h.advanceBy(500);
    expect(continueSession).toHaveBeenCalledOnce();
    expect(h.service.getRecoveryBudget('session')?.onlineAttempts).toBe(0);
    deferAtClaim = false;
    h.service.notifyRemoteDeviceOnline('original-host');
    await h.advanceBy(500);
    expect(continueSession).toHaveBeenCalledTimes(2);
    expect(h.service.getRecoveryBudget('session')?.onlineAttempts).toBe(1);
    expect(h.service.waitingCount).toBe(0);
  });

  it('does not trust pre-suspend presence for an ended run waiting across a wake', async () => {
    let held = true;
    const peerProbe = vi.fn(async () => false);
    const h = createHarness({
      remoteWakeGate: { isHeld: () => held, subscribeAwake: () => () => {} },
      isEndedRemoteRun: () => true,
      getAgentDeviceId: async () => 'original-host',
      isRemoteDeviceReachable: () => true,
      remoteDeviceProbe: { authorizationEpoch: () => 1, probe: peerProbe },
    });
    const token = h.nextToken();
    expect(await h.service.onRecoverableError('session', { reason: REMOTE_RUN_ENDED_REASON }, token)).toBe(true);
    held = false;
    h.service.notifyRemoteWake();
    await h.advanceBy(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS);
    expect(peerProbe).toHaveBeenCalledExactlyOnceWith('original-host');
    expect(h.deps.continueSession).not.toHaveBeenCalled();
    peerProbe.mockResolvedValue(true);
    h.service.notifyRemoteDeviceOnline('original-host');
    await h.advanceBy(500);
    expect(h.deps.continueSession).toHaveBeenCalledOnce();
  });

  it('defers pending network attempts throughout sleep and resumes staggered without counting held interruptions', async () => {
    let held = true;
    const saveWait = vi.fn(async () => true);
    const h = createHarness({
      sleepGate: { isHeld: () => held, subscribeAwake: () => () => {} },
      saveWait, probeConnectivity: vi.fn(async () => true),
    });
    const one = h.nextToken();
    const two = h.nextToken();
    expect(await h.service.onRecoverableError('worker-one', { message: 'interrupted' }, one, true)).toBe(true);
    expect(await h.service.onRecoverableError('worker-two', { message: 'interrupted' }, two, true)).toBe(true);
    expect(saveWait).toHaveBeenCalledWith('worker-one', one, expect.objectContaining({ sleepHeld: true, onlineAttempts: 0 }));
    h.service.notifyNetworkChanged('system-resume');
    await h.advanceBy(120_000);
    expect(h.deps.continueSession).not.toHaveBeenCalled();
    expect(h.deps.probeConnectivity).not.toHaveBeenCalled();
    expect(h.service.getRecoveryBudget('worker-one')?.onlineAttempts).toBe(0);
    held = false;
    h.service.notifyNetworkChanged('system-resume');
    await h.advanceBy(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS);
    expect(h.deps.continueSession).toHaveBeenCalledTimes(1);
    expect(h.deps.continueSession).toHaveBeenCalledWith('worker-one', one, expect.objectContaining({ sessionTotal: 0 }), expect.any(Number));
    await h.advanceBy(NETWORK_RECOVERY_STAGGER_STEP_MS);
    expect(h.deps.continueSession).toHaveBeenCalledTimes(2);
    expect(h.service.getRecoveryBudget('worker-two')?.onlineAttempts).toBe(0);
  });

  it.each(['expired', 'exhausted'] as const)('allows a sleep-held wait to wake once but rejects the next ordinary failure if its prior budget is %s', async limit => {
    let held = true;
    const h = createHarness({
      sleepGate: { isHeld: () => held, subscribeAwake: () => () => {} },
      probeConnectivity: vi.fn(async () => true),
    });
    const token = h.nextToken();
    const expiresAt = limit === 'expired' ? h.getNow() - 1 : h.getNow() + NETWORK_RECOVERY_MAX_WAIT_MS;
    const onlineAttempts = limit === 'exhausted' ? NETWORK_RECOVERY_MAX_ONLINE_ATTEMPTS : 0;
    expect(h.service.restore('sleep-session', token, {
      reason: 'network', sleepHeld: true, firstFailedAt: expiresAt - NETWORK_RECOVERY_MAX_WAIT_MS,
      expiresAt, onlineAttempts,
    })).toBe(true);
    await h.advanceBy(60_000);
    expect(h.deps.continueSession).not.toHaveBeenCalled();
    held = false;
    h.service.notifyNetworkChanged('system-resume');
    await h.advanceBy(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS);
    expect(h.deps.continueSession).toHaveBeenCalledOnce();
    expect(h.service.getRecoveryBudget('sleep-session')).toMatchObject({ expiresAt, onlineAttempts });
    const next = h.nextToken();
    expect(await h.service.onRecoverableError('sleep-session', { message: 'ECONNREFUSED' }, next)).toBe(false);
    expect(h.deps.cancel).toHaveBeenCalledWith('sleep-session', next);
    await h.advanceBy(NETWORK_RECOVERY_MAX_WAIT_MS);
    expect(h.deps.continueSession).toHaveBeenCalledOnce();
  });

  it('returns to the three-attempt ordinary budget when a fresh sleep-held continuation fails awake without progress', async () => {
    let held = true;
    const h = createHarness({
      sleepGate: { isHeld: () => held, subscribeAwake: () => () => {} },
      probeConnectivity: vi.fn(async () => true),
    });
    expect(await h.service.onRecoverableError('sleep-session', { message: 'ECONNREFUSED' }, h.nextToken(), true)).toBe(true);
    held = false;
    h.service.notifyNetworkChanged('system-resume');
    await h.advanceBy(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS);
    expect(h.service.getRecoveryBudget('sleep-session')?.onlineAttempts).toBe(0);
    for (let attempt = 1; attempt <= NETWORK_RECOVERY_MAX_ONLINE_ATTEMPTS; attempt++) {
      expect(await h.service.onRecoverableError('sleep-session', { message: 'ECONNREFUSED' }, h.nextToken())).toBe(true);
      await h.advanceBy(NETWORK_RECOVERY_PROBE_BACKOFF_MS[0]);
      expect(h.service.getRecoveryBudget('sleep-session')?.onlineAttempts).toBe(attempt);
    }
    expect(await h.service.onRecoverableError('sleep-session', { message: 'ECONNREFUSED' }, h.nextToken())).toBe(false);
    expect(h.deps.continueSession).toHaveBeenCalledTimes(1 + NETWORK_RECOVERY_MAX_ONLINE_ATTEMPTS);
  });

  it('does not consume an ordinary waiting attempt when a scheduled wake fires during a new sleep', async () => {
    let held = false;
    const h = createHarness({
      sleepGate: { isHeld: () => held, subscribeAwake: () => () => {} },
      probeConnectivity: vi.fn(async () => true),
    });
    const token = h.nextToken();
    expect(await h.service.onRecoverableError('ordinary', { message: 'ECONNREFUSED' }, token)).toBe(true);
    h.service.notifyNetworkChanged('system-resume');
    held = true;
    await h.advanceBy(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS);
    expect(h.service.getRecoveryBudget('ordinary')?.onlineAttempts).toBe(0);
    expect(h.deps.continueSession).not.toHaveBeenCalled();
    held = false;
    h.service.notifyNetworkChanged('system-resume');
    await h.advanceBy(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS);
    expect(h.service.getRecoveryBudget('ordinary')?.onlineAttempts).toBe(1);
    expect(h.deps.continueSession).toHaveBeenCalledTimes(1);
  });

  it('keeps remote-device recovery armed during local sleep and wakes it on the peer signal', async () => {
    let asleep = false;
    let remoteOnline = false;
    const h = createHarness({
      sleepGate: { isHeld: () => asleep, subscribeAwake: () => () => {} },
      getAgentDeviceId: async () => 'peer',
      isRemoteDeviceReachable: device => device === 'peer' && remoteOnline,
      probeConnectivity: vi.fn(async () => true),
    });
    const local = h.nextToken();
    const remote = h.nextToken();
    await h.service.onRecoverableError('local', { message: 'ECONNREFUSED' }, local);
    await h.service.onRecoverableError('remote', { code: 'REMOTE_AGENT_DEVICE_UNREACHABLE' }, remote);
    const [existingProbe] = h.activeTimers();
    asleep = true;
    h.service.notifySleepHeld();
    expect(h.activeTimers()).toEqual([existingProbe]);
    remoteOnline = true;
    h.service.notifyRemoteDeviceOnline('peer');
    await h.advanceBy(500);
    expect(h.deps.continueSession).toHaveBeenCalledExactlyOnceWith('remote', remote, expect.anything(), expect.any(Number));
    expect(h.deps.probeConnectivity).not.toHaveBeenCalled();
    expect(h.service.getRecoveryBudget('local')?.onlineAttempts).toBe(0);

    asleep = false;
    h.service.notifyNetworkChanged('system-resume');
    await h.advanceBy(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS);
    expect(h.deps.continueSession).toHaveBeenLastCalledWith('local', local, expect.anything(), expect.any(Number));
  });

  it('uses the execution route to exempt restored remote waits classified as a network error', async () => {
    const route = { createOpts: { remoteHostId: 'remote-host' } };
    const h = createHarness({
      sleepGate: { isHeld: () => true, subscribeAwake: () => () => {} },
      isLocalSleepExecution: sessionId => isLocalSleepExecution(sessionId === 'remote' ? route : { createOpts: {} }, 'self'),
      probeConnectivity: vi.fn(async () => true),
    });
    const local = h.nextToken();
    const remote = h.nextToken();
    const budget = { reason: 'network' as const, firstFailedAt: h.getNow(), expiresAt: h.getNow() + NETWORK_RECOVERY_MAX_WAIT_MS, onlineAttempts: 0 };
    expect(h.service.restore('local', local, budget)).toBe(true);
    expect(h.service.restore('remote', remote, budget)).toBe(true);
    await h.advanceBy(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS);
    expect(h.deps.continueSession).toHaveBeenCalledExactlyOnceWith('remote', remote, expect.anything(), expect.any(Number));
    expect(h.service.getRecoveryBudget('local')?.onlineAttempts).toBe(0);
  });

  it('wakes immediately on network change or remote device online signal', async () => {
    let remoteOnline = false;
    const h = createHarness({
      probeConnectivity: vi.fn(async () => true),
      isLocallyOffline: () => true,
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

    remoteOnline = true;
    h.service.notifyRemoteDeviceOnline('device-b');
    await h.advanceBy(500);
    expect(h.deps.continueSession).toHaveBeenCalledTimes(1);
    expect(h.deps.probeConnectivity).not.toHaveBeenCalled();

    const t2 = h.nextToken();
    await h.service.onRecoverableError('net-session', { message: 'ECONNREFUSED' }, t2);
    h.service.notifyNetworkChanged('system-resume');
    await h.advanceBy(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS);
    expect(h.deps.probeConnectivity).toHaveBeenCalledOnce();
    expect(h.deps.continueSession).toHaveBeenCalledTimes(2);
  });

  it('discards staggered online resumes when the network changes again before dispatch', async () => {
    let online = true;
    const h = createHarness({ probeConnectivity: vi.fn(async () => online) });
    for (const id of ['first', 'delayed']) {
      expect(await h.service.onRecoverableError(id, { message: 'ECONNREFUSED' }, h.nextToken())).toBe(true);
    }
    h.service.notifyNetworkChanged();
    await h.advanceBy(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS);
    expect(vi.mocked(h.deps.continueSession).mock.calls.map(([id]) => id)).toEqual(['first']);

    await h.advanceBy(NETWORK_RECOVERY_STAGGER_STEP_MS / 2);
    online = false;
    h.service.notifyNetworkChanged();
    await h.advanceBy(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS);
    expect(vi.mocked(h.deps.continueSession).mock.calls.map(([id]) => id)).toEqual(['first']);
    expect(h.service.hasWaitingSession('delayed')).toBe(true);
    expect(h.service.getRecoveryBudget('delayed')?.onlineAttempts).toBe(0);
    expect(h.deps.probeConnectivity).toHaveBeenCalledTimes(2);

    online = true;
    h.service.notifyNetworkChanged();
    await h.advanceBy(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS);
    expect(h.deps.continueSession).toHaveBeenNthCalledWith(2, 'delayed', 2, expect.objectContaining({ attempt: 1 }), expect.any(Number));
    expect(h.service.waitingCount).toBe(0);
  });

  it('rechecks connectivity before spending an attempt if the network changed during eligibility', async () => {
    let online = true;
    const eligible = Promise.withResolvers<boolean>();
    const isEligible = vi.fn(async () => true).mockReturnValueOnce(Promise.resolve(true)).mockReturnValueOnce(eligible.promise);
    const h = createHarness({ probeConnectivity: vi.fn(async () => online), isEligible });
    const token = h.nextToken();
    expect(await h.service.onRecoverableError('session', { message: 'ECONNREFUSED' }, token)).toBe(true);
    h.service.notifyNetworkChanged();
    await h.advanceBy(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS);
    expect(isEligible).toHaveBeenCalledTimes(2);
    expect(h.deps.continueSession).not.toHaveBeenCalled();

    online = false;
    h.service.notifyNetworkChanged();
    eligible.resolve(true);
    await h.advanceBy(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS);
    expect(h.deps.continueSession).not.toHaveBeenCalled();
    expect(h.service.getRecoveryBudget('session')?.onlineAttempts).toBe(0);

    online = true;
    h.service.notifyNetworkChanged();
    await h.advanceBy(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS);
    expect(h.deps.continueSession).toHaveBeenCalledExactlyOnceWith('session', token, expect.objectContaining({ attempt: 1 }), expect.any(Number));
  });

  it('keeps staggered remote-device resumes when the peer is still reachable after a network change', async () => {
    const peer = 'device-b';
    const h = createHarness({
      getAgentDeviceId: vi.fn(async () => peer),
      isRemoteDeviceReachable: (deviceId) => deviceId === peer,
    });
    for (const id of ['first', 'delayed']) {
      expect(await h.service.onRecoverableError(id, { code: 'REMOTE_AGENT_DEVICE_UNREACHABLE' }, h.nextToken())).toBe(true);
    }
    h.service.notifyRemoteDeviceOnline(peer);
    await h.advanceBy(500);
    expect(vi.mocked(h.deps.continueSession).mock.calls.map(([id]) => id)).toEqual(['first']);

    await h.advanceBy(NETWORK_RECOVERY_STAGGER_STEP_MS - 1);
    h.service.notifyNetworkChanged();
    await h.advanceBy(1);
    expect(vi.mocked(h.deps.continueSession).mock.calls.map(([id]) => id)).toEqual(['first', 'delayed']);
    expect(h.deps.probeConnectivity).not.toHaveBeenCalled();
    expect(h.service.waitingCount).toBe(0);
  });

  it('does not let repeated connectivity confirmations postpone an earlier probe', async () => {
    const h = createHarness({ probeConnectivity: vi.fn(async () => true) });
    const token = h.nextToken();
    expect(
      await h.service.onRecoverableError('session-1', { message: 'connect ECONNREFUSED' }, token),
    ).toBe(true);

    h.service.notifyConnectivityConfirmed();
    await h.advanceBy(300);
    h.service.notifyConnectivityConfirmed();
    await h.advanceBy(201);
    expect(h.deps.continueSession).toHaveBeenCalledOnce();
  });

  it('keeps the outage budget of a resumed wait for the quit snapshot', async () => {
    const h = createHarness({ probeConnectivity: vi.fn(async () => true) });
    const armedAt = h.getNow();
    const token = h.nextToken();
    expect(
      await h.service.onRecoverableError('session-1', { message: 'connect ECONNREFUSED' }, token),
    ).toBe(true);

    h.service.notifyConnectivityConfirmed();
    await h.advanceBy(500);
    expect(h.deps.continueSession).toHaveBeenCalledOnce();

    const budget = h.service.getRecoveryBudget('session-1');
    expect(budget).toEqual({
      firstFailedAt: armedAt,
      expiresAt: armedAt + NETWORK_RECOVERY_MAX_WAIT_MS,
      onlineAttempts: 1,
    });
    expect(resolveQuitSnapshotBudget(budget, h.getNow())).toEqual(budget);
  });

  it.each(['live', 'restored'])('wakes a %s shared-provider wait only for its current authorized peer', async (mode) => {
    let peer: string | null = null;
    const deviceId = 'share:provider-a';
    const h = createHarness({
      getAgentDeviceId: async () => deviceId,
      resolveRemoteDevicePeer: () => peer,
      isRemoteDeviceReachable: (target: string) => target === 'current-peer',
    });
    const token = h.nextToken();
    if (mode === 'restored') {
      h.current.add(token);
      expect(h.service.restore('shared', token, {
        reason: 'remote-device', agentDeviceId: deviceId, firstFailedAt: h.getNow(),
        expiresAt: h.getNow() + NETWORK_RECOVERY_MAX_WAIT_MS, onlineAttempts: 0,
      })).toBe(true);
    } else {
      expect(await h.service.onRecoverableError('shared', { code: 'REMOTE_AGENT_DEVICE_UNREACHABLE' }, token)).toBe(true);
      expect(h.deps.isEligible).toHaveBeenNthCalledWith(1, 'shared');
    }
    h.service.notifyRemoteDeviceOnline('previous-peer');
    await h.advanceBy(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS);
    expect(h.deps.continueSession).not.toHaveBeenCalled();
    peer = 'current-peer';
    h.service.notifyRemoteDeviceOnline('current-peer');
    await h.advanceBy(500);
    expect(h.deps.isEligible).toHaveBeenLastCalledWith('shared', token);
    expect(h.deps.continueSession).toHaveBeenCalledOnce();
    expect(h.deps.probeConnectivity).not.toHaveBeenCalled();
  });

  it.each([false, true])('observes the recovery checks without changing attempts when diagnostics fail=%s', async fail => {
    let peer: string | null = null;
    const resolveRemoteDevicePeer = vi.fn(() => peer);
    const isRemoteDeviceReachable = vi.fn((target: string) => target === 'current-peer');
    const recorded = sendDiagnostics.recordSendDiagnostic;
    const failedEvents = new Set<string>();
    const observed = vi.spyOn(sendDiagnostics, 'recordSendDiagnostic').mockImplementation((event, category, fields) => {
      recorded(event, `recovery-test:${fail}:${category}`, () => {
        if (!fail) return fields();
        failedEvents.add(event);
        throw new Error('diagnostic fields unavailable');
      });
    });
    try {
      const h = createHarness({
        getAgentDeviceId: async () => 'share:provider-a',
        resolveRemoteDevicePeer, isRemoteDeviceReachable,
      });
      expect(await h.service.onRecoverableError('shared', { code: 'REMOTE_AGENT_DEVICE_UNREACHABLE' }, h.nextToken())).toBe(true);
      const delay = NETWORK_RECOVERY_PROBE_BACKOFF_MS[0];
      await h.advanceBy(delay);
      expect(isRemoteDeviceReachable).not.toHaveBeenCalled();
      peer = 'offline-peer';
      await h.advanceBy(delay);
      expect(isRemoteDeviceReachable).toHaveBeenCalledExactlyOnceWith('offline-peer');
      peer = 'current-peer';
      await h.advanceBy(delay);
      expect(resolveRemoteDevicePeer).toHaveBeenCalledTimes(4);
      expect(isRemoteDeviceReachable.mock.calls).toEqual([['offline-peer'], ['current-peer'], ['current-peer']]);
      expect(h.deps.continueSession).toHaveBeenCalledOnce();
      expect(h.deps.probeConnectivity).not.toHaveBeenCalled();
      expect(observed.mock.calls.filter(([event]) => event === 'network recovery check').map(([, , fields]) => fields().outcome))
        .toEqual(['directory-unavailable', 'target-unreachable', 'ready', 'ready']);
      expect([...failedEvents]).toEqual(fail ? ['network recovery armed', 'network recovery check'] : []);
    } finally {
      observed.mockRestore();
    }
  });

  it('rechecks the share route before dispatching a wait detected by the periodic check', async () => {
    let peer: string | null = 'old-peer';
    const eligibility = Promise.withResolvers<boolean>();
    const h = createHarness({
      resolveRemoteDevicePeer: () => peer,
      isRemoteDeviceReachable: (target) => target === 'old-peer' || target === 'new-peer',
      isEligible: vi.fn().mockReturnValueOnce(eligibility.promise).mockResolvedValue(true),
    });
    const token = h.nextToken();
    h.current.add(token);
    h.service.restore('shared', token, {
      reason: 'remote-device', agentDeviceId: 'share:provider-a', firstFailedAt: h.getNow(),
      expiresAt: h.getNow() + NETWORK_RECOVERY_MAX_WAIT_MS, onlineAttempts: 0,
    });
    await h.advanceBy(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS);
    expect(h.deps.isEligible).toHaveBeenCalledOnce();
    peer = null;
    eligibility.resolve(true);
    await h.flushMicrotasks();
    expect(h.deps.continueSession).not.toHaveBeenCalled();
    peer = 'new-peer';
    h.service.notifyRemoteDeviceOnline('new-peer');
    await h.advanceBy(500);
    expect(h.deps.continueSession).toHaveBeenCalledWith('shared', token, expect.objectContaining({ attempt: 1 }), expect.any(Number));
    expect(h.deps.probeConnectivity).not.toHaveBeenCalled();
  });

  it('authorizes a read-only probe only for the current undelivered queue head on its active share host', () => {
    const shareId = 'provider-a';
    const peer = providerShareHostPeer(shareId, 'host-a');
    const record = { kind: 'queue-head', reason: 'remote-device', agentDeviceId: `share:${shareId}`, undispatchedQueueHead: true };
    const saved = new Map<string, { token: number; record: Record<string, unknown> }>([['shared', { token: 1, record }]]);
    const share: Pick<ProviderShareReceived, 'shareId' | 'hostDeviceId' | 'status'> = { shareId, hostDeviceId: 'host-a', status: 'active' };
    const findShare = vi.fn().mockReturnValue(share);
    const read = { deviceId: record.agentDeviceId, target: peer, shareIdentity: 'original' };
    const readIdentity = vi.fn(() => 'original');
    const epoch = loadRemoteProbeAuthorization({
      savedNetworkRecoveryWaits: saved, findReceivedShareForExecution: findShare, remoteReadShareIdentity: readIdentity,
      providerShareAccessEpoch: (id: string) => id === shareId ? 7 : null,
    });

    expect(epoch('shared', 1, peer)).toBe(7);
    expect(epoch('shared', 2, peer)).toBeNull();
    expect(epoch('missing', 1, peer)).toBeNull();
    for (const other of [
      'ordinary', providerShareHostPeer(shareId, 'old-host'), providerShareHostPeer('provider-b', 'host-a'),
      providerShareGuestPeer(shareId, 'member-a', 'host-a'),
    ]) expect(epoch('shared', 1, other)).toBeNull();
    for (const unavailable of [null, { ...share, status: 'paused' }]) {
      findShare.mockReturnValue(unavailable);
      expect(epoch('shared', 1, peer)).toBeNull();
    }
    findShare.mockReturnValue(share);
    for (const changes of [
      { kind: 'active-turn' }, { reason: 'network' }, { agentDeviceId: 'ordinary' },
      { errorReason: REMOTE_RUN_ENDED_REASON }, { undispatchedQueueHead: undefined }, { startupInterruptedAt: 50 },
    ]) {
      saved.set('shared', { token: 1, record: { ...record, ...changes } });
      expect(epoch('shared', 1, peer)).toBeNull();
    }
    for (const field of ['remoteRead', 'endedRemoteRun']) {
      saved.set('shared', { token: 1, record: { ...record, [field]: read } });
      expect(epoch('shared', 1, peer)).toBe(7);
      readIdentity.mockReturnValueOnce('changed');
      expect(epoch('shared', 1, peer)).toBeNull();
      saved.set('shared', { token: 1, record: { ...record, [field]: { ...read, shareIdentity: undefined } } });
      expect(epoch('shared', 1, peer)).toBeNull();
    }
  });

  it.each([
    ['startup interruption', { startupInterruptedAt: 900_000 }],
    ['unmarked queue head', {}],
  ] as const)('does not probe or dispatch a continuation for a %s', async (_source, fields) => {
    const sessionId = 'shared';
    const agentDeviceId = 'share:provider-a';
    const peer = providerShareHostPeer('provider-a', 'host-a');
    const probe = vi.fn(async () => true);
    const readShare = vi.fn(() => ({ status: 'active', hostDeviceId: 'host-a' }));
    const h = createHarness({
      resolveRemoteDevicePeer: () => peer,
      isRemoteDeviceReachable: () => false,
      remoteDeviceProbe: { authorizationEpoch: loadRemoteProbeAuthorization({
        savedNetworkRecoveryWaits: new Map([[sessionId, { token: 1, record: {
          kind: 'queue-head', reason: 'remote-device', agentDeviceId, ...fields,
        } }]]),
        findReceivedShareForExecution: readShare,
        providerShareAccessEpoch: () => 7,
      }), probe },
    });
    h.service.restore(sessionId, h.nextToken(), {
      reason: 'remote-device', agentDeviceId, firstFailedAt: h.getNow(),
      expiresAt: h.getNow() + NETWORK_RECOVERY_MAX_WAIT_MS, onlineAttempts: 0,
    });
    await h.advanceBy(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS + NETWORK_RECOVERY_PROBE_BACKOFF_MS[0]);
    expect(readShare).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
    expect(h.deps.continueSession).not.toHaveBeenCalled();
    expect(h.service.hasWaitingSession(sessionId)).toBe(true);
  });

  it('shares one live probe across waits on the same fixed share host and resumes each once', async () => {
    const peer = providerShareHostPeer('provider-a', 'host-a');
    const pending = Promise.withResolvers<boolean>();
    const probe = vi.fn(() => pending.promise);
    const record = { kind: 'queue-head', reason: 'remote-device', agentDeviceId: 'share:provider-a', undispatchedQueueHead: true };
    const h = createHarness({
      isRemoteDeviceReachable: () => false,
      remoteDeviceProbe: { authorizationEpoch: loadRemoteProbeAuthorization({
        savedNetworkRecoveryWaits: new Map([['first', { token: 1, record }], ['second', { token: 2, record }]]),
        findReceivedShareForExecution: () => ({ status: 'active', hostDeviceId: 'host-a' }),
        providerShareAccessEpoch: () => 0,
      }), probe },
    });
    for (const sessionId of ['first', 'second']) {
      expect(h.service.restore(sessionId, h.nextToken(), {
        reason: 'remote-device', agentDeviceId: peer, firstFailedAt: h.getNow(),
        expiresAt: h.getNow() + NETWORK_RECOVERY_MAX_WAIT_MS, onlineAttempts: 0,
      })).toBe(true);
    }
    await h.advanceBy(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS);
    h.service.notifyNetworkChanged('device-link-connected');
    await h.advanceBy(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS);
    expect(probe).toHaveBeenCalledExactlyOnceWith(peer);
    expect(h.deps.continueSession).not.toHaveBeenCalled();
    pending.resolve(true);
    await h.flushMicrotasks();
    await h.advanceBy(NETWORK_RECOVERY_PROBE_BACKOFF_MS[0]);
    expect(h.service.waitingCount).toBe(0);
    expect(h.deps.continueSession).toHaveBeenCalledTimes(2);
    expect(h.deps.continueSession).toHaveBeenNthCalledWith(1, 'first', 1, expect.objectContaining({ attempt: 1 }), expect.any(Number));
    expect(h.deps.continueSession).toHaveBeenNthCalledWith(2, 'second', 2, expect.objectContaining({ attempt: 1 }), expect.any(Number));
    expect(probe).toHaveBeenCalledOnce();
  });

  it('rate limits failed share probes without spending an online attempt or probing ordinary devices', async () => {
    const peer = providerShareHostPeer('provider-a', 'host-a');
    let ordinaryOnline = false;
    const probe = vi.fn().mockRejectedValueOnce(new Error('relay unavailable')).mockResolvedValue(true);
    const h = createHarness({
      isRemoteDeviceReachable: (target) => target === 'ordinary-device' && ordinaryOnline,
      remoteDeviceProbe: { authorizationEpoch: (id) => id === 'shared' ? 0 : null, probe },
    });
    for (const [sessionId, target] of [['shared', peer], ['ordinary', 'ordinary-device']]) {
      h.service.restore(sessionId, h.nextToken(), {
        reason: 'remote-device', agentDeviceId: target, firstFailedAt: h.getNow(),
        expiresAt: h.getNow() + NETWORK_RECOVERY_MAX_WAIT_MS, onlineAttempts: 0,
      });
    }
    await h.advanceBy(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS);
    ordinaryOnline = true;
    h.service.notifyRemoteDeviceOnline('ordinary-device');
    await h.advanceBy(500);
    expect(probe).toHaveBeenCalledExactlyOnceWith(peer);
    expect(h.service.hasWaitingSession('shared')).toBe(true);
    expect(h.service.getRecoveryBudget('shared')?.onlineAttempts).toBe(0);
    expect(h.deps.continueSession).toHaveBeenCalledExactlyOnceWith('ordinary', 2, expect.objectContaining({ attempt: 1 }), expect.any(Number));
    await h.advanceBy(NETWORK_RECOVERY_PROBE_BACKOFF_MS[0]);
    expect(probe.mock.calls).toEqual([[peer], [peer]]);
    expect(h.deps.continueSession).toHaveBeenLastCalledWith('shared', 1, expect.objectContaining({ attempt: 1 }), expect.any(Number));
  });

  it('does not reuse a successful probe after the share authorization changes before dispatch', async () => {
    const peer = providerShareHostPeer('provider-a', 'host-a');
    let authorized = true;
    const eligibility = Promise.withResolvers<boolean>();
    const probe = vi.fn(async () => true);
    const h = createHarness({
      isRemoteDeviceReachable: () => false,
      isEligible: () => eligibility.promise,
      remoteDeviceProbe: { authorizationEpoch: () => authorized ? 0 : null, probe },
    });
    h.service.restore('shared', h.nextToken(), {
      reason: 'remote-device', agentDeviceId: peer, firstFailedAt: h.getNow(),
      expiresAt: h.getNow() + NETWORK_RECOVERY_MAX_WAIT_MS, onlineAttempts: 0,
    });
    await h.advanceBy(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS);
    authorized = false;
    eligibility.resolve(true);
    await h.flushMicrotasks();
    expect(probe).toHaveBeenCalledExactlyOnceWith(peer);
    expect(h.deps.continueSession).not.toHaveBeenCalled();
    expect(h.service.getRecoveryBudget('shared')?.onlineAttempts).toBe(0);
  });

  it('backs off consecutive failures per share peer and caps the interval without spending attempts', async () => {
    const peer = providerShareHostPeer('provider-a', 'host-a');
    const probe = vi.fn(async () => false);
    const h = createHarness({
      isRemoteDeviceReachable: () => false,
      remoteDeviceProbe: { authorizationEpoch: () => 0, probe },
    });
    h.service.restore('shared', h.nextToken(), {
      reason: 'remote-device', agentDeviceId: peer, firstFailedAt: h.getNow(),
      expiresAt: h.getNow() + NETWORK_RECOVERY_MAX_WAIT_MS, onlineAttempts: 0,
    });
    await h.advanceBy(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS);
    expect(probe).toHaveBeenCalledOnce();
    for (const [index, delay] of [15_000, 30_000, 60_000, 120_000, 300_000, 300_000].entries()) {
      await h.advanceBy(delay - 1);
      expect(probe).toHaveBeenCalledTimes(index + 1);
      await h.advanceBy(1);
      expect(probe).toHaveBeenCalledTimes(index + 2);
    }
    expect(h.deps.continueSession).not.toHaveBeenCalled();
    expect(h.service.getRecoveryBudget('shared')?.onlineAttempts).toBe(0);
  });

  it.each(['network', 'device', 'authorization', 'success'] as const)(
    'starts backoff from 15 seconds after a share probe reset by %s', async reset => {
      const peer = providerShareHostPeer('provider-a', 'host-a');
      let epoch = 0;
      const probe = vi.fn(async () => false).mockResolvedValueOnce(false).mockResolvedValueOnce(false);
      if (reset === 'success') probe.mockResolvedValueOnce(true);
      const h = createHarness({
        isRemoteDeviceReachable: () => false,
        remoteDeviceProbe: { authorizationEpoch: () => epoch, probe },
        continueSession: async () => 'capacity-wait',
      });
      h.service.restore('shared', h.nextToken(), {
        reason: 'remote-device', agentDeviceId: peer, firstFailedAt: h.getNow(),
        expiresAt: h.getNow() + NETWORK_RECOVERY_MAX_WAIT_MS, onlineAttempts: 0,
      });
      await h.advanceBy(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS + 15_000);
      expect(probe).toHaveBeenCalledTimes(2);
      if (reset === 'network') {
        h.service.notifyNetworkChanged('device-link-connected');
        await h.advanceBy(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS);
      } else if (reset === 'device') {
        h.service.notifyRemoteDeviceOnline(peer);
        await h.advanceBy(500);
      } else if (reset === 'authorization') {
        epoch++;
        await h.advanceBy(15_000);
      } else {
        await h.advanceBy(30_000);
        expect(probe).toHaveBeenCalledTimes(3);
        await h.advanceBy(45_000);
      }
      const callsAfterReset = reset === 'success' ? 4 : 3;
      expect(probe).toHaveBeenCalledTimes(callsAfterReset);
      await h.advanceBy(14_999);
      expect(probe).toHaveBeenCalledTimes(callsAfterReset);
      await h.advanceBy(1);
      expect(probe).toHaveBeenCalledTimes(callsAfterReset + 1);
      expect(h.service.getRecoveryBudget('shared')?.onlineAttempts).toBe(0);
    },
  );

  it('enforces the 24-hour cap across restarts and stops after 3 online failures without progress', async () => {
    const h = createHarness({
      probeConnectivity: vi.fn(async () => true),
    });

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
    h.setNow(expiredAt + 60_000);
    await h.advanceBy(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS);
    expect(h.deps.continueSession).not.toHaveBeenCalled();
    expect(h.deps.cancel).toHaveBeenCalledWith('restored-session', restoredToken);

    const upstreamRefused = { message: 'connect ECONNREFUSED' };
    for (let i = 0; i < NETWORK_RECOVERY_MAX_ONLINE_ATTEMPTS; i += 1) {
      const tok = h.nextToken();
      expect(
        await h.service.onRecoverableError('flaky-session', upstreamRefused, tok),
      ).toBe(true);
      await h.advanceBy(NETWORK_RECOVERY_PROBE_BACKOFF_MS[0]);
    }
    expect(h.deps.continueSession).toHaveBeenCalledTimes(NETWORK_RECOVERY_MAX_ONLINE_ATTEMPTS);

    const blockedTok = h.nextToken();
    expect(
      await h.service.onRecoverableError('flaky-session', upstreamRefused, blockedTok),
    ).toBe(false);
    expect(h.deps.cancel).toHaveBeenCalledWith('flaky-session', blockedTok);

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
      undispatchedQueueHead: true,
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
    const restarted = makeStore();
    expect(await store.save(record)).toBe(true);
    expect(restarted.readAll()).toEqual([record]);
    expect(restarted.blocksStartupQueueResume(record.sessionId)).toBe(true);
    expect(restarted.blocksStartupQueueResume('other-task')).toBe(false);

    owner = 'owner-b';
    expect(store.readAll()).toEqual([]);
    owner = 'owner-a';

    const claimed = await Promise.all([
      makeStore().take('session-1', 'nw-1'),
      makeStore().take('session-1', 'nw-1'),
    ]);
    expect(claimed.sort()).toEqual([false, true]);
    expect(restarted.blocksStartupQueueResume(record.sessionId)).toBe(false);

    writeFileSync(join(root, 'owner-a.json'), '{corrupt');
    expect(makeStore().readAll()).toEqual([]);
    expect(restarted.blocksStartupQueueResume(record.sessionId)).toBe(true);
    expect(readFileSync(join(root, 'owner-a.json'), 'utf8')).toBe('{corrupt');
  });

  it('preserves the original shared run and authorization across reopening the wait store', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cindy-remote-run-wait-'));
    dirs.push(root);
    const makeStore = () => createNetworkRecoveryStore({
      filePath: () => join(root, 'waits.json'), scopeKey: () => 'owner', log: { info() {}, warn() {} },
    });
    const remoteRead = {
      runId: '12345678-1234-4234-8234-123456789012', cursor: 327, nativeId: 'native-id',
      deviceId: 'share:example', target: 'shared-host', shareIdentity: 'b'.repeat(64),
    };
    const record: SavedNetworkRecoveryWait = {
      id: 'remote-outage', sessionId: 'task', item: makeQueuedItem('pending-continuation', 'continue'),
      kind: 'queue-head', error: 'waiting', errorReason: REMOTE_RUN_ENDED_REASON, reason: 'remote-device',
      agentDeviceId: remoteRead.target, firstFailedAt: 1_100, expiresAt: 2_000, savedAt: 1_100, onlineAttempts: 0,
      route: 'route', startupInterruptedAt: 1_000, remoteRead,
    };
    expect(await makeStore().save(record)).toBe(true);
    expect(makeStore().readAll()).toEqual([record]);
    expect(await Promise.all([makeStore().take('task', record.id), makeStore().take('task', record.id)]))
      .toEqual(expect.arrayContaining([true, false]));
    expect(makeStore().readAll()).toEqual([]);
  });

  it('does not reopen settled Worker report debt when a late read checkpoint updates the same wait', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cindy-remote-worker-report-'));
    dirs.push(root);
    const store = createNetworkRecoveryStore({
      filePath: () => join(root, 'waits.json'), scopeKey: () => 'owner', log: { info: vi.fn(), warn: vi.fn() },
    });
    const read = { runId: '12345678-1234-4234-8234-123456789012', cursor: 0, nativeId: 'native', deviceId: 'host', target: 'host' };
    const remoteWorker = { workerId: 'worker', teamId: 'team', leadSessionId: 'lead', clientId: 'original', turnStartedAt: 1_000, lastInputClientId: 'original', pendingReport: true };
    const wait: SavedNetworkRecoveryWait = {
      id: 'original-wait', sessionId: 'worker-task', kind: 'queue-head', item: makeQueuedItem('continuation'),
      reason: 'remote-device', error: 'Original run ended', errorReason: REMOTE_RUN_ENDED_REASON,
      startupInterruptedAt: 1_000, agentDeviceId: 'host', firstFailedAt: 2_000, savedAt: 2_000, expiresAt: 3_000,
      route: 'route', onlineAttempts: 0, remoteRead: read, remoteWorker,
    };
    await store.save(wait);
    await store.save({ ...wait, remoteRead: { ...read, cursor: 16, readOutcome: 'completed' } });
    await expect(store.settleRemoteWorkerReport(wait.sessionId, wait.id)).resolves.toBe(true);
    expect(store.readAll()[0]).toMatchObject({ remoteRead: { cursor: 16, readOutcome: 'completed' }, remoteWorker: { pendingReport: false } });
    await store.save({ ...wait, remoteRead: { ...read, cursor: 20 } });
    expect(store.readAll()[0]).toMatchObject({ remoteRead: { cursor: 20 }, remoteWorker: { pendingReport: false } });
    await store.save({ ...wait, id: 'another-wait', remoteWorker: { ...remoteWorker, clientId: 'new-assignment' } });
    expect(store.readAll()[0]?.remoteWorker).toMatchObject({ clientId: 'new-assignment', pendingReport: true });
  });

  it('persists startup-expiry tombstones and batch followers across reloads', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cindy-net-tombstone-'));
    dirs.push(root);
    const makeStore = () =>
      createNetworkRecoveryStore({
        filePath: () => join(root, 'waits.json'),
        scopeKey: () => 'owner',
        log: { info() {}, warn() {} },
      });
    const base: SavedNetworkRecoveryWait = {
      id: 'nw-expired',
      sessionId: 'expired-session',
      reason: 'network',
      firstFailedAt: 1_000,
      expiresAt: 2_000,
      onlineAttempts: 0,
      savedAt: 1_000,
      route: 'route',
      kind: 'queue-head',
      error: 'network unavailable',
      startupInterruptedAt: 500,
      autoResumeStoppedAt: 2_001,
      item: makeQueuedItem('expired-head', 'continue'),
    };
    expect(await makeStore().save(base)).toBe(true);
    expect(makeStore().readAll()).toEqual([base]);

    const batchRecord: SavedNetworkRecoveryWait = {
      ...base,
      id: 'nw-batch',
      sessionId: 'batch-session',
      kind: 'active-turn',
      startupInterruptedAt: undefined,
      autoResumeStoppedAt: undefined,
      batch: {
        source: 'orca-report-batch',
        followers: [makeQueuedItem('follower-b', 'report two')],
      },
    };
    expect(await makeStore().save(batchRecord)).toBe(true);
    const restored = makeStore().readAll().find((record) => record.sessionId === 'batch-session');
    expect(restored?.batch?.followers.map((item) => item.clientId)).toEqual(['follower-b']);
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
    closeSessionForRebuild: async () => {},
    ...overrides,
  } satisfies ConstructorParameters<typeof AgentInputCoordinator>[0];
}

function loadRemoteProbeAuthorization(bindings: Record<string, unknown>):
  NonNullable<NetworkRecoveryAutoResumeDeps['remoteDeviceProbe']>['authorizationEpoch'] {
  const source = readFileSync(new URL('../register.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const start = source.indexOf('    authorizationEpoch: (sessionId, token, peer) => {');
  const end = source.indexOf('    probe: async (peer)', start);
  if (start < 0 || end < 0) throw new Error('Remote recovery probe wiring not found');
  const body = 'return ({' + source.slice(start, end) + '}).authorizationEpoch;';
  const ports = { parseProviderShareAgentDeviceId, parseProviderSharePeer, REMOTE_RUN_ENDED_REASON, ...bindings };
  return new Function(...Object.keys(ports), body)(...Object.values(ports));
}

function createStartupNetworkWake(bindings: Record<string, unknown>): NetworkRecoveryAutoResumeDeps['continueSession'] {
  bindings = {
    isSleepWorkHeld: () => false,
    REMOTE_AGENT_WAKE_GATE: { isHeld: () => false },
    interruptedRemoteReadProjection: () => undefined,
    releaseInterruptedRemoteRead: () => {},
    deferredRemoteWorkerTerminals: new Map(),
    REMOTE_RUN_ENDED_REASON,
    ...bindings,
  };
  const source = readFileSync(new URL('../register.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const helperStart = source.indexOf('async function resumeStartupScheduledContinuation(');
  const helperEnd = source.indexOf('async function resumeStartupInterruptedSessionNow(', helperStart);
  const wakeStart = source.indexOf('  continueSession: async (sessionId, token, info, connectivityCheckedAt)', source.indexOf('const networkRecoveryAutoResume ='));
  const wakeEnd = source.indexOf('  log: (message, fields)', wakeStart);
  if (helperStart < 0 || helperEnd < 0 || wakeStart < 0 || wakeEnd < 0) throw new Error('Startup network wake wiring not found');
  const routeStart = source.indexOf('function remoteRunRecoveryRoute(');
  const routeEnd = source.indexOf('export function recordRemoteRunEnded(', routeStart);
  const reportStart = source.indexOf('async function persistRemoteWorkerReportSettlement(');
  const reportEnd = source.indexOf('const remoteRunReaders', reportStart);
  const wakeBody = transpileModule(
    source.slice(reportStart, reportEnd) + source.slice(routeStart, routeEnd) + source.slice(helperStart, helperEnd)
      + 'return ({' + source.slice(wakeStart, wakeEnd) + '}).continueSession;',
    { compilerOptions: { target: ScriptTarget.ES2022 } },
  ).outputText;
  return new Function(...Object.keys(bindings), wakeBody)(...Object.values(bindings)) as NetworkRecoveryAutoResumeDeps['continueSession'];
}

function loadNetworkRecoverySettingsWiring(bindings: Record<string, unknown>): {
  isEligible: NetworkRecoveryAutoResumeDeps['isEligible'];
  cancel: NetworkRecoveryAutoResumeDeps['cancel'];
  restoreSavedNetworkRecoveryWait(sessionId: string): Promise<void>;
  finishRemoteWorkerTerminal(sessionId: string, options?: { token?: number; retryClientId?: string; completedText?: string }): Promise<boolean> | undefined;
  reconcileDeferredRemoteWorkerTerminal(sessionId: string): void;
  onInputReplacingRemoteWorkerRecovery(sessionId: string, item: AgentInputQueuedMessage, automatic: boolean): void;
  abortSession(event: unknown, sessionId: string): Promise<void>;
  noteRemoteWorkerRecoveryDispatch(sessionId: string, clientId: string): void;
} {
  bindings = {
    releaseInterruptedRemoteRead: () => {}, endedRemoteRuns: new Map(), interruptedRemoteReads: new Map(),
    deferredRemoteWorkerTerminals: new Map(), isAppSessionBoundaryPending: () => false,
    settlingRemoteWorkerTerminals: new Set(),
    ...bindings,
  };
  const source = readFileSync(new URL('../register.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const eligibleStart = source.indexOf('async function isNetworkRecoveryAutoResumeEligible(');
  const restoreStart = source.indexOf('async function restoreSavedNetworkRecoveryWait(');
  const cancelStart = source.indexOf('  cancel: (sessionId, token)', source.indexOf('const networkRecoveryAutoResume ='));
  const cancelEnd = source.indexOf('  continueSession:', cancelStart);
  if (Math.min(eligibleStart, restoreStart, cancelStart, cancelEnd) < 0) throw new Error('Network recovery settings wiring not found');
  const abortStart = source.indexOf('ipcMain.handle(MAKER_INVOKE.ABORT_SESSION,') + 'ipcMain.handle(MAKER_INVOKE.ABORT_SESSION, '.length;
  const abortEnd = source.indexOf('\n  });', abortStart);
  const program = transpileModule(
    source.slice(eligibleStart, source.indexOf('type SessionRowSnapshot', eligibleStart)) +
    source.slice(source.indexOf('function finishRemoteWorkerTerminal('), source.indexOf('async function captureRemoteWorkerRecovery(')) +
    source.slice(source.indexOf('function cancelSavedNetworkRecoveryWaitForUser('), source.indexOf('export function suspendNetworkRecoveryWaits(')) +
    source.slice(source.indexOf('function resetAutomaticRecoveryForExplicitStop('), source.indexOf('export function noteSilentStopUserSend(')) +
    source.slice(source.indexOf('function markWorkerManualInterruptIfKnown('), source.indexOf('export type {\n  DispatchOrcaInterAgentMessageParams')) +
    'const abortSession = ' + source.slice(abortStart, abortEnd) + '\n};\n' +
    source.slice(source.indexOf('async function restoreRemoteWorkerCapture('), source.indexOf('const remoteRunReaders')) +
    source.slice(source.indexOf('function isSameStartupInterruptedTurn('), source.indexOf('async function hasStartupAutoResumeStopped(')) +
    source.slice(restoreStart, source.indexOf('export async function restoreNetworkRecoveryWaits(', restoreStart)) +
    'return {isEligible: isNetworkRecoveryAutoResumeEligible, restoreSavedNetworkRecoveryWait, finishRemoteWorkerTerminal, reconcileDeferredRemoteWorkerTerminal, onInputReplacingRemoteWorkerRecovery, noteRemoteWorkerRecoveryDispatch, abortSession,' +
    source.slice(cancelStart, cancelEnd) + '};',
    { compilerOptions: { target: ScriptTarget.ES2022 } },
  ).outputText;
  return new Function(...Object.keys(bindings), program)(...Object.values(bindings));
}

describe('AgentInputCoordinator networkRecoveryWait integration', () => {
  it('hands off a direct Worker run once and resumes with its original remote pin', async () => {
    const sessionId = 'direct-worker';
    const runtime = { instanceId: 'runtime' };
    const endings = new Map<string, { scope: string; owner: RemoteTurnRecoveryOwner; read: { runId: string }; token?: number }>();
    const onNetworkRecoverableError = vi.fn();
    const onEndedRemoteRunRetryQueued = vi.fn();
    const dispatched = vi.fn();
    const coordinator = new AgentInputCoordinator(createCoordinatorDeps({
      getTurnSessionIdentity: () => runtime,
      getTurnGeneration: () => 2,
      getSdkSessionId: async () => 'native',
      claimEndedRemoteRun: (id, token, owner) => {
        const ending = endings.get(id);
        if (!ending || ending.token !== undefined || !sameRemoteTurnRecoveryOwner(ending.owner, owner)) return false;
        ending.token = token;
        return true;
      },
      onNetworkRecoverableError, onEndedRemoteRunRetryQueued,
      sendToAgent: async (_id, message, options, sendOpts) => {
        await sendOpts.persistUserMessage?.onPersisted?.(sendOpts.signal);
        dispatched(message, readRemoteRunResume(options), sendOpts.persistUserMessage?.clientId);
        return { kind: 'session-dispatch', source: 'test', dispatched: true };
      },
    }));
    const input = makeQueuedItem('worker-assignment', 'original instruction');
    input.createOpts = { ...input.createOpts, orcaRole: 'worker', agentDeviceId: 'host' };
    const revoke = coordinator.rememberDirectWorkerInput(runtime, 2, input, coordinator.getInputAbortSignal(sessionId));
    const read = { runId: '12345678-1234-4234-8234-123456789012', cursor: 0, nativeId: 'native', deviceId: 'host', target: 'host' };
    const source = readFileSync(new URL('../register.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    const body = source.slice(source.indexOf('export function recordRemoteRunEnded('), source.indexOf('function interruptedRemoteReadProjection('));
    const ports = {
      agentInputCoordinatorHolder: coordinator, log: { info: vi.fn() }, networkRecoverySuspended: false,
      readInterruptedTurnAutoResumeSettings: () => ({ enabled: true }), isAppSessionBoundaryPending: () => false,
      isSessionSharedTaskActive: () => false, activeOwnerScopeKey: () => 'account', endedRemoteRuns: endings, sameRemoteTurnRecoveryOwner,
    };
    const record = new Function(...Object.keys(ports), transpileModule(body.replace('export function', 'function') +
      '\nreturn recordRemoteRunEnded;', { compilerOptions: { target: ScriptTarget.ES2022 } }).outputText)(...Object.values(ports));
    expect(record(sessionId, read)).toBe(true);
    expect(record(sessionId, { ...read, runId: 'unrelated-run' })).toBe(false);
    coordinator.onTurnEvent(sessionId, 'error', 'Remote run ended', { reason: REMOTE_RUN_ENDED_REASON },
      { sessionInstanceId: runtime.instanceId, sessionTurnGeneration: 2 });
    coordinator.onTurnEvent(sessionId, 'done');
    revoke();
    const token = coordinator.endedRemoteWorkerCandidate(sessionId)!;
    expect(endings.get(sessionId)?.token).toBe(token);
    expect(onNetworkRecoverableError).toHaveBeenCalledOnce();
    expect(coordinator.armNetworkRecoveryWait(sessionId, token, Date.now() + 10_000, 'remote-device')).toBe(true);
    const info = { reason: NETWORK_RECOVERY_AUTO_RESUME_REASON, attempt: 1, maxAttempts: 1, sessionTotal: 0 };
    const pin = { ...read, sessionId };
    await expect(coordinator.continueAfterNetworkRecovery(sessionId, token, info, undefined, pin)).resolves.toBe('resumed');
    await vi.waitFor(() => expect(dispatched).toHaveBeenCalledOnce());
    expect(dispatched).toHaveBeenCalledWith(expect.objectContaining({ content: CONTINUE_AFTER_REMOTE_RUN_ENDED_PROMPT }), pin, expect.any(String));
    const retryClientId = dispatched.mock.calls[0]?.[2];
    expect(onEndedRemoteRunRetryQueued).toHaveBeenCalledExactlyOnceWith(sessionId, token, retryClientId);
    expect(retryClientId).not.toBe(input.clientId);
  });

  it.each(['ordinary', 'report during save', 'late steer', 'late steer persistence', 'late steer after restart', 'new assignment before late steer', 'report while taken'] as const)(
    'keeps the durable Worker wait scoped to its assignment and report: %s', async mode => {
    const root = mkdtempSync(join(tmpdir(), 'cindy-remote-worker-arm-'));
    dirs.push(root);
    const fileStore = createNetworkRecoveryStore({
      filePath: () => join(root, 'waits.json'), scopeKey: () => 'owner', log: { info: vi.fn(), warn: vi.fn() },
    });
    const now = Date.now();
    const runtime = { instanceId: 'runtime' };
    const sessionId = 'lead-assigned-worker';
    const link = { workerId: 'worker', teamId: 'team', leadSessionId: 'lead', workerSessionId: sessionId };
    const team = createOrcaTeamService({ getLiveSession: () => null, getManualInterrupt: () => null } as unknown as OrcaTeamServiceDeps);
    team.restoreWorkerPendingReport(sessionId, link);
    const report = team.captureLocalWorkerReport(sessionId);
    const identity = team.captureWorkerTerminalTurn(sessionId).autoBridgeIdentity;
    let held = false;
    const sqlite = new Database(':memory:');
    sqlite.exec('CREATE TABLE messages (session_id TEXT, client_id TEXT, role TEXT, rewind_at INTEGER)');
    const writeInput = (id: string) => sqlite.prepare("INSERT INTO messages VALUES (?, ?, 'user', NULL)").run(sessionId, id);
    const client = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite, { schema }) });
    setCurrentDbClient(client, 'test-owner');
    try {
      writeInput('assignment');
      const store = { ...fileStore, save: async (...args: Parameters<typeof fileStore.save>) => {
        const saved = await fileStore.save(...args);
        if (mode === 'report during save') await report(true, { delivered: true });
        return saved;
      }, take: async (...args: Parameters<typeof fileStore.take>) => {
        const taken = await fileStore.take(...args);
        if (mode === 'report while taken') {
          expect(fileStore.readAll()).toEqual([]);
          await report(true, { delivered: true });
          held = true;
        }
        return taken;
      } };
      const item = makeQueuedItem('assignment');
      item.createOpts = { ...item.createOpts, orcaRole: 'worker', agentDeviceId: 'host' };
      const row = { status: 'active', orcaRole: 'worker', workingDir: '/work', activeTurnStartedAt: now - 3000,
        lastTurnEndedAt: now - 1, userSendAt: null as number | null, sdkSessionId: 'native', agentDeviceId: 'host' };
      let service: NetworkRecoveryAutoResume;
      let attempt: Promise<boolean> | undefined;
      const workerInputs = new WeakSet([item.createOpts]);
      const steerEntered = Promise.withResolvers<void>();
      const acceptSteer = Promise.withResolvers<void>();
      const persistLate = mode === 'late steer persistence';
      const deferred = new Map();
      const source = readFileSync(new URL('../register.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
      const userActionStart = source.indexOf('    onUserAction: (sessionId) => {', source.indexOf('    noteSessionClearBoundary,'));
      const userActionEnd = source.indexOf('    onSchedulerQueueHeadRetryClaim:', userActionStart);
      const onUserAction = new Function('deferredRemoteWorkerTerminals', 'networkRecoveryAutoResume', 'usageLimitAutoResume', 'turnNotificationRegistry',
        'return ({' + source.slice(userActionStart, userActionEnd) + '}).onUserAction;');
      let running = true;
      const dispatched = vi.fn();
      const noteUserAction = vi.fn((id: string) => onUserAction(deferred, service,
        { noteUserAction: vi.fn() }, { onUserAction: vi.fn() })(id));
      const coordinator = new AgentInputCoordinator(createCoordinatorDeps({
        getTurnSessionIdentity: () => runtime, getTurnGeneration: () => 1, getSdkSessionId: async () => 'native',
        workerInputs, isTurnRunning: () => running,
        steerToAgent: async () => {
          if (!persistLate) { steerEntered.resolve(); await acceptSteer.promise; }
        },
        createUserMessage: async (_id, message) => {
          if (persistLate && message.clientId === 'steer') { steerEntered.resolve(); await acceptSteer.promise; }
          writeInput(message.clientId);
          return {} as never;
        },
        touchUserSend: async (_id, at) => { row.userSendAt = at ?? Date.now(); },
        onUserAction: noteUserAction,
        onDispatchedUserTurn: dispatched,
        onNetworkRecoverableError: (id, signals, _item, token) => { attempt = service.onRecoverableError(id, signals, token); },
      }));
      const read = { runId: '12345678-1234-4234-8234-123456789012', cursor: 0, nativeId: 'native', deviceId: 'host', target: 'host' };
      const endedRemoteRuns = new Map([[sessionId, { scope: 'owner', read, token: 1 }]]);
      const savedNetworkRecoveryWaits = new Map();
      const start = source.indexOf('  saveWait: async (sessionId, token, entry)');
      const end = source.indexOf('  cancel: (sessionId, token)', start);
      const helpers = source.slice(source.indexOf('async function captureRemoteWorkerRecovery('), source.indexOf('const remoteRunReaders'));
      const ports = {
        activeOwnerScopeKey: () => 'owner', isAppSessionBoundaryPending: () => false, networkRecoverySuspended: false,
        agentInputCoordinatorHolder: coordinator, networkRecoveryStore: store, endedRemoteRuns, savedNetworkRecoveryWaits,
        getSessionRowSnapshot: async () => row, usageLimitSavedRoute: () => 'route', randomUUID: () => 'record',
        parseOrcaRemoteLead: () => null, REMOTE_RUN_ENDED_REASON, log: { warn: vi.fn() },
        readRemoteWorkerInputBoundary, parseProviderShareAgentDeviceId: () => null,
        getWorkerLink: async () => link, listWorkersByLead: async () => [{ id: link.workerId }],
        orcaTeamServiceForEvents: team,
      };
      const saveWait = new Function(...Object.keys(ports), transpileModule(
        helpers + 'return ({' + source.slice(start, end) + '}).saveWait;', { compilerOptions: { target: ScriptTarget.ES2022 } },
      ).outputText)(...Object.values(ports)) as NonNullable<NetworkRecoveryAutoResumeDeps['saveWait']>;
      service = createHarness({
        now: () => now, getAgentDeviceId: async () => 'host', saveWait,
        isCurrent: (id, token) => coordinator.isNetworkRecoveryWaitCurrent(id, token),
        arm: (id, token, expiresAt, reason) => coordinator.armNetworkRecoveryWait(id, token, expiresAt, reason),
      }).service;
      coordinator.rememberDirectWorkerInput(runtime, 1, item, coordinator.getInputAbortSignal(sessionId));
      const lateSteer = persistLate || mode === 'late steer' || mode === 'late steer after restart' || mode === 'new assignment before late steer';
      const steering = lateSteer ? coordinator.steer(sessionId, makeQueuedItem('steer'), { touchUserSend: true }) : undefined;
      if (steering) await steerEntered.promise;
      running = false;
      coordinator.onTurnEvent(sessionId, 'error', 'Run ended', { reason: REMOTE_RUN_ENDED_REASON },
        { sessionInstanceId: runtime.instanceId, sessionTurnGeneration: 1 });
      expect(attempt).toBeDefined();
      await expect(attempt).resolves.toBe(true);
      expect(service.hasWaitingSession(sessionId)).toBe(true);
      const terminal = { token: coordinator.endedRemoteWorkerCandidate(sessionId), terminal: { capture: { autoBridgeIdentity: identity } } };
      deferred.set(sessionId, terminal);
      expect(fileStore.readAll()[0]).toMatchObject({ remoteWorker: {
        clientId: 'assignment', lastInputClientId: 'assignment', turnStartedAt: row.activeTurnStartedAt, pendingReport: mode !== 'report during save',
        ...(lateSteer ? { steerClientIds: ['steer'] } : {}),
      } });
      if (steering) {
        if (mode === 'new assignment before late steer') writeInput('different-assignment');
        acceptSteer.resolve();
        await expect(steering).resolves.toBe(true);
        expect(sqlite.prepare('SELECT client_id FROM messages ORDER BY rowid DESC LIMIT 1').get()).toEqual({ client_id: 'steer' });
        expect(noteUserAction).not.toHaveBeenCalled();
        expect(deferred.get(sessionId)).toBe(terminal);
        expect(service.hasWaitingSession(sessionId)).toBe(true);
        expect(row.userSendAt).toEqual(expect.any(Number));
        expect(row.userSendAt!).toBeLessThanOrEqual(fileStore.readAll()[0].savedAt);
      }
      if (lateSteer || mode === 'report while taken') {
        const validStart = source.indexOf('async function isSavedNetworkRecoveryWaitValid(');
        const validEnd = source.indexOf('async function stopSavedStartupWaitOrTake(', validStart);
        const routeStart = source.indexOf('function remoteRunRecoveryRoute(');
        const routeEnd = source.indexOf('export function recordRemoteRunEnded(', routeStart);
        const validate = new Function(...Object.keys(ports), transpileModule(
          source.slice(routeStart, routeEnd) + source.slice(validStart, validEnd) +
          'return { isSavedNetworkRecoveryWaitValid, remoteRunRecoveryRoute };', { compilerOptions: { target: ScriptTarget.ES2022 } },
        ).outputText)(...Object.values(ports));
        const availability = { canContinueEndedRun: () => true, probeWaitingConnectivity: async () => true };
        const wakePorts = { ...ports, ...validate, deferredRemoteWorkerTerminals: deferred, networkRecoveryAutoResume: availability };
        let wakingCoordinator = coordinator;
        if (mode === 'late steer after restart') {
          wakingCoordinator = new AgentInputCoordinator(createCoordinatorDeps({ getSdkSessionId: async () => 'native', onDispatchedUserTurn: dispatched }));
          const restartedTeam = createOrcaTeamService({ getLiveSession: () => null, getManualInterrupt: () => null } as unknown as OrcaTeamServiceDeps);
          wakePorts.agentInputCoordinatorHolder = wakingCoordinator;
          wakePorts.orcaTeamServiceForEvents = restartedTeam;
          savedNetworkRecoveryWaits.clear();
          deferred.clear();
          const wiring = loadNetworkRecoverySettingsWiring({
            ...wakePorts, app: { isPackaged: true }, startupOrcaWorkerContinuationHolder: {},
            listWorkersByLead: async () => [{ id: link.workerId, status: 'running' }], markKnownOrcaWorkerSession: vi.fn(),
            readInterruptedTurnAutoResumeSettings: () => ({ enabled: true }), isStartupInterruptedSessionEligible: async () => true,
            networkRecoveryAutoResume: { restore: (id: string, token: number) =>
              wakingCoordinator.armNetworkRecoveryWait(id, token, fileStore.readAll()[0].expiresAt, 'remote-device') },
          });
          await wiring.restoreSavedNetworkRecoveryWait(sessionId);
          expect(restartedTeam.hasPendingWorkerReport(sessionId)).toBe(true);
        }
        const token = wakingCoordinator.endedRemoteWorkerCandidate(sessionId)!;
        expect(wakingCoordinator.isNetworkRecoveryWaitCurrent(sessionId, token)).toBe(true);
        const wake = createStartupNetworkWake({
          ...wakePorts, pendingSchedulerAutoResumeRunBySession: new Map(), REMOTE_AGENT_WAKE_GATE: { isHeld: () => held },
        });
        const info = { reason: NETWORK_RECOVERY_AUTO_RESUME_REASON, attempt: 1, maxAttempts: 1, sessionTotal: 0 };
        const expected = mode === 'report while taken' ? 'capacity-wait' : mode === 'new assignment before late steer' ? 'superseded' : 'resumed';
        await expect(wake(sessionId, token, info, now)).resolves.toBe(expected);
        if (expected === 'resumed') await vi.waitFor(() => expect(dispatched).toHaveBeenCalledOnce());
        else expect(dispatched).not.toHaveBeenCalled();
        if (mode === 'report while taken') {
          expect(fileStore.readAll()[0].remoteWorker?.pendingReport).toBe(false);
          expect(coordinator.isNetworkRecoveryWaitCurrent(sessionId, token)).toBe(true);
        }
      }
      service.dispose();
    } finally {
      clearCurrentDbClient(client);
      sqlite.close();
    }
  });

  it.each(['throws', 'rejects'] as const)('keeps the failed ordinary remote read continuation available for manual retry when send %s', async mode => {
    const sessionId = 'ordinary-session';
    const now = Date.now();
    const text = CONTINUE_AFTER_REMOTE_RUN_ENDED_PROMPT;
    const item = { ...makeQueuedItem('continue', text), originalSyntheticTrigger: 'continue' as const };
    const read = { runId: '12345678-1234-4234-8234-123456789012', cursor: 0, nativeId: 'native', deviceId: 'host', target: 'host' };
    item.createOpts.agentDeviceId = 'host';
    const record: SavedNetworkRecoveryWait = {
      id: 'wait', sessionId, kind: 'queue-head', item, reason: 'remote-device', error: 'Original run ended',
      errorReason: REMOTE_RUN_ENDED_REASON, remoteRead: read, startupInterruptedAt: now - 1000, agentDeviceId: 'host',
      firstFailedAt: now - 100, savedAt: now, expiresAt: now + 30_000, route: 'route', onlineAttempts: 0,
    };
    const send = vi.fn();
    const failure = 'Rejected before vendor dispatch';
    const coordinator = new AgentInputCoordinator(createCoordinatorDeps({
      getSdkSessionId: async () => 'native',
      sendToAgent: async (_id, _message, opts, sendOpts) => {
        send(readRemoteRunResume(opts));
        if (send.mock.calls.length === 1) {
          if (mode === 'throws') throw new Error(failure);
          return { kind: 'host-send', accepted: false, code: 'LAZY_CREATE_FAILED', message: failure };
        }
        await sendOpts.persistUserMessage?.onPersisted?.(sendOpts.signal);
        return { kind: 'session-dispatch', source: 'test', dispatched: true };
      },
    }));
    const saved = new Map();
    const networkRecoveryAutoResume = {
      restore: (id: string, token: number) => coordinator.armNetworkRecoveryWait(id, token, record.expiresAt, record.reason),
      canContinueEndedRun: () => true, probeWaitingConnectivity: async () => true,
    };
    const ports = {
      agentInputCoordinatorHolder: coordinator, activeOwnerScopeKey: () => 'owner', savedNetworkRecoveryWaits: saved,
      networkRecoverySuspended: false, app: { isPackaged: true }, isSavedNetworkRecoveryWaitValid: async () => true,
      networkRecoveryStore: { readAll: () => [record], save: async () => true, take: async () => true },
      networkRecoveryAutoResume, readInterruptedTurnAutoResumeSettings: () => ({ enabled: true }),
      getSessionRowSnapshot: async () => ({ status: 'active', agentKind: 'cc', workingDir: '/work', agentDeviceId: 'host', sdkSessionId: 'native' }),
      remoteRunRecoveryRoute: () => 'ready', isStartupInterruptedSessionEligible: async () => true,
    };
    await loadNetworkRecoverySettingsWiring(ports).restoreSavedNetworkRecoveryWait(sessionId);
    const wake = createStartupNetworkWake({
      ...ports, getSchedulerIfInitialized: () => ({}), schedulerQueueBridgeHolder: {}, orcaInterAgentDispatcherHolder: {},
      remoteRunReaders: new WeakMap(), pendingSchedulerAutoResumeRunBySession: new Map(), createRemoteRunReader,
      remoteAgentInvoker: () => async () => ({ runs: [{ runId: read.runId, cursor: 0, missing: true }] }),
      remoteBackgroundInvoke: vi.fn(), parseProviderShareAgentDeviceId: () => null,
      persistRemoteReadMessages: async ({ checkpoint }: { checkpoint: typeof read }) => checkpoint,
      isPluginEngineKind: () => false, dbToMakerAgentKind: () => 'claude-code', resumeInterruptedScheduleRun: async () => null,
    });
    const info = { reason: NETWORK_RECOVERY_AUTO_RESUME_REASON, attempt: 1, maxAttempts: 1, sessionTotal: 0 };
    const token = saved.get(sessionId).token;
    expect(coordinator.isNetworkRecoveryWaitCurrent(sessionId, token)).toBe(true);
    await expect(wake(sessionId, token, info, now)).resolves.toBe('resumed');
    await vi.waitFor(() => expect(coordinator.getProjection(sessionId).error).toContain(failure));
    expect(coordinator.getProjection(sessionId)).toMatchObject({
      recovery: { kind: 'queue-head', clientId: item.clientId },
      pendingQueue: [expect.objectContaining({ clientId: item.clientId })],
    });
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ runId: read.runId }));
    await expect(coordinator.retryLastErrorWithOutcome(sessionId, item.clientId)).resolves.toMatchObject({ outcome: 'resumed' });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  });

  it.each(['ended', 'completed', 'failed', 'cancelled', 'expired', 'reported', 'changed link', 'new turn',
    'cold abort', 'clear error', 'rejected read retry', 'invalid', 'unresolved-request', 'lead takeover', 'lead rollback', 'new input same marker', 'failed then restarted', 'reported then restarted', 'manual stop then restarted', 'completion interrupted', 'failure interrupted', 'lead enqueues during completion', 'lead enqueues during failure'] as const)(
    'restores only the owning Worker assignment and settles remote read outcome %s', async mode => {
      const sessionId = 'worker-on-restart';
      const now = Date.now();
      const leadEnqueuesDuringSettlement = mode === 'lead enqueues during completion' || mode === 'lead enqueues during failure';
      const terminalOutcome = mode === 'completion interrupted' || mode === 'lead enqueues during completion'
        ? 'completed' : mode === 'failure interrupted' || mode === 'lead enqueues during failure' ? 'failed' : mode;
      const interrupt = mode === 'completion interrupted' || mode === 'failure interrupted';
      const holdTerminal = ['completed', 'failed', 'cancelled', 'unresolved-request'].includes(terminalOutcome);
      const settlementStarted = Promise.withResolvers<void>();
      const continueSettlement = Promise.withResolvers<void>();
      const read = { runId: '12345678-1234-4234-8234-123456789012', cursor: 0, nativeId: 'native', deviceId: 'host', target: 'host' };
      const readMode = !['ended', 'expired', 'changed link', 'new turn', 'lead takeover', 'lead rollback', 'new input same marker'].includes(mode);
      const record: SavedNetworkRecoveryWait = {
        id: 'wait', sessionId, kind: readMode ? 'queue-head' : 'active-turn',
        item: makeQueuedItem('continuation', readMode ? CONTINUE_AFTER_REMOTE_RUN_ENDED_PROMPT : 'original assignment'),
        reason: 'remote-device', errorReason: REMOTE_RUN_ENDED_REASON, agentDeviceId: 'host', error: 'Original run ended',
        ...(readMode ? { remoteRead: { ...read, assistant: { clientId: 'reply' } }, startupInterruptedAt: now - 30_000 } : { endedRemoteRun: read }),
        remoteWorker: { workerId: 'worker', teamId: 'team', leadSessionId: 'lead', clientId: 'assignment',
          turnStartedAt: now - 30_000, lastInputClientId: 'assignment', pendingReport: mode !== 'reported' },
        firstFailedAt: now - 20_000, savedAt: now - 20_000, expiresAt: now + (mode === 'expired' ? -1 : 30_000),
        route: 'route', onlineAttempts: 0,
      };
      record.item.createOpts.agentDeviceId = 'host';
      const stopped = mode === 'failed then restarted' || mode === 'reported then restarted' || mode === 'manual stop then restarted';
      if (stopped) {
        record.autoResumeStoppedAt = now - 10;
        record.remoteRead!.readOutcome = 'failed';
        record.remoteWorker!.pendingReport = mode !== 'reported then restarted';
        if (mode !== 'manual stop then restarted') record.remoteWorkerFailurePending = true;
      }
      let reconcile: ((id: string) => void) | undefined;
      let replacing: ((id: string, item: AgentInputQueuedMessage, automatic: boolean) => void) | undefined;
      let settleInput: ((id: string, item: AgentInputQueuedMessage) => void) | undefined;
      let settleDispatch: ((id: string, clientId: string) => void) | undefined;
      let bindRetry: ((id: string, token: number, retryClientId: string) => void) | undefined;
      const submitted = vi.fn();
      let onDrainStarted: (() => void) | undefined;
      const queuedDispatches = new Map<string, Parameters<OrcaTeamServiceDeps['dispatchWorkerMessage']>[0]>();
      const acceptedIdentities: (object | null)[] = [];
      const coordinator = new AgentInputCoordinator(createCoordinatorDeps({
        getSdkSessionId: async () => 'native',
        mayStartQueuedDispatch: () => { onDrainStarted?.(); return true; },
        emitProjection: projection => reconcile?.(projection.sessionId),
        onInputReplacingRemoteRecovery: (id, item, automatic) => replacing?.(id, item, automatic),
        onRejectedUserTurn: (id, item) => settleInput?.(id, item),
        onEndedRemoteRunRetryQueued: (id, token, clientId) => bindRetry?.(id, token, clientId),
        onDispatchedUserTurn: (id, item) => settleDispatch?.(id, item.clientId),
        onDiscardedQueuedMessage: (id, item) => settleInput?.(id, item),
        sendToAgent: async (id, message, options, sendOpts) => {
          submitted(id, message, readRemoteRunResume(options));
          const dispatch = queuedDispatches.get(sendOpts.persistUserMessage?.clientId ?? '');
          await dispatch?.onAccepted?.();
          if (dispatch) acceptedIdentities.push(team.captureWorkerTerminalTurn(id).autoBridgeIdentity);
          if (mode === 'rejected read retry' || mode === 'lead rollback') {
            await dispatch?.onAcceptedRollback?.();
            throw new Error('Rejected before vendor dispatch');
          }
          await sendOpts.persistUserMessage?.onPersisted?.(sendOpts.signal);
          await dispatch?.onAcceptedCommit?.();
          return { kind: 'session-dispatch', source: 'test', dispatched: true };
        },
      }));
      const row = { status: 'active', agentKind: 'cc', workingDir: '/work', orcaRole: 'worker', agentDeviceId: 'host', sdkSessionId: 'native',
        userSendAt: null, lastTurnEndedAt: 0, activeTurnStartedAt: record.remoteWorker!.turnStartedAt + (mode === 'new turn' ? 1 : 0) };
      const saved = new Map();
      const deferredRemoteWorkerTerminals = new Map();
      let known = false;
      let manualInterrupt: OrcaManualInterruptSnapshot | null = null;
      let status: 'idle' | 'running' | 'done' | 'error' = 'running';
      const link = { workerId: mode === 'changed link' ? 'different-worker' : 'worker', leadSessionId: 'lead', teamId: 'team', workerSessionId: sessionId };
      const sendAutoBridgeToLead = vi.fn<OrcaTeamServiceDeps['sendAutoBridgeToLead']>(async () => ({ accepted: true }));
      const listWorkersByLead = async () => [{ id: link.workerId, status, teamId: link.teamId, leadSessionId: link.leadSessionId,
        sessionId, session: { agentKind: 'codex' }, label: 'Worker' }];
      const makeTeam = () => createOrcaTeamService({
        getLiveSession: () => undefined, getWorkerLinkBySessionId: async () => link, listWorkersByLead,
        dispatchWorkerMessage: async (params: Parameters<OrcaTeamServiceDeps['dispatchWorkerMessage']>[0]) => {
          const item = makeQueuedItem('new-assignment', params.message);
          item.createOpts.orcaRole = 'worker';
          item.origin = { kind: 'orca', senderLabel: 'Lead', displayText: params.message };
          queuedDispatches.set(item.clientId, params);
          await coordinator.enqueue(params.targetSessionId, item);
          return { ok: true, mode: 'queued', clientId: item.clientId, agentKind: 'codex',
            targetTitle: 'Worker', targetLastUserSendAt: null,
            dispatchOutcome: { kind: 'session-dispatch', source: params.dispatchMeta.source, dispatched: true, wakeKind: 'queued' } };
        },
        getManualInterrupt: () => manualInterrupt, clearManualInterrupt: () => { manualInterrupt = null; },
        markWorkerIdle: async () => { status = 'idle'; },
        updateWorkerStatus: async (_id: string, next: typeof status) => { status = next; },
        broadcastOrcaWorkerChanged: vi.fn(), sendAutoBridgeToLead, log: { info: vi.fn(), warn: vi.fn() },
      } as unknown as OrcaTeamServiceDeps);
      const team = makeTeam();
      const restoreWorkerPendingReport = vi.spyOn(team, 'restoreWorkerPendingReport');
      const settlement: Promise<boolean>[] = [];
      type Terminal = { status: 'done' | 'error'; finalText: string; diagnostic?: string; capture: WorkerTerminalTurnCapture };
      const settleDeferredOrcaWorkerTerminal = vi.fn((id: string, terminal: Terminal) => {
        const pending = (async () => {
          if (holdTerminal) {
            settlementStarted.resolve();
            await continueSettlement.promise;
            if (interrupt) return false;
          }
          await team.handleWorkerTerminalTurn({ ...terminal, sessionId: id });
          return true;
        })();
        settlement.push(pending);
        return pending;
      });
      const path = mkdtempSync(join(tmpdir(), 'cindy-worker-terminal-order-'));
      dirs.push(path);
      const openStore = () => createNetworkRecoveryStore({
        filePath: () => join(path, 'waits.json'), scopeKey: () => 'owner', log: { info: vi.fn(), warn: vi.fn() },
      });
      const fileStore = openStore();
      const store = { ...fileStore, take: vi.fn(fileStore.take), save: vi.fn(fileStore.save),
        clearRemoteWorkerFailurePending: vi.fn(fileStore.clearRemoteWorkerFailurePending) };
      await fileStore.save(record);
      const restorePorts = {
        agentInputCoordinatorHolder: coordinator, activeOwnerScopeKey: () => 'owner', savedNetworkRecoveryWaits: saved,
        deferredRemoteWorkerTerminals, networkRecoverySuspended: false, app: { isPackaged: true }, networkRecoveryStore: store,
        orcaTeamServiceForEvents: team, startupOrcaWorkerContinuationHolder: vi.fn(), log: { warn: vi.fn() },
        isSavedNetworkRecoveryWaitValid: async () => mode !== 'expired',
        usageLimitSavedRoute: () => 'route',
        getSessionRowSnapshot: async () => row, getWorkerLink: async () => link,
        readRemoteWorkerInputBoundary: async () => mode === 'new input same marker' ? 'next-assignment' : 'assignment',
        markKnownOrcaWorkerSession: () => { known = true; }, listWorkersByLead,
        parseOrcaRemoteLead: () => null, readInterruptedTurnAutoResumeSettings: () => ({ enabled: true }),
        isStartupInterruptedSessionEligible: async () => true, remoteRunRecoveryRoute: () => 'ready',
        REMOTE_RUN_ENDED_REASON, settleDeferredOrcaWorkerTerminal,
        networkRecoveryAutoResume: { noteUserAction: vi.fn(), restore: (id: string, token: number) =>
          coordinator.armNetworkRecoveryWait(id, token, record.expiresAt, record.reason) },
        stopSavedStartupWaitOrTake: async () => { await fileStore.take(sessionId, record.id); },
        clearRemoteReadInterruption: vi.fn(), isKnownOrcaWorkerSession: () => known,
        markManualInterrupt: () => { manualInterrupt = { markedAt: now, reason: 'abort_session' }; },
        settleInterruptedRemoteSchedule: async () => {}, settleTerminalChildTaskFailure: vi.fn(),
        getStableSessionForTurnBoundary: () => null, pauseGoalBeforeExplicitStop: async () => {},
        getPluginPublisherConfirmBridge: () => ({ cancelSession: vi.fn() }), mcpSetupBridge: { cleanupForSession: vi.fn() },
        silentStopAutoResumeGuard: { noteSessionReset: vi.fn() }, interruptedTurnAutoResumeGuard: { noteSessionReset: vi.fn() },
        autoResumeBookkeeping: { teardown: vi.fn() }, deferredProductTurnFailureGate: { clearSession: vi.fn() },
        readRecoveredWorkerReply: async (wait: SavedNetworkRecoveryWait) => wait.remoteRead?.terminalReply ?? '',
      };
      const wiring = loadNetworkRecoverySettingsWiring(restorePorts);
      reconcile = wiring.reconcileDeferredRemoteWorkerTerminal;
      replacing = wiring.onInputReplacingRemoteWorkerRecovery;
      settleInput = (id, item) => wiring.finishRemoteWorkerTerminal(id, { retryClientId: item.clientId });
      settleDispatch = wiring.noteRemoteWorkerRecoveryDispatch;
      bindRetry = (id, token, retryClientId) => {
        const pending = deferredRemoteWorkerTerminals.get(id);
        if (pending?.token === token) pending.retryClientId = retryClientId;
      };
      await wiring.restoreSavedNetworkRecoveryWait(sessionId);
      const identity = team.captureWorkerTerminalTurn(sessionId).autoBridgeIdentity;
      if (stopped) {
        await wiring.restoreSavedNetworkRecoveryWait(sessionId);
        expect(coordinator.getProjection(sessionId).error).toBe(record.error);
        expect(coordinator.getProjection(sessionId).pendingQueue).toEqual([]);
        expect(coordinator.hasNetworkRecoveryCandidate(sessionId)).toBe(false);
        expect(sendAutoBridgeToLead).toHaveBeenCalledTimes(mode === 'failed then restarted' ? 1 : 0);
        expect(settleDeferredOrcaWorkerTerminal).toHaveBeenCalledTimes(mode === 'manual stop then restarted' ? 0 : 1);
        expect(status).toBe(mode === 'manual stop then restarted' ? 'running' : 'error');
        return;
      }
      if (mode === 'changed link' || mode === 'new turn' || mode === 'new input same marker') {
        expect(saved.size).toBe(0);
        expect(restoreWorkerPendingReport).not.toHaveBeenCalled();
        expect(settleDeferredOrcaWorkerTerminal).not.toHaveBeenCalled();
        return;
      }
      expect(restoreWorkerPendingReport).toHaveBeenCalledTimes(mode === 'reported' ? 0 : 1);
      if (mode === 'expired') {
        expect(saved.size).toBe(0);
        expect(settleDeferredOrcaWorkerTerminal).toHaveBeenCalledExactlyOnceWith(sessionId, expect.objectContaining({ status: 'error' }));
        return;
      }
      const token = saved.get(sessionId).token;
      expect(coordinator.endedRemoteWorkerCandidate(sessionId)).toBe(token);
      if (mode === 'cold abort' || mode === 'clear error') {
        if (mode === 'cold abort') await wiring.abortSession(undefined, sessionId);
        else coordinator.clearError(sessionId);
        await Promise.resolve();
        expect(coordinator.hasNetworkRecoveryCandidate(sessionId)).toBe(false);
        expect(coordinator.getProjection(sessionId).pendingQueue).toEqual([]);
        expect(settleDeferredOrcaWorkerTerminal).toHaveBeenCalledExactlyOnceWith(sessionId, expect.objectContaining({
          capture: expect.objectContaining({ manualInterrupt: mode === 'cold abort' ? expect.any(Object) : null }),
        }));
        await Promise.all(settlement);
        expect(status).toBe(mode === 'cold abort' ? 'idle' : 'error');
        expect(sendAutoBridgeToLead).toHaveBeenCalledTimes(mode === 'cold abort' ? 0 : 1);
        await fileStore.flush();
        return;
      }
      if (mode === 'lead takeover' || mode === 'lead rollback') {
        await expect(team.sendToWorker({ callerLeadSessionId: link.leadSessionId,
          targetSessionId: sessionId, message: 'A new assignment' })).resolves.toMatchObject({ ok: true, queuedMessageId: 'new-assignment' });
        await vi.waitFor(() => expect(submitted).toHaveBeenCalledOnce());
        expect(coordinator.hasNetworkRecoveryCandidate(sessionId)).toBe(false);
        if (mode === 'lead rollback') await vi.waitFor(() => expect(settleDeferredOrcaWorkerTerminal).toHaveBeenCalledOnce());
        else await vi.waitFor(() => expect(deferredRemoteWorkerTerminals.size).toBe(0));
        expect(acceptedIdentities).toHaveLength(1);
        expect(acceptedIdentities[0]).toBeTruthy();
        expect(acceptedIdentities[0]).not.toBe(identity);
        await Promise.all(settlement);
        if (mode === 'lead rollback') {
          expect(settleDeferredOrcaWorkerTerminal).toHaveBeenCalledWith(sessionId,
            expect.objectContaining({ capture: expect.objectContaining({ autoBridgeIdentity: identity }) }));
        } else {
          expect(team.captureWorkerTerminalTurn(sessionId).autoBridgeIdentity).toBe(acceptedIdentities[0]);
        }
        expect(sendAutoBridgeToLead).toHaveBeenCalledTimes(mode === 'lead rollback' ? 1 : 0);
        expect(status).toBe(mode === 'lead rollback' ? 'error' : 'running');
        return;
      }
      const continueAfterNetworkRecovery = vi.spyOn(coordinator, 'continueAfterNetworkRecovery');
      const wake = createStartupNetworkWake({
        agentInputCoordinatorHolder: coordinator, activeOwnerScopeKey: () => 'owner', savedNetworkRecoveryWaits: saved,
        networkRecoverySuspended: false, networkRecoveryStore: store, isSavedNetworkRecoveryWaitValid: async () => true,
        networkRecoveryAutoResume: { canContinueEndedRun: () => true, probeWaitingConnectivity: async () => true },
        getSessionRowSnapshot: async () => row, parseProviderShareAgentDeviceId: () => null,
        getSchedulerIfInitialized: () => ({}), schedulerQueueBridgeHolder: {}, orcaInterAgentDispatcherHolder: {},
        remoteRunReaders: new WeakMap(), pendingSchedulerAutoResumeRunBySession: new Map(),
        remoteAgentInvoker: () => async () => {
          if (mode === 'rejected read retry') return { runs: [{ runId: read.runId, cursor: 0, missing: true }] };
          const item = terminalOutcome === 'unresolved-request' ? { t: 'request', requestId: 'aaaaaaaa-1234-4234-8234-123456789012',
            request: { type: 'interaction', request: { question: 'Continue?' } } }
            : { t: 'event', event: { type: 'done', data: {
              ...(terminalOutcome === 'failed' ? { status: 'failed' } : terminalOutcome === 'cancelled' ? { status: 'cancelled' } : { result: 'Recovered answer' }),
            } } };
          const bytes = Buffer.from(JSON.stringify(item) + '\n');
          return { runs: [{ runId: read.runId, cursor: mode === 'invalid' ? 0 : bytes.length, data: bytes.toString('base64'), done: true }] };
        }, remoteBackgroundInvoke: vi.fn(), createRemoteRunReader,
        persistRemoteReadMessages: async ({ checkpoint }: { checkpoint: typeof read }) => checkpoint,
        isPluginEngineKind: () => false, dbToMakerAgentKind: () => 'codex', resumeInterruptedScheduleRun: async () => null,
        settleInterruptedRemoteSchedule: async () => {},
        markSessionTurnEndedDurable: async () => { row.lastTurnEndedAt = now; return true; },
        readRecoveredWorkerReply: async (wait: SavedNetworkRecoveryWait) => wait.remoteRead?.terminalReply ?? '',
        finishRemoteWorkerTerminal: wiring.finishRemoteWorkerTerminal, deferredRemoteWorkerTerminals,
        isAppSessionBoundaryPending: () => false, orcaTeamServiceForEvents: team,
      });
      const info = { reason: NETWORK_RECOVERY_AUTO_RESUME_REASON, attempt: 1, maxAttempts: 1, sessionTotal: 0 };
      const resumed = mode === 'ended' || mode === 'rejected read retry';
      const waking = wake(sessionId, token, info, now);
      if (holdTerminal) {
        await settlementStarted.promise;
        try {
          expect(store.take).not.toHaveBeenCalled();
          expect(store.clearRemoteWorkerFailurePending).not.toHaveBeenCalled();
          expect(openStore().readAll()[0]).toMatchObject({
            remoteRead: { readOutcome: terminalOutcome },
            ...(terminalOutcome === 'completed' ? {} : { remoteWorkerFailurePending: true }),
          });
          expect(status).toBe('running');
          expect(sendAutoBridgeToLead).not.toHaveBeenCalled();
          if (leadEnqueuesDuringSettlement) {
            const firstDrain = Promise.withResolvers<void>();
            onDrainStarted = firstDrain.resolve;
            await expect(team.sendToWorker({ callerLeadSessionId: link.leadSessionId,
              targetSessionId: sessionId, message: 'New assignment during settlement' }))
              .resolves.toMatchObject({ ok: true, queuedMessageId: 'new-assignment' });
            await firstDrain.promise;
            onDrainStarted = undefined;
            expect(submitted).not.toHaveBeenCalled();
            expect(coordinator.isNetworkRecoveryWaitCurrent(sessionId, token)).toBe(true);
            expect(coordinator.getProjection(sessionId).pendingQueue.map(item => item.clientId))
              .toEqual([record.item.clientId, 'new-assignment']);
          }
        } finally {
          continueSettlement.resolve();
        }
      }
      await expect(waking).resolves.toBe(resumed ? 'resumed' : mode === 'invalid' ? 'no-progress' : 'superseded');
      if (interrupt) {
        const restartedStore = openStore();
        expect(restartedStore.readAll()).toHaveLength(1);
        expect(status).toBe('running');
        const restartedTeam = makeTeam();
        const restartedCoordinator = new AgentInputCoordinator(createCoordinatorDeps());
        const resumedSettlement = Promise.withResolvers<void>();
        const finishSettlement = Promise.withResolvers<void>();
        const restart = loadNetworkRecoverySettingsWiring({
          ...restorePorts, networkRecoveryStore: restartedStore, orcaTeamServiceForEvents: restartedTeam,
          agentInputCoordinatorHolder: restartedCoordinator, deferredRemoteWorkerTerminals: new Map(), savedNetworkRecoveryWaits: new Map(),
          isSavedNetworkRecoveryWaitValid: async () => row.lastTurnEndedAt === 0,
          settleDeferredOrcaWorkerTerminal: async (id: string, terminal: Terminal) => {
            resumedSettlement.resolve();
            await finishSettlement.promise;
            await restartedTeam.handleWorkerTerminalTurn({ ...terminal, sessionId: id });
            return true;
          },
        });
        const restoring = restart.restoreSavedNetworkRecoveryWait(sessionId);
        await resumedSettlement.promise;
        try {
          await restart.restoreSavedNetworkRecoveryWait(sessionId);
          expect(restartedStore.readAll()).toHaveLength(1);
          expect(sendAutoBridgeToLead).not.toHaveBeenCalled();
        } finally {
          finishSettlement.resolve();
        }
        await restoring;
        await restart.restoreSavedNetworkRecoveryWait(sessionId);
        expect(status).toBe(terminalOutcome === 'completed' ? 'done' : 'error');
        expect(sendAutoBridgeToLead).toHaveBeenCalledOnce();
        if (terminalOutcome === 'completed') {
          expect(sendAutoBridgeToLead.mock.calls[0]?.[1]).toContain('Recovered answer');
          expect(restartedStore.readAll()).toEqual([]);
        } else {
          expect(restartedStore.readAll()[0].remoteWorkerFailurePending).toBeUndefined();
          expect(restartedCoordinator.getProjection(sessionId).error).toContain('original remote run failed');
        }
        return;
      }
      if (leadEnqueuesDuringSettlement) {
        await vi.waitFor(() => expect(submitted).toHaveBeenCalledExactlyOnceWith(sessionId,
          expect.objectContaining({ content: 'New assignment during settlement' }), undefined));
        expect(coordinator.getProjection(sessionId).pendingQueue).toEqual([]);
        expect(coordinator.hasNetworkRecoveryCandidate(sessionId)).toBe(false);
        expect(continueAfterNetworkRecovery).not.toHaveBeenCalled();
        expect(sendAutoBridgeToLead).toHaveBeenCalledOnce();
        if (terminalOutcome === 'failed') {
          expect(store.clearRemoteWorkerFailurePending).toHaveBeenCalledOnce();
          const [stoppedWait] = fileStore.readAll();
          expect(stoppedWait).toMatchObject({ remoteRead: { readOutcome: 'failed' } });
          expect(stoppedWait.remoteWorkerFailurePending).toBeUndefined();
        } else {
          expect(fileStore.readAll()).toEqual([]);
        }
        return;
      }
      if (mode === 'completed') expect(fileStore.readAll()).toEqual([]);
      if (mode === 'failed' || mode === 'cancelled' || mode === 'unresolved-request') {
        expect(store.clearRemoteWorkerFailurePending).toHaveBeenCalledOnce();
        expect(fileStore.readAll()[0].remoteWorkerFailurePending).toBeUndefined();
        expect(store.save).toHaveBeenLastCalledWith(expect.objectContaining({
          autoResumeStoppedAt: expect.any(Number), remoteWorkerFailurePending: true,
          remoteRead: expect.objectContaining({ readOutcome: mode }),
        }), expect.any(Function));
      }
      if (mode === 'invalid') {
        wiring.cancel(sessionId, token);
        expect(coordinator.getProjection(sessionId).pendingQueue).toEqual([]);
      }
      if (mode === 'rejected read retry') {
        await vi.waitFor(() => expect(settleDeferredOrcaWorkerTerminal).toHaveBeenCalledOnce());
        expect(submitted).toHaveBeenCalledWith(sessionId, expect.objectContaining({ content: CONTINUE_AFTER_REMOTE_RUN_ENDED_PROMPT }),
          expect.objectContaining({ runId: read.runId }));
        expect(coordinator.getProjection(sessionId).pendingQueue).toEqual([]);
        expect(coordinator.hasNetworkRecoveryCandidate(sessionId)).toBe(false);
        await Promise.all(settlement);
        expect(sendAutoBridgeToLead).toHaveBeenCalledOnce();
        expect(status).toBe('error');
      } else if (mode === 'ended') {
        expect(continueAfterNetworkRecovery).toHaveBeenCalledExactlyOnceWith(sessionId, token, info, undefined,
          { ...read, sessionId }, expect.any(Function));
        expect(settleDeferredOrcaWorkerTerminal).not.toHaveBeenCalled();
      } else {
        expect(continueAfterNetworkRecovery).not.toHaveBeenCalled();
        const done = mode === 'completed' || mode === 'reported';
        expect(settleDeferredOrcaWorkerTerminal).toHaveBeenCalledExactlyOnceWith(sessionId, expect.objectContaining({
          status: done ? 'done' : 'error', capture: expect.objectContaining({ sourceMessageClientId: 'assignment', autoBridgeIdentity: identity }),
          ...(done ? { finalText: 'Recovered answer' } : {}),
        }));
        await Promise.all(settlement);
        expect(status).toBe(done ? 'done' : 'error');
        expect(sendAutoBridgeToLead).toHaveBeenCalledTimes(mode === 'reported' ? 0 : 1);
        if (mode === 'completed') expect(sendAutoBridgeToLead.mock.calls[0]?.[1]).toContain('Recovered answer');
      }
    },
  );

  it.each(['timeout', 'arm rejected', 'clear error', 'retry rejected', 'manual stop', 'new assignment', 'account switch'] as const)(
    'retires the original deferred Worker terminal exactly once on %s', async mode => {
      const sessionId = 'waiting-worker';
      const item = makeQueuedItem('original');
      item.createOpts.orcaRole = 'worker';
      const deferred = new Map();
      const settleTerminal = vi.fn();
      let scope = 'account';
      let identity = {};
      let manualInterrupt: object | null = null;
      let reconcile: ((id: string) => void) | undefined;
      const coordinator = new AgentInputCoordinator(createCoordinatorDeps({
        emitProjection: projection => reconcile?.(projection.sessionId),
      }));
      const token = coordinator.restoreNetworkRecovery(sessionId, {
        kind: 'active-turn', item, error: 'Original run ended', errorReason: REMOTE_RUN_ENDED_REASON,
      }, coordinator.getGeneration(sessionId))!;
      const capture = { sessionId, autoBridgeIdentity: identity, sourceMessageClientId: 'original' };
      deferred.set(sessionId, { token, scope, terminal: { status: 'error', finalText: '', capture } });
      const wiring = loadNetworkRecoverySettingsWiring({
        agentInputCoordinatorHolder: coordinator, savedNetworkRecoveryWaits: new Map(),
        deferredRemoteWorkerTerminals: deferred, activeOwnerScopeKey: () => scope, networkRecoverySuspended: false,
        settleTerminalChildTaskFailure: vi.fn(), settleDeferredOrcaWorkerTerminal: settleTerminal,
        orcaTeamServiceForEvents: { captureWorkerTerminalTurn: () => ({ sessionId, autoBridgeIdentity: identity, manualInterrupt }) },
      });
      reconcile = wiring.reconcileDeferredRemoteWorkerTerminal;
      const service = createHarness({
        isLocallyOffline: () => true, arm: () => mode !== 'arm rejected', cancel: wiring.cancel,
        isCurrent: (id, candidate) => coordinator.hasNetworkRecoveryCandidate(id, candidate),
      });
      if (mode === 'arm rejected') {
        await expect(service.service.onRecoverableError(sessionId, { reason: REMOTE_RUN_ENDED_REASON }, token)).resolves.toBe(false);
      } else if (mode === 'timeout') {
        const now = service.getNow();
        expect(service.service.restore(sessionId, token, { reason: 'remote-device', firstFailedAt: now,
          expiresAt: now + 10, onlineAttempts: 0 })).toBe(true);
        await service.advanceBy(NETWORK_RECOVERY_PROBE_BACKOFF_MS[0]);
      } else if (mode === 'clear error') {
        coordinator.clearError(sessionId);
      } else if (mode === 'retry rejected') {
        deferred.get(sessionId).retryClientId = 'retry';
        coordinator.cancelNetworkRecoveryWait(sessionId, token);
        await Promise.resolve();
        expect(settleTerminal).not.toHaveBeenCalled();
        wiring.finishRemoteWorkerTerminal(sessionId, { retryClientId: 'retry' });
      } else if (mode === 'manual stop') {
        manualInterrupt = {};
        wiring.finishRemoteWorkerTerminal(sessionId);
      } else if (mode === 'new assignment') {
        identity = {};
        coordinator.clearError(sessionId);
      } else {
        scope = 'other-account';
        coordinator.clearError(sessionId);
      }
      await Promise.resolve();
      expect(deferred.size).toBe(0);
      wiring.finishRemoteWorkerTerminal(sessionId, { token });
      const ignored = mode === 'new assignment' || mode === 'account switch';
      expect(settleTerminal).toHaveBeenCalledTimes(ignored ? 0 : 1);
      if (!ignored) expect(settleTerminal).toHaveBeenCalledWith(sessionId, expect.objectContaining({
        capture: expect.objectContaining({ sourceMessageClientId: 'original', manualInterrupt }),
      }));
    },
  );

  it('settles a classified network failure that expired while Desktop was closed without restarting the turn', async () => {
    const sessionId = 'expired-model-recovery';
    const coordinator = new AgentInputCoordinator(createCoordinatorDeps());
    const h = createHarness();
    const now = h.getNow();
    const record: SavedNetworkRecoveryWait = {
      id: 'wait', sessionId, kind: 'active-turn', item: makeQueuedItem('failed-input'),
      error: 'Provider rejected the turn', childTaskFailureKind: 'model-unavailable',
      reason: 'network', firstFailedAt: now - 100, expiresAt: now - 1, savedAt: now - 100,
      route: 'local', onlineAttempts: 0,
    };
    const validate = vi.fn(async () => true);
    const settle = vi.fn(() => coordinator.getRecoveryFailureKind(sessionId));
    const wiring = loadNetworkRecoverySettingsWiring({
      agentInputCoordinatorHolder: coordinator, activeOwnerScopeKey: () => 'owner',
      savedNetworkRecoveryWaits: new Map(), app: { isPackaged: true }, networkRecoverySuspended: false,
      networkRecoveryStore: { readAll: () => [record] }, isSavedNetworkRecoveryWaitValid: validate,
      getSessionRowSnapshot: async () => ({ status: 'active' }),
      readInterruptedTurnAutoResumeSettings: () => ({ enabled: true }),
      parseOrcaRemoteLead: () => null, isSessionSharedTaskActive: () => false, goalOwnsUsageLimitProbe: undefined,
      networkRecoveryAutoResume: h.service, settleTerminalChildTaskFailure: settle,
    });
    await wiring.restoreSavedNetworkRecoveryWait(sessionId);
    expect(validate).toHaveBeenCalledExactlyOnceWith(record, true);
    expect(settle).toHaveBeenCalledExactlyOnceWith(sessionId);
    expect(settle).toHaveReturnedWith('model-unavailable');
    expect(h.deps.arm).not.toHaveBeenCalled();
    expect(h.deps.continueSession).not.toHaveBeenCalled();
    h.service.dispose();
  });

  it.each(['undispatched', 'runtime'] as const)('settles a %s model failure once when offline recovery expires', async stage => {
    const sessionId = 'offline-child';
    const item = makeQueuedItem('failed-input');
    const error = stage === 'runtime' ? 'Provider rejected the turn' : '[MODEL_SELECTION_UNAVAILABLE] Model unavailable';
    const onDispatched = vi.fn();
    const onUsageLimitedTurnError = vi.fn();
    const coordinator = new AgentInputCoordinator(createCoordinatorDeps({
      getAgentKind: () => 'acp',
      onDispatchedUserTurn: onDispatched,
      onUsageLimitedTurnError,
    }));
    let lease: object | null = null;
    const settle = vi.fn(() => lease && coordinator.isRecoveryLeaseCurrent(sessionId, lease)
      ? lease : coordinator.getRecoveryClientIdForFailureFallback(sessionId));
    const wiring = loadNetworkRecoverySettingsWiring({
      agentInputCoordinatorHolder: coordinator,
      savedNetworkRecoveryWaits: new Map(),
      settleTerminalChildTaskFailure: settle,
    });
    const h = createHarness({
      isCurrent: (id, token) => coordinator.isNetworkRecoveryWaitCurrent(id, token),
      isLocallyOffline: () => true,
      cancel: wiring.cancel,
    });
    const now = h.getNow();
    const expiresAt = now + NETWORK_RECOVERY_MAX_WAIT_MS;
    let token: number;
    if (stage === 'runtime') {
      item.createOpts.agentKind = 'acp';
      await coordinator.enqueue(sessionId, item);
      await vi.waitFor(() => expect(onDispatched).toHaveBeenCalledOnce());
      coordinator.onTurnEvent(sessionId, 'error', error, { reason: 'acp-request-failed', sdkError: 'model_not_found' });
      const candidate = onUsageLimitedTurnError.mock.calls[0]?.[3] as number;
      token = coordinator.promoteUsageLimitCandidateToNetworkRecovery(sessionId, candidate)!;
      expect(token).toEqual(expect.any(Number));
      lease = coordinator.leaseTerminalFailureRecovery(sessionId);
      expect(lease).not.toBeNull();
      expect(coordinator.getRecoveryClientIdForFailureFallback(sessionId)).toBeUndefined();
      const snapshot = coordinator.snapshotNetworkRecovery(sessionId, token)!;
      expect(snapshot.childTaskFailureKind).toBe('model-unavailable');
      const restarted = new AgentInputCoordinator(createCoordinatorDeps());
      expect(restarted.restoreNetworkRecovery(sessionId, JSON.parse(JSON.stringify(snapshot)), 0)).toEqual(expect.any(Number));
      expect(restarted.getRecoveryFailureKind(sessionId)).toBe('model-unavailable');
    } else {
      token = coordinator.restoreNetworkRecovery(sessionId, { kind: 'queue-head', item, error }, 0)!;
    }
    expect(coordinator.armNetworkRecoveryWait(sessionId, token, expiresAt, 'network')).toBe(true);
    expect(h.service.restore(sessionId, token, {
      reason: 'network', firstFailedAt: now, expiresAt, onlineAttempts: 0, agentDeviceId: null,
    })).toBe(true);
    expect(settle).not.toHaveBeenCalled();
    await h.advanceBy(NETWORK_RECOVERY_MAX_WAIT_MS);
    wiring.cancel(sessionId, token);
    expect(settle).toHaveBeenCalledExactlyOnceWith(sessionId);
    expect(settle).toHaveReturnedWith(stage === 'runtime' ? lease : item.clientId);
    expect(coordinator.leaseTerminalFailureRecovery(sessionId)).toBeNull();
    expect(coordinator.getProjection(sessionId)).toMatchObject({ error, networkRecoveryWait: null });
    h.service.dispose();
  });

  it.each(['ready', 'invalid'] as const)('restores only the stopped remote error on restart (route %s)', async route => {
    const coordinator = new AgentInputCoordinator(createCoordinatorDeps());
    const sessionId = 'stopped-remote-read';
    const error = 'Check the other computer before continuing manually.';
    const record = { id: 'wait', sessionId, error, autoResumeStoppedAt: 2, savedAt: 1,
      startupInterruptedAt: 1, route: 'original', remoteRead: { readOutcome: 'unresolved-request' } };
    const restore = vi.fn();
    const wiring = loadNetworkRecoverySettingsWiring({
      agentInputCoordinatorHolder: coordinator, activeOwnerScopeKey: () => 'owner',
      savedNetworkRecoveryWaits: new Map(), app: { isPackaged: true }, networkRecoverySuspended: false,
      networkRecoveryStore: { readAll: () => [record] }, isSavedNetworkRecoveryWaitValid: async () => false,
      getSessionRowSnapshot: async () => ({ status: 'active', activeTurnStartedAt: 1 }),
      usageLimitSavedRoute: () => 'original', remoteRunRecoveryRoute: () => route, networkRecoveryAutoResume: { restore },
    });
    await wiring.restoreSavedNetworkRecoveryWait(sessionId);
    expect(coordinator.getProjection(sessionId)).toMatchObject({
      error: route === 'ready' ? error : null, pendingQueue: [], networkRecoveryWait: null,
    });
    expect(restore).not.toHaveBeenCalled();
  });

  it.each([
    { outcome: 'completed', streamItem: { t: 'event', event: { type: 'done' } }, wakeResult: 'superseded' },
    { outcome: 'ended', streamItem: { t: 'closed', reason: 'controller-gone' }, wakeResult: 'resumed' },
    { outcome: 'revoked', streamItem: { t: 'closed', reason: 'access-revoked' }, wakeResult: 'no-progress' },
    { outcome: 'manual', streamItem: { t: 'request', requestId: 'aaaaaaaa-1234-4234-8234-123456789012',
      request: { type: 'interaction', request: { question: 'Continue?' } } }, wakeResult: 'superseded' },
  ])('preserves the remote read outcome ($outcome) when sleep holds recovery mid-read', async ({ outcome, streamItem, wakeResult }) => {
    const sessionId = 'remote-read-during-sleep';
    const token = 1;
    const remoteRead = {
      runId: '12345678-1234-4234-8234-123456789012', cursor: 0,
      nativeId: 'native', deviceId: 'remote-host', target: 'remote-host',
    };
    const record = {
      id: 'wait', remoteRead, startupInterruptedAt: 1, expiresAt: Date.now() + 60_000,
      item: makeQueuedItem('startup-continue'),
    };
    const bytes = Buffer.from(JSON.stringify(streamItem) + '\n');
    let slept = false;
    const poll = vi.fn()
      .mockResolvedValueOnce({ runs: [] })
      .mockImplementationOnce(async () => {
        slept = true;
        return { runs: [{ runId: remoteRead.runId, cursor: bytes.length, data: bytes.toString('base64'),
          ...(outcome === 'manual' ? {} : { done: true }) }] };
      })
      .mockResolvedValue({ runs: [{
        runId: remoteRead.runId, cursor: bytes.length, done: true, missing: outcome === 'revoked',
      }] });
    const take = vi.fn(async () => true);
    const save = vi.fn(async () => true);
    const discardRemoteReadRecovery = vi.fn();
    const continueAfterNetworkRecovery = vi.fn(async () => 'resumed');
    const settleInterruptedRemoteSchedule = vi.fn();
    const markSessionTurnEndedDurable = vi.fn(async () => true);
    const persistRemoteReadMessages = vi.fn(async ({ checkpoint }) => checkpoint);
    const wake = createStartupNetworkWake({
      activeOwnerScopeKey: () => 'owner', networkRecoverySuspended: false,
      agentInputCoordinatorHolder: {
        isNetworkRecoveryWaitCurrent: () => true, discardRemoteReadRecovery, continueAfterNetworkRecovery,
      },
      savedNetworkRecoveryWaits: new Map([[sessionId, { token, record }]]),
      isSavedNetworkRecoveryWaitValid: async () => true,
      isLocalSleepWait: () => true, isSleepWorkHeld: () => slept,
      remoteRunReaders: new WeakMap(), createRemoteRunReader,
      remoteAgentInvoker: () => poll, remoteBackgroundInvoke: vi.fn(),
      networkRecoveryStore: { take, save }, pendingSchedulerAutoResumeRunBySession: new Map(),
      getSchedulerIfInitialized: () => ({}), schedulerQueueBridgeHolder: {}, orcaInterAgentDispatcherHolder: {},
      resumeInterruptedScheduleRun: async () => null,
      getSessionRowSnapshot: async () => ({ agentKind: 'cc', agentDeviceId: 'remote-host', sdkSessionId: 'native' }),
      parseProviderShareAgentDeviceId: () => null,
      isPluginEngineKind: () => false, dbToMakerAgentKind: () => 'claude-code',
      persistRemoteReadMessages, markSessionTurnEndedDurable, settleInterruptedRemoteSchedule,
    });
    const info = { reason: NETWORK_RECOVERY_AUTO_RESUME_REASON, attempt: 1, maxAttempts: 1, sessionTotal: 0 };

    await expect(wake(sessionId, token, info, Date.now())).resolves.toBe('capacity-wait');
    await expect(wake(sessionId, token, info, Date.now())).resolves.toBe('capacity-wait');
    expect(take).not.toHaveBeenCalled();
    expect(discardRemoteReadRecovery).not.toHaveBeenCalled();
    expect(continueAfterNetworkRecovery).not.toHaveBeenCalled();

    slept = false;
    await expect(wake(sessionId, token, info, Date.now())).resolves.toBe(wakeResult);
    expect(poll).toHaveBeenCalledTimes(2);
    if (outcome === 'manual') {
      const error = expect.stringContaining('continuing manually');
      expect(save).toHaveBeenLastCalledWith(expect.objectContaining({
        autoResumeStoppedAt: expect.any(Number), error, remoteRead: expect.objectContaining({ cursor: 0, readOutcome: 'unresolved-request' }),
      }), expect.any(Function));
      expect(discardRemoteReadRecovery).toHaveBeenCalledExactlyOnceWith(sessionId, token, error, { resumeQueue: false });
      expect(settleInterruptedRemoteSchedule).toHaveBeenCalledExactlyOnceWith(record, error);
      expect(take).not.toHaveBeenCalled();
    } else {
      expect(take).toHaveBeenCalledTimes(outcome === 'revoked' ? 0 : 1);
      if (outcome === 'completed') {
        expect(discardRemoteReadRecovery).toHaveBeenCalledExactlyOnceWith(sessionId, token, true, { resumeQueue: false });
      } else {
        expect(discardRemoteReadRecovery).not.toHaveBeenCalled();
      }
      expect(settleInterruptedRemoteSchedule).toHaveBeenCalledTimes(outcome === 'completed' ? 1 : 0);
    }
    expect(continueAfterNetworkRecovery).toHaveBeenCalledTimes(outcome === 'ended' ? 1 : 0);
  });

  it('does not settle or clear a completed remote run until its recovered messages are saved', async () => {
    const sessionId = 'remote-completion';
    const token = 1;
    const remoteRead = {
      runId: '12345678-1234-4234-8234-123456789012', cursor: 0,
      nativeId: 'native', deviceId: 'remote-host', target: 'remote-host',
    };
    const record = { id: 'wait', remoteRead, startupInterruptedAt: 1 };
    const entries = [
      { t: 'event', event: { type: 'text', data: { text: 'Recovered answer', isFinal: true } } },
      { t: 'event', event: { type: 'done' } },
    ];
    const bytes = Buffer.from(entries.map(entry => JSON.stringify(entry) + '\n').join(''));
    const poll = vi.fn(async () => ({ runs: [{
      runId: remoteRead.runId, cursor: bytes.length, data: bytes.toString('base64'), done: true,
    }] }));
    const effects: string[] = [];
    const persistRemoteReadMessages = vi.fn(async ({ checkpoint, events }) => {
      expect(events).toHaveLength(1);
      effects.push('messages');
      return checkpoint;
    }).mockRejectedValueOnce(new Error('Storage unavailable'));
    const wake = createStartupNetworkWake({
      activeOwnerScopeKey: () => 'owner', networkRecoverySuspended: false,
      agentInputCoordinatorHolder: { isNetworkRecoveryWaitCurrent: () => true,
        discardRemoteReadRecovery: () => { effects.push('discard'); } },
      savedNetworkRecoveryWaits: new Map([[sessionId, { token, record }]]),
      isSavedNetworkRecoveryWaitValid: async () => true,
      isLocalSleepWait: () => true,
      remoteRunReaders: new WeakMap(), createRemoteRunReader,
      remoteAgentInvoker: () => poll, remoteBackgroundInvoke: vi.fn(),
      getSchedulerIfInitialized: () => ({}), schedulerQueueBridgeHolder: {}, orcaInterAgentDispatcherHolder: {},
      networkRecoveryStore: {
        save: async () => { effects.push('checkpoint'); return true; },
        take: async () => { effects.push('take'); return true; },
      },
      getSessionRowSnapshot: async () => ({ agentKind: 'cc', agentDeviceId: 'remote-host', sdkSessionId: 'native' }),
      parseProviderShareAgentDeviceId: () => null,
      isPluginEngineKind: () => false, dbToMakerAgentKind: () => 'claude-code',
      persistRemoteReadMessages,
      settleInterruptedRemoteSchedule: async () => { effects.push('schedule'); },
      markSessionTurnEndedDurable: async () => { effects.push('turn'); return true; },
      releaseInterruptedRemoteRead: () => { effects.push('release'); },
    });
    const info = { reason: NETWORK_RECOVERY_AUTO_RESUME_REASON, attempt: 1, maxAttempts: 1, sessionTotal: 0 };

    await expect(wake(sessionId, token, info, Date.now())).resolves.toBe('capacity-wait');
    expect(effects).toEqual([]);
    await expect(wake(sessionId, token, info, Date.now())).resolves.toBe('superseded');
    expect(effects).toEqual(['messages', 'checkpoint', 'schedule', 'turn', 'take', 'release', 'discard']);
    expect(poll).toHaveBeenCalledTimes(2);
  });

  it.each(['owner', 'permission', 'storage'] as const)('logs a redacted reason when remote read recovery is rejected by %s', async rejection => {
    const source = readFileSync(new URL('../register.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    const start = source.indexOf('export function recordRemoteReadInterrupted(');
    const end = source.indexOf('export function clearRemoteReadInterruption(', start);
    const code = transpileModule(source.slice(start, end).replace('export function', 'function')
      + '\nreturn recordRemoteReadInterrupted;', { compilerOptions: { target: ScriptTarget.ES2022 } }).outputText;
    const log = vi.fn();
    const persist = vi.fn(async () => { throw new Error('private workspace path'); });
    const pending = new Set<Promise<unknown>>();
    const active = { clientId: 'input' };
    const ports = {
      agentInputCoordinatorHolder: {
        activeTurnRecoveryOwner: (_id: string, reject: (reason: string) => void) => {
          if (rejection !== 'owner') return active;
          reject('pending-user-input');
          return null;
        },
        isCurrentTurnRecoveryOwner: () => true,
        remoteReadSchedulerOrigin: () => undefined,
      },
      log: { info: log },
      isAppSessionBoundaryPending: () => false,
      readInterruptedTurnAutoResumeSettings: () => ({ enabled: rejection !== 'permission' }),
      isSessionSharedTaskActive: () => false,
      randomUUID: () => 'entry',
      activeOwnerScopeKey: () => 'account',
      interruptedRemoteReads: new Map(),
      networkRecoverySuspended: false,
      getSessionRowSnapshot: async () => ({ status: 'active', workingDir: '/private', activeTurnStartedAt: 1 }),
      remoteRunRecoveryRoute: () => 'ready',
      isStartupInterruptedSessionEligible: async () => true,
      buildStartupContinueQueuedItem: () => makeQueuedItem('continuation'),
      CONTINUE_AFTER_REMOTE_RUN_ENDED_PROMPT,
      REMOTE_RUN_ENDED_REASON,
      NETWORK_RECOVERY_MAX_WAIT_MS,
      networkRecoveryStore: { save: persist },
      usageLimitSavedRoute: () => 'route',
      pendingNetworkRecoveryQuitSnapshots: pending,
    };
    const record = new Function(...Object.keys(ports), code)(...Object.values(ports));
    expect(record('session-private', { runId: 'run-1234-private' })).toBe(rejection === 'storage');
    await Promise.all(pending);
    expect(persist).toHaveBeenCalledTimes(rejection === 'storage' ? 1 : 0);
    expect(log).toHaveBeenCalledExactlyOnceWith('remote read recovery declined', {
      sessionRef: 'session-', runRef: 'run-1234',
      reason: { owner: 'pending-user-input', permission: 'automatic-recovery-disabled', storage: 'checkpoint-persistence-failed' }[rejection],
    });
  });

  it.each(['same route', 'changed member', 'changed executor', 'changed native session', 'sleep before claim'] as const)(
    'waits after a long sleep to resume an ordinary shared Claude Code turn: %s', async placement => {
    const sessionId = 'ordinary-shared-claude';
    const shareId = 'share-claude';
    const agentDeviceId = `share:${shareId}`;
    const target = providerShareHostPeer(shareId, 'host-mac');
    const share = { shareId, memberId: 'member-1', hostDeviceId: 'host-mac', providerId: 'provider-1', status: 'active' } as ProviderShareReceived;
    const run = { runId: '12345678-1234-4234-8234-123456789012', cursor: 0, nativeId: 'native-1',
      deviceId: agentDeviceId, target, shareIdentity: remoteReadShareIdentity(share) };
    const item = makeQueuedItem('original-turn', 'Run the next step');
    item.createOpts = { ...item.createOpts, agentKind: 'claude-code', agentDeviceId };
    const dispatched = vi.fn();
    const wait = vi.fn();
    const coordinator = new AgentInputCoordinator(createCoordinatorDeps({
      getAgentKind: () => 'claude-code',
      getSdkSessionId: async () => run.nativeId,
      sendToAgent: async (_id, wire, options, sendOptions) => {
        await sendOptions.persistUserMessage?.onPersisted?.(sendOptions.signal);
        dispatched(wire, readRemoteRunResume(options));
        return { kind: 'session-dispatch', source: 'test', dispatched: true };
      },
      onNetworkRecoverableError: wait,
      providerGroupSwitchCandidate: () => 'unavailable',
    }));
    await coordinator.enqueue(sessionId, item);
    await vi.waitFor(() => expect(dispatched).toHaveBeenCalledOnce());
    const now = Date.now();
    const row = { id: sessionId, source: 'desktop', status: 'active', agentDeviceId, sdkSessionId: run.nativeId,
      activeTurnStartedAt: now - 10 * 60_000 };
    coordinator.onTurnEvent(sessionId, 'error', 'Remote agent stream closed (missing)', { reason: REMOTE_RUN_ENDED_REASON });
    coordinator.onTurnEvent(sessionId, 'done');
    expect(wait).toHaveBeenCalledOnce();
    const token = wait.mock.calls[0][3] as number;
    const record: SavedNetworkRecoveryWait = {
      ...coordinator.snapshotNetworkRecovery(sessionId, token)!,
      sessionId, id: 'wait', route: 'route', endedRemoteRun: run,
      reason: 'remote-device', agentDeviceId: target, savedAt: now, firstFailedAt: now,
      expiresAt: now + NETWORK_RECOVERY_MAX_WAIT_MS, onlineAttempts: 0,
    };
    expect(coordinator.armNetworkRecoveryWait(sessionId, token, record.expiresAt, record.reason)).toBe(true);
    let available = false;
    const unavailable = '[REMOTE_AGENT_SHARE_UNAVAILABLE] the shared provider is not available right now';
    const currentShare = () => available && placement === 'changed member' ? { ...share, memberId: 'different-member' } : share;
    const activePeer = () => available && placement === 'changed executor'
      ? { target: providerShareHostPeer(shareId, 'different-host') }
      : null;
    let canClaim = true;
    const take = vi.fn(async () => true);
    const save = vi.fn(async () => true);
    const continueRecovery = coordinator.continueAfterNetworkRecovery.bind(coordinator);
    vi.spyOn(coordinator, 'continueAfterNetworkRecovery').mockImplementation((...args) => {
      if (placement === 'sleep before claim') canClaim = false;
      return continueRecovery(...args);
    });
    const refresh = vi.fn(async () => target);
    const wake = createStartupNetworkWake({
      activeOwnerScopeKey: () => 'owner', agentInputCoordinatorHolder: coordinator, networkRecoverySuspended: false,
      networkRecoveryAutoResume: { probeWaitingConnectivity: async () => true, canContinueEndedRun: () => canClaim },
      savedNetworkRecoveryWaits: new Map([[sessionId, { token, record }]]),
      isSavedNetworkRecoveryWaitValid: async () => true,
      getSessionRowSnapshot: async () => row, pendingSchedulerAutoResumeRunBySession: new Map(),
      isLocalSleepWait: () => true, networkRecoveryStore: { take, save },
      parseProviderShareAgentDeviceId: () => shareId, parseProviderSharePeer,
      findReceivedShare: currentShare, findReceivedShareForExecution: () => available ? currentShare() : null,
      remoteReadShareIdentity, liveDirectGuestSession: activePeer,
      resolveRemoteAgentTarget: () => { if (!available) throw new Error(unavailable); return target; },
      PROVIDER_SHARE_UNAVAILABLE_MESSAGE: unavailable, resolveRemoteAgentTargetWhenReady: refresh,
    });
    const info = { reason: NETWORK_RECOVERY_AUTO_RESUME_REASON, attempt: 1, maxAttempts: 1, sessionTotal: 0 };
    await expect(wake(sessionId, token, info, Date.now())).resolves.toBe('capacity-wait');
    expect(refresh).toHaveBeenCalledExactlyOnceWith(agentDeviceId, { retryDirectory: true });
    expect(take).not.toHaveBeenCalled();
    expect(dispatched).toHaveBeenCalledOnce();

    available = true;
    if (placement === 'changed native session') row.sdkSessionId = 'different-native-id';
    if (placement === 'sleep before claim') {
      await expect(wake(sessionId, token, info, Date.now())).resolves.toBe('capacity-wait');
      expect(save).toHaveBeenCalledExactlyOnceWith(record, expect.any(Function));
      expect(dispatched).toHaveBeenCalledOnce();
      expect(coordinator.isNetworkRecoveryWaitCurrent(sessionId, token)).toBe(true);
      return;
    }
    const unchanged = placement === 'same route';
    await expect(wake(sessionId, token, info, Date.now())).resolves.toBe(unchanged ? 'resumed' : 'no-progress');
    if (!unchanged) {
      expect(take).not.toHaveBeenCalled();
      expect(dispatched).toHaveBeenCalledOnce();
    } else {
      await vi.waitFor(() => expect(dispatched).toHaveBeenCalledTimes(2));
      expect(dispatched).toHaveBeenLastCalledWith(
        expect.objectContaining({ content: CONTINUE_AFTER_REMOTE_RUN_ENDED_PROMPT }), { ...run, sessionId },
      );
      await expect(wake(sessionId, token, info, Date.now())).resolves.toBe('superseded');
      expect(dispatched).toHaveBeenCalledTimes(2);
      expect(take).toHaveBeenCalledOnce();
    }
  });
  it.each([
    { at: 'arm', message: 'ECONNREFUSED' },
    { at: 'wake', message: 'Overloaded', errorStatus: 529 },
    { at: 'restart', message: 'Quota exceeded', errorStatus: 429 },
  ])('honors disabled interrupted-turn recovery at sleep recovery $at', async ({ at, message, errorStatus }) => {
    const sessionId = 'local-sleep-session';
    const item = makeQueuedItem('failed-input');
    const events = new EventEmitter();
    const tracker = createSleepAware({
      platform: 'darwin', mode: 'enforce', now: () => Date.now(), getSystemIdleTime: () => 600,
      startSampling: () => () => {}, log: () => {},
      subscribe(event, listener) {
        events.on(event, listener);
        return () => { events.off(event, listener); };
      },
    });
    const send = vi.fn();
    const surfaceSuppressedError = vi.fn();
    const saveWait = vi.fn(async () => true);
    const saved: SavedNetworkRecoveryWait[] = [];
    const activeWaits = new Map<string, { token: number; record: SavedNetworkRecoveryWait }>();
    let enabled = at === 'wake';
    let armed: Promise<boolean> | undefined;
    const coordinator = new AgentInputCoordinator(createCoordinatorDeps({
      shouldHoldTurnForSleep: () => tracker.isHeld(),
      onNetworkRecoverableError: (id, signals, _item, token, sleepHeld) => {
        armed = h.service.onRecoverableError(id, signals, token, sleepHeld);
      },
      sendToAgent: async (_id, wire, _opts, opts) => {
        await opts.persistUserMessage?.onPersisted?.(opts.signal);
        send(wire);
        return { kind: 'session-dispatch', source: 'test', dispatched: true };
      },
    }));
    const h = createHarness({
      sleepGate: { isHeld: tracker.isHeld, subscribeAwake: () => () => {} },
      isEligible: (...args) => wiring.isEligible(...args),
      isCurrent: (id, token) => coordinator.isNetworkRecoveryWaitCurrent(id, token),
      arm: vi.fn((id, token, expiresAt, reason) => coordinator.armNetworkRecoveryWait(id, token, expiresAt, reason)),
      cancel: (...args) => wiring.cancel(...args),
      probeConnectivity: vi.fn(async () => true),
      saveWait,
    });
    const wiring = loadNetworkRecoverySettingsWiring({
      readInterruptedTurnAutoResumeSettings: () => ({ enabled }),
      savedNetworkRecoveryWaits: activeWaits,
      activeOwnerScopeKey: () => 'owner',
      agentInputCoordinatorHolder: coordinator,
      getSessionRowSnapshot: async () => ({ status: 'active' }),
      parseOrcaRemoteLead: () => null,
      isSessionSharedTaskActive: () => false,
      isLocalSleepExecution,
      getSelfDeviceId: () => null,
      goalOwnsUsageLimitProbe: undefined,
      app: { isPackaged: true },
      networkRecoverySuspended: false,
      networkRecoveryStore: { readAll: () => saved },
      isSavedNetworkRecoveryWaitValid: async () => true,
      networkRecoveryAutoResume: h.service,
      autoResumeBookkeeping: { surfaceSuppressedError },
    });
    const restore = vi.spyOn(h.service, 'restore');
    try {
      if (at === 'restart') {
        const now = h.getNow();
        saved.push({
          id: 'persisted-wait', sessionId, kind: 'active-turn', item, error: message, sleepHeld: true,
          route: 'local', reason: 'network', agentDeviceId: null, savedAt: now, firstFailedAt: now,
          expiresAt: now + NETWORK_RECOVERY_MAX_WAIT_MS, onlineAttempts: 0,
        });
        await wiring.restoreSavedNetworkRecoveryWait(sessionId);
        expect(restore).not.toHaveBeenCalled();
      } else {
        await coordinator.enqueue(sessionId, item);
        await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
        events.emit('suspend');
        expect(tracker.isHeld()).toBe(true);
        coordinator.onTurnEvent(sessionId, 'error', message, { errorStatus });
        expect(armed).toBeDefined();
        expect(await armed).toBe(at === 'wake');
        if (at === 'arm') {
          expect(h.deps.arm).not.toHaveBeenCalled();
          expect(saveWait).not.toHaveBeenCalled();
        } else {
          expect(h.service.waitingCount).toBe(1);
          enabled = false;
        }
      }
      events.emit('resume');
      events.emit('unlock-screen');
      expect(tracker.isHeld()).toBe(false);
      h.service.notifyNetworkChanged('system-resume');
      await h.advanceBy(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS + NETWORK_RECOVERY_STAGGER_STEP_MS);
      expect(h.service.waitingCount).toBe(0);
      expect(h.deps.continueSession).not.toHaveBeenCalled();
      expect(send).toHaveBeenCalledTimes(at === 'restart' ? 0 : 1);
      expect(coordinator.isSleepRecoveryPending(sessionId)).toBe(false);
      expect(coordinator.getProjection(sessionId)).toMatchObject({ error: message, networkRecoveryWait: null });
      if (at !== 'restart') expect(surfaceSuppressedError).toHaveBeenCalledExactlyOnceWith(sessionId, { force: true });
    } finally {
      tracker.dispose();
      h.service.dispose();
    }
  });

  it.each([
    ['online', 'restore'], ['offline', 'restore'],
    ['online', 'stop'], ['offline', 'stop'],
    ['online', 'execution-pause'], ['offline', 'execution-pause'],
  ] as const)('keeps startup and queued turns ordered with a %s startup and %s queue', async (connectivity, pause) => {
    const sessionId = 'interrupted-with-tail';
    const tail = { ...makeQueuedItem('tail', 'follow-up input'), hostAcceptedAtMs: Date.now() };
    const dispatched = vi.fn();
    const coordinator = new AgentInputCoordinator(createCoordinatorDeps({
      loadQueueSnapshot: async () => [tail],
      sendToAgent: async (_id, wire, _createOpts, options) => {
        await options.persistUserMessage?.onPersisted?.(options.signal);
        dispatched(wire);
        return { kind: 'session-dispatch', source: 'test', dispatched: true };
      },
    }));
    await coordinator.ensureQueueRestored(sessionId);
    if (pause === 'stop') coordinator.stop(sessionId, { keepQueue: true, pauseQueue: true, resumeOnUserInput: true });
    if (pause === 'execution-pause') coordinator.setExecutionPaused(sessionId, true);

    const saved = new Map<string, SavedNetworkRecoveryWait>();
    let token: number | null = null;
    const row = { id: sessionId, source: 'desktop', status: 'active', workingDir: '/tmp/project', model: 'gpt-5', activeTurnStartedAt: 5_000 };
    const noteDispatchStarting = vi.fn();
    const bindings = {
      agentInputCoordinatorHolder: coordinator, activeOwnerScopeKey: () => 'owner', networkRecoverySuspended: false,
      sessionTurnActivityTracker: { isSessionInTurn: () => false },
      hasSavedOrActiveUsageLimitWait: () => false, hasSavedOrActiveNetworkRecoveryWait: () => false,
      getSessionRowSnapshot: async () => row, parseOrcaRemoteLead: () => null,
      readHostAutoContinueInterruption, startupAutoContinuePending: { noteDispatchStarting },
      isSessionSharedTaskActive: () => false, goalOwnsUsageLimitProbe: undefined,
      randomUUID: () => 'startup-continue', CONTINUE_AFTER_APP_EXIT_PROMPT, startupContinueQueuedItem,
      usageLimitSavedRoute: () => 'route',
      NETWORK_RECOVERY_MAX_WAIT_MS, savedNetworkRecoveryWaits: saved,
      networkRecoveryStore: { save: async (record: SavedNetworkRecoveryWait, isCurrent: () => boolean) => {
        if (!isCurrent()) return false;
        saved.set(sessionId, record);
        return true;
      } },
      restoreSavedNetworkRecoveryWait: async () => {
        const record = saved.get(sessionId)!;
        token = coordinator.restoreNetworkRecovery(sessionId, record, coordinator.getGeneration(sessionId));
        expect(token).not.toBeNull();
        expect(coordinator.armNetworkRecoveryWait(sessionId, token!, record.expiresAt, 'network')).toBe(true);
      },
      schedulerQueueBridgeHolder: {}, orcaInterAgentDispatcherHolder: {}, resumeInterruptedScheduleRun: async () => null,
    };
    const entry = loadStartupInterruptedEntry(bindings);
    expect(await entry[connectivity](sessionId)).toBe(pause === 'restore');
    if (connectivity === 'online' && pause === 'restore') {
      expect(noteDispatchStarting).toHaveBeenCalledExactlyOnceWith(sessionId, row.activeTurnStartedAt);
    } else {
      expect(noteDispatchStarting).not.toHaveBeenCalled();
    }
    if (pause === 'restore') {
      if (connectivity === 'offline') {
        expect(saved.get(sessionId)?.startupInterruptedAt).toBe(row.activeTurnStartedAt);
        expect(dispatched).not.toHaveBeenCalled();
        expect(await coordinator.continueAfterNetworkRecovery(sessionId, token!, {
          reason: NETWORK_RECOVERY_AUTO_RESUME_REASON, attempt: 1, maxAttempts: NETWORK_RECOVERY_MAX_ONLINE_ATTEMPTS, sessionTotal: 0,
        })).toBe('resumed');
      }
      await vi.waitFor(() => expect(dispatched).toHaveBeenCalledOnce());
      expect(JSON.stringify(dispatched.mock.calls[0])).toContain(CONTINUE_AFTER_APP_EXIT_PROMPT);
      expect(coordinator.getProjection(sessionId)).toMatchObject({ queuePaused: true, pendingQueue: [{ clientId: tail.clientId }] });
      coordinator.onTurnEvent(sessionId, 'done');
      await vi.waitFor(() => expect(dispatched).toHaveBeenCalledTimes(2));
      expect(JSON.stringify(dispatched.mock.calls[1])).toContain(tail.text);
      expect(coordinator.getProjection(sessionId).queuePaused).toBe(false);
    } else {
      expect(dispatched).not.toHaveBeenCalled();
      expect(saved.size).toBe(0);
      expect(coordinator.getProjection(sessionId)).toMatchObject({ queuePaused: true, pendingQueue: [{ clientId: tail.clientId }] });
    }
  });

  it.each([
    'local',
    'local remote-provider online',
    'local remote-provider offline',
    'local shared-provider reachable',
    'local shared-provider unreachable',
    'held after enqueue',
    'user took over',
    'rejected',
    'other computer',
    'ended team',
    'queued input',
    'crash-restored Lead input',
    'user-paused Lead input',
    'queued startup continuation',
  ] as const)('classifies startup continuation through the Lead: %s', async (placement) => {
    const sessionId = 'interrupted-worker';
    const dispatched = vi.fn();
    const hasLeadInput = placement === 'crash-restored Lead input' || placement === 'user-paused Lead input';
    const leadOrigin = { kind: 'orca' as const, senderLabel: 'Lead', senderSessionId: 'lead' };
    const leadInput: AgentInputQueuedMessage = {
      ...makeQueuedItem('lead-input', 'new instruction from Lead'),
      origin: { ...leadOrigin, displayText: 'new instruction from Lead' },
    };
    const laterInput = { ...makeQueuedItem('later-input', 'later input'), hostAcceptedAtMs: Date.now() };
    const queuedContinuation: AgentInputQueuedMessage = {
      ...makeQueuedItem('previous-continue', CONTINUE_AFTER_APP_EXIT_PROMPT),
      origin: { ...leadOrigin, displayText: CONTINUE_AFTER_APP_EXIT_PROMPT },
    };
    const coordinator = new AgentInputCoordinator(createCoordinatorDeps({
      loadQueueSnapshot: async () => hasLeadInput
        ? { items: [leadInput, laterInput], orcaReportsStopped: false, queuePausedByUser: placement === 'user-paused Lead input' }
        : placement === 'queued startup continuation' ? [queuedContinuation, leadInput]
        : placement === 'queued input' ? [makeQueuedItem('tail', 'follow-up input')] : [],
      sendToAgent: async (_id, wire, _createOpts, options) => {
        await options.persistUserMessage?.onPersisted?.(options.signal);
        dispatched(wire);
        return { kind: 'session-dispatch', source: 'test', dispatched: true };
      },
    }));
    let owner = 'owner';
    const row = {
      id: sessionId, source: 'desktop', status: 'active', workingDir: '/tmp/project', model: 'gpt-5',
      activeTurnStartedAt: 5_000, orcaRole: 'worker',
    };
    const worker = {
      sessionId,
      executionDevice: placement === 'other computer' ? { deviceId: 'mac-mini' } : null,
      session: {
        agentDeviceId: placement === 'local remote-provider online' || placement === 'local remote-provider offline'
          ? 'provider-mac'
          : placement === 'local shared-provider reachable' || placement === 'local shared-provider unreachable'
            ? 'share:shared-openai'
            : null,
      },
    };
    const noteDispatchStarting = vi.fn();
    let assertWorkerCurrent: (() => Promise<void>) | undefined;
    const dispatchWorkerTask = vi.fn(async (params: { hostContinuation: (item: AgentInputQueuedMessage) => boolean }, assertCurrent: () => Promise<void>) => {
      assertWorkerCurrent = assertCurrent;
      await assertCurrent();
      if (placement === 'rejected') return { dispatched: false };
      if (placement === 'user took over') {
        const generation = coordinator.getGeneration(sessionId);
        coordinator.enqueue(sessionId, makeQueuedItem('user', 'replacement input'));
        expect(coordinator.getGeneration(sessionId)).toBe(generation);
        await expect(assertCurrent()).rejects.toThrow('superseded');
      }
      const queued = params.hostContinuation({
        ...makeQueuedItem('startup-continue', CONTINUE_AFTER_APP_EXIT_PROMPT),
        origin: { ...leadOrigin, displayText: CONTINUE_AFTER_APP_EXIT_PROMPT },
      });
      return { dispatched: false, queued, queueHeld: placement === 'held after enqueue' };
    });
    const saved = new Map<string, SavedNetworkRecoveryWait>();
    const entry = loadStartupInterruptedEntry({
      agentInputCoordinatorHolder: coordinator, activeOwnerScopeKey: () => owner, networkRecoverySuspended: false,
      isAppSessionBoundaryPending: () => false,
      sessionTurnActivityTracker: { isSessionInTurn: () => false },
      hasSavedOrActiveUsageLimitWait: () => false, hasSavedOrActiveNetworkRecoveryWait: () => false,
      getSessionRowSnapshot: async () => row, parseOrcaRemoteLead: () => null,
      readHostAutoContinueInterruption, startupAutoContinuePending: { noteDispatchStarting },
      isSessionSharedTaskActive: () => false, goalOwnsUsageLimitProbe: undefined,
      isStartupResumableBotSession,
      getWorkerLink: async () => ({ workerSessionId: sessionId, leadSessionId: 'lead' }),
      listWorkersByLead: async () => (placement === 'ended team' ? [] : [worker]),
      orcaTeamService: { dispatchWorkerTask },
      randomUUID: () => 'startup-continue', CONTINUE_AFTER_APP_EXIT_PROMPT, startupContinueQueuedItem,
      usageLimitSavedRoute: () => 'route',
      NETWORK_RECOVERY_MAX_WAIT_MS, savedNetworkRecoveryWaits: saved,
      networkRecoveryStore: { save: async (record: SavedNetworkRecoveryWait) => { saved.set(sessionId, record); return true; } },
      restoreSavedNetworkRecoveryWait: async () => {},
      schedulerQueueBridgeHolder: {}, orcaInterAgentDispatcherHolder: {}, resumeInterruptedScheduleRun: async () => null,
    });

    expect(await entry.offline(sessionId)).toBe(false);
    expect(saved.size).toBe(0);
    const admitted = placement === 'local'
      || placement === 'local remote-provider online'
      || placement === 'local shared-provider reachable'
      || placement === 'held after enqueue'
      || placement === 'crash-restored Lead input';
    const isWorkerProviderReachable = async (agentDeviceId: string) =>
      (agentDeviceId === 'provider-mac' && placement === 'local remote-provider online')
      || (agentDeviceId === 'share:shared-openai' && placement === 'local shared-provider reachable');
    expect(await entry.online(sessionId, isWorkerProviderReachable)).toBe(admitted);
    if (!admitted) expect(dispatched.mock.calls.flat()).not.toContain(CONTINUE_AFTER_APP_EXIT_PROMPT);
    if (hasLeadInput) {
      const expectedQueue = [{ clientId: leadInput.clientId }, { clientId: laterInput.clientId }];
      if (admitted) {
        await vi.waitFor(() => expect(coordinator.hasActiveDispatchedTurn(sessionId)).toBe(true));
        expect(dispatched).toHaveBeenCalledOnce();
        expect(dispatched.mock.calls[0]?.[0].content).toContain(CONTINUE_AFTER_APP_EXIT_PROMPT);
        expect(dispatched.mock.calls[0]?.[0].content).not.toContain(leadInput.text);
        expect(coordinator.getProjection(sessionId)).toMatchObject({ queuePaused: true, pendingQueue: expectedQueue });
        coordinator.onTurnEvent(sessionId, 'done');
        await vi.waitFor(() => expect(dispatched).toHaveBeenCalledTimes(2));
        expect(dispatched.mock.calls[1]?.[0].content).toBe(leadInput.text);
        await vi.waitFor(() => expect(coordinator.hasActiveDispatchedTurn(sessionId)).toBe(true));
        coordinator.onTurnEvent(sessionId, 'done');
        await vi.waitFor(() => expect(dispatched).toHaveBeenCalledTimes(3));
        expect(dispatched.mock.calls[2]?.[0].content).toBe(laterInput.text);
        expect(coordinator.getProjection(sessionId)).toMatchObject({ queuePaused: false, pendingQueue: [] });
      } else {
        expect(dispatched).not.toHaveBeenCalled();
        expect(coordinator.getProjection(sessionId)).toMatchObject({ queuePaused: true, pendingQueue: expectedQueue });
      }
    }
    if (admitted || placement === 'rejected' || placement === 'user took over') {
      expect(dispatchWorkerTask).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        targetSessionId: sessionId, message: CONTINUE_AFTER_APP_EXIT_PROMPT, hostContinuation: expect.any(Function),
      }), expect.any(Function));
      if (admitted) expect(noteDispatchStarting).toHaveBeenCalledExactlyOnceWith(sessionId, row.activeTurnStartedAt, 'startup-continue');
      else expect(noteDispatchStarting).not.toHaveBeenCalled();
      owner = 'other-account';
      await expect(assertWorkerCurrent!()).rejects.toThrow('superseded');
    } else {
      expect(dispatchWorkerTask).not.toHaveBeenCalled();
      expect(noteDispatchStarting).not.toHaveBeenCalled();
    }
  });

  it.each([
    ['canonical', 'active', null, false, true],
    ['delegation', 'active', null, false, true],
    ['delegation', 'active', null, true, true],
    ['routine', 'active', null, false, true],
    ['channel', 'active', null, false, true],
    ['canonical', 'active', null, true, false],
    ['routine', 'active', null, true, false],
    ['group', 'active', null, false, false],
    ['history', 'active', null, false, false],
    ['delegation', 'paused', null, false, false],
    ['channel', 'active', 123, false, false],
  ] as const)(
    'admits active bot startup roles (%s, status=%s, hidden=%s, shadowed=%s) -> %s',
    async (role, profileStatus, hiddenAt, shadowed, expected) => {
      const sessionId = `bot-${role}`;
      const dispatched = vi.fn();
      const coordinator = new AgentInputCoordinator(createCoordinatorDeps({
        sendToAgent: async (_id, wire) => {
          dispatched(wire);
          return { kind: 'session-dispatch', source: 'test', dispatched: true };
        },
      }));
      const row = {
        id: sessionId, source: 'bot', status: 'active', workingDir: '/tmp/bot', model: 'gpt-5',
        activeTurnStartedAt: 5_000,
      };
      const entry = loadStartupInterruptedEntry({
        agentInputCoordinatorHolder: coordinator, activeOwnerScopeKey: () => 'owner', networkRecoverySuspended: false,
        sessionTurnActivityTracker: { isSessionInTurn: () => false },
        hasSavedOrActiveUsageLimitWait: () => false, hasSavedOrActiveNetworkRecoveryWait: () => false,
        getSessionRowSnapshot: async () => row, parseOrcaRemoteLead: () => null,
        readHostAutoContinueInterruption, startupAutoContinuePending: { noteDispatchStarting: vi.fn() },
        isSessionSharedTaskActive: () => false, goalOwnsUsageLimitProbe: undefined,
        readCompanionFailoverSnapshot: async () => ({ role, profileStatus, hiddenAt, shadowed }),
        isStartupResumableBotSession,
        randomUUID: () => 'startup-continue', CONTINUE_AFTER_APP_EXIT_PROMPT, startupContinueQueuedItem,
        usageLimitSavedRoute: () => 'route',
        NETWORK_RECOVERY_MAX_WAIT_MS, savedNetworkRecoveryWaits: new Map(),
        networkRecoveryStore: { save: async () => true }, restoreSavedNetworkRecoveryWait: async () => {},
        schedulerQueueBridgeHolder: {}, orcaInterAgentDispatcherHolder: {}, resumeInterruptedScheduleRun: async () => null,
      });

      expect(await entry.online(sessionId)).toBe(expected);
      if (expected) {
        await vi.waitFor(() => expect(dispatched).toHaveBeenCalledOnce());
        expect(JSON.stringify(dispatched.mock.calls[0])).toContain(CONTINUE_AFTER_APP_EXIT_PROMPT);
      } else {
        expect(dispatched).not.toHaveBeenCalled();
      }
    },
  );

  it.each(['ready', 'cancelled'] as const)('holds the ACP queue head through account verification: %s', async outcome => {
    const sessionId = 'offline-acp';
    const item = makeQueuedItem('original-input');
    item.createOpts.agentKind = 'acp';
    const sent = vi.fn();
    const coordinator = new AgentInputCoordinator(createCoordinatorDeps({
      sendToAgent: async (_id, _wire, _create, options) => {
        await options.persistUserMessage?.onPersisted?.(options.signal);
        sent();
        return { kind: 'session-dispatch', source: 'test', dispatched: true };
      },
    }));
    const now = Date.now();
    const record: SavedNetworkRecoveryWait = {
      id: 'acp-wait', sessionId, kind: 'queue-head', item, error: 'ETIMEDOUT', reason: 'network',
      firstFailedAt: now, savedAt: now, expiresAt: now + NETWORK_RECOVERY_MAX_WAIT_MS, onlineAttempts: 0, route: 'local',
    };
    const root = mkdtempSync(join(tmpdir(), 'acp-recovery-'));
    dirs.push(root);
    const makeStore = () => createNetworkRecoveryStore({
      filePath: () => join(root, 'waits.json'), scopeKey: () => 'owner',
      log: { info: vi.fn(), warn: vi.fn() },
    });
    const store = makeStore();
    expect(await store.save(record, () => true)).toBe(true);
    const [restored] = makeStore().readAll();
    expect(restored?.item.clientId).toBe(item.clientId);
    const token = coordinator.restoreNetworkRecovery(sessionId, restored!, coordinator.getGeneration(sessionId))!;
    expect(coordinator.armNetworkRecoveryWait(sessionId, token, record.expiresAt, 'network')).toBe(true);
    const saved = new Map([[sessionId, { token, record }]]);
    const take = vi.spyOn(store, 'take');
    const probe = Promise.withResolvers<boolean>();
    const entered = Promise.withResolvers<void>();
    const check = vi.fn().mockResolvedValueOnce(false).mockImplementationOnce(() => { entered.resolve(); return probe.promise; });
    const wake = createStartupNetworkWake({
      activeOwnerScopeKey: () => 'owner', agentInputCoordinatorHolder: coordinator, networkRecoverySuspended: false,
      savedNetworkRecoveryWaits: saved, isSavedNetworkRecoveryWaitValid: async () => true,
      pendingSchedulerAutoResumeRunBySession: new Map(), networkRecoveryStore: store,
      isLocalSleepWait: () => true, isLocalSleepExecution, getSelfDeviceId: () => 'local',
      readSubscriptionRuntimeSession: async () => ({ agentKind: 'acp', providerId: 'acp-plugin:test:harness' }),
      checkBoundPluginAccountForNetworkRecovery: check,
    });
    const info = { reason: NETWORK_RECOVERY_AUTO_RESUME_REASON, attempt: 1, maxAttempts: 3, sessionTotal: 0 } as const;
    expect(await wake(sessionId, token, info, now)).toBe('capacity-wait');
    const retry = wake(sessionId, token, info, now + 1);
    await entered.promise;
    expect(saved.get(sessionId)?.record.item.clientId).toBe('original-input');
    expect(take).not.toHaveBeenCalled();
    expect(sent).not.toHaveBeenCalled();
    if (outcome === 'cancelled') coordinator.cancelNetworkRecoveryWait(sessionId, token);
    probe.resolve(true);
    expect(await retry).toBe(outcome === 'ready' ? 'resumed' : 'superseded');
    if (outcome === 'ready') {
      await vi.waitFor(() => expect(sent).toHaveBeenCalledOnce());
      expect(take).toHaveBeenCalledOnce();
      expect(makeStore().readAll()).toEqual([]);
    } else {
      expect(sent).not.toHaveBeenCalled();
      expect(take).not.toHaveBeenCalled();
    }
  });

  it('rechecks bound ACP account and preserves online attempts when queued createOpts.agentKind drifted to claude-code', async () => {
    const sessionId = 'drifted-offline-acp';
    const item = makeQueuedItem('drifted-acp-input');
    item.createOpts.agentKind = 'claude-code';
    const sent = vi.fn();
    const coordinator = new AgentInputCoordinator(createCoordinatorDeps({
      sendToAgent: async (_id, _wire, _create, options) => {
        await options.persistUserMessage?.onPersisted?.(options.signal);
        sent();
        return { kind: 'session-dispatch', source: 'test', dispatched: true };
      },
    }));
    const root = mkdtempSync(join(tmpdir(), 'acp-drifted-recovery-'));
    dirs.push(root);
    const makeStore = () => createNetworkRecoveryStore({
      filePath: () => join(root, 'waits.json'), scopeKey: () => 'owner',
      log: { info: vi.fn(), warn: vi.fn() },
    });
    const store = makeStore();
    const saved = new Map<string, { token: number; record: SavedNetworkRecoveryWait }>();
    let accountHealthy = false;
    const readSession = vi.fn(async () => ({
      agentKind: 'acp',
      providerId: 'acp-plugin:test:harness',
      agentDeviceId: null,
      remoteHostId: null,
    }));
    const check = vi.fn(async () => accountHealthy);
    const wake = createStartupNetworkWake({
      activeOwnerScopeKey: () => 'owner', agentInputCoordinatorHolder: coordinator, networkRecoverySuspended: false,
      savedNetworkRecoveryWaits: saved, isSavedNetworkRecoveryWaitValid: async () => true,
      pendingSchedulerAutoResumeRunBySession: new Map(), networkRecoveryStore: store,
      isLocalSleepWait: () => true, isLocalSleepExecution, getSelfDeviceId: () => 'local',
      readSubscriptionRuntimeSession: readSession,
      checkBoundPluginAccountForNetworkRecovery: check,
    });
    const h = createHarness({
      probeConnectivity: vi.fn(async () => true),
      isEligible: async () => true,
      isCurrent: (id, token) => coordinator.isNetworkRecoveryWaitCurrent(id, token),
      arm: (id, token, expiresAt, reason) => coordinator.armNetworkRecoveryWait(id, token, expiresAt, reason),
      continueSession: wake,
      cancel: (id, token) => { coordinator.cancelNetworkRecoveryWait(id, token); },
    });
    const now = h.getNow();
    const record: SavedNetworkRecoveryWait = {
      id: 'drifted-acp-wait', sessionId, kind: 'queue-head', item, error: 'ETIMEDOUT', reason: 'network',
      firstFailedAt: now, savedAt: now, expiresAt: now + NETWORK_RECOVERY_MAX_WAIT_MS, onlineAttempts: 0,
      route: JSON.stringify(['acp', 'acp-plugin:test:harness', 'qa-netrec-model', null, null]),
    };
    expect(await store.save(record, () => true)).toBe(true);
    const [restored] = makeStore().readAll();
    const token = coordinator.restoreNetworkRecovery(sessionId, restored!, coordinator.getGeneration(sessionId))!;
    saved.set(sessionId, { token, record: restored! });
    const take = vi.spyOn(store, 'take');
    expect(h.service.restore(sessionId, token, {
      firstFailedAt: record.firstFailedAt, expiresAt: record.expiresAt, onlineAttempts: 0, reason: 'network',
    })).toBe(true);

    for (let pass = 0; pass < NETWORK_RECOVERY_MAX_ONLINE_ATTEMPTS + 1; pass += 1) {
      await h.advanceBy(NETWORK_RECOVERY_PROBE_BACKOFF_MS[0]);
    }
    expect(check).toHaveBeenCalledTimes(NETWORK_RECOVERY_MAX_ONLINE_ATTEMPTS + 1);
    expect(readSession).toHaveBeenCalledTimes(NETWORK_RECOVERY_MAX_ONLINE_ATTEMPTS + 1);
    expect(h.service.waitingCount).toBe(1);
    expect(h.service.getRecoveryBudget(sessionId)?.onlineAttempts).toBe(0);
    expect(sent).not.toHaveBeenCalled();
    expect(take).not.toHaveBeenCalled();
    expect(saved.get(sessionId)?.record.item.clientId).toBe('drifted-acp-input');

    accountHealthy = true;
    await h.advanceBy(NETWORK_RECOVERY_PROBE_BACKOFF_MS[0]);
    await vi.waitFor(() => expect(sent).toHaveBeenCalledOnce());
    expect(take).toHaveBeenCalledOnce();
    expect(makeStore().readAll()).toEqual([]);
    expect(h.service.waitingCount).toBe(0);
  });

  it.each([
    { label: 'non-acp-local', row: { agentKind: 'cc', providerId: 'anthropic' }, isLocalWait: true, sleepHeld: false, errorReason: undefined, expectRead: true },
    { label: 'remote-db-acp', row: { agentKind: 'acp', providerId: 'acp-plugin:test:harness', agentDeviceId: 'remote-peer' }, isLocalWait: true, sleepHeld: false, errorReason: undefined, expectRead: true },
    { label: 'non-local-wait', row: { agentKind: 'acp', providerId: 'acp-plugin:test:harness' }, isLocalWait: false, sleepHeld: false, errorReason: undefined, expectRead: false },
    { label: 'sleep-held', row: { agentKind: 'acp', providerId: 'acp-plugin:test:harness' }, isLocalWait: true, sleepHeld: true, errorReason: undefined, expectRead: false },
    { label: 'remote-run-ended', row: { agentKind: 'acp', providerId: 'acp-plugin:test:harness' }, isLocalWait: true, sleepHeld: false, errorReason: REMOTE_RUN_ENDED_REASON, expectRead: false },
  ] as const)(
    'skips plugin account network-recovery gate appropriately for $label',
    async ({ label, row, isLocalWait, sleepHeld, errorReason, expectRead }) => {
      const sessionId = `skip-acp-check-${label}`;
      const item = makeQueuedItem(`input-${label}`);
      item.createOpts.agentKind = 'claude-code';
      const sent = vi.fn();
      const coordinator = new AgentInputCoordinator(createCoordinatorDeps({
        sendToAgent: async (_id, _wire, _create, options) => {
          await options.persistUserMessage?.onPersisted?.(options.signal);
          sent();
          return { kind: 'session-dispatch', source: 'test', dispatched: true };
        },
      }));
      const now = Date.now();
      const record: SavedNetworkRecoveryWait = {
        id: `wait-${label}`, sessionId, kind: 'queue-head', item, error: 'ETIMEDOUT', reason: 'network',
        ...(sleepHeld ? { sleepHeld: true } : {}),
        ...(errorReason ? { errorReason } : {}),
        firstFailedAt: now, savedAt: now, expiresAt: now + NETWORK_RECOVERY_MAX_WAIT_MS, onlineAttempts: 0, route: 'local',
      };
      const token = coordinator.restoreNetworkRecovery(sessionId, record, coordinator.getGeneration(sessionId))!;
      expect(coordinator.armNetworkRecoveryWait(sessionId, token, record.expiresAt, 'network')).toBe(true);
      const readSession = vi.fn(async () => row);
      const check = vi.fn(async () => false);
      const wake = createStartupNetworkWake({
        activeOwnerScopeKey: () => 'owner', agentInputCoordinatorHolder: coordinator, networkRecoverySuspended: false,
        networkRecoveryAutoResume: { probeWaitingConnectivity: async () => true, canContinueEndedRun: () => true },
        savedNetworkRecoveryWaits: new Map([[sessionId, { token, record }]]),
        isSavedNetworkRecoveryWaitValid: async () => true,
        pendingSchedulerAutoResumeRunBySession: new Map(),
        networkRecoveryStore: { take: vi.fn(async () => true) },
        isLocalSleepWait: () => isLocalWait, isLocalSleepExecution, getSelfDeviceId: () => 'local',
        readSubscriptionRuntimeSession: readSession,
        checkBoundPluginAccountForNetworkRecovery: check,
      });
      const info = { reason: NETWORK_RECOVERY_AUTO_RESUME_REASON, attempt: 1, maxAttempts: 3, sessionTotal: 0 } as const;
      expect(await wake(sessionId, token, info, now)).toBe('resumed');
      await vi.waitFor(() => expect(sent).toHaveBeenCalledOnce());
      expect(check).not.toHaveBeenCalled();
      expect(readSession).toHaveBeenCalledTimes(expectRead ? 1 : 0);
    },
  );

  it.each(['scheduled', 'ordinary', 'cancelled', 'sleep before scheduled claim'] as const)('wakes a startup wait via the scheduler only if it owns the turn: %s', async (mode) => {
    const sessionId = 'startup-task';
    const item = { ...makeQueuedItem('startup-continue'), originalSyntheticTrigger: 'continue' as const };
    const origin = { kind: 'scheduler' as const, scheduleId: 'schedule-1', scheduleName: 'Nightly', runId: 'interrupted-run' };
    const accepted = vi.fn();
    const dispatched = vi.fn();
    const claimed = vi.fn();
    const uiRetry = vi.fn();
    const callbacks = new Map<string, () => Promise<void>>();
    const coordinator = new AgentInputCoordinator(createCoordinatorDeps({
      onAcceptedQueuedMessage: async (_id, queued) => { await callbacks.get(queued.clientId)?.(); },
      onSchedulerQueueHeadRetryClaim: claimed,
      onUiRetry: uiRetry,
      sendToAgent: async (_id, _message, createOpts, options) => {
        await options.persistUserMessage?.onPersisted?.(options.signal);
        dispatched(createOpts.planMode);
        return { kind: 'session-dispatch', source: 'test', dispatched: true };
      },
    }));
    const now = Date.now();
    const record: SavedNetworkRecoveryWait = {
      id: 'wait', sessionId, item, kind: 'queue-head', error: 'Network unavailable after restart',
      ...(mode === 'sleep before scheduled claim' ? { errorReason: REMOTE_RUN_ENDED_REASON } : {}),
      reason: 'network', firstFailedAt: now, expiresAt: now + NETWORK_RECOVERY_MAX_WAIT_MS,
      onlineAttempts: 0, savedAt: now, route: 'route', startupInterruptedAt: now - 1,
    };
    const token = coordinator.restoreNetworkRecovery(sessionId, record, coordinator.getGeneration(sessionId))!;
    expect(coordinator.armNetworkRecoveryWait(sessionId, token, record.expiresAt, 'network')).toBe(true);
    let schedulerReady = false;
    let peerReady = true;
    const save = vi.fn(async () => true);
    const take = vi.fn(async () => true);
    const trackPrompt = vi.fn((_clientId: string, request: SchedulerQueuedPromptRequest) => request.onAccepted);
    let completion: Promise<unknown> | undefined;
    const claim = vi.fn(async (_id: string, enqueue: (request: SchedulerQueuedPromptRequest) => Promise<unknown>) => {
      if (mode === 'ordinary') return null;
      completion = Promise.resolve().then(async () => {
        if (mode === 'cancelled') coordinator.cancelNetworkRecoveryWait(sessionId, token);
        return enqueue({ sessionId, origin, text: '', persistedContent: '', inheritTargetPlanMode: true, onAccepted: accepted });
      });
      return { completion };
    });
    const wake = createStartupNetworkWake({
      activeOwnerScopeKey: () => 'owner', agentInputCoordinatorHolder: coordinator, networkRecoverySuspended: false,
      savedNetworkRecoveryWaits: new Map([[sessionId, { token, record }]]),
      isSavedNetworkRecoveryWaitValid: async () => true, pendingSchedulerAutoResumeRunBySession: new Map(),
      getSchedulerIfInitialized: () => schedulerReady ? {} : null,
      schedulerQueueBridgeHolder: { trackPrompt, releasePrompt: vi.fn() },
      orcaInterAgentDispatcherHolder: {
        registerQueuedOrcaInterAgentAcceptedCallback: (clientId: string, callback: () => Promise<void>) => callbacks.set(clientId, callback),
        discardQueuedOrcaInterAgentAcceptedCallback: (clientId: string) => callbacks.delete(clientId),
      },
      getSessionFsSnapshot: async () => {
        if (mode === 'sleep before scheduled claim') peerReady = false;
        return { planModeEnabled: true };
      },
      markManualSchedulerContinuation,
      networkRecoveryAutoResume: { probeWaitingConnectivity: async () => true, canContinueEndedRun: () => peerReady },
      networkRecoveryStore: { take, save }, resumeInterruptedScheduleRun: claim, log: { warn: vi.fn() },
    });
    const info = { reason: NETWORK_RECOVERY_AUTO_RESUME_REASON, attempt: 1, maxAttempts: NETWORK_RECOVERY_MAX_ONLINE_ATTEMPTS, sessionTotal: 0 } as const;
    expect(await wake(sessionId, token, info, Date.now())).toBe('capacity-wait');
    expect(take).not.toHaveBeenCalled();
    schedulerReady = true;
    if (mode === 'sleep before scheduled claim') {
      expect(await wake(sessionId, token, info, Date.now())).toBe('capacity-wait');
      expect(save).toHaveBeenCalledExactlyOnceWith(record, expect.any(Function));
      expect(coordinator.isNetworkRecoveryWaitCurrent(sessionId, token)).toBe(true);
      expect(callbacks.size).toBe(0);
      expect(dispatched).not.toHaveBeenCalled();
      return;
    }
    expect(await wake(sessionId, token, info, Date.now())).toBe('resumed');
    expect(claim).toHaveBeenCalledOnce();
    expect(take).toHaveBeenCalledOnce();
    if (mode === 'cancelled') {
      await expect(completion).rejects.toThrow('superseded');
      expect(dispatched).not.toHaveBeenCalled();
      expect(trackPrompt).not.toHaveBeenCalled();
    } else {
      await completion;
      await vi.waitFor(() => expect(dispatched).toHaveBeenCalledOnce());
      if (mode === 'scheduled') {
        expect(trackPrompt).toHaveBeenCalledWith(item.clientId, expect.objectContaining({ origin }));
        expect(accepted).toHaveBeenCalledWith(expect.objectContaining({ planMode: true }));
        expect(claimed).toHaveBeenCalledWith(sessionId, item.clientId, origin.runId);
        expect(uiRetry).not.toHaveBeenCalled();
      } else {
        expect(trackPrompt).not.toHaveBeenCalled();
        expect(claimed).not.toHaveBeenCalled();
      }
    }
  });

  it.each(['ordinary', 'worker'] as const)('parks a %s turn before fast retry or model group budget, and restores the sleep wait after restart', async kind => {
    const sid = 'sleep-session';
    const item = makeQueuedItem('sleep-turn', 'long task');
    if (kind === 'worker') item.createOpts.orcaRole = 'worker';
    const onResumableTurnError = vi.fn(() => null);
    const providerGroupSwitchCandidate = vi.fn(() => 'overload' as const);
    const claimExternalAutomaticRecovery = vi.fn(() => true);
    const onNetworkRecoverableError = vi.fn();
    let dispatched = false;
    const coordinator = new AgentInputCoordinator(createCoordinatorDeps({
      shouldHoldTurnForSleep: () => true,
      isResumableTurnErrorCandidate: () => true,
      onResumableTurnError, onNetworkRecoverableError, providerGroupSwitchCandidate, claimExternalAutomaticRecovery,
      sendToAgent: async (_id, _wire, _opts, sendOpts) => {
        await sendOpts?.persistUserMessage?.onPersisted?.(sendOpts.signal);
        dispatched = true;
        return { kind: 'session-dispatch', source: 'test', dispatched: true };
      },
    }));
    await coordinator.enqueue(sid, item);
    await vi.waitFor(() => expect(dispatched).toBe(true));
    await Promise.resolve();
    await Promise.resolve();
    coordinator.onTurnEvent(sid, 'error', 'ECONNREFUSED');
    expect(onNetworkRecoverableError).toHaveBeenCalledTimes(1);
    const token = onNetworkRecoverableError.mock.calls[0][3];
    expect(onNetworkRecoverableError.mock.calls[0][4]).toBe(true);
    expect(onResumableTurnError).not.toHaveBeenCalled();
    expect(providerGroupSwitchCandidate).not.toHaveBeenCalled();
    expect(claimExternalAutomaticRecovery).not.toHaveBeenCalled();
    expect(coordinator.isSleepRecoveryPending(sid, token)).toBe(true);
    const snapshot = coordinator.snapshotNetworkRecovery(sid, token)!;
    expect(snapshot.item.createOpts.orcaRole).toBe(kind === 'worker' ? 'worker' : undefined);
    expect(snapshot.sleepHeld).toBe(true);
    const root = mkdtempSync(join(tmpdir(), 'cindy-sleep-wait-'));
    dirs.push(root);
    const makeStore = () => createNetworkRecoveryStore({
      filePath: () => join(root, 'waits.json'), scopeKey: () => 'owner', log: { info() {}, warn() {} },
    });
    const now = Date.now();
    await makeStore().save({
      ...snapshot, id: 'sleep-wait', sessionId: sid, reason: 'network', route: 'route',
      firstFailedAt: now, expiresAt: now + NETWORK_RECOVERY_MAX_WAIT_MS, onlineAttempts: 0, savedAt: now,
    });
    const [saved] = makeStore().readAll();
    expect(saved.sleepHeld).toBe(true);
    const sent = vi.fn();
    const restarted = new AgentInputCoordinator(createCoordinatorDeps({
      hasAssistantProgressAfter: async () => false,
      sendToAgent: async (_id, wire, _opts, sendOpts) => {
        await sendOpts?.persistUserMessage?.onPersisted?.(sendOpts.signal);
        sent(wire);
        return { kind: 'session-dispatch', source: 'test', dispatched: true };
      },
    }));
    const restored = restarted.restoreNetworkRecovery(sid, saved, restarted.getGeneration(sid))!;
    expect(restarted.isSleepRecoveryPending(sid, restored)).toBe(true);
    expect(restarted.armNetworkRecoveryWait(sid, restored, saved.expiresAt, 'network')).toBe(true);
    expect(await restarted.continueAfterNetworkRecovery(sid, restored, {
      reason: NETWORK_RECOVERY_AUTO_RESUME_REASON, attempt: 1, maxAttempts: 3, sessionTotal: 0,
    })).toBe('resumed');
    await vi.waitFor(() => expect(sent).toHaveBeenCalledOnce());
  });

  it.each(['pre-accept', 'not-dispatched', 'delivery-unknown'] as const)(
    'records queue-head provenance for a %s failure and clears the wait on user cancel', async (failure) => {
    const projections: AgentInputProjection[] = [];
    const onNetworkRecoverableError = vi.fn();
    let sendCalls = 0;

    const coordinator = new AgentInputCoordinator(
      createCoordinatorDeps({
        emitProjection: (p) => projections.push(p),
        sendToAgent: async (_sid, _wireMsg, _createOpts, sendOpts) => {
          sendCalls += 1;
          if (sendCalls === 1) {
            const message = '[REMOTE_AGENT_DEVICE_UNREACHABLE] The computer that would run the agent is not reachable.';
            if (failure === 'not-dispatched') {
              return { kind: 'host-send', accepted: false, code: 'LAZY_CREATE_FAILED', message };
            }
            const error = new Error(message);
            if (failure === 'delivery-unknown') Object.assign(error, { code: 'TURN_DISPATCH_UNCONFIRMED' });
            throw error;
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
    const snapshot = coordinator.snapshotNetworkRecovery(sid, token)!;
    expect(snapshot.undispatchedQueueHead).toBe(failure === 'delivery-unknown' ? undefined : true);
    const restored = new AgentInputCoordinator(createCoordinatorDeps());
    const restoredToken = restored.restoreNetworkRecovery(sid, snapshot, restored.getGeneration(sid))!;
    expect(restored.snapshotNetworkRecovery(sid, restoredToken)?.undispatchedQueueHead).toBe(snapshot.undispatchedQueueHead);

    const expiresAt = Date.now() + NETWORK_RECOVERY_MAX_WAIT_MS;
    expect(coordinator.armNetworkRecoveryWait('s-remote', token, expiresAt, 'remote-device')).toBe(
      true,
    );
    expect(coordinator.getProjection('s-remote').networkRecoveryWait).toEqual({
      expiresAt,
      reason: 'remote-device',
    });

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

    await coordinator.ensureQueueRestored('s-restore');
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
    expect(coordinator.getProjection('s-restore').queuePaused).toBe(true);
    expect(coordinator.getProjection('s-restore').pendingQueue.map((q) => q.clientId)).toEqual([
      'c-trailing',
    ]);
  });

  it.each([
    { reason: 'turn_no_event_timeout', shortBackoff: true, continueOnly: true },
    { reason: 'upstream_response_idle_timeout', shortBackoff: true, continueOnly: true },
    { reason: 'upstream_response_idle_timeout', shortBackoff: false, continueOnly: true },
    { reason: 'acp-request-failed', shortBackoff: true, continueOnly: false },
  ])('keeps the dispatch policy across restart for $reason (short backoff: $shortBackoff)', async ({ reason, shortBackoff, continueOnly }) => {
    let dispatched = false;
    const message = continueOnly ? 'no response before deadline' : 'fetch failed: ECONNREFUSED';
    const onNetworkRecoverableError = vi.fn();
    const coordinator = new AgentInputCoordinator(
      createCoordinatorDeps({
        sendToAgent: async (_sid, _wireMsg, _createOpts, sendOpts) => {
          await sendOpts?.persistUserMessage?.onPersisted?.(sendOpts.signal);
          dispatched = true;
          return { kind: 'session-dispatch', source: 'test', dispatched: true };
        },
        isResumableTurnErrorCandidate: () => shortBackoff,
        onNetworkRecoverableError,
        onResumableTurnError: () => shortBackoff ? ({
          error: message,
          reason,
          attempt: 1,
          maxAttempts: 5,
          sessionTotal: 1,
        }) : null,
      }),
    );

    const sessionId = 's-backoff';
    const original = makeQueuedItem('c-backoff', 'long task');
    await coordinator.enqueue(sessionId, original);
    await vi.waitFor(() => expect(dispatched).toBe(true));
    await Promise.resolve();
    await Promise.resolve();

    coordinator.onTurnEvent(sessionId, 'error', message, { reason });
    if (!shortBackoff) {
      coordinator.resumeModelGroupNetworkWait(sessionId, original, { message, reason });
      expect(onNetworkRecoverableError).toHaveBeenCalledOnce();
    }

    const snapshot = shortBackoff
      ? coordinator.listPendingAutoResumeSnapshots()[0]?.snapshot
      : coordinator.snapshotNetworkRecovery(sessionId, onNetworkRecoverableError.mock.calls[0]?.[3]);
    if (!snapshot) throw new Error('Expected a network recovery snapshot');

    const root = mkdtempSync(join(tmpdir(), 'cindy-net-continue-'));
    dirs.push(root);
    const makeStore = () => createNetworkRecoveryStore({
      filePath: () => join(root, 'waits.json'),
      scopeKey: () => 'owner',
      log: { info() {}, warn() {} },
    });
    const now = Date.now();
    await makeStore().save({
      ...snapshot,
      id: 'wait', sessionId, reason: 'network', route: 'route',
      firstFailedAt: now, expiresAt: now + NETWORK_RECOVERY_MAX_WAIT_MS, onlineAttempts: 0, savedAt: now,
    });
    const store = makeStore();
    const [restored] = store.readAll();
    const sent: string[] = [];
    const restarted = new AgentInputCoordinator(createCoordinatorDeps({
      hasAssistantProgressAfter: async () => false,
      sendToAgent: async (_sid, wireMsg, _createOpts, sendOpts) => {
        await sendOpts?.persistUserMessage?.onPersisted?.(sendOpts.signal);
        sent.push(JSON.stringify(wireMsg));
        return { kind: 'session-dispatch', source: 'test', dispatched: true };
      },
    }));
    const token = restarted.restoreNetworkRecovery(sessionId, restored, restarted.getGeneration(sessionId))!;
    expect(restarted.armNetworkRecoveryWait(sessionId, token, restored.expiresAt, 'network')).toBe(true);
    expect(await store.take(sessionId, restored.id)).toBe(true);
    expect(await restarted.continueAfterNetworkRecovery(sessionId, token, {
      reason: NETWORK_RECOVERY_AUTO_RESUME_REASON, attempt: 1, maxAttempts: 3, sessionTotal: 0,
    })).toBe('resumed');
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    if (continueOnly) {
      expect(sent[0]).toContain('[UI_ACTION_TRIGGER]');
      expect(sent[0]).not.toContain('long task');
    } else {
      expect(sent[0]).toContain('long task');
      expect(sent[0]).not.toContain('[UI_ACTION_TRIGGER]');
    }
  });

  it('still arms pre-accept network recovery after a prior non-network error left a stale usageLimitWait', async () => {
    let sendCalls = 0;
    const onNetworkRecoverableError = vi.fn();
    const coordinator = new AgentInputCoordinator(
      createCoordinatorDeps({
        onUsageLimitedTurnError: () => {},
        onNetworkRecoverableError,
        sendToAgent: async (_sid, _wireMsg, _createOpts, sendOpts) => {
          sendCalls += 1;
          if (sendCalls === 1) {
            await sendOpts?.persistUserMessage?.onPersisted?.(sendOpts.signal);
            return { kind: 'session-dispatch', source: 'test', dispatched: true };
          }
          throw new Error('Configured outbound proxy http://127.0.0.1:54620 is unreachable (ECONNREFUSED).');
        },
      }),
    );

    await coordinator.enqueue('s-stale-wait', makeQueuedItem('c1', 'first message'));
    await vi.waitFor(() => expect(sendCalls).toBe(1));
    await Promise.resolve();
    await Promise.resolve();
    coordinator.onTurnEvent('s-stale-wait', 'error', 'Invalid API key');

    await coordinator.enqueue('s-stale-wait', makeQueuedItem('c2', 'second message'));
    await vi.waitFor(() => expect(onNetworkRecoverableError).toHaveBeenCalledTimes(1));
    expect(onNetworkRecoverableError.mock.calls[0][1].message).toContain('ECONNREFUSED');
  });

  it('preserves scheduledQuotaOrigin while a restored networkRecoveryWait is active', () => {
    const coordinator = new AgentInputCoordinator(createCoordinatorDeps());
    const scheduledItem = {
      ...makeQueuedItem('c-sched', 'nightly run'),
      origin: { kind: 'scheduler' as const, scheduleId: 'sched-1', scheduleName: 'Nightly Check', runId: 'run-1' },
    };

    const token = coordinator.restoreNetworkRecovery(
      's-sched-net',
      { kind: 'active-turn', item: scheduledItem, error: 'connect ECONNREFUSED 127.0.0.1:54620' },
      coordinator.getGeneration('s-sched-net'),
    );
    expect(token).not.toBeNull();
    expect(coordinator.scheduledQuotaOrigin('s-sched-net')).toEqual({
      kind: 'scheduler',
      scheduleId: 'sched-1',
      scheduleName: 'Nightly Check',
      runId: 'run-1',
    });
  });

  it('keeps probing outbound connectivity on device-link-connected and prevents stale fire() from clearing a newer wait', async () => {
    vi.useFakeTimers();
    let now = 5_000_000;
    const probeConnectivity = vi.fn<() => Promise<boolean>>().mockResolvedValue(false);
    let resolveFireEligible!: (value: boolean) => void;
    let eligibleCalls = 0;
    const isEligible = vi.fn(() => {
      eligibleCalls += 1;
      if (eligibleCalls === 2) {
        return new Promise<boolean>((resolve) => {
          resolveFireEligible = resolve;
        });
      }
      return Promise.resolve(true);
    });
    const activeTokens = new Map<string, number>();
    const arm = vi.fn((sid: string, token: number) => {
      activeTokens.set(sid, token);
      return true;
    });
    const cancel = vi.fn();
    const continueSession = vi.fn().mockResolvedValue('resumed' as const);

    const mgr = new NetworkRecoveryAutoResume({
      now: () => now,
      random: () => 0,
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
      isEligible,
      isCurrent: (sid, token) => activeTokens.get(sid) === token,
      probeConnectivity,
      arm,
      cancel,
      continueSession,
      log: () => {},
    });

    expect(
      await mgr.onRecoverableError('s-race', { message: 'connect ECONNREFUSED 127.0.0.1:54620' }, 1),
    ).toBe(true);

    mgr.notifyNetworkChanged('device-link-connected');
    now += 1_500;
    await vi.advanceTimersByTimeAsync(1_500);
    expect(probeConnectivity).toHaveBeenCalledTimes(1);
    expect(continueSession).not.toHaveBeenCalled();

    probeConnectivity.mockResolvedValue(true);
    mgr.notifyNetworkChanged('network-change');
    now += 1_500;
    await vi.advanceTimersByTimeAsync(1_501);
    expect(isEligible).toHaveBeenCalledTimes(2);

    expect(
      await mgr.onRecoverableError('s-race', { message: 'connect ECONNREFUSED 127.0.0.1:54620' }, 2),
    ).toBe(true);
    expect(mgr.hasWaitingSession('s-race')).toBe(true);

    resolveFireEligible(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(mgr.hasWaitingSession('s-race')).toBe(true);

    mgr.dispose();
  });
});

describe('resolveQuitSnapshotBudget', () => {
  it('starts a fresh 24h budget when no outage budget survived', () => {
    const now = 1_000;
    expect(resolveQuitSnapshotBudget(null, now)).toEqual({
      firstFailedAt: now,
      expiresAt: now + NETWORK_RECOVERY_MAX_WAIT_MS,
      onlineAttempts: 0,
    });
  });

  it('keeps the original first failure time and attempt count', () => {
    const existing = { firstFailedAt: 1_000, expiresAt: 9_000, onlineAttempts: 2 };
    expect(resolveQuitSnapshotBudget(existing, 5_000)).toEqual(existing);
  });

  it('refuses to revive an expired or exhausted budget', () => {
    const now = 10_000;
    expect(
      resolveQuitSnapshotBudget({ firstFailedAt: 1_000, expiresAt: now, onlineAttempts: 1 }, now),
    ).toBeNull();
    expect(
      resolveQuitSnapshotBudget(
        { firstFailedAt: 1_000, expiresAt: 20_000, onlineAttempts: NETWORK_RECOVERY_MAX_ONLINE_ATTEMPTS },
        now,
      ),
    ).toBeNull();
  });
});
