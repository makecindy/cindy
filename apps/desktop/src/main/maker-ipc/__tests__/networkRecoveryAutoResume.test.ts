import { CONTINUE_AFTER_ERROR_PROMPT, CONTINUE_AFTER_REMOTE_RUN_ENDED_PROMPT, REMOTE_RUN_ENDED_REASON, REMOTE_RUN_MANUAL_RECOVERY_REASON, isRemoteRunEndedContinuationPrompt } from '@cindy/maker-shared/synthetic-trigger';
import { parseProviderSharePeer, parseRemoteAgentRequest, providerShareGuestPeer, providerShareHostPeer, type ProviderShareReceived } from '@cindy/device-link';
import { createRemoteRunReader, readRemoteRunResume, remoteReadShareIdentity, remoteRunResume, type RecoveredRemoteEvent, type RemoteRunReadCheckpoint } from '../../remote-agent/controller/readRecovery.js';
import { ORIGINAL_SUBSCRIPTION_REQUIRED_MESSAGE } from '@cindy/maker-shared/error-redaction';
import { EventEmitter } from 'node:events';
import { StartupInterruptedAutoResumeRunner } from '../startupInterruptedAutoResume.js';
import { StartupAutoContinuePending } from '../startupAutoContinuePending.js';
import { captureOrcaDeliveryBaselines, evaluateOrcaDeliveryScope } from '../orcaTeamService.js';
import { classifyStartupWorkerProviderProbeFailure, createStartupWorkerProviderReachability } from '../startupWorkerProviderReachability.js';
import { loadStartupInterruptedEntry } from './startupInterruptedEntry.fixture.js';
import { createHeldRequests, loadHostConnectivity } from './hostConnectivityHarness.js';
import { createInputEnqueueHarness, createUsageLimitedTurnErrorHarness } from './inputEnqueueHarness.js';
import { IpcHarness } from './helpers/ipcHarness.js';
import { registerMakerSessionSendHandler } from '../sessionSendHandler.js';
import { MAKER_INVOKE } from '../channels.js';
import { runDeviceLinkInvokeContext } from '../../device-link/invoke-context.js';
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
  isSharedProviderUnavailableMessage,
  resolveQuitSnapshotBudget,
  type NetworkRecoveryAutoResumeDeps,
} from '../networkRecoveryAutoResume.js';
import {
  createNetworkRecoveryStore,
  type SavedNetworkRecoveryWait,
} from '../networkRecoveryStore.js';
import { PROVIDER_SHARE_UNAVAILABLE_MESSAGE, parseProviderShareAgentDeviceId } from '../../device-link/providerShareGuestCore.js';
import { AgentInputCoordinator, markManualSchedulerContinuation, type AgentInputSendOpts } from '../agent-input-coordinator.js';
import { createBotModelRouteReconciler } from '../botModelRouteReconciler.js';
import { ProviderGroupUsageLimitError } from '../../provider-group/failurePolicy.js';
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

