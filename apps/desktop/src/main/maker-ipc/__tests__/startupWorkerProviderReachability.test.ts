import { describe, expect, it, vi } from 'vitest';
import { PROVIDER_SHARE_UNAVAILABLE_MESSAGE } from '../../device-link/providerShareGuestCore.js';
import {
  STARTUP_WORKER_PROVIDER_PROBE_REUSE_MS,
  STARTUP_WORKER_PROVIDER_PROBE_TIMEOUT_MS,
  classifyStartupWorkerProviderProbeFailure,
  createStartupWorkerProviderReachability,
  type StartupWorkerProviderReachabilityDeps,
} from '../startupWorkerProviderReachability.js';

interface FakeTimer {
  fn: () => void;
  fireAt: number;
  cleared: boolean;
}

const SHARED_PROVIDER = 'share:shared-openai';

function createHarness(overrides: Partial<StartupWorkerProviderReachabilityDeps> = {}) {
  let now = 0;
  const timers: FakeTimer[] = [];
  const probe = vi.fn<(agentDeviceId: string) => Promise<boolean>>(async () => true);
  const deps: StartupWorkerProviderReachabilityDeps = {
    isPeerOnline: () => false,
    probe,
    now: () => now,
    setTimer: (fn, delayMs) => {
      const timer: FakeTimer = { fn, fireAt: now + delayMs, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimer: (handle) => {
      (handle as FakeTimer).cleared = true;
    },
    ...overrides,
  };
  const isReachable = createStartupWorkerProviderReachability(deps);
  const advanceBy = (ms: number) => {
    now += ms;
    for (const timer of timers) {
      if (!timer.cleared && timer.fireAt <= now) {
        timer.cleared = true;
        timer.fn();
      }
    }
  };
  return { isReachable, probe, timers, advanceBy };
}

describe('createStartupWorkerProviderReachability', () => {
  it.each([
    ['untyped', new Error(PROVIDER_SHARE_UNAVAILABLE_MESSAGE), false],
    ['empty code', { code: '', message: PROVIDER_SHARE_UNAVAILABLE_MESSAGE }, false],
    ['IPC error', { code: 'IPC_ERROR', message: PROVIDER_SHARE_UNAVAILABLE_MESSAGE }, false],
    ['share-unavailable code', { code: 'REMOTE_AGENT_SHARE_UNAVAILABLE', message: PROVIDER_SHARE_UNAVAILABLE_MESSAGE }, false],
    ['revoked access with identical message', { code: 'ACCESS_REVOKED', message: PROVIDER_SHARE_UNAVAILABLE_MESSAGE }, 'ineligible'],
    ['wrapped provider refusal', { code: 'IPC_ERROR', message: `${PROVIDER_SHARE_UNAVAILABLE_MESSAGE}\n[REMOTE_AGENT_PROVIDER_NOT_ALLOWED]` }, 'ineligible'],
    ['paused share', new Error('[REMOTE_AGENT_SHARE_PAUSED] the owner has paused this share'), 'ineligible'],
    ['removed share', { code: 'REMOTE_AGENT_SHARE_REMOVED', message: 'This shared provider is no longer available' }, 'ineligible'],
    ['disabled legacy share', new Error('[REMOTE_AGENT_SHARE_LEGACY_DISABLED] encrypted-only connections block this older share'), 'ineligible'],
    ['unavailable directory connection', new Error('[DEVICE_LINK_NOT_CONNECTED] shared provider service is unavailable'), false],
    ['different share-unavailable message', { code: 'REMOTE_AGENT_SHARE_UNAVAILABLE', message: `${PROVIDER_SHARE_UNAVAILABLE_MESSAGE}\nNOT_CONNECTED` }, 'ineligible'],
    ['unapproved code', { code: 'NOT_CONNECTED', message: PROVIDER_SHARE_UNAVAILABLE_MESSAGE }, 'ineligible'],
  ] as const)('classifies the shared-provider probe result: %s', (_label, error, expected) => {
    expect(classifyStartupWorkerProviderProbeFailure(error)).toBe(expected);
  });

  it.each([
    [new Error('[DEVICE_LINK_STANDBY] device-link ownership is not ready'), false],
    [{ code: 'IPC_ERROR', message: '[REMOTE_AGENT_UNAVAILABLE] CINDY_APP_UPGRADING' }, false],
    [{ code: 'ACCESS_REVOKED', message: 'Access revoked' }, 'ineligible'],
    [{ code: 'IPC_ERROR', message: '[REMOTE_AGENT_PROVIDER_NOT_ALLOWED]' }, 'ineligible'],
  ] as const)('separates transport failures from route refusal: %j', (error, expected) => {
    expect(classifyStartupWorkerProviderProbeFailure(error)).toBe(expected);
  });

  it('admits a provider already on the presence list without probing it', async () => {
    const { isReachable, probe } = createHarness({ isPeerOnline: (id) => id === 'provider-mac' });

    await expect(isReachable('provider-mac')).resolves.toBe(true);
    expect(probe).not.toHaveBeenCalled();
  });

  it('admits a shared provider that answers the probe even though presence never lists it', async () => {
    const { isReachable, probe, timers } = createHarness();

    await expect(isReachable(SHARED_PROVIDER)).resolves.toBe(true);
    expect(probe).toHaveBeenCalledExactlyOnceWith(SHARED_PROVIDER);
    expect(timers).toHaveLength(1);
    expect(timers[0]!.cleared).toBe(true);
  });

  it.each([
    ['refuses', async (): Promise<boolean> => false],
    ['fails', async (): Promise<boolean> => { throw new Error('access revoked'); }],
  ] as const)('keeps a provider that %s the probe out of startup continuation', async (_label, answer) => {
    const { isReachable } = createHarness({ probe: vi.fn(answer) });

    await expect(isReachable(SHARED_PROVIDER)).resolves.toBe(false);
  });

  it('keeps a permanent provider rejection distinct from a transient failure', async () => {
    const { isReachable } = createHarness({ probe: async () => 'ineligible' });
    await expect(isReachable(SHARED_PROVIDER)).resolves.toBe('ineligible');
  });

  it('gives up on a provider that does not answer within the probe timeout', async () => {
    const { isReachable, advanceBy } = createHarness({ probe: vi.fn(() => new Promise<boolean>(() => {})) });

    const reachable = isReachable(SHARED_PROVIDER);
    advanceBy(STARTUP_WORKER_PROVIDER_PROBE_TIMEOUT_MS - 1);
    let settled = false;
    void reachable.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);

    advanceBy(1);
    await expect(reachable).resolves.toBe(false);
  });

  it('ignores a late answer after the timeout already settled the probe', async () => {
    let answer!: (reachable: boolean) => void;
    const { isReachable, advanceBy } = createHarness({
      probe: vi.fn(() => new Promise<boolean>((resolve) => { answer = resolve; })),
    });

    const reachable = isReachable(SHARED_PROVIDER);
    advanceBy(STARTUP_WORKER_PROVIDER_PROBE_TIMEOUT_MS);
    answer(true);

    await expect(reachable).resolves.toBe(false);
  });

  it('reuses one probe for Workers sharing a provider during startup and probes again afterwards', async () => {
    const { isReachable, probe, advanceBy } = createHarness();

    await expect(isReachable(SHARED_PROVIDER)).resolves.toBe(true);
    await expect(isReachable(SHARED_PROVIDER)).resolves.toBe(true);
    expect(probe).toHaveBeenCalledTimes(1);

    advanceBy(STARTUP_WORKER_PROVIDER_PROBE_REUSE_MS);
    await expect(isReachable(SHARED_PROVIDER)).resolves.toBe(true);
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it('probes each provider separately', async () => {
    const probe = vi.fn(async (id: string) => id === SHARED_PROVIDER);
    const { isReachable } = createHarness({ probe });

    await expect(isReachable(SHARED_PROVIDER)).resolves.toBe(true);
    await expect(isReachable('share:other')).resolves.toBe(false);
    expect(probe).toHaveBeenCalledTimes(2);
  });
});