describe('host outbound connectivity probe', () => {
  it.each(['network-change', 'system-resume', 'device-link-connected'] as const)(
    'lets unreachable Codex accounts be read again before tasks resume on %s', source => {
      const { networkChanged, ports } = loadHostConnectivity();
      networkChanged(source);
      expect(ports.retryUnreachableSubscriptionAccounts).toHaveBeenCalledOnce();
      expect(ports.networkRecoveryAutoResume.notifyNetworkChanged).toHaveBeenCalledExactlyOnceWith(source);
      expect(ports.retryUnreachableSubscriptionAccounts.mock.invocationCallOrder[0])
        .toBeLessThan(ports.networkRecoveryAutoResume.notifyNetworkChanged.mock.invocationCallOrder[0]);
    });

  it.each([
    ['gateway-5xx', 503, false],
    ['timeout', null, false],
    ['transport', null, false],
    [null, 500, true],
    [null, 401, true],
  ] as const)('keeps the verdict and logs the real reason %s (%s) whatever the system reports', async (reason, status, online) => {
    for (const systemReportedOffline of [true, false]) {
      const info = vi.fn();
      const outboundFetch = vi.fn(async () => {
        if (reason === 'timeout') throw new DOMException('sensitive endpoint', 'TimeoutError');
        if (reason === 'transport') throw new Error('sensitive endpoint');
        return { status };
      });
      const { check } = loadHostConnectivity({
        net: { isOnline: () => !systemReportedOffline }, outboundFetch, log: { info },
      });
      expect(await check()).toBe(online);
      expect(outboundFetch).toHaveBeenCalledOnce();
      if (reason) {
        expect(info).toHaveBeenCalledExactlyOnceWith('outbound connectivity probe failed', { reason, systemReportedOffline });
        expect(await check()).toBe(false);
        expect(info).toHaveBeenCalledOnce();
      } else {
        expect(info).not.toHaveBeenCalled();
      }
    }
  });

  it('logs again within the throttle window when the system state behind the same failure changes', async () => {
    let systemOnline = true;
    const { check, ports } = loadHostConnectivity({
      net: { isOnline: () => systemOnline }, outboundFetch: vi.fn(async () => ({ status: 503 })),
    });
    await check();
    systemOnline = false;
    await check();
    expect(ports.log.info.mock.calls.map(([, fields]) => fields)).toEqual([
      { reason: 'gateway-5xx', systemReportedOffline: false },
      { reason: 'gateway-5xx', systemReportedOffline: true },
    ]);
  });

  it('trusts a successful probe while the system keeps reporting offline, then notices a real outage', async () => {
    let reachable = true;
    const outboundFetch = vi.fn(async () => {
      if (!reachable) throw new Error('ENOTFOUND');
      return { status: 200 };
    });
    const { check, isOffline, ports } = loadHostConnectivity({ net: { isOnline: () => false }, outboundFetch });
    await expect(check()).resolves.toBe(true);
    expect(ports.log.info).not.toHaveBeenCalled();
    expect(isOffline()).toBe(false);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1_000);
    try {
      reachable = false;
      await expect(check()).resolves.toBe(false);
      expect(isOffline()).toBe(true);
      expect(ports.networkRecoveryAutoResume.notifyOutboundOffline).toHaveBeenCalledOnce();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('shares one request between concurrent callers while the system reports offline', async () => {
    const outboundFetch = vi.fn(async () => { throw new Error('ENOTFOUND'); });
    const { check } = loadHostConnectivity({ net: { isOnline: () => false }, outboundFetch });
    await expect(Promise.all([check(), check(), check()])).resolves.toEqual([false, false, false]);
    expect(outboundFetch).toHaveBeenCalledOnce();
  });

  it.each([true, false])('falls back to the system state %s when there is no address to probe', async (systemOnline) => {
    const { check, ports } = loadHostConnectivity({ net: { isOnline: () => systemOnline }, getClientEndpoint: () => '' });
    await expect(check()).resolves.toBe(systemOnline);
    expect(ports.outboundFetch).not.toHaveBeenCalled();
    expect(ports.log.info.mock.calls).toEqual(systemOnline ? [] : [
      ['outbound connectivity probe failed', { reason: 'no-probe-address', systemReportedOffline: true }],
    ]);
  });

  it('ignores a shared probe failure that is older than a connectivity confirmation', async () => {
    let fail!: (error: Error) => void;
    const outboundFetch = vi.fn(() => new Promise((_resolve, reject) => { fail = reject; }));
    const { check, confirm, isOffline, ports } = loadHostConnectivity({ outboundFetch });
    const pending = check();
    confirm();
    const later = check();
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1_000);
    try {
      fail(new Error('ETIMEDOUT'));
      await expect(Promise.all([pending, later])).resolves.toEqual([false, false]);
      expect(outboundFetch).toHaveBeenCalledOnce();
      expect(isOffline()).toBe(false);
      expect(ports.networkRecoveryAutoResume.notifyOutboundOffline).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it.each([true, false])('replaces a success older than a reported outage with one fresh probe (reachable: %s)', async (reachable) => {
    const { requests, outboundFetch } = createHeldRequests();
    const { check, noteFailure, isOffline } = loadHostConnectivity({ outboundFetch });
    const first = check();
    noteFailure({ message: 'getaddrinfo ENOTFOUND' });
    const joined = check();
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1_000);
    try {
      requests[0].resolve({ status: 200 });
      await vi.waitFor(() => expect(outboundFetch).toHaveBeenCalledTimes(2));
      const late = check();
      if (reachable) requests[1].resolve({ status: 200 });
      else requests[1].reject(new Error('ENOTFOUND'));
      await expect(Promise.all([first, joined, late])).resolves.toEqual([reachable, reachable, reachable]);
      expect(outboundFetch).toHaveBeenCalledTimes(2);
      expect(isOffline()).toBe(!reachable);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('gives up after one fresh probe when outages keep being reported, and recovers once they stop', async () => {
    const { requests, outboundFetch } = createHeldRequests();
    const { check, noteFailure } = loadHostConnectivity({ outboundFetch });
    const pending = check();
    noteFailure({ message: 'ECONNREFUSED' });
    noteFailure({ message: 'ECONNREFUSED' });
    requests[0].resolve({ status: 200 });
    await vi.waitFor(() => expect(outboundFetch).toHaveBeenCalledTimes(2));
    noteFailure({ message: 'ECONNREFUSED' });
    requests[1].resolve({ status: 200 });
    await expect(pending).resolves.toBe(false);
    expect(outboundFetch).toHaveBeenCalledTimes(2);
    const next = check();
    requests[2].resolve({ status: 200 });
    await expect(next).resolves.toBe(true);
    expect(outboundFetch).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['a newer outage', ['outage'], false],
    ['a newer outage followed by a confirmation', ['outage', 'confirm'], true],
  ] as const)('gives every caller the same verdict when %s arrives after a probe is accepted', async (_name, events, online) => {
    const accepted = Promise.withResolvers<void>();
    const { check, noteFailure, confirm, ports } = loadHostConnectivity();
    ports.networkRecoveryAutoResume.notifyOutboundProbeSucceeded.mockImplementationOnce(() => accepted.resolve());
    const first = check();
    await accepted.promise;
    for (const event of events) {
      if (event === 'confirm') confirm();
      else noteFailure({ message: 'ENOTFOUND' });
    }
    const joined = check();
    await expect(Promise.all([first, joined])).resolves.toEqual([online, online]);
    expect(ports.outboundFetch).toHaveBeenCalledOnce();
  });

  it('keeps a success that crosses a network change after an earlier outage without treating it as fresh evidence', async () => {
    const { requests, outboundFetch } = createHeldRequests();
    const { check, noteFailure, networkChanged, isOffline, ports } = loadHostConnectivity({ outboundFetch });
    noteFailure({ message: 'ENOTFOUND' });
    const pending = check();
    networkChanged();
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1_000);
    try {
      requests[0].resolve({ status: 200 });
      await expect(pending).resolves.toBe(true);
      expect(outboundFetch).toHaveBeenCalledOnce();
      expect(isOffline()).toBe(true);
      expect(ports.networkRecoveryAutoResume.notifyOutboundProbeSucceeded).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('drops a success that crossed a network change when another outage arrives before it is delivered', async () => {
    const { requests, outboundFetch } = createHeldRequests();
    const { check, noteFailure, networkChanged } = loadHostConnectivity({ outboundFetch });
    noteFailure({ message: 'ENOTFOUND' });
    const pending = check();
    networkChanged();
    let outageScheduled = false;
    requests[0].resolve({
      get status() {
        if (!outageScheduled) {
          outageScheduled = true;
          queueMicrotask(() => queueMicrotask(() => noteFailure({ message: 'ENOTFOUND' })));
        }
        return 200;
      },
    });
    await expect(pending).resolves.toBe(false);
    expect(outboundFetch).toHaveBeenCalledOnce();
  });

  it('accepts the fresh recheck as current evidence even if the first probe crossed a network change', async () => {
    const { requests, outboundFetch } = createHeldRequests();
    const { check, noteFailure, networkChanged, isOffline, ports } = loadHostConnectivity({ outboundFetch });
    const pending = check();
    networkChanged();
    noteFailure({ message: 'ENOTFOUND' });
    requests[0].resolve({ status: 200 });
    await vi.waitFor(() => expect(outboundFetch).toHaveBeenCalledTimes(2));
    const joined = check();
    requests[1].resolve({ status: 200 });
    await expect(Promise.all([pending, joined])).resolves.toEqual([true, true]);
    expect(outboundFetch).toHaveBeenCalledTimes(2);
    expect(ports.networkRecoveryAutoResume.notifyOutboundProbeSucceeded).toHaveBeenCalledOnce();
    expect(isOffline()).toBe(false);
  });

  it.each([true, false])('probes again for a caller that joins after a network change (reachable: %s)', async (reachable) => {
    const { requests, outboundFetch } = createHeldRequests();
    const { check, noteFailure, networkChanged } = loadHostConnectivity({ outboundFetch });
    noteFailure({ message: 'ENOTFOUND' });
    const first = check();
    networkChanged();
    const joined = check();
    expect(outboundFetch).toHaveBeenCalledOnce();
    requests[0].resolve({ status: 200 });
    await vi.waitFor(() => expect(outboundFetch).toHaveBeenCalledTimes(2));
    if (reachable) requests[1].resolve({ status: 200 });
    else requests[1].reject(new Error('ENOTFOUND'));
    await expect(Promise.all([first, joined])).resolves.toEqual([true, reachable]);
    expect(outboundFetch).toHaveBeenCalledTimes(2);
  });

  it('does not repeat a failed probe when an outage was reported meanwhile', async () => {
    const { requests, outboundFetch } = createHeldRequests();
    const { check, noteFailure } = loadHostConnectivity({ outboundFetch });
    const pending = check();
    noteFailure({ message: 'ENOTFOUND' });
    requests[0].reject(new Error('ENOTFOUND'));
    await expect(pending).resolves.toBe(false);
    expect(outboundFetch).toHaveBeenCalledOnce();
  });

  it.each([
    ['a confirmation', ['confirm']],
    ['an outage followed by a confirmation', ['outage', 'confirm']],
    ['an unreachable remote device', ['remote']],
  ] as const)('keeps a success when %s arrives during the probe', async (_name, events) => {
    const { requests, outboundFetch } = createHeldRequests();
    const { check, noteFailure, confirm, isOffline } = loadHostConnectivity({ outboundFetch });
    const pending = check();
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now');
    try {
      events.forEach((event, index) => {
        clock.mockReturnValue(now + (index + 1) * 1_000);
        if (event === 'confirm') confirm();
        else noteFailure({ message: event === 'outage' ? 'ENOTFOUND' : '[REMOTE_AGENT_DEVICE_UNREACHABLE] not reachable' });
      });
      clock.mockReturnValue(now + 10_000);
      requests[0].resolve({ status: 200 });
      await expect(pending).resolves.toBe(true);
      expect(outboundFetch).toHaveBeenCalledOnce();
      expect(isOffline()).toBe(false);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('does not resume interrupted tasks at startup on a success older than a reported outage', async () => {
    const { requests, outboundFetch } = createHeldRequests();
    const { check, noteFailure } = loadHostConnectivity({ outboundFetch });
    const resumeSessionNow = vi.fn(async () => true);
    const parkForNetworkRecovery = vi.fn(async () => true);
    const runner = new StartupInterruptedAutoResumeRunner({
      isAutoResumeEnabled: () => true,
      listCandidates: async () => [{ sessionId: 's1', interruptedAt: 1 }],
      isEligible: async () => true, isAutoResumeStopped: async () => false, isStillEligible: async () => true,
      probeConnectivity: check, resumeSessionNow, parkForNetworkRecovery,
      now: () => 0, setTimer: (fn) => { fn(); return {}; }, clearTimer: () => {}, log: () => {},
    });
    const run = runner.run();
    await vi.waitFor(() => expect(outboundFetch).toHaveBeenCalledOnce());
    noteFailure({ message: 'ENOTFOUND' });
    requests[0].resolve({ status: 200 });
    await vi.waitFor(() => expect(outboundFetch).toHaveBeenCalledTimes(2));
    requests[1].reject(new Error('ENOTFOUND'));
    await run;
    expect(resumeSessionNow).not.toHaveBeenCalled();
    expect(parkForNetworkRecovery).toHaveBeenCalledExactlyOnceWith('s1');
  });

  it('only treats local outages as evidence against this computer being online', () => {
    const { noteFailure, ports } = loadHostConnectivity();
    noteFailure({ code: 'REMOTE_AGENT_DEVICE_UNREACHABLE', message: '[REMOTE_AGENT_DEVICE_UNREACHABLE] not reachable' });
    expect(ports.networkRecoveryAutoResume.notifyOutboundOffline).not.toHaveBeenCalled();
    noteFailure({ message: 'getaddrinfo ENOTFOUND' });
    expect(ports.networkRecoveryAutoResume.notifyOutboundOffline).toHaveBeenCalledOnce();
  });
});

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
        reason: 'acp-policy-refusal',
        message: '[REMOTE_AGENT_UNREACHABLE] Request timed out: ECONNREFUSED overloaded policy refusal',
        isOffline: true,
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

  it('waits for an unavailable shared provider only when smart routing allows it', () => {
    const signals = { code: 'REMOTE_AGENT_SHARE_UNAVAILABLE', message: PROVIDER_SHARE_UNAVAILABLE_MESSAGE };
    expect(classifyNetworkRecoveryReason({ ...signals, waitForSharedProvider: true })).toBe('remote-device');
    expect(classifyNetworkRecoveryReason(signals)).toBeNull();
    expect(classifyNetworkRecoveryReason({
      ...signals, waitForSharedProvider: true, message: `${PROVIDER_SHARE_UNAVAILABLE_MESSAGE}\n[REMOTE_AGENT_PROVIDER_NOT_ALLOWED]`,
    })).toBeNull();
    expect(classifyNetworkRecoveryReason({
      ...signals, waitForSharedProvider: true, reason: REMOTE_RUN_MANUAL_RECOVERY_REASON,
    })).toBeNull();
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
  it.each([
    { reason: 'BOUND_CODEX_SUBSCRIPTION', isOffline: true },
    { message: '[MODEL_SELECTION_UNAVAILABLE] ' + ORIGINAL_SUBSCRIPTION_REQUIRED_MESSAGE, isOffline: false },
  ])('keeps subscription conflicts out of automatic recovery %j', async details => {
    const { deps, service } = createHarness();
    const signals = { code: 'MODEL_SELECTION_UNAVAILABLE', ...details };
    expect(classifyNetworkRecoveryReason({ ...signals, isOffline: true })).toBeNull();
    expect(await service.onRecoverableError('conflict', signals, 1)).toBe(false);
    expect(await service.onRecoverableError('conflict', signals, 2, true)).toBe(false);
    expect(deps.probeConnectivity).not.toHaveBeenCalled();
    expect(deps.arm).not.toHaveBeenCalled();
    expect(deps.cancel).toHaveBeenCalledTimes(2);
  });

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

  it('confirms an unavailable share with a live probe even when the peer looks online', async () => {
    const peer = providerShareHostPeer('provider-a', 'host-a');
    const probe = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    const h = createHarness({
      isRemoteDeviceReachable: () => true,
      remoteDeviceProbe: { isRequired: () => true, authorizationEpoch: () => 0, probe },
    });
    h.service.restore('shared', h.nextToken(), {
      reason: 'remote-device', agentDeviceId: peer, firstFailedAt: h.getNow(),
      expiresAt: h.getNow() + NETWORK_RECOVERY_MAX_WAIT_MS, onlineAttempts: 0,
    });
    await h.advanceBy(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS);
    expect(probe).toHaveBeenCalledExactlyOnceWith(peer);
    expect(h.deps.continueSession).not.toHaveBeenCalled();
    await h.advanceBy(NETWORK_RECOVERY_PROBE_BACKOFF_MS[0]);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(h.deps.continueSession).toHaveBeenCalledOnce();
  });

  it('requires a live probe only for the current wait on an undelivered shared provider', () => {
    const base = { kind: 'active-turn', reason: 'remote-device', agentDeviceId: 'share:provider-a',
      undeliveredActiveTurn: true, error: PROVIDER_SHARE_UNAVAILABLE_MESSAGE };
    const required = (changes: Record<string, unknown> = {}, token = 1) => loadRemoteProbeRequirement({
      savedNetworkRecoveryWaits: new Map([['shared', { token: 1, record: { ...base, ...changes } }]]),
      isSharedProviderUnavailableMessage,
    })('shared', token);
    expect(required()).toBe(true);
    expect(required({ kind: 'queue-head', undeliveredActiveTurn: undefined, undispatchedQueueHead: true })).toBe(true);
    expect(required({}, 2)).toBe(false);
    for (const changes of [
      { undeliveredActiveTurn: undefined }, { reason: 'network' }, { remoteRead: {} }, { endedRemoteRun: {} },
      { error: '[REMOTE_AGENT_DEVICE_UNREACHABLE] offline' },
    ]) expect(required(changes)).toBe(false);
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
    saved.set('shared', { token: 1, record: {
      ...record, kind: 'active-turn', undispatchedQueueHead: undefined, undeliveredActiveTurn: true,
    } });
    expect(epoch('shared', 1, peer)).toBe(7);
    saved.set('shared', { token: 1, record });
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

  it('does not resurrect attempt budget or schedule probes when invalidated during capacity-wait continueSession', async () => {
    let releaseContinue!: (outcome: 'capacity-wait' | 'resumed') => void;
    const h = createHarness({
      probeConnectivity: vi.fn(async () => true),
      continueSession: vi.fn(
        () => new Promise<'capacity-wait' | 'resumed'>((resolve) => { releaseContinue = resolve; }),
      ),
    });

    const tok = h.nextToken();
    expect(
      h.service.restore('budget-session', tok, {
        reason: 'network',
        firstFailedAt: 1_000_000,
        expiresAt: 1_000_000 + NETWORK_RECOVERY_MAX_WAIT_MS,
        onlineAttempts: NETWORK_RECOVERY_MAX_ONLINE_ATTEMPTS - 1,
      }),
    ).toBe(true);

    await h.advanceBy(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS);
    expect(h.deps.continueSession).toHaveBeenCalledTimes(1);

    h.service.noteUserAction('budget-session');
    expect(h.service.getRecoveryBudget('budget-session')).toBeNull();

    releaseContinue('capacity-wait');
    await h.flushMicrotasks();

    expect(h.service.getRecoveryBudget('budget-session')).toBeNull();
    expect(h.service.hasWaitingSession('budget-session')).toBe(false);
    expect(h.activeTimers()).toHaveLength(0);

    const h2 = createHarness({
      probeConnectivity: vi.fn(async () => true),
      continueSession: vi.fn(
        () => new Promise<'capacity-wait' | 'resumed'>((resolve) => { releaseContinue = resolve; }),
      ),
    });
    const tok2 = h2.nextToken();
    expect(
      h2.service.restore('suspend-session', tok2, {
        reason: 'network',
        firstFailedAt: 1_000_000,
        expiresAt: 1_000_000 + NETWORK_RECOVERY_MAX_WAIT_MS,
        onlineAttempts: NETWORK_RECOVERY_MAX_ONLINE_ATTEMPTS - 1,
      }),
    ).toBe(true);
    await h2.advanceBy(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS);
    h2.service.suspend();
    releaseContinue('capacity-wait');
    await h2.flushMicrotasks();

    expect(h2.service.getRecoveryBudget('suspend-session')).toBeNull();
    expect(h2.service.hasWaitingSession('suspend-session')).toBe(false);
    expect(h2.activeTimers()).toHaveLength(0);
  });

  it.each([
    ['LAZY_CREATE_FAILED', { code: 'LAZY_CREATE_FAILED', message: 'failed' }],
    ['acp-request-failed', { reason: 'acp-request-failed', message: 'failed' }],
    ['upstream-server-error', { reason: 'upstream-server-error', message: 'The upstream model service returned a server error.' }],
  ])('probes before treating %s as an outage while the system reports offline', async (_name, signals) => {
    for (const online of [true, false]) {
      const h = createHarness({ isSystemReportedOffline: () => true, probeConnectivity: vi.fn(async () => online) });
      const token = h.nextToken();
      await expect(h.service.onRecoverableError('s1', signals, token)).resolves.toBe(!online);
      expect(h.deps.probeConnectivity).toHaveBeenCalledOnce();
      expect(h.deps.cancel).toHaveBeenCalledTimes(online ? 1 : 0);
      expect(h.service.hasWaitingSession('s1')).toBe(!online);
    }
  });

  it.each([true, false])('checks the network before a scheduled quota fallback waits while the system reports offline (reachable: %s)', async reachable => {
    const outboundFetch = vi.fn(async () => {
      if (!reachable) throw new Error('ENOTFOUND');
      return { status: 200 };
    });
    const net = { isOnline: () => false };
    const h: ReturnType<typeof createHarness> = createHarness({
      isSystemReportedOffline: () => !net.isOnline(), probeConnectivity: vi.fn(() => host.check()),
    });
    const host = loadHostConnectivity({ net, outboundFetch, networkRecoveryAutoResume: h.service });
    const usageToken = h.nextToken();
    const networkToken = h.nextToken();
    const pending: { runId: string; attemptToken: number; usageLimitToken?: number; networkRecoveryToken?: number } = {
      runId: 'run', attemptToken: 1, usageLimitToken: usageToken,
    };
    const finishNetworkWait = vi.fn();
    const finishUsageWait = vi.fn();
    const { fallback } = createUsageLimitedTurnErrorHarness({
      net, isHostLocallyOffline: host.isOffline, noteHostHardOfflineFailure: host.noteFailure,
      pendingSchedulerAutoResumeRunBySession: new Map([['s1', pending]]),
      schedulerAutoResumeFailureListeners: new Map(), schedulerAutoResumeRunKey: () => 'run',
      usageLimitAutoResume: { onTurnError: async () => false },
      agentInputCoordinatorHolder: { promoteUsageLimitCandidateToNetworkRecovery: () => networkToken },
      networkRecoveryAutoResume: h.service,
      finishSchedulerNetworkRecoveryWait: finishNetworkWait, finishSchedulerUsageLimitWait: finishUsageWait,
    });
    const signals = { reason: 'upstream-server-error', message: 'The upstream model service returned a server error.' };
    const runFallback = fallback as (...args: [...Parameters<typeof fallback>, typeof pending]) => ReturnType<typeof fallback>;
    await expect(runFallback('s1', signals, usageToken, undefined, pending)).resolves.toBe(!reachable);
    expect(outboundFetch).toHaveBeenCalledOnce();
    expect(h.service.hasWaitingSession('s1')).toBe(!reachable);
    expect(pending).toMatchObject({ usageLimitToken: undefined, networkRecoveryToken: networkToken });
    expect(finishNetworkWait.mock.calls).toEqual(reachable ? [['s1', networkToken]] : []);
    expect(finishUsageWait).not.toHaveBeenCalled();
  });

  it('does not probe for errors that no outage could explain or when the system reports online', async () => {
    const offline = createHarness({ isSystemReportedOffline: () => true });
    await expect(offline.service.onRecoverableError('s1', { errorStatus: 401, message: 'Unauthorized' }, offline.nextToken())).resolves.toBe(false);
    expect(offline.deps.probeConnectivity).not.toHaveBeenCalled();
    const online = createHarness({ isSystemReportedOffline: () => false });
    await expect(online.service.onRecoverableError('s1', { reason: 'acp-request-failed', message: 'failed' }, online.nextToken())).resolves.toBe(false);
    expect(online.deps.probeConnectivity).not.toHaveBeenCalled();
  });

  it('discards a successful probe when an outage arrives before the sample is stored', async () => {
    const result = Promise.withResolvers<boolean>();
    const probeConnectivity = vi.fn(async () => false).mockReturnValueOnce(result.promise);
    const h = createHarness({ probeConnectivity });
    await h.service.onRecoverableError('s1', { message: 'ECONNREFUSED' }, h.nextToken());
    await h.advanceBy(NETWORK_RECOVERY_PROBE_BACKOFF_MS[0]);
    const joined = h.service.probeWaitingConnectivity();
    result.resolve(true);
    h.service.notifyOutboundOffline();
    await h.flushMicrotasks();
    await h.advanceBy(0);
    expect(h.deps.continueSession).not.toHaveBeenCalled();
    expect(h.service.getRecoveryBudget('s1')?.onlineAttempts).toBe(0);
    await expect(joined).resolves.toBe(false);
    await h.advanceBy(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS - 1);
    expect(probeConnectivity).toHaveBeenCalledOnce();
    await h.advanceBy(1);
    expect(probeConnectivity).toHaveBeenCalledTimes(2);
    await expect(h.service.probeWaitingConnectivity()).resolves.toBe(false);
    expect(probeConnectivity).toHaveBeenCalledTimes(2);
  });

  it.each(['sample', 'confirmation'])('does not spend an attempt if an outage invalidates a cached %s before scheduling', async source => {
    const probeConnectivity = vi.fn(async () => false);
    if (source === 'sample') probeConnectivity.mockResolvedValueOnce(true);
    const h = createHarness({ probeConnectivity });
    await h.service.onRecoverableError('s1', { message: 'ECONNREFUSED' }, h.nextToken());
    if (source === 'sample') await expect(h.service.probeWaitingConnectivity()).resolves.toBe(true);
    else h.service.notifyConnectivityConfirmed();
    const pass = h.advanceBy(source === 'sample' ? NETWORK_RECOVERY_PROBE_BACKOFF_MS[0] : 500);
    h.service.notifyOutboundOffline();
    await pass;
    expect(h.deps.continueSession).not.toHaveBeenCalled();
    expect(h.service.getRecoveryBudget('s1')?.onlineAttempts).toBe(0);
    await h.advanceBy(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS - 1);
    expect(probeConnectivity).toHaveBeenCalledTimes(source === 'sample' ? 1 : 0);
    await h.advanceBy(1);
    expect(probeConnectivity).toHaveBeenCalledTimes(source === 'sample' ? 2 : 1);
    expect(h.deps.continueSession).not.toHaveBeenCalled();
    h.service.notifyConnectivityConfirmed();
    await h.advanceBy(500);
    expect(h.deps.continueSession).toHaveBeenCalledOnce();
  });

  it.each(['recheck', 'network change'])('accepts a fresh success after an outage during a shared %s', async source => {
    const { requests, outboundFetch } = createHeldRequests();
    const h = createHarness({ probeConnectivity: () => host.check() });
    const host = loadHostConnectivity({ outboundFetch, networkRecoveryAutoResume: h.service });
    await h.service.onRecoverableError('s1', { message: 'ECONNREFUSED' }, h.nextToken());
    const old = source === 'network change' ? host.check() : null;
    if (old) host.networkChanged();
    await h.advanceBy(old ? NETWORK_RECOVERY_EVENT_DEBOUNCE_MS : NETWORK_RECOVERY_PROBE_BACKOFF_MS[0]);
    host.noteFailure({ message: 'ENOTFOUND' });
    if (old) {
      requests[0].reject(new Error('ENOTFOUND'));
      await expect(old).resolves.toBe(false);
    } else requests[0].resolve({ status: 200 });
    await vi.waitFor(() => expect(outboundFetch).toHaveBeenCalledTimes(2));
    const joined = h.service.probeWaitingConnectivity();
    requests[1].resolve({ status: 200 });
    await expect(joined).resolves.toBe(true);
    await h.advanceBy(0);
    expect(h.deps.continueSession).toHaveBeenCalledOnce();
    expect(outboundFetch).toHaveBeenCalledTimes(2);
  });

  it('stops staggered continuations and drops the online result once a real outage is reported', async () => {
    let online = true;
    const h = createHarness({ probeConnectivity: vi.fn(async () => online) });
    for (const id of ['s1', 's2', 's3']) {
      await h.service.onRecoverableError(id, { message: 'ECONNREFUSED' }, h.nextToken());
    }
    await h.advanceBy(NETWORK_RECOVERY_PROBE_BACKOFF_MS[0]);
    expect(h.deps.continueSession).toHaveBeenCalledOnce();
    expect(h.deps.probeConnectivity).toHaveBeenCalledOnce();

    online = false;
    h.service.notifyOutboundOffline();
    await h.advanceBy(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS);
    expect(h.deps.probeConnectivity).toHaveBeenCalledTimes(2);
    await h.advanceBy(NETWORK_RECOVERY_PROBE_BACKOFF_MS[1] - 1);
    expect(h.deps.probeConnectivity).toHaveBeenCalledTimes(2);
    expect(h.deps.continueSession).toHaveBeenCalledOnce();

    online = true;
    await h.advanceBy(NETWORK_RECOVERY_PROBE_BACKOFF_MS[1] + NETWORK_RECOVERY_STAGGER_STEP_MS);
    expect(h.deps.continueSession).toHaveBeenCalledTimes(3);
  });

  it.each([true, false])('makes a wait that joins another probe follow the fresh result after an outage (reachable: %s)', async (reachable) => {
    const { requests, outboundFetch } = createHeldRequests();
    const h: ReturnType<typeof createHarness> = createHarness({ probeConnectivity: vi.fn(() => host.check()) });
    const host = loadHostConnectivity({ outboundFetch, networkRecoveryAutoResume: h.service });
    await h.service.onRecoverableError('s1', { message: 'ECONNREFUSED' }, h.nextToken());
    const fromAnotherCaller = host.check();
    host.noteFailure({ message: 'ENOTFOUND' });
    await h.advanceBy(NETWORK_RECOVERY_PROBE_BACKOFF_MS[0]);
    expect(h.deps.probeConnectivity).toHaveBeenCalledOnce();
    expect(outboundFetch).toHaveBeenCalledOnce();

    requests[0].resolve({ status: 200 });
    await vi.waitFor(() => expect(outboundFetch).toHaveBeenCalledTimes(2));
    await h.advanceBy(1_000);
    expect(h.deps.continueSession).not.toHaveBeenCalled();
    if (reachable) requests[1].resolve({ status: 200 });
    else requests[1].reject(new Error('ENOTFOUND'));
    await expect(fromAnotherCaller).resolves.toBe(reachable);
    await h.flushMicrotasks();
    await h.advanceBy(NETWORK_RECOVERY_PROBE_BACKOFF_MS[1] - 1_000);
    expect(h.deps.continueSession).toHaveBeenCalledTimes(reachable ? 1 : 0);
    expect(outboundFetch).toHaveBeenCalledTimes(2);
  });

  it('keeps continuing other tasks while one address keeps failing on a working network', async () => {
    const h = createHarness({ probeConnectivity: vi.fn(async () => true) });
    for (const id of ['s1', 's2', 's3', 's4']) {
      await h.service.onRecoverableError(id, { message: 'ECONNREFUSED' }, h.nextToken());
    }
    await h.advanceBy(NETWORK_RECOVERY_PROBE_BACKOFF_MS[0]);
    for (let i = 0; i < 20; i += 1) {
      h.service.notifyOutboundOffline();
      await h.advanceBy(1_000);
    }
    expect(h.deps.continueSession).toHaveBeenCalledTimes(4);
    expect(h.service.waitingCount).toBe(0);
  });

  it('keeps the failed probe result and its backoff when more outages are reported', async () => {
    const h = createHarness();
    await h.service.onRecoverableError('s1', { message: 'ECONNREFUSED' }, h.nextToken());
    await h.advanceBy(NETWORK_RECOVERY_PROBE_BACKOFF_MS[0]);
    expect(h.deps.probeConnectivity).toHaveBeenCalledOnce();
    for (let i = 0; i < 5; i += 1) {
      h.service.notifyOutboundOffline();
      await expect(h.service.probeWaitingConnectivity()).resolves.toBe(false);
    }
    await h.advanceBy(NETWORK_RECOVERY_PROBE_BACKOFF_MS[1] - 1);
    expect(h.deps.probeConnectivity).toHaveBeenCalledOnce();
    await h.advanceBy(1);
    expect(h.deps.probeConnectivity).toHaveBeenCalledTimes(2);
    expect(h.deps.continueSession).not.toHaveBeenCalled();
  });

  it('does not let a recent confirmation outlive a newly reported outage', async () => {
    const h = createHarness();
    h.service.notifyConnectivityConfirmed();
    await expect(h.service.probeWaitingConnectivity()).resolves.toBe(true);
    h.service.notifyOutboundOffline();
    await expect(h.service.probeWaitingConnectivity()).resolves.toBe(false);
    expect(h.deps.probeConnectivity).toHaveBeenCalledOnce();
  });

  it('drops stale offline connectivity probes without clobbering newer recovery or re-arming after user action or suspend', async () => {
    let releaseProbe!: (online: boolean) => void;
    const h = createHarness({
      probeConnectivity: vi.fn(() => new Promise<boolean>((resolve) => { releaseProbe = resolve; })),
    });
    const tok1 = h.nextToken();
    const pending1 = h.service.onRecoverableError('s1', { code: 'LAZY_CREATE_FAILED', message: 'failed' }, tok1);
    await h.flushMicrotasks();
    h.service.noteUserAction('s1');
    releaseProbe(false);
    await expect(pending1).resolves.toBe(false);
    expect(h.deps.arm).not.toHaveBeenCalled();
    expect(h.service.hasWaitingSession('s1')).toBe(false);

    const h2 = createHarness({
      probeConnectivity: vi.fn(() => new Promise<boolean>((resolve) => { releaseProbe = resolve; })),
    });
    const tok2 = h2.nextToken();
    const pending2 = h2.service.onRecoverableError('brand-new', { code: 'LAZY_CREATE_FAILED', message: 'failed' }, tok2);
    await h2.flushMicrotasks();
    h2.service.suspend();
    releaseProbe(false);
    await expect(pending2).resolves.toBe(false);
    expect(h2.deps.arm).not.toHaveBeenCalled();
    expect(h2.deps.cancel).not.toHaveBeenCalled();

    let releaseSave!: (saved: boolean) => void;
    const h3 = createHarness({
      probeConnectivity: vi.fn(() => new Promise<boolean>((resolve) => { releaseProbe = resolve; })),
      saveWait: vi.fn(() => new Promise<boolean>((resolve) => { releaseSave = resolve; })),
    });
    const staleTok = h3.nextToken();
    const freshTok = h3.nextToken();
    const stalePending = h3.service.onRecoverableError('s3', { code: 'LAZY_CREATE_FAILED', message: 'failed' }, staleTok);
    await h3.flushMicrotasks();
    const freshPending = h3.service.onRecoverableError('s3', { message: 'ECONNREFUSED' }, freshTok);
    await h3.flushMicrotasks();

    releaseProbe(false);
    await expect(stalePending).resolves.toBe(false);
    releaseSave(true);
    await expect(freshPending).resolves.toBe(true);
    expect(h3.service.hasWaitingSession('s3')).toBe(true);
    expect(h3.deps.arm).toHaveBeenCalledExactlyOnceWith('s3', freshTok, expect.any(Number), 'network');
  });

  it('keeps the newer connectivity-probed recovery when an older overlapping probe completes first', async () => {
    const releases: Array<(online: boolean) => void> = [];
    let currentToken = 0;
    const h = createHarness({
      probeConnectivity: vi.fn(() => new Promise<boolean>((resolve) => { releases.push(resolve); })),
      arm: vi.fn((_id, token) => token === currentToken),
      isCurrent: vi.fn((_id, token) => token === currentToken),
    });

    const olderTok = h.nextToken();
    currentToken = olderTok;
    const olderPending = h.service.onRecoverableError('s1', { code: 'LAZY_CREATE_FAILED', message: 'failed' }, olderTok);
    await h.flushMicrotasks();

    const newerTok = h.nextToken();
    currentToken = newerTok;
    const newerPending = h.service.onRecoverableError('s1', { code: 'REHYDRATE_FAILED', message: 'failed' }, newerTok);
    await h.flushMicrotasks();
    expect(releases).toHaveLength(2);

    releases[0](false);
    await expect(olderPending).resolves.toBe(false);
    expect(h.deps.arm).not.toHaveBeenCalled();

    releases[1](false);
    await expect(newerPending).resolves.toBe(true);
    expect(h.deps.arm).toHaveBeenCalledExactlyOnceWith('s1', newerTok, expect.any(Number), 'network');
    expect(h.deps.cancel).toHaveBeenCalledExactlyOnceWith('s1', olderTok);
    expect(h.service.hasWaitingSession('s1')).toBe(true);
    expect(h.activeTimers()).toHaveLength(1);
  });

  it('does not cancel a suspended wait when in-flight isEligible returns false', async () => {
    let releaseEligible!: (eligible: boolean) => void;
    let deferEligible = false;
    const h = createHarness({
      probeConnectivity: vi.fn(async () => true),
      isEligible: vi.fn(async () => {
        if (!deferEligible) return true;
        return new Promise<boolean>((resolve) => { releaseEligible = resolve; });
      }),
    });
    const tok = h.nextToken();
    await h.service.onRecoverableError('s1', { message: 'ECONNREFUSED' }, tok);
    deferEligible = true;
    await h.advanceBy(NETWORK_RECOVERY_PROBE_BACKOFF_MS[0]);

    h.service.suspend();
    releaseEligible(false);
    await h.flushMicrotasks();
    expect(h.deps.cancel).not.toHaveBeenCalled();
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

function loadRemoteContinuationWiring(bindings: Record<string, unknown>): {
  sendToAgent: ConstructorParameters<typeof AgentInputCoordinator>[0]['sendToAgent'];
  applyPendingAgentSwitch(sessionId: string, options: { autoResume?: boolean }): Promise<void>;
} {
  const none = async () => undefined;
  bindings = {
    remoteRunResume, readRemoteRunResume, isRemoteRunEndedContinuationPrompt, remoteRunRecoveryRoute: () => 'ready',
    readInterruptedTurnAutoResumeSettings: () => ({ enabled: true }), getStableSessionForTurnBoundary: () => undefined,
    readTaskRuntimePluginSettings: () => ({}), welcomeDispatchReceipts: { hasWelcome: () => false },
    orcaInterAgentDispatcher: {
      settleQueuedOrcaInterAgentAcceptedCallback: none, rollbackQueuedOrcaInterAgentAcceptedCallback: none,
    },
    queuedSendClientIds: () => [], retainQueuedBatchCallbacks: () => false,
    agentSwitchPending: new Map(), agentInputCoordinatorHolder: undefined, agentSwitchDeps: {},
    scheduledModelScope: { restoreBeforeSend: none }, applySilentGatewaySwitchForSend: none, applyPendingAgentSwitchIfIdle: none,
    recoverRenamedSessionModelOnSend: none, replayPendingSessionContextWindowBudgetUnderLock: none,
    runProviderGroupBeforeSend: none, providerGroupService: undefined, log: { info: () => {}, warn: () => {} },
    ...bindings,
  };
  const source = readFileSync(new URL('../register.ts', import.meta.url), 'utf8');
  const sendStart = source.indexOf('    sendToAgent: async (sessionId, message, createOpts, sendOpts) => {',
    source.indexOf('const inputCoordinator: AgentInputCoordinator ='));
  const sendEnd = source.indexOf('    isResumableTurnErrorCandidate:', sendStart);
  const switchStart = source.indexOf('    applyPendingAgentSwitch: async (sessionId, options) => {');
  const switchEnd = source.indexOf('    prepareCleanSafetyRebuild:', switchStart);
  if (Math.min(sendStart, sendEnd, switchStart, switchEnd) < 0) throw new Error('Remote continuation wiring not found');
  const program = transpileModule(
    `return ({${source.slice(sendStart, sendEnd)}${source.slice(switchStart, switchEnd)}});`,
    { compilerOptions: { target: ScriptTarget.ES2022 } },
  ).outputText;
  return new Function(...Object.keys(bindings), program)(...Object.values(bindings));
}

function loadRemoteProbeAuthorization(bindings: Record<string, unknown>):
  NonNullable<NetworkRecoveryAutoResumeDeps['remoteDeviceProbe']>['authorizationEpoch'] {
  const source = readFileSync(new URL('../register.ts', import.meta.url), 'utf8');
  const start = source.indexOf('    authorizationEpoch: (sessionId, token, peer) => {');
  const end = source.indexOf('    probe: async (peer)', start);
  if (start < 0 || end < 0) throw new Error('Remote recovery probe wiring not found');
  const body = 'return ({' + source.slice(start, end) + '}).authorizationEpoch;';
  const ports = { parseProviderShareAgentDeviceId, parseProviderSharePeer, REMOTE_RUN_ENDED_REASON,
    logicalPoolShare: (shareId: string) => shareId, poolTargetByResourceId: () => undefined,
    poolTargetFor: () => undefined, readAgentNetPoolPlacement: () => undefined, providerShareHostPeer, ...bindings };
  return new Function(...Object.keys(ports), body)(...Object.values(ports));
}

function loadRemoteProbeRequirement(bindings: Record<string, unknown>): (sessionId: string, token: number) => boolean {
  const source = readFileSync(new URL('../register.ts', import.meta.url), 'utf8');
  const helperStart = source.indexOf('function isUnavailableShareWait(');
  const helperEnd = source.indexOf('const networkRecoveryAutoResume =', helperStart);
  const start = source.indexOf('    isRequired: (sessionId, token) => {', helperEnd);
  const end = source.indexOf('    authorizationEpoch: (sessionId, token, peer) => {', start);
  if (Math.min(helperStart, helperEnd, start, end) < 0) throw new Error('Remote recovery probe requirement not found');
  const program = transpileModule(
    `${source.slice(helperStart, helperEnd)}return ({${source.slice(start, end)}}).isRequired;`,
    { compilerOptions: { target: ScriptTarget.ES2022 } },
  ).outputText;
  return new Function(...Object.keys(bindings), program)(...Object.values(bindings));
}

function createStartupNetworkWake(bindings: Record<string, unknown>): NetworkRecoveryAutoResumeDeps['continueSession'] {
  bindings = {
    isSleepWorkHeld: () => false,
    REMOTE_AGENT_WAKE_GATE: { isHeld: () => false },
    interruptedRemoteReadProjection: () => undefined,
    releaseInterruptedRemoteRead: () => {},
    REMOTE_RUN_ENDED_REASON,
    logicalPoolShare: (shareId: string) => shareId,
    poolTargetByResourceId: () => undefined,
    readAgentNetPoolPlacement: () => undefined,
    providerShareHostPeer,
    ...bindings,
  };
  const source = readFileSync(new URL('../register.ts', import.meta.url), 'utf8');
  const helperStart = source.indexOf('async function resumeStartupScheduledContinuation(');
  const helperEnd = source.indexOf('async function resumeStartupInterruptedSessionNow(', helperStart);
  const wakeStart = source.indexOf('  continueSession: async (sessionId, token, info, connectivityCheckedAt)', source.indexOf('const networkRecoveryAutoResume ='));
  const wakeEnd = source.indexOf('  log: (message, fields)', wakeStart);
  if (helperStart < 0 || helperEnd < 0 || wakeStart < 0 || wakeEnd < 0) throw new Error('Startup network wake wiring not found');
  const routeStart = source.indexOf('function remoteRunRecoveryRoute(');
  const routeEnd = source.indexOf('export function recordRemoteRunEnded(', routeStart);
  const wakeBody = transpileModule(
    source.slice(routeStart, routeEnd) + source.slice(helperStart, helperEnd)
      + 'return ({' + source.slice(wakeStart, wakeEnd) + '}).continueSession;',
    { compilerOptions: { target: ScriptTarget.ES2022 } },
  ).outputText;
  return new Function(...Object.keys(bindings), wakeBody)(...Object.values(bindings)) as NetworkRecoveryAutoResumeDeps['continueSession'];
}

function loadNetworkRecoverySettingsWiring(bindings: Record<string, unknown>): {
  isEligible: NetworkRecoveryAutoResumeDeps['isEligible'];
  cancel: NetworkRecoveryAutoResumeDeps['cancel'];
  restoreSavedNetworkRecoveryWait(sessionId: string): Promise<void>;
} {
  bindings = { releaseInterruptedRemoteRead: () => {}, ...bindings };
  const source = readFileSync(new URL('../register.ts', import.meta.url), 'utf8');
  const eligibleStart = source.indexOf('async function isNetworkRecoveryAutoResumeEligible(');
  const restoreStart = source.indexOf('async function restoreSavedNetworkRecoveryWait(');
  const cancelStart = source.indexOf('  cancel: (sessionId, token)', source.indexOf('const networkRecoveryAutoResume ='));
  const cancelEnd = source.indexOf('  continueSession:', cancelStart);
  if (Math.min(eligibleStart, restoreStart, cancelStart, cancelEnd) < 0) throw new Error('Network recovery settings wiring not found');
  const program = transpileModule(
    source.slice(eligibleStart, source.indexOf('type SessionRowSnapshot', eligibleStart)) +
    source.slice(restoreStart, source.indexOf('export async function restoreNetworkRecoveryWaits(', restoreStart)) +
    'return {isEligible: isNetworkRecoveryAutoResumeEligible, restoreSavedNetworkRecoveryWait,' +
    source.slice(cancelStart, cancelEnd) + '};',
    { compilerOptions: { target: ScriptTarget.ES2022 } },
  ).outputText;
  return new Function(...Object.keys(bindings), program)(...Object.values(bindings));
}

describe('AgentInputCoordinator networkRecoveryWait integration', () => {
  it('keeps the bound subscription queue head for explicit retry even during sleep', async () => {
    const onNetworkRecoverableError = vi.fn();
    const error = Object.assign(new Error('[MODEL_SELECTION_UNAVAILABLE] Subscription conflict'), {
      code: 'MODEL_SELECTION_UNAVAILABLE', reason: 'BOUND_CODEX_SUBSCRIPTION',
    });
    const coordinator = new AgentInputCoordinator(createCoordinatorDeps({
      sendToAgent: async () => { throw error; },
      shouldHoldTurnForSleep: () => true,
      onNetworkRecoverableError,
    }));
    await coordinator.enqueue('conflict', makeQueuedItem('original'));
    await vi.waitFor(() => expect(coordinator.getProjection('conflict').error).toBe(error.message));
    expect(coordinator.getProjection('conflict').pendingQueue.map(item => item.clientId)).toEqual(['original']);
    expect(onNetworkRecoverableError).not.toHaveBeenCalled();
  });

  it.each(['persisted', 'snapshot-write-failed'] as const)(
    'keeps a bound subscription conflict blocked across restart within an hour (%s)',
    async mode => {
      const now = Date.now();
      const sid = `bot-conflict-restart-${mode}`;
      const conflict = Object.assign(new Error(`[MODEL_SELECTION_UNAVAILABLE] ${ORIGINAL_SUBSCRIPTION_REQUIRED_MESSAGE}`), {
        code: 'MODEL_SELECTION_UNAVAILABLE',
        reason: 'BOUND_CODEX_SUBSCRIPTION',
      });
      let savedSnapshot: {
        items: AgentInputQueuedMessage[];
        orcaReportsStopped: boolean;
        queuePausedByUser: boolean;
      } = { items: [], orcaReportsStopped: false, queuePausedByUser: false };
      let savedAppliedKey: string | undefined;
      const order: string[] = [];

      const createStack = (failSnapshotWrite: boolean) => {
        const appliedApply = vi.fn(async () => { throw conflict; });
        const dispatched: string[] = [];
        let coordinator!: AgentInputCoordinator;
        const reconcile = createBotModelRouteReconciler({
          ownerEpoch: () => 'owner',
          read: async () => ({
            chain: [{ harness: 'codex', model: 'gpt-5', providerId: 'openai-sub-b', effort: 'medium', fastMode: false }],
            current: { agentKind: 'codex', model: 'gpt-5', providerId: 'openai', effort: 'medium', fastMode: false },
            hasRuntimeOverride: false,
          }),
          apply: appliedApply,
          beforeRememberConflict: (sessionId) => coordinator.persistBoundCodexSubscriptionConflictBarrier(sessionId),
          applied: {
            get: async () => savedAppliedKey,
            set: async (_id, key) => {
              order.push('applied:set');
              savedAppliedKey = key;
            },
          },
        });
        coordinator = new AgentInputCoordinator(createCoordinatorDeps({
          now: () => now + 60_000,
          loadQueueSnapshot: async () => ({
            items: structuredClone(savedSnapshot.items),
            orcaReportsStopped: savedSnapshot.orcaReportsStopped,
            queuePausedByUser: savedSnapshot.queuePausedByUser,
          }),
          persistQueueSnapshot: async (_id, items, orcaReportsStopped = false, queuePausedByUser = false) => {
            if (failSnapshotWrite && queuePausedByUser) throw new Error('disk full');
            if (queuePausedByUser) order.push('snapshot:paused');
            savedSnapshot = {
              items: structuredClone(items),
              orcaReportsStopped,
              queuePausedByUser,
            };
          },
          sendToAgent: async (sessionId, _wireMsg, _createOpts, sendOpts) => {
            await reconcile(sessionId);
            dispatched.push(sendOpts?.persistUserMessage?.clientId ?? 'unknown');
            await sendOpts?.persistUserMessage?.onPersisted?.(sendOpts.signal);
            return { kind: 'session-dispatch' as const, source: 'test', dispatched: true as const };
          },
        }));
        return { coordinator, reconcile, appliedApply, dispatched };
      };

      const live = createStack(mode === 'snapshot-write-failed');
      await live.coordinator.ensureQueueRestored(sid);
      await expect(live.reconcile.profileChanged(sid)).rejects.toBe(conflict);
      await expect(live.reconcile(sid)).rejects.toBe(conflict);
      expect(savedAppliedKey).toBeUndefined();
      expect(savedSnapshot.queuePausedByUser).toBe(false);
      expect(live.appliedApply).toHaveBeenCalledTimes(2);
      await live.coordinator.enqueue(sid, { ...makeQueuedItem('original', 'hello'), hostAcceptedAtMs: now - 60_000 });
      await vi.waitFor(() => expect(live.coordinator.getProjection(sid).error).toBe(conflict.message));
      expect(live.dispatched).toEqual([]);
      expect(live.appliedApply).toHaveBeenCalledTimes(3);

      if (mode === 'persisted') {
        expect(order).toEqual(['snapshot:paused', 'applied:set']);
        expect(savedSnapshot.queuePausedByUser).toBe(true);
        expect(savedAppliedKey).toBeTruthy();

        const restarted = createStack(false);
        await restarted.coordinator.ensureQueueRestored(sid);
        expect(restarted.coordinator.getProjection(sid).queuePaused).toBe(true);
        expect(restarted.coordinator.resumeRestoredQueueForStartup(sid)).toBe(false);
        await Promise.resolve();
        expect(restarted.dispatched).toEqual([]);

        await restarted.coordinator.enqueue(sid, { ...makeQueuedItem('follow-up', 'next'), hostAcceptedAtMs: now }, {
          resumeRestorePausedQueue: true,
        });
        expect(restarted.coordinator.getProjection(sid).queuePaused).toBe(true);
        expect(restarted.dispatched).toEqual([]);

        restarted.coordinator.resume(sid);
        await vi.waitFor(() => expect(restarted.dispatched).toEqual(['original']));
        restarted.coordinator.onTurnEvent(sid, 'done');
        await vi.waitFor(() => expect(restarted.dispatched).toEqual(['original', 'follow-up']));
        expect(restarted.appliedApply).not.toHaveBeenCalled();
      } else {
        expect(savedAppliedKey).toBeUndefined();
        expect(savedSnapshot.queuePausedByUser).toBe(false);

        const restarted = createStack(false);
        await restarted.coordinator.ensureQueueRestored(sid);
        expect(restarted.coordinator.resumeRestoredQueueForStartup(sid)).toBe(true);
        await vi.waitFor(() => expect(restarted.coordinator.getProjection(sid).error).toBe(conflict.message));
        expect(restarted.dispatched).toEqual([]);
        expect(restarted.appliedApply).toHaveBeenCalledOnce();
      }
    },
  );

  it('skips persisting the conflict skip key when a scheduler-managed input is excluded from queue snapshots', async () => {
    const now = Date.now();
    const sid = 'bot-conflict-scheduler-skip';
    const conflict = Object.assign(new Error(`[MODEL_SELECTION_UNAVAILABLE] ${ORIGINAL_SUBSCRIPTION_REQUIRED_MESSAGE}`), {
      code: 'MODEL_SELECTION_UNAVAILABLE',
      reason: 'BOUND_CODEX_SUBSCRIPTION',
    });
    let savedSnapshot: {
      items: AgentInputQueuedMessage[];
      orcaReportsStopped: boolean;
      queuePausedByUser: boolean;
    } = { items: [], orcaReportsStopped: false, queuePausedByUser: false };
    let savedAppliedKey: string | undefined;

    const createStack = (holdFirstApply?: Promise<void>) => {
      let applyCalls = 0;
      const appliedApply = vi.fn(async () => {
        applyCalls += 1;
        if (applyCalls === 1 && holdFirstApply) await holdFirstApply;
        throw conflict;
      });
      const dispatched: string[] = [];
      let coordinator!: AgentInputCoordinator;
      const reconcile = createBotModelRouteReconciler({
        ownerEpoch: () => 'owner',
        read: async () => ({
          chain: [{ harness: 'codex', model: 'gpt-5', providerId: 'openai-sub-b', effort: 'medium', fastMode: false }],
          current: { agentKind: 'codex', model: 'gpt-5', providerId: 'openai', effort: 'medium', fastMode: false },
          hasRuntimeOverride: false,
        }),
        apply: appliedApply,
        beforeRememberConflict: (sessionId) => coordinator.persistBoundCodexSubscriptionConflictBarrier(sessionId),
        applied: {
          get: async () => savedAppliedKey,
          set: async (_id, key) => { savedAppliedKey = key; },
        },
      });
      coordinator = new AgentInputCoordinator(createCoordinatorDeps({
        now: () => now + 60_000,
        loadQueueSnapshot: async () => ({
          items: structuredClone(savedSnapshot.items),
          orcaReportsStopped: savedSnapshot.orcaReportsStopped,
          queuePausedByUser: savedSnapshot.queuePausedByUser,
        }),
        persistQueueSnapshot: async (_id, items, orcaReportsStopped = false, queuePausedByUser = false) => {
          savedSnapshot = {
            items: structuredClone(items),
            orcaReportsStopped,
            queuePausedByUser,
          };
        },
        sendToAgent: async (sessionId, _wireMsg, _createOpts, sendOpts) => {
          await reconcile(sessionId);
          dispatched.push(sendOpts?.persistUserMessage?.clientId ?? 'unknown');
          await sendOpts?.persistUserMessage?.onPersisted?.(sendOpts.signal);
          return { kind: 'session-dispatch' as const, source: 'test', dispatched: true as const };
        },
      }));
      return { coordinator, appliedApply, dispatched };
    };

    let releaseFirstApply!: () => void;
    const firstApplyGate = new Promise<void>((resolve) => { releaseFirstApply = resolve; });
    const live = createStack(firstApplyGate);
    await live.coordinator.ensureQueueRestored(sid);
    await live.coordinator.enqueue(sid, {
      ...makeQueuedItem('sched-1', 'scheduled check'),
      hostAcceptedAtMs: now - 60_000,
      origin: { kind: 'scheduler', scheduleId: 'sched-1', scheduleName: 'nightly', runId: 'run-1' },
    });
    await vi.waitFor(() => expect(live.appliedApply).toHaveBeenCalledOnce());
    await live.coordinator.enqueue(sid, { ...makeQueuedItem('follow-up', 'next'), hostAcceptedAtMs: now - 30_000 });
    releaseFirstApply();
    await vi.waitFor(() => expect(live.coordinator.getProjection(sid).error).toBe(conflict.message));
    expect(live.dispatched).toEqual([]);
    expect(savedSnapshot.items.map(item => item.clientId)).toEqual(['follow-up']);
    expect(savedSnapshot.queuePausedByUser).toBe(false);
    expect(savedAppliedKey).toBeUndefined();

    const restarted = createStack();
    await restarted.coordinator.ensureQueueRestored(sid);
    expect(restarted.coordinator.resumeRestoredQueueForStartup(sid)).toBe(true);
    await vi.waitFor(() => expect(restarted.coordinator.getProjection(sid).error).toBe(conflict.message));
    expect(restarted.dispatched).toEqual([]);
    expect(restarted.appliedApply).toHaveBeenCalledOnce();
    expect(savedSnapshot.queuePausedByUser).toBe(true);
    expect(savedAppliedKey).toBeTruthy();
  });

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
      route: 'original', remoteRead: { readOutcome: 'unresolved-request' } };
    const restore = vi.fn();
    const wiring = loadNetworkRecoverySettingsWiring({
      agentInputCoordinatorHolder: coordinator, activeOwnerScopeKey: () => 'owner',
      savedNetworkRecoveryWaits: new Map(), app: { isPackaged: true }, networkRecoverySuspended: false,
      networkRecoveryStore: { readAll: () => [record] }, isSavedNetworkRecoveryWaitValid: async () => false,
      getSessionRowSnapshot: async () => ({ status: 'active' }), isSameStartupInterruptedTurn: () => true,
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
      expect(discardRemoteReadRecovery).toHaveBeenCalledExactlyOnceWith(sessionId, token, error);
      expect(settleInterruptedRemoteSchedule).toHaveBeenCalledExactlyOnceWith(record, error);
      expect(take).not.toHaveBeenCalled();
    } else {
      expect(take).toHaveBeenCalledTimes(outcome === 'revoked' ? 0 : 1);
      expect(discardRemoteReadRecovery).toHaveBeenCalledTimes(outcome === 'completed' ? 1 : 0);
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

  describe('multi-page remote read recovery', () => {
  const PAGE_SIZE = 512 * 1024;
  const RETENTION_MS = 60_000;
  const runId = '12345678-1234-4234-8234-123456789012';
  const sessionId = 'remote-read-pages';
  const token = 1;
  const info = { reason: NETWORK_RECOVERY_AUTO_RESUME_REASON, attempt: 1, maxAttempts: 1, sessionTotal: 0 };
  type PersistInput = { checkpoint: RemoteRunReadCheckpoint; events: readonly RecoveredRemoteEvent[] };
  type Persist = (input: PersistInput & { isCurrent: () => boolean }) => Promise<RemoteRunReadCheckpoint>;

  function pagedRun(pageCount: number, outcome: 'completed' | 'cancelled' | 'failed' = 'completed') {
    const terminalItems: unknown[] = outcome === 'completed'
      ? [{ t: 'event', event: { type: 'done', data: {} } }]
      : outcome === 'cancelled'
        ? [{ t: 'event', event: { type: 'done', data: { cancelled: true } } }]
        : [{ t: 'event', event: { type: 'error', data: { willRetry: false } } },
          { t: 'event', event: { type: 'done', data: {} } }];
    const pages: Buffer[] = [];
    const texts: string[] = [];
    for (let index = 0; index < pageCount; index++) {
      const prefix = `page-${index}:`;
      const emptyLine = Buffer.from(JSON.stringify({ t: 'event', event: { type: 'text', data: { text: prefix } } }) + '\n');
      const terminal = index === pageCount - 1
        ? Buffer.concat(terminalItems.map(item => Buffer.from(JSON.stringify(item) + '\n'))) : Buffer.alloc(0);
      const fill = PAGE_SIZE - terminal.length - emptyLine.length;
      if (fill < 0) throw new Error('Fixture page is too small');
      const text = prefix + 'x'.repeat(fill);
      const line = Buffer.from(JSON.stringify({ t: 'event', event: { type: 'text', data: { text } } }) + '\n');
      if (line.length !== PAGE_SIZE - terminal.length) throw new Error('Fixture page size mismatch');
      texts.push(text);
      pages.push(Buffer.concat([line, terminal]));
    }
    return { bytes: Buffer.concat(pages), texts, pages };
  }

  function createLogPoll(bytes: Buffer, clock: { now: number }, closedAt: number) {
    return vi.fn(async ([raw]: unknown[]) => {
      const request = parseRemoteAgentRequest(raw);
      if (request.op !== 'poll') throw new Error('Expected a poll request');
      const cursor = request.runs[0].cursor;
      if (clock.now - closedAt > RETENTION_MS) return { runs: [{ runId, cursor, missing: true }] };
      const end = Math.min(cursor + PAGE_SIZE, bytes.length);
      const data = bytes.subarray(cursor, end);
      return {
        runs: [{
          runId,
          ...(end !== cursor ? { from: cursor } : {}),
          cursor: end,
          ...(data.length ? { data: data.toString('base64') } : {}),
          ...(end === bytes.length ? { done: true } : {}),
        }],
      };
    });
  }

  function createRemoteReadWake(options: {
    poll: ReturnType<typeof vi.fn>;
    persist?: Persist;
    isCurrent?: () => boolean;
    isSavedValid?: () => boolean;
  }) {
    const remoteRead: RemoteRunReadCheckpoint = {
      runId, cursor: 0, nativeId: 'native', deviceId: 'remote-host', target: 'remote-host',
    };
    const record = {
      id: 'wait', remoteRead, startupInterruptedAt: 1,
      expiresAt: Date.now() + NETWORK_RECOVERY_MAX_WAIT_MS,
      item: makeQueuedItem('startup-continue'),
    };
    const savedNetworkRecoveryWaits = new Map([[sessionId, { token, record }]]);
    const persist = vi.fn<Persist>(options.persist ?? (async ({ checkpoint }) => checkpoint));
    const take = vi.fn(async () => true);
    const save = vi.fn(async () => true);
    const discardRemoteReadRecovery = vi.fn();
    const continueAfterNetworkRecovery = vi.fn(async () => 'resumed' as const);
    const settleInterruptedRemoteSchedule = vi.fn(async () => undefined);
    const markSessionTurnEndedDurable = vi.fn(async () => true);
    const releaseInterruptedRemoteRead = vi.fn();
    const resumeInterruptedScheduleRun = vi.fn(async () => null);
    const isCurrent = () => options.isCurrent?.() ?? true;
    const wake = createStartupNetworkWake({
      activeOwnerScopeKey: () => 'owner', networkRecoverySuspended: false,
      agentInputCoordinatorHolder: {
        isNetworkRecoveryWaitCurrent: () => isCurrent(),
        discardRemoteReadRecovery,
        continueAfterNetworkRecovery,
      },
      savedNetworkRecoveryWaits,
      isSavedNetworkRecoveryWaitValid: async () => options.isSavedValid?.() ?? true,
      isLocalSleepWait: () => false,
      remoteRunReaders: new WeakMap(), createRemoteRunReader,
      remoteAgentInvoker: () => options.poll, remoteBackgroundInvoke: vi.fn(),
      networkRecoveryStore: { take, save },
      pendingSchedulerAutoResumeRunBySession: new Map(),
      getSchedulerIfInitialized: () => ({}), schedulerQueueBridgeHolder: {}, orcaInterAgentDispatcherHolder: {},
      resumeInterruptedScheduleRun,
      getSessionRowSnapshot: async () => ({
        agentKind: 'cc', agentDeviceId: 'remote-host', sdkSessionId: 'native',
        status: 'active', workingDir: '/tmp/project', activeTurnStartedAt: 1,
      }),
      parseProviderShareAgentDeviceId: () => null,
      isPluginEngineKind: () => false, dbToMakerAgentKind: () => 'claude-code',
      persistRemoteReadMessages: persist,
      markSessionTurnEndedDurable, settleInterruptedRemoteSchedule, releaseInterruptedRemoteRead,
    });
    return {
      wake, poll: options.poll, persist, take, save, discardRemoteReadRecovery,
      continueAfterNetworkRecovery, settleInterruptedRemoteSchedule,
      markSessionTurnEndedDurable, releaseInterruptedRemoteRead,
      savedNetworkRecoveryWaits, record,
    };
  }

  it('reads every page of a finished run before its retained log expires', async () => {
    const pageCount = 6;
    const log = pagedRun(pageCount);
    const clock = { now: Date.now() };
    const closedAt = clock.now;
    const order: string[] = [];
    const seenOffsets = new Set<number>();
    const messages: string[] = [];
    const poll = createLogPoll(log.bytes, clock, closedAt);
    const pollInner = poll.getMockImplementation()!;
    poll.mockImplementation(async (request: unknown[]) => {
      order.push('poll');
      return await pollInner(request);
    });
    const persist = vi.fn<Persist>(async ({ checkpoint, events }) => {
      order.push('persist');
      for (const { offset, event } of events) {
        if (event.type !== 'text') continue;
        if (seenOffsets.has(offset)) throw new Error('Duplicate recovered message');
        seenOffsets.add(offset);
        messages.push((event.data as { text: string }).text);
      }
      return checkpoint;
    });
    const h = createRemoteReadWake({ poll, persist });
    let result: Awaited<ReturnType<typeof h.wake>> | undefined;
    for (let attempt = 0; attempt < 8; attempt++) {
      result = await h.wake(sessionId, token, info, clock.now);
      if (result !== 'capacity-wait') break;
      clock.now += NETWORK_RECOVERY_PROBE_BACKOFF_MS[0];
    }
    expect(result).toBe('superseded');
    expect(clock.now - closedAt).toBeLessThan(RETENTION_MS);
    expect(h.continueAfterNetworkRecovery).not.toHaveBeenCalled();
    expect(h.take).toHaveBeenCalledExactlyOnceWith(sessionId, 'wait');
    expect(h.discardRemoteReadRecovery).toHaveBeenCalledExactlyOnceWith(sessionId, token, true);
    expect(poll).toHaveBeenCalledTimes(pageCount);
    expect(persist).toHaveBeenCalledTimes(pageCount);
    expect(persist.mock.calls.map(([input]) => input.checkpoint.cursor))
      .toEqual(Array.from({ length: pageCount }, (_, index) => (index + 1) * PAGE_SIZE));
    expect(persist.mock.calls.at(-1)![0].checkpoint).toMatchObject({
      cursor: pageCount * PAGE_SIZE, readOutcome: 'completed',
    });
    expect(order).toEqual(Array.from({ length: pageCount }, () => ['poll', 'persist']).flat());
    expect(messages).toEqual(log.texts);
    expect(seenOffsets.size).toBe(pageCount);
    expect(h.savedNetworkRecoveryWaits.has(sessionId)).toBe(false);
  });

  it.each([
    ['no run entry', async () => ({ runs: [] })],
    ['unchanged cursor', async () => ({ runs: [{ runId, from: 0, cursor: 0 }] })],
  ] as const)('backs off on an empty page (%s) without busy polling', async (_name, emptyPoll) => {
    const poll = vi.fn(emptyPoll);
    const h = createRemoteReadWake({ poll });
    await expect(h.wake(sessionId, token, info, Date.now())).resolves.toBe('capacity-wait');
    expect(poll).toHaveBeenCalledOnce();
    expect(h.persist).not.toHaveBeenCalled();
    expect(h.record.remoteRead.cursor).toBe(0);
  });

  it('backs off after a failed page save and retries from the same cursor', async () => {
    const log = pagedRun(2);
    const clock = { now: Date.now() };
    const poll = createLogPoll(log.bytes, clock, clock.now);
    let fail = true;
    const persist = vi.fn<Persist>(async ({ checkpoint }) => {
      if (fail) {
        fail = false;
        throw new Error('Storage unavailable');
      }
      return checkpoint;
    });
    const h = createRemoteReadWake({ poll, persist });
    await expect(h.wake(sessionId, token, info, clock.now)).resolves.toBe('capacity-wait');
    expect(poll).toHaveBeenCalledOnce();
    expect(persist).toHaveBeenCalledOnce();
    expect(h.record.remoteRead.cursor).toBe(0);
    clock.now += NETWORK_RECOVERY_PROBE_BACKOFF_MS[0];
    await expect(h.wake(sessionId, token, info, clock.now)).resolves.toBe('superseded');
    expect(poll).toHaveBeenCalledTimes(3);
    expect(persist.mock.calls.map(([input]) => input.checkpoint.cursor))
      .toEqual([PAGE_SIZE, PAGE_SIZE, 2 * PAGE_SIZE]);
    expect(h.continueAfterNetworkRecovery).not.toHaveBeenCalled();
  });

  it.each(['completed', 'cancelled', 'failed'] as const)(
    'stops after a bounded batch and resumes the same run with the %s terminal page', async outcome => {
      const pageCount = 18;
      const log = pagedRun(pageCount, outcome);
      const clock = { now: Date.now() };
      const poll = createLogPoll(log.bytes, clock, clock.now);
      const persist = vi.fn<Persist>(async ({ checkpoint }) => checkpoint);
      const h = createRemoteReadWake({ poll, persist });
      await expect(h.wake(sessionId, token, info, clock.now)).resolves.toBe('capacity-wait');
      expect(poll).toHaveBeenCalledTimes(8);
      expect(persist).toHaveBeenCalledTimes(8);
      expect(h.record.remoteRead.cursor).toBe(8 * PAGE_SIZE);
      clock.now += NETWORK_RECOVERY_PROBE_BACKOFF_MS[0];
      await expect(h.wake(sessionId, token, info, clock.now)).resolves.toBe('capacity-wait');
      expect(poll).toHaveBeenCalledTimes(16);
      expect(h.record.remoteRead.cursor).toBe(16 * PAGE_SIZE);
      clock.now += NETWORK_RECOVERY_PROBE_BACKOFF_MS[0];
      await expect(h.wake(sessionId, token, info, clock.now)).resolves.toBe('superseded');
      expect(poll).toHaveBeenCalledTimes(pageCount);
      expect(persist).toHaveBeenCalledTimes(pageCount);
      expect(persist.mock.calls.at(-1)![0].checkpoint.readOutcome).toBe(outcome);
      expect(h.continueAfterNetworkRecovery).not.toHaveBeenCalled();
      const expectedError = outcome === 'completed' ? undefined
        : outcome === 'cancelled' ? 'The original remote run was cancelled.' : 'The original remote run failed.';
      if (expectedError) {
        expect(h.settleInterruptedRemoteSchedule).toHaveBeenCalledWith(h.record, expectedError);
        expect(h.discardRemoteReadRecovery).toHaveBeenCalledWith(sessionId, token, expectedError);
        expect(h.save).toHaveBeenLastCalledWith(expect.objectContaining({
          error: expectedError, autoResumeStoppedAt: expect.any(Number),
        }), expect.any(Function));
      } else {
        expect(h.discardRemoteReadRecovery).toHaveBeenCalledExactlyOnceWith(sessionId, token, true);
      }
    });

  it.each(['current', 'valid'] as const)('stops reading further pages when the task becomes invalid (%s)', async reason => {
    const log = pagedRun(6);
    const clock = { now: Date.now() };
    const poll = createLogPoll(log.bytes, clock, clock.now);
    let current = true;
    let valid = true;
    const persist = vi.fn<Persist>(async ({ checkpoint }) => {
      if (reason === 'current') current = false;
      else valid = false;
      return checkpoint;
    });
    const h = createRemoteReadWake({ poll, persist, isCurrent: () => current, isSavedValid: () => valid });
    await expect(h.wake(sessionId, token, info, clock.now)).resolves.toBe('superseded');
    expect(poll).toHaveBeenCalledOnce();
    expect(persist).toHaveBeenCalledOnce();
    expect(h.continueAfterNetworkRecovery).not.toHaveBeenCalled();
  });

  it('stops at an unresolved request boundary for manual recovery without replaying tools', async () => {
    const firstPage = pagedRun(2).pages[0];
    const request = { t: 'request', requestId: 'eeeecafe-1234-4234-8234-123456789012',
      request: { type: 'http', method: 'POST', path: '/tool', headers: [] } };
    const line = (row: unknown) => Buffer.from(JSON.stringify(row) + '\n');
    const before = line({ t: 'event', event: { type: 'tool_use', data: { toolName: 'Bash', toolUseId: 'tool-1', input: { command: 'echo ok' } } } });
    const beforeResult = line({ t: 'event', event: { type: 'tool_result', data: { toolUseId: 'tool-1', summary: 'ok' } } });
    const after = line({ t: 'event', event: { type: 'tool_use', data: { toolName: 'Bash', toolUseId: 'tool-2', input: { command: 'echo later' } } } });
    const bytes = Buffer.concat([firstPage, before, beforeResult, line(request), after]);
    const clock = { now: Date.now() };
    const poll = createLogPoll(bytes, clock, clock.now);
    const persisted: RecoveredRemoteEvent[] = [];
    const persist = vi.fn<Persist>(async ({ checkpoint, events }) => {
      persisted.push(...events);
      return checkpoint;
    });
    const h = createRemoteReadWake({ poll, persist });
    await expect(h.wake(sessionId, token, info, clock.now)).resolves.toBe('superseded');
    expect(poll).toHaveBeenCalledTimes(2);
    expect(h.continueAfterNetworkRecovery).not.toHaveBeenCalled();
    const error = expect.stringContaining('continuing manually');
    expect(h.settleInterruptedRemoteSchedule).toHaveBeenCalledExactlyOnceWith(h.record, error);
    expect(h.discardRemoteReadRecovery).toHaveBeenCalledExactlyOnceWith(sessionId, token, error);
    expect(persist.mock.calls.at(-1)![0].checkpoint).toMatchObject({
      cursor: PAGE_SIZE + before.length + beforeResult.length, readOutcome: 'unresolved-request',
    });
    expect(persisted.map(({ offset, event }) => [offset, event.type])).toEqual([
      [0, 'text'],
      [PAGE_SIZE, 'tool_use'],
      [PAGE_SIZE + before.length, 'tool_result'],
    ]);
    expect(new Set(persisted.map(({ offset, projectionIndex }) => `${offset}:${projectionIndex ?? 0}`)).size).toBe(3);
  });
  });

  it.each(['owner', 'permission', 'storage'] as const)('logs a redacted reason when remote read recovery is rejected by %s', async rejection => {
    const source = readFileSync(new URL('../register.ts', import.meta.url), 'utf8');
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
  it.each(['stays', 'moves', 'stays after a failed start', 'moves after a failed start'] as const)(
    'continues an ended remote run when the original computer returns: the task %s', async scenario => {
    const sessionId = 'ended-remote-run';
    const moves = scenario.startsWith('moves');
    const startFails = scenario.endsWith('failed start');
    const run = { runId: '12345678-1234-4234-8234-123456789012', cursor: 0, nativeId: 'native-1', deviceId: 'studio', target: 'studio' };
    const now = Date.now();
    const row = { id: sessionId, source: 'desktop', status: 'active', agentDeviceId: 'studio', sdkSessionId: 'native-1' as string | null,
      activeTurnStartedAt: now - 60_000 };
    const endedRemoteRuns = new Map<string, { scope: string; read: typeof run }>();
    const waits: Array<{ token: number; signals: { reason?: string } }> = [];
    const starts: Array<{ text: string; pinned: boolean }> = [];
    const route = vi.fn(async (_id: string, options: { resumingRemoteRun?: true }) => {
      if (!moves || !options.resumingRemoteRun) return { switched: false };
      Object.assign(row, { agentDeviceId: 'share:other', sdkSessionId: null });
      return { switched: true };
    });
    let startsToFail = startFails ? 1 : 0;
    const wiring = loadRemoteContinuationWiring({
      endedRemoteRuns, activeOwnerScopeKey: () => 'owner', networkRecoverySuspended: false,
      getSessionRowSnapshot: async () => row, getSessionRowSnapshotStrict: async () => row,
      runDesktopModelGroupBeforeSend: route,
      sendToAgentAccepted: async (id: string, message: { content: string }, _opts: object, sendOpts: AgentInputSendOpts) => {
        await wiring.applyPendingAgentSwitch(id, { autoResume: true });
        const pin = remoteRunResume.getStore();
        starts.push({ text: message.content, pinned: !!pin && !pin.released });
        if (message.content.startsWith(CONTINUE_AFTER_REMOTE_RUN_ENDED_PROMPT) && startsToFail-- > 0) {
          return { outcome: { kind: 'host-send', accepted: false, code: 'LAZY_CREATE_FAILED', source: 'test', context: 'test',
            message: '[REMOTE_AGENT_DEVICE_UNREACHABLE] target device offline' } };
        }
        await sendOpts.persistUserMessage?.onPersisted?.(sendOpts.signal);
        return { outcome: { kind: 'session-dispatch', source: 'test', dispatched: true } };
      },
    });
    const coordinator: AgentInputCoordinator = new AgentInputCoordinator(createCoordinatorDeps({
      getSdkSessionId: async () => row.sdkSessionId ?? undefined,
      hasAssistantProgressAfter: async () => true,
      sendToAgent: wiring.sendToAgent,
      onNetworkRecoverableError: (_id, signals, _item, token) => { waits.push({ token, signals }); },
      onDiscardedQueuedMessage: (_id, item) => { coordinator.restoreAutoResumeRecovery(sessionId, item.clientId, null); },
    }));
    await coordinator.enqueue(sessionId, makeQueuedItem('original-turn', 'Run the next step'));
    await vi.waitFor(() => expect(starts).toHaveLength(1));
    endedRemoteRuns.set(sessionId, { scope: 'owner', read: run });
    coordinator.onTurnEvent(sessionId, 'error', 'Remote agent stream closed (missing)', { reason: REMOTE_RUN_ENDED_REASON });
    coordinator.onTurnEvent(sessionId, 'done');

    const resume = async (attempt: number) => {
      const { token } = waits[attempt - 1];
      const ended = coordinator.isEndedRemoteRunWait(sessionId, token);
      const read = ended ? endedRemoteRuns.get(sessionId)?.read : undefined;
      expect(!!read).toBe(ended);
      endedRemoteRuns.delete(sessionId);
      expect(coordinator.armNetworkRecoveryWait(sessionId, token, now + NETWORK_RECOVERY_MAX_WAIT_MS, 'remote-device')).toBe(true);
      const info = { reason: NETWORK_RECOVERY_AUTO_RESUME_REASON, attempt, maxAttempts: 3, sessionTotal: 0 };
      await expect(coordinator.continueAfterNetworkRecovery(sessionId, token, info, undefined,
        read ? { ...read, sessionId } : undefined)).resolves.toBe('resumed');
      await vi.waitFor(() => expect(starts).toHaveLength(attempt + 1));
    };
    expect(waits).toHaveLength(1);
    await resume(1);
    expect(route.mock.calls.map(([, options]) => options.resumingRemoteRun === true)).toEqual([false, true]);
    expect(starts[1]).toEqual({ text: expect.stringContaining(CONTINUE_AFTER_REMOTE_RUN_ENDED_PROMPT), pinned: !moves });
    if (startFails) {
      await vi.waitFor(() => expect(waits).toHaveLength(2));
      await resume(2);
      expect(starts[2]).toEqual({
        text: expect.stringContaining(moves ? CONTINUE_AFTER_ERROR_PROMPT : CONTINUE_AFTER_REMOTE_RUN_ENDED_PROMPT), pinned: !moves,
      });
    }
    await vi.waitFor(() => expect(coordinator.hasActiveDispatchedTurn(sessionId)).toBe(true));
    expect(coordinator.getProjection(sessionId).error).toBeNull();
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
    'offline start with remote provider recovering',
    'offline start with remote provider recovering after 16 seconds',
    'offline start with remote provider and Lead permission changed at Orca dispatch',
    'offline start with remote provider and Lead Plan changed at Orca dispatch',
    'offline start with remote provider and share directory confirmed active',
    'offline start with remote provider and share directory confirmed paused',
    'offline start with remote provider still unreachable',
    'offline start with remote provider and revoked Lead permissions',
    'offline start with remote provider and unavailable Lead authority',
    'offline start with remote provider and permanent provider rejection',
    'offline start with remote provider disabled before enqueue',
    'offline start with remote provider and update marker only',
    'authority local network permission',
    'authority local network Plan',
    'authority remote provider permission',
    'authority remote provider Plan',
    'authority online stagger permission',
    'authority online stagger Plan',
    'authority online stagger unchanged',
    'authority online stagger cold to warm',
    'authority remote provider direct input',
    'authority remote provider direct input fails',
    'authority local network direct input',
    'authority online stagger direct input',
    'authority candidate direct input',
    'authority probe direct input',
    'authority candidate queued input',
    'authority probe queued input',
    'authority classified candidate direct input',
    'authority classified candidate queued input',
    'authority before enqueue direct input',
    'authority after enqueue queued input',
    'authority ordinary direct input',
    'authority no candidates direct input',
    'authority remote provider queued input',
    'authority online stagger queued input',
    'authority remote provider queued input fails',
    'authority remote provider queued input denied',
    'authority remote provider queued input automatic',
    'authority remote provider queued input scheduler',
    'authority remote provider queued input wakeup',
    'authority remote provider queued input Continue',
    'authority remote provider queued input replay',
    'authority remote provider queued input image',
    'authority before enqueue queued input image',
    'authority before enqueue queued input failed image',
    'authority capture failure',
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
    'fresh Lead input dispatched',
    'fresh Lead input behind restored queue',
  ] as const)('classifies startup continuation through the Lead: %s', async (placement) => {
    const sessionId = 'interrupted-worker';
    const dispatched = vi.fn();
    const freshLeadQueued = placement === 'fresh Lead input behind restored queue';
    const hasLeadInput = placement === 'crash-restored Lead input' || placement === 'user-paused Lead input' || freshLeadQueued;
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
    const ordinaryInput = placement === 'authority ordinary direct input';
    const noCandidates = placement === 'authority no candidates direct input';
    const row = {
      id: sessionId, source: 'desktop', status: 'active', workingDir: '/tmp/project', model: 'gpt-5',
      activeTurnStartedAt: 5_000, orcaRole: ordinaryInput ? null : 'worker',
    };
    const readSession = vi.fn(async () => row);
    const sharePaused = placement === 'offline start with remote provider and share directory confirmed paused';
    const shareActive = placement === 'offline start with remote provider and share directory confirmed active';
    const shareDirectoryRecovers = sharePaused || shareActive;
    const authorityScenario = placement.startsWith('authority ');
    const directInput = placement.includes('direct input');
    const queuedInput = placement.includes(' queued input') && authorityScenario;
    const atCandidate = placement.startsWith('authority candidate');
    const atProbe = placement.startsWith('authority probe');
    const atClassifiedCandidate = placement.startsWith('authority classified candidate');
    const beforeEnqueue = placement.startsWith('authority before enqueue');
    const afterEnqueue = placement.startsWith('authority after enqueue');
    const beforeBatch = atCandidate || atProbe || atClassifiedCandidate;
    const inputDenied = placement.endsWith('input denied');
    const inputAutomatic = placement.endsWith('input automatic');
    const inputScheduler = placement.endsWith('input scheduler');
    const inputWakeup = placement.endsWith('input wakeup');
    const inputContinue = placement.endsWith('input Continue');
    const inputReplay = placement.endsWith('input replay');
    const failedImage = placement.endsWith('input failed image');
    const inputImage = failedImage || placement.endsWith('input image');
    const admission = Promise.withResolvers<void>();
    const initialGate = Promise.withResolvers<void>();
    const initialGateReached = Promise.withResolvers<void>();
    const blockBatch = async () => {
      initialGateReached.resolve();
      await initialGate.promise;
    };
    const providerWait = placement.startsWith('authority remote provider');
    const localNetworkWait = placement.startsWith('authority local network');
    const captureFails = placement === 'authority capture failure';
    const worker = {
      sessionId,
      executionDevice: placement === 'other computer' ? { deviceId: 'mac-mini' } : null,
      session: {
        agentDeviceId: shareDirectoryRecovers ? 'share:shared-openai'
          : placement === 'local remote-provider online' || placement === 'local remote-provider offline'
          || placement.startsWith('offline start with remote provider') || providerWait
          ? 'provider-mac'
          : placement === 'local shared-provider reachable' || placement === 'local shared-provider unreachable'
            ? 'share:shared-openai'
            : null,
      },
    };
    const noteDispatchStarting = vi.fn();
    const disabledBeforeEnqueue = placement === 'offline start with remote provider disabled before enqueue';
    const updateMarkerOnly = placement === 'offline start with remote provider and update marker only';
    const changesLeadPermission = placement === 'offline start with remote provider and Lead permission changed at Orca dispatch';
    const changesLeadPlan = placement === 'offline start with remote provider and Lead Plan changed at Orca dispatch';
    const leadChangesInOrca = changesLeadPermission || changesLeadPlan;
    let leadPermission = 'default';
    let leadPlan = false;
    let autoResumeEnabled = !updateMarkerOnly;
    let assertWorkerCurrent: (() => Promise<void>) | undefined;
    const dispatchWorkerTask = vi.fn(async (params: { hostContinuation: (item: AgentInputQueuedMessage) => boolean | Promise<boolean> }, assertCurrent: () => Promise<void>) => {
      assertWorkerCurrent = assertCurrent;
      if (changesLeadPermission) leadPermission = 'bypassPermissions';
      if (changesLeadPlan) leadPlan = true;
      const assertDeliveryCurrent = leadChangesInOrca ? await readLeadAuthority() : undefined;
      try {
        await assertCurrent();
        await assertDeliveryCurrent?.();
      } catch (error) {
        if (leadChangesInOrca && error instanceof Error && error.message === 'Task permissions changed before delivery') {
          return { dispatched: false };
        }
        throw error;
      }
      if (placement === 'rejected') return { dispatched: false };
      if (placement === 'user took over') {
        const generation = coordinator.getGeneration(sessionId);
        coordinator.enqueue(sessionId, makeQueuedItem('user', 'replacement input'));
        expect(coordinator.getGeneration(sessionId)).toBe(generation);
        await expect(assertCurrent()).rejects.toThrow('superseded');
      }
      if (beforeEnqueue) await blockBatch();
      if (disabledBeforeEnqueue) autoResumeEnabled = false;
      const decision = params.hostContinuation({
        ...makeQueuedItem('startup-continue', CONTINUE_AFTER_APP_EXIT_PROMPT),
        origin: { ...leadOrigin, displayText: CONTINUE_AFTER_APP_EXIT_PROMPT },
      });
      admission.resolve();
      const queued = await decision;
      if (afterEnqueue) await blockBatch();
      return { dispatched: false, queued, queueHeld: placement === 'held after enqueue' };
    });
    const saved = new Map<string, SavedNetworkRecoveryWait>();
    let online = authorityScenario && !localNetworkWait;
    const delayedProvider = leadChangesInOrca || shareDirectoryRecovers
      || placement === 'offline start with remote provider recovering after 16 seconds';
    const lostLeadPermission = placement === 'offline start with remote provider and revoked Lead permissions';
    const leadUnavailable = placement === 'offline start with remote provider and unavailable Lead authority';
    const providerStaysDown = placement === 'offline start with remote provider still unreachable';
    const providerRejected = placement === 'offline start with remote provider and permanent provider rejection';
    let peerRestored = !providerWait && !delayedProvider && !lostLeadPermission && !leadUnavailable && !providerStaysDown && !providerRejected;
    let allowLead = !leadUnavailable;
    let testNow = Date.now();
    let leadIsLive = false;
    const leadRow = () => ({ status: 'active', clearedAt: null, permissionMode: leadPermission, planModeEnabled: leadPlan });
    const liveLead = () => leadIsLive ? {
      stablePermissionModeState: { mode: leadPermission }, stablePlanModeState: { enabled: leadPlan },
    } : null;
    const readLeadAuthority = vi.fn(async () => {
      if (atCandidate) await blockBatch();
      if (captureFails) throw new Error('Task storage unavailable');
      const baselines = captureOrcaDeliveryBaselines({ row: leadRow(), live: liveLead() });
      return async () => {
        if (!allowLead || evaluateOrcaDeliveryScope({
          ...baselines, row: leadRow(), live: liveLead(), allowColdStartupLead: true,
        }) !== 'ok') {
          throw new Error('Task permissions changed before delivery');
        }
      };
    });
    const probeProvider = vi.fn(async () => {
      if (shareDirectoryRecovers) {
        if (!peerRestored) return classifyStartupWorkerProviderProbeFailure(new Error(PROVIDER_SHARE_UNAVAILABLE_MESSAGE));
        if (sharePaused) return classifyStartupWorkerProviderProbeFailure(new Error('[REMOTE_AGENT_SHARE_PAUSED] the owner has paused this share'));
      }
      return providerRejected ? 'ineligible' as const : online && peerRestored;
    });
    const timers = new Map<object, () => void>();
    const settled = Promise.withResolvers<boolean>();
    const candidates = [{ sessionId, interruptedAt: row.activeTurnStartedAt }];
    const broadcastPatch = vi.fn();
    const pending = new StartupAutoContinuePending({
      currentScope: () => owner, isEnabled: () => true,
      readBootInterruption: async () => row.activeTurnStartedAt, broadcastPatch,
      setTimer: () => undefined, clearTimer: () => {}, log: () => {},
    });
    if (authorityScenario || leadChangesInOrca || sharePaused) {
      expect(pending.isPending(sessionId, row.activeTurnStartedAt)).toBe(true);
    }
    const entry = loadStartupInterruptedEntry({
      agentInputCoordinatorHolder: coordinator, activeOwnerScopeKey: () => owner, networkRecoverySuspended: false,
      isAppSessionBoundaryPending: () => false,
      sessionTurnActivityTracker: { isSessionInTurn: () => false },
      hasSavedOrActiveUsageLimitWait: () => false, hasSavedOrActiveNetworkRecoveryWait: () => false,
      getSessionRowSnapshot: readSession, parseOrcaRemoteLead: () => null,
      readHostAutoContinueInterruption,
      startupAutoContinuePending: {
        noteDispatchStarting,
        decide: (scope: string, ids: string[]) => pending.decide(scope, ids),
        noteDispatched: () => settled.resolve(true),
        release: (id: string) => { pending.release(id); settled.resolve(false); },
      },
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
      StartupInterruptedAutoResumeRunner, app: { isPackaged: true, getPath: () => '/test/user-data' },
      activeStartupAutoResumeRunner: null, startupAutoResumeState: null, startupAutoResumeReadyScope: null,
      readInterruptedTurnAutoResumeSettings: () => ({ enabled: autoResumeEnabled }),
      latchStartupInterruptedResumeMarker: () => disabledBeforeEnqueue || updateMarkerOnly,
      captureStartupOrcaLeadAuthority: readLeadAuthority,
      Date: class extends Date { static now() { return testNow; } },
      createStartupRunWorkerProviderReachability: () => createStartupWorkerProviderReachability({
        isPeerOnline: () => false, probe: probeProvider, now: () => testNow,
        setTimer: (callback, delay) => setTimeout(callback, delay),
        clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
      }),
      listInterruptedResumeCandidateRows: async () => noCandidates ? [] : candidates,
      listInterruptedPendingRows: async () => [],
      getPersistedInputClientIds: () => { throw new Error('Input arrival must not query persisted IDs'); },
      hasStartupAutoResumeStopped: async () => {
        if (atClassifiedCandidate) await blockBatch();
        return false;
      },
      checkHostOutboundConnectivity: async () => {
        if (atProbe) await blockBatch();
        return online;
      },
      setTimeout: (callback: () => void) => {
        const timer = { unref: () => {} };
        timers.set(timer, callback);
        return timer;
      },
      clearTimeout: (timer: object) => timers.delete(timer),
      log: { info: () => {}, warn: () => {} },
    });

    if (!ordinaryInput) expect(await entry.offline(sessionId)).toBe(false);
    expect(saved.size).toBe(0);
    const admitted = placement === 'local'
      || placement === 'local remote-provider online'
      || placement === 'local shared-provider reachable'
      || placement === 'held after enqueue'
      || placement === 'crash-restored Lead input';
    const isWorkerProviderReachable = async (agentDeviceId: string | null) =>
      agentDeviceId === null || (agentDeviceId === 'provider-mac' && placement === 'local remote-provider online')
      || (agentDeviceId === 'share:shared-openai' && placement === 'local shared-provider reachable');
    const tick = () => {
      const next = timers.entries().next();
      if (next.done) throw new Error('No startup timer was scheduled');
      const [timer, callback] = next.value;
      timers.delete(timer);
      callback();
    };
    if (authorityScenario) {
      const start = entry.start();
      if (beforeBatch) await initialGateReached.promise;
      const summary = beforeBatch ? undefined : await start;
      const runner = entry.getRunner();
      if (captureFails) {
        expect(summary).toEqual({ mode: 'none', count: 0 });
        expect(runner.isCovering(sessionId)).toBe(false);
        expect(dispatched).not.toHaveBeenCalled();
      } else {
        if (!beforeBatch) {
          expect(summary).toEqual(noCandidates ? { mode: 'none', count: 0 } :
            { mode: providerWait || localNetworkWait ? 'waiting-network' : 'resumed', count: 1 });
        }
        if (directInput || queuedInput) {
          const ready = Promise.withResolvers<void>();
          const preparing = Promise.withResolvers<void>();
          const failPreparation = placement.endsWith('fails');
          const newInput = makeQueuedItem(
            inputWakeup ? 'remote-exec-bg:test' : 'new-user-input',
            inputContinue ? CONTINUE_AFTER_APP_EXIT_PROMPT : 'new user input',
          );
          if (inputScheduler) newInput.origin = { kind: 'scheduler', scheduleId: 'schedule', scheduleName: 'Scheduled input' };
          if (inputImage) {
            newInput.files = [{
              id: 'fixture', name: 'fixture.png', category: 'image', ext: '.png',
              path: 'clipboard://fixture', mimeType: 'image/png', size: 3, base64: 'AAAA',
            }];
          }
          const enqueueCalls = inputImage ? vi.spyOn(coordinator, 'enqueue') : undefined;
          const startupEnqueue = inputImage ? vi.spyOn(coordinator, 'enqueueStartupInterruptedContinuation') : undefined;
          const prepare = async () => {
            preparing.resolve();
            await ready.promise;
          };
          const ipc = new IpcHarness();
          registerMakerSessionSendHandler(ipc, {
            onDirectUserInput: entry.noteStartupUserInput,
            sendToAgentAccepted: async () => {
              await prepare();
              coordinator.enqueue(sessionId, newInput);
              return { accepted: true };
            },
          });
          const enqueue = createInputEnqueueHarness(coordinator, {
            remote: providerWait && !inputImage,
            codexImageRoute: inputImage
              ? { model: { id: 'fixture-model' }, row: { orcaRole: 'worker' }, beforeRead: prepare }
              : undefined,
            wasPersisted: (_id, clientId) => inputReplay && clientId === newInput.clientId,
            holdStartupImageCheck: entry.holdStartupImageCheck,
            noteStartupUserInput: entry.noteStartupUserInput,
            prepareAutoTitle: async () => { if (!inputImage) await prepare(); return () => {}; },
            assertBotDmThreadInputAllowed: async () => {
              if (inputDenied) throw new Error('input permission denied');
            },
          }).enqueue;
          const invoke = () => directInput
            ? ipc.invoke(MAKER_INVOKE.SEND, sessionId, { type: 'user', content: newInput.text })
            : enqueue({}, sessionId, inputAutomatic ? leadInput : newInput);
          if (beforeEnqueue || afterEnqueue) {
            tick();
            await initialGateReached.promise;
          }
          const readsBeforeSend = readSession.mock.calls.length;
          const receipt = providerWait
            ? runDeviceLinkInvokeContext({
                controllerDeviceId: 'peer',
                channel: directInput ? MAKER_INVOKE.SEND : MAKER_INVOKE.INPUT_ENQUEUE,
              }, invoke)
            : invoke();
          const result = receipt.then(value => ({ value }), error => ({ error }));
          if (inputDenied) {
            await expect(result).resolves.toMatchObject({ error: expect.objectContaining({ message: 'input permission denied' }) });
          }
          else if (inputReplay) await expect(result).resolves.toMatchObject({ value: { accepted: true } });
          else await preparing.promise;
          if (noCandidates) expect(readSession).toHaveBeenCalledTimes(readsBeforeSend);
          if (inputImage) {
            expect(runner.isCovering(sessionId)).toBe(true);
            expect(enqueueCalls).not.toHaveBeenCalled();
            expect(dispatched).not.toHaveBeenCalled();
          }

          online = true;
          peerRestored = true;
          if (beforeBatch) {
            initialGate.resolve();
            await expect(start).resolves.toEqual({ mode: 'none', count: 0 });
          } else if (beforeEnqueue || afterEnqueue) {
            initialGate.resolve();
          } else {
            runner.notifyNetworkChanged();
            if (timers.size > 0) tick();
          }

          if (beforeEnqueue && inputImage) {
            await admission.promise;
            expect(startupEnqueue).not.toHaveBeenCalled();
            expect(runner.isCovering(sessionId)).toBe(true);
            expect(coordinator.hasActiveDispatchedTurn(sessionId)).toBe(false);
            expect(coordinator.getProjection(sessionId).pendingQueue).toHaveLength(0);
            if (failedImage) {
              ready.reject(new Error('route unavailable'));
              await expect(result).resolves.toMatchObject({ error: expect.objectContaining({ message: 'route unavailable' }) });
              await expect(settled.promise).resolves.toBe(true);
              await vi.waitFor(() => expect(dispatched).toHaveBeenCalledOnce());
              expect(dispatched.mock.calls[0]?.[0].content).toContain(CONTINUE_AFTER_APP_EXIT_PROMPT);
              runner.cancel();
              return;
            }
          }
          const preservesStartup = inputAutomatic || inputDenied || inputReplay || inputScheduler || inputWakeup
            || inputContinue || ordinaryInput || afterEnqueue;
          if (preservesStartup) {
            if (!ordinaryInput && !afterEnqueue) {
              await vi.waitFor(() => expect(runner.isWaitingForNetwork(sessionId)).toBe(false));
              tick();
            }
            await expect(settled.promise).resolves.toBe(true);
            await vi.waitFor(() => expect(dispatched).toHaveBeenCalledOnce());
            expect(dispatched.mock.calls[0]?.[0].content).toContain(CONTINUE_AFTER_APP_EXIT_PROMPT);
            entry.noteStartupUserInput(sessionId, 'input after startup enqueue', 'later-input');
            expect(runner.isCovering(sessionId)).toBe(true);
          } else if (!noCandidates && !inputImage) {
            expect(runner.isCovering(sessionId)).toBe(false);
            if (!atCandidate && !atClassifiedCandidate) await expect(settled.promise).resolves.toBe(false);
            expect(dispatchWorkerTask).toHaveBeenCalledTimes(beforeEnqueue ? 1 : 0);
            expect(dispatched).not.toHaveBeenCalled();
            expect(broadcastPatch).toHaveBeenLastCalledWith(sessionId, {
              interruptedTurnStartedAt: row.activeTurnStartedAt, autoContinuePending: false,
            });
          }
          if (failPreparation) ready.reject(new Error('provider preparation failed'));
          else ready.resolve();
          if (failPreparation) {
            await expect(result).resolves.toMatchObject({ error: expect.objectContaining({ message: 'provider preparation failed' }) });
          } else if (!inputDenied) {
            await expect(result).resolves.toHaveProperty('value');
          }
          if (inputImage) {
            await expect(settled.promise).resolves.toBe(false);
            expect(runner.isCovering(sessionId)).toBe(false);
            expect(dispatchWorkerTask).toHaveBeenCalledTimes(beforeEnqueue ? 1 : 0);
            expect(broadcastPatch).toHaveBeenLastCalledWith(sessionId, {
              interruptedTurnStartedAt: row.activeTurnStartedAt, autoContinuePending: false,
            });
          }
          if (ordinaryInput || afterEnqueue) {
            await vi.waitFor(() => expect(coordinator.hasActiveDispatchedTurn(sessionId)).toBe(true));
            coordinator.onTurnEvent(sessionId, 'done');
            await vi.waitFor(() => expect(dispatched).toHaveBeenCalledTimes(2));
            expect(dispatched.mock.calls[1]?.[0].content).toBe(newInput.text);
          } else if (!preservesStartup && !failPreparation) {
            if (inputImage) await vi.waitFor(() => expect(dispatched).toHaveBeenCalledOnce());
            else await vi.waitFor(() => expect(dispatched.mock.calls.map(([wire]) => wire.content)).toEqual([newInput.text]));
          }
          if (inputImage) {
            expect(enqueueCalls).toHaveBeenCalledExactlyOnceWith(sessionId,
              expect.objectContaining({ clientId: newInput.clientId }), expect.anything());
          }
          runner.cancel();
          return;
        }
        const permissionChanges = placement.endsWith(' permission');
        const planChanges = placement.endsWith(' Plan');
        if (permissionChanges) leadPermission = 'bypassPermissions';
        if (planChanges) leadPlan = true;
        leadIsLive = placement.endsWith('cold to warm');
        if (providerWait || localNetworkWait) {
          online = true;
          peerRestored = true;
          runner.notifyNetworkChanged();
          tick();
          await vi.waitFor(() => expect(runner.isWaitingForNetwork(sessionId)).toBe(false));
        }
        if (timers.size > 0) tick();
        const continued = !permissionChanges && !planChanges;
        expect(await settled.promise).toBe(continued);
        expect(runner.isCovering(sessionId)).toBe(continued);
        if (continued) await vi.waitFor(() => expect(dispatched).toHaveBeenCalledOnce());
        else expect(dispatched).not.toHaveBeenCalled();
      }
      if (!runner.isCovering(sessionId)) {
        expect(broadcastPatch).toHaveBeenLastCalledWith(sessionId, {
          interruptedTurnStartedAt: row.activeTurnStartedAt, autoContinuePending: false,
        });
      }
      expect(readLeadAuthority).toHaveBeenCalledExactlyOnceWith('lead');
      runner.cancel();
      return;
    }
    if (placement.startsWith('offline start with remote provider')) {
      if (leadUnavailable) {
        expect(await entry.start()).toEqual({ mode: 'none', count: 0 });
        expect(entry.getRunner().isCovering(sessionId)).toBe(false);
        expect(probeProvider).not.toHaveBeenCalled();
        expect(dispatched).not.toHaveBeenCalled();
        return;
      }
      expect(await entry.start()).toEqual({ mode: 'waiting-network', count: 1 });
      const runner = entry.getRunner();
      expect(runner.isCovering(sessionId)).toBe(true);
      expect(probeProvider).not.toHaveBeenCalled();
      expect(saved.size).toBe(0);
      online = true;
      runner.notifyNetworkChanged();
      tick();
      await vi.waitFor(() => expect(timers.size).toBe(1));
      tick();
      if (delayedProvider || lostLeadPermission || providerStaysDown) {
        await vi.waitFor(() => expect(runner.isWaitingForNetwork(sessionId)).toBe(true));
        expect(dispatched).not.toHaveBeenCalled();
        expect(readLeadAuthority).toHaveBeenCalledExactlyOnceWith('lead');
        if (providerStaysDown) {
          testNow += 120_000;
          tick();
        } else {
          testNow += 16_000;
          peerRestored = true;
          allowLead = !lostLeadPermission;
          runner.notifyNetworkChanged();
          tick();
          if (delayedProvider) {
            await vi.waitFor(() => expect(runner.isWaitingForNetwork(sessionId)).toBe(false));
            expect(probeProvider).toHaveBeenCalledTimes(2);
            if (!sharePaused) tick();
          } else {
            expect(probeProvider).toHaveBeenCalledOnce();
          }
        }
      }
      const continued = peerRestored && !disabledBeforeEnqueue && !lostLeadPermission && !leadChangesInOrca && !sharePaused;
      expect(await settled.promise).toBe(continued);
      expect(runner.isCovering(sessionId)).toBe(continued);
      if (providerRejected) expect(readLeadAuthority).toHaveBeenCalledExactlyOnceWith('lead');
      if (continued) {
        await vi.waitFor(() => expect(dispatched).toHaveBeenCalledOnce());
        expect(dispatched.mock.calls[0]?.[0].content).toContain(CONTINUE_AFTER_APP_EXIT_PROMPT);
        expect(dispatchWorkerTask).toHaveBeenCalledOnce();
      } else {
        expect(dispatched).not.toHaveBeenCalled();
        expect(dispatchWorkerTask).toHaveBeenCalledTimes(disabledBeforeEnqueue || leadChangesInOrca ? 1 : 0);
        expect(noteDispatchStarting).not.toHaveBeenCalled();
        expect(coordinator.getProjection(sessionId).pendingQueue).toEqual([]);
        if (leadChangesInOrca) expect(readLeadAuthority).toHaveBeenCalledTimes(2);
        if (leadChangesInOrca || sharePaused) {
          expect(broadcastPatch).toHaveBeenCalledExactlyOnceWith(sessionId, {
            interruptedTurnStartedAt: row.activeTurnStartedAt, autoContinuePending: false,
          });
        }
      }
      runner.cancel();
      return;
    }
    const newLeadText = 'fresh instruction from Lead';
    const newLeadInput: AgentInputQueuedMessage = {
      ...makeQueuedItem('fresh-lead', newLeadText),
      origin: { ...leadOrigin, displayText: newLeadText },
    };
    if (freshLeadQueued || placement === 'fresh Lead input dispatched') {
      await coordinator.ensureQueueRestored(sessionId);
      coordinator.enqueue(sessionId, newLeadInput);
      if (!freshLeadQueued) await vi.waitFor(() => expect(dispatched).toHaveBeenCalledOnce());
    }
    expect(await entry.online(sessionId, isWorkerProviderReachable)).toBe(admitted);
    if (placement === 'fresh Lead input dispatched') {
      expect(dispatched.mock.calls.map(([wire]) => wire.content)).toEqual([newLeadInput.text]);
    }
    if (!admitted) expect(dispatched.mock.calls.flat()).not.toContain(CONTINUE_AFTER_APP_EXIT_PROMPT);
    if (hasLeadInput) {
      const expectedQueue = [
        { clientId: leadInput.clientId }, { clientId: laterInput.clientId },
        ...(freshLeadQueued ? [{ clientId: newLeadInput.clientId }] : []),
      ];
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

  it('does not arm network recovery or resend a stopped turn when a network error races before stop settles on an empty queue, while a subsequent message still recovers', async () => {
    const sessionId = 's-stop-empty-queue-net-race';
    let sendCalls = 0;
    const sentClientIds: string[] = [];
    let running = false;
    let resolveSend1!: () => void;
    const send1Entered = new Promise<void>((resolve) => {
      resolveSend1 = resolve;
    });
    let releaseSend1!: () => void;
    const send1Gate = new Promise<void>((resolve) => {
      releaseSend1 = resolve;
    });
    let releaseAbort1!: () => void;
    const abort1Gate = new Promise<void>((resolve) => {
      releaseAbort1 = resolve;
    });
    let shouldFailSend = true;
    let online = false;
    let service!: NetworkRecoveryAutoResume;

    const coordinator = new AgentInputCoordinator(
      createCoordinatorDeps({
        isTurnRunning: () => running,
        getTurnGeneration: () => 1,
        hasAssistantProgressAfter: async () => false,
        sendToAgent: async (_sid, _wireMsg, _createOpts, sendOpts) => {
          sendCalls += 1;
          sentClientIds.push(sendOpts?.persistUserMessage?.clientId ?? `retry-${sendCalls}`);
          running = true;
          await sendOpts?.persistUserMessage?.onPersisted?.(sendOpts.signal);
          if (sendCalls === 1) {
            resolveSend1();
            await send1Gate;
            running = false;
            throw new Error('fetch failed: ECONNRESET');
          }
          if (shouldFailSend) {
            running = false;
            throw new Error('fetch failed: ECONNRESET');
          }
          running = false;
          return { kind: 'session-dispatch', source: 'test', dispatched: true };
        },
        abortSession: async () => {
          await abort1Gate;
          running = false;
        },
        onNetworkRecoverableError: (sid, signals, _item, token, sleepHeld) => {
          void service.onRecoverableError(sid, signals, token, sleepHeld);
        },
      }),
    );

    const h = createHarness({
      isLocallyOffline: () => !online,
      probeConnectivity: vi.fn(async () => online),
      arm: (sid, token, expiresAt, reason) =>
        coordinator.armNetworkRecoveryWait(sid, token, expiresAt, reason),
      isCurrent: (sid, token) => coordinator.isNetworkRecoveryWaitCurrent(sid, token),
      cancel: (sid, token) => coordinator.cancelNetworkRecoveryWait(sid, token),
      continueSession: async (sid, token, info) =>
        coordinator.continueAfterNetworkRecovery(sid, token, info),
    });
    service = h.service;

    coordinator.enqueue(sessionId, makeQueuedItem('m1', 'stopped message'));
    await send1Entered;

    service.noteUserAction(sessionId);
    coordinator.stop(sessionId, { keepQueue: true, pauseQueue: true });

    releaseSend1();
    await h.flushMicrotasks();
    releaseAbort1();
    await h.flushMicrotasks();

    online = true;
    shouldFailSend = false;
    service.notifyNetworkChanged('network-change');
    await h.advanceBy(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS + NETWORK_RECOVERY_STAGGER_STEP_MS + 100);
    await h.flushMicrotasks();

    expect(service.hasWaitingSession(sessionId)).toBe(false);
    expect(coordinator.getProjection(sessionId).networkRecoveryWait).toBeNull();
    expect(sendCalls).toBe(1);
    expect(sentClientIds).toEqual(['m1']);

    online = false;
    shouldFailSend = true;
    coordinator.enqueue(sessionId, makeQueuedItem('m2', 'fresh message after stop'));
    await vi.waitFor(() => expect(service.hasWaitingSession(sessionId)).toBe(true));
    expect(coordinator.getProjection(sessionId).networkRecoveryWait?.reason).toBe('network');

    online = true;
    shouldFailSend = false;
    service.notifyNetworkChanged('network-change');
    await h.advanceBy(NETWORK_RECOVERY_EVENT_DEBOUNCE_MS + NETWORK_RECOVERY_STAGGER_STEP_MS + 100);
    await vi.waitFor(() => expect(sendCalls).toBe(3));
    expect(service.hasWaitingSession(sessionId)).toBe(false);
    service.dispose();
  });

  it('does not treat service-shutdown stop as a user stop for network recovery eligibility', async () => {
    const sessionId = 's-service-shutdown-not-user-stop';
    let resolveEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      resolveEntered = resolve;
    });
    let releaseSend!: () => void;
    const sendGate = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    let releaseAbort!: () => void;
    const abortGate = new Promise<void>((resolve) => {
      releaseAbort = resolve;
    });
    const onNetworkRecoverableError = vi.fn();
    const coordinator = new AgentInputCoordinator(
      createCoordinatorDeps({
        getAgentKind: () => 'pi',
        sendToAgent: async (_sid, _wireMsg, _createOpts, sendOpts) => {
          await sendOpts?.persistUserMessage?.onPersisted?.(sendOpts.signal);
          resolveEntered();
          await sendGate;
          throw new Error('fetch failed: ECONNRESET');
        },
        abortSession: async () => {
          await abortGate;
        },
        onNetworkRecoverableError,
      }),
    );

    coordinator.enqueue(sessionId, makeQueuedItem('m-shutdown', 'interrupted by shutdown'));
    await entered;
    coordinator.stop(sessionId, { keepQueue: true, pauseQueue: true }, 'service-shutdown');
    releaseSend();
    await vi.waitFor(() => expect(onNetworkRecoverableError).toHaveBeenCalledTimes(1));
    releaseAbort();
  });

  it('does not arm network recovery when handleSendNotDispatched receives a network failure after user stop on an empty queue', async () => {
    const sessionId = 's-stop-empty-queue-not-dispatched';
    let resolveEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      resolveEntered = resolve;
    });
    let releaseSend!: () => void;
    const sendGate = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    let releaseAbort!: () => void;
    const abortGate = new Promise<void>((resolve) => {
      releaseAbort = resolve;
    });
    const onNetworkRecoverableError = vi.fn();
    const coordinator = new AgentInputCoordinator(
      createCoordinatorDeps({
        getAgentKind: () => 'pi',
        sendToAgent: async (_sid, _wireMsg, _createOpts, sendOpts) => {
          await sendOpts?.persistUserMessage?.onPersisted?.(sendOpts.signal);
          resolveEntered();
          await sendGate;
          return {
            kind: 'host-send' as const,
            accepted: false as const,
            code: 'LAZY_CREATE_FAILED' as const,
            message: 'fetch failed: ECONNRESET',
          };
        },
        abortSession: async () => {
          await abortGate;
        },
        onNetworkRecoverableError,
      }),
    );

    coordinator.enqueue(sessionId, makeQueuedItem('m-nd', 'stopped undispatched'));
    await entered;
    coordinator.stop(sessionId, { keepQueue: true, pauseQueue: true });
    releaseSend();
    await Promise.resolve();
    await Promise.resolve();
    releaseAbort();
    await Promise.resolve();
    await Promise.resolve();

    expect(onNetworkRecoverableError).not.toHaveBeenCalled();
    expect(coordinator.getProjection(sessionId).networkRecoveryWait).toBeNull();
  });

  it.each(['sleep-hold', 'remote-run-ended'] as const)(
    'does not arm %s wait when a terminal error arrives after user stop on an empty queue',
    async (mode) => {
      const sessionId = `s-stop-${mode}`;
      let releaseAbort!: () => void;
      const abortGate = new Promise<void>((resolve) => {
        releaseAbort = resolve;
      });
      const onNetworkRecoverableError = vi.fn();
      const onDispatched = vi.fn();
      const coordinator = new AgentInputCoordinator(
        createCoordinatorDeps({
          getAgentKind: () => 'pi',
          shouldHoldTurnForSleep: () => mode === 'sleep-hold',
          onDispatchedUserTurn: onDispatched,
          onNetworkRecoverableError,
          abortSession: async () => {
            await abortGate;
          },
        }),
      );

      coordinator.enqueue(sessionId, makeQueuedItem(`m-${mode}`, 'running turn'));
      await vi.waitFor(() => expect(onDispatched).toHaveBeenCalledOnce());

      coordinator.stop(sessionId, { keepQueue: true, pauseQueue: true });
      if (mode === 'sleep-hold') {
        coordinator.onTurnEvent(sessionId, 'error', 'fetch failed: ECONNRESET');
      } else {
        coordinator.onTurnEvent(sessionId, 'error', 'Remote run ended before completion', {
          reason: REMOTE_RUN_ENDED_REASON,
        });
      }
      releaseAbort();
      await Promise.resolve();
      await Promise.resolve();

      expect(onNetworkRecoverableError).not.toHaveBeenCalled();
      expect(coordinator.getProjection(sessionId).networkRecoveryWait).toBeNull();
    },
  );

  it('does not arm pre-persist usage-limit/sleep wait or scheduled retry after user stop on an empty queue', async () => {
    vi.useFakeTimers();
    try {
      {
        const sessionId = 's-stop-prepersist-usage-limit';
        let resolveEntered!: () => void;
        const entered = new Promise<void>((resolve) => {
          resolveEntered = resolve;
        });
        let releaseSend!: () => void;
        const sendGate = new Promise<void>((resolve) => {
          releaseSend = resolve;
        });
        let releaseAbort!: () => void;
        const abortGate = new Promise<void>((resolve) => {
          releaseAbort = resolve;
        });
        const onNetworkRecoverableError = vi.fn();
        const onUsageLimitedTurnError = vi.fn();
        const coordinator = new AgentInputCoordinator(
          createCoordinatorDeps({
            getAgentKind: () => 'pi',
            shouldHoldTurnForSleep: () => true,
            onNetworkRecoverableError,
            onUsageLimitedTurnError,
            sendToAgent: async () => {
              resolveEntered();
              await sendGate;
              throw new ProviderGroupUsageLimitError({
                resetAtMs: Date.now() + 60_000,
              });
            },
            abortSession: async () => {
              await abortGate;
            },
          }),
        );

        coordinator.enqueue(sessionId, makeQueuedItem('m-pre-usage', 'pre-persist stopped'));
        await entered;
        coordinator.stop(sessionId, { keepQueue: true, pauseQueue: true });
        releaseSend();
        await Promise.resolve();
        await Promise.resolve();
        releaseAbort();
        await Promise.resolve();
        await Promise.resolve();

        expect(onNetworkRecoverableError).not.toHaveBeenCalled();
        expect(onUsageLimitedTurnError).not.toHaveBeenCalled();
        expect(coordinator.getProjection(sessionId).networkRecoveryWait).toBeNull();
        expect(coordinator.getProjection(sessionId).usageLimitWait).toBeNull();
      }

      {
        const sessionId = 's-stop-prepersist-account-retry';
        let sendCalls = 0;
        let resolveEntered!: () => void;
        const entered = new Promise<void>((resolve) => {
          resolveEntered = resolve;
        });
        let releaseSend!: () => void;
        const sendGate = new Promise<void>((resolve) => {
          releaseSend = resolve;
        });
        let releaseAbort!: () => void;
        const abortGate = new Promise<void>((resolve) => {
          releaseAbort = resolve;
        });
        const coordinator = new AgentInputCoordinator(
          createCoordinatorDeps({
            getAgentKind: () => 'codex',
            sendToAgent: async () => {
              sendCalls += 1;
              resolveEntered();
              await sendGate;
              return {
                kind: 'host-send' as const,
                accepted: false as const,
                code: 'LAZY_CREATE_FAILED' as const,
                message: 'account read deferred',
                accountReadRetryAt: Date.now() + 500,
              };
            },
            abortSession: async () => {
              await abortGate;
            },
          }),
        );

        coordinator.enqueue(sessionId, makeQueuedItem('m-pre-retry', 'pre-persist account retry'));
        await entered;
        coordinator.stop(sessionId, { keepQueue: true, pauseQueue: true });
        releaseSend();
        await Promise.resolve();
        await Promise.resolve();
        releaseAbort();
        await vi.advanceTimersByTimeAsync(2_000);

        expect(sendCalls).toBe(1);
      }
    } finally {
      vi.useRealTimers();
    }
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

it('projects only settled startup interruptions, with Worker turns grouped under an actionable Lead', async () => {
  const ids = ['worker1', 'worker2', 'lead', 'provider-wait', 'parked', 'accepted', 'stopped',
    'sent', 'archived', 'question', 'reported', 'missing-lead', 'invisible'];
  const rows = ids.map((sessionId, index) => ({ sessionId, startedAt: index + 1 }));
  const waiting = new Set(['provider-wait']);
  const parked = new Set(['parked']);
  const accepted = new Set(['accepted']);
  let decided = false;
  const rowsById = new Map(rows.map(({ sessionId, startedAt }) => [sessionId, {
    status: sessionId === 'archived' ? 'archived' : 'active',
    title: sessionId,
    source: 'desktop',
    workingDir: '/project',
    activeTurnStartedAt: startedAt,
    userSendAt: sessionId === 'sent' ? 100 : startedAt,
    orcaRole: /^(worker|reported|missing-lead|invisible)/.test(sessionId) ? 'worker' : null,
  }]));
  const getSessionRowSnapshotStrict = vi.fn(async (id: string) => rowsById.get(id));
  const database = {};
  const entry = loadStartupInterruptedEntry({
    activeOwnerScopeKey: () => 'owner',
    getCurrentDbClientSnapshot: () => database,
    isAppSessionBoundaryPending: () => false,
    startupAutoResumeState: { scope: 'owner', get decided() { return decided; } },
    listInterruptedPendingRows: async () => rows,
    findInterruptedAwaitingAnswerCards: async () => new Map([['question', 'request']]),
    hasPendingAgentInteractionForSession: () => false,
    isSessionSharedTaskActive: () => false,
    hasStartupAutoResumeStopped: async (id: string) => id === 'stopped',
    startupAutoContinuePending: { hasResponsibility: (id: string) => accepted.has(id) },
    activeStartupAutoResumeRunner: { isWaitingForNetwork: (id: string) => waiting.has(id) },
    hasSavedOrActiveNetworkRecoveryWait: (id: string) => parked.has(id),
    hasSavedOrActiveUsageLimitWait: () => false,
    goalStartupResumeObserver: null,
    agentInputCoordinatorHolder: null,
    getSessionRowSnapshotStrict,
    getSessionInterruptionBootAt: () => 50,
    sessionTurnActivityTracker: { isSessionInTurn: () => false },
    getWorkerLink: async ({ workerSessionId }: { workerSessionId: string }) => ({
      leadSessionId: ['missing-lead', 'invisible'].includes(workerSessionId) ? 'unavailable' : 'lead',
    }),
    listWorkersByLead: async () => ids.map(sessionId => ({
      sessionId, status: sessionId === 'reported' ? 'done' : 'running',
    })),
    readRemoteBotSessionAccess: async (id: string) => id === 'invisible' ? 'hidden' : 'ordinary',
  });
  expect(await entry.readActivity()).toEqual({ waiting: true, unresolved: null, tasks: [] });
  expect(getSessionRowSnapshotStrict).not.toHaveBeenCalled();
  decided = true;
  const initial = await entry.readActivity();
  expect(initial.waiting).toBe(true);
  expect(initial.tasks.map(task => [task.sessionId, task.interruptions.length])).toEqual([
    ['lead', 3], ['missing-lead', 1],
  ]);
  waiting.clear();
  parked.clear();
  accepted.clear();
  const settled = await entry.readActivity();
  expect(settled.waiting).toBe(false);
  expect(settled.tasks.map(task => task.sessionId)).toEqual(['accepted', 'parked', 'provider-wait', 'lead', 'missing-lead']);
  rowsById.delete('worker2');
  expect((await entry.readActivity()).tasks.find(task => task.sessionId === 'lead')?.interruptions).toHaveLength(2);
});

it('lists tasks stopped on a startup question for the phone without adding them to interruption notices', async () => {
  const ids = ['broken', 'asked', 'worker-q', 'archived-q', 'hidden-q', 'shared-q', 'waiting-q'];
  let rows = ids.map((sessionId, index) => ({ sessionId, startedAt: index + 1 }));
  const rowsById = new Map([...rows, { sessionId: 'lead-q', startedAt: 0 }].map(({ sessionId, startedAt }) => [sessionId, {
    status: sessionId === 'archived-q' ? 'archived' : 'active',
    title: sessionId,
    source: 'desktop',
    workingDir: '/project',
    activeTurnStartedAt: startedAt,
    userSendAt: startedAt,
    orcaRole: sessionId === 'worker-q' ? 'worker' : null,
  }]));
  const entry = loadStartupInterruptedEntry({
    activeOwnerScopeKey: () => 'owner',
    getCurrentDbClientSnapshot: () => rowsById,
    isAppSessionBoundaryPending: () => false,
    startupAutoResumeState: { scope: 'owner', decided: true },
    listInterruptedPendingRows: async () => rows,
    findInterruptedAwaitingAnswerCards: async () => new Map(ids.filter(id => id !== 'broken').map(id => [id, `${id}-card`])),
    hasPendingAgentInteractionForSession: () => false,
    isSessionSharedTaskActive: (id: string) => id === 'shared-q',
    hasStartupAutoResumeStopped: async () => false,
    startupAutoContinuePending: { hasResponsibility: () => false },
    activeStartupAutoResumeRunner: { isWaitingForNetwork: () => false },
    hasSavedOrActiveNetworkRecoveryWait: (id: string) => id === 'waiting-q',
    hasSavedOrActiveUsageLimitWait: () => false,
    goalStartupResumeObserver: null,
    agentInputCoordinatorHolder: null,
    getSessionRowSnapshotStrict: async (id: string) => rowsById.get(id),
    getSessionInterruptionBootAt: () => 50,
    sessionTurnActivityTracker: { isSessionInTurn: () => false },
    getWorkerLink: async () => ({ leadSessionId: 'lead-q' }),
    listWorkersByLead: async () => [{ sessionId: 'worker-q', status: 'running' }],
    readRemoteBotSessionAccess: async (id: string) => id === 'hidden-q' ? 'hidden' : 'ordinary',
  });
  const activity = await entry.readActivity();
  expect(activity.waiting).toBe(false);
  expect(activity.tasks.map(task => task.sessionId)).toEqual(['broken']);
  expect(activity.awaitingAnswer?.map(task => [task.sessionId, task.title, task.interruptions])).toEqual([
    ['waiting-q', 'waiting-q', [['waiting-q', 7]]],
    ['asked', 'asked', [['asked', 2]]],
    ['lead-q', 'lead-q', [['worker-q', 3]]],
  ]);
  expect((await entry.readActivity()).awaitingAnswer?.map(task => task.sessionId)).toEqual(['waiting-q', 'asked', 'lead-q']);
  rowsById.get('asked')!.userSendAt = 100;
  rowsById.get('worker-q')!.userSendAt = 100;
  expect((await entry.readActivity()).awaitingAnswer?.map(task => task.sessionId)).toEqual(['waiting-q']);
  rows = [];
  expect(await entry.readActivity()).toMatchObject({ tasks: [], awaitingAnswer: [], exhausted: true });
});
