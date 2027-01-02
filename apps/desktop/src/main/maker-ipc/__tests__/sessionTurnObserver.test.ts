import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  verdict: vi.fn(),
  provider: vi.fn<(sessionId: string) => string | null>(),
  reconcileProvider: vi.fn<(sessionId: string, providerId: string | null) => void>(),
  ensureLlama: vi.fn(async () => undefined),
  preparePermission: vi.fn(async () => () => {}),
}));

vi.mock('../../maker-host/model-route-guard-live.js', () => ({ verdictForModelRoute: h.verdict }));
vi.mock('../../maker-host/session-provider-store.js', () => ({
  getSessionProvider: h.provider,
  reconcileSessionProvider: h.reconcileProvider,
}));
vi.mock('../../local-model-runtime/preflight.js', () => ({ ensureManagedOllamaReadyForSession: h.ensureLlama }));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ debug: vi.fn() }) }));
vi.mock('../botPermissionDispatch.js', () => ({ prepareBotPermissionDispatch: h.preparePermission }));

import type { Session } from '@cindy/maker-core';
import { MANAGED_LLAMACPP_PROVIDER_ID } from '../../../shared/llamaCpp.js';
import { MANAGED_OLLAMA_PROVIDER_ID } from '../../../shared/localModelRuntime.js';
import { installSessionTurnObserver } from '../sessionTurnObserver.js';

type Observer = { beforeProviderStart: (turnGeneration: number) => Promise<void>; onDispatching?: () => void };

function setup(
  fields: { remoteHostId?: string | null; agentDeviceId?: string | null },
  healStaleProviderRoute: (sessionId: string, model: string, providerId: string) => Promise<boolean> = async () => false,
) {
  let observer: Observer | null = null;
  const session = {
    id: 's1',
    instanceId: 'i1',
    agentKind: 'pi',
    model: 'some-model',
    workDir: '/work',
    remoteHostId: fields.remoteHostId ?? null,
    agentDeviceId: fields.agentDeviceId ?? null,
    setTurnLifecycleObserver: (next: Observer | null) => { observer = next; },
    claimHostTurnContinuation: vi.fn(),
    getCurrentTurnOrigin: () => null,
  } as unknown as Session;
  const deps = {
    beforeLocalProviderStart: vi.fn(async () => undefined),
    silentStopTurnLeaseGate: { supersede: vi.fn(), schedule: vi.fn(), supersedeOwnedBy: vi.fn() },
    healStaleExplicitProviderRoute: vi.fn(healStaleProviderRoute),
    sessionTurnLeaseTracker: { markTurnStarted: vi.fn(async () => undefined), markTurnEnded: vi.fn(async () => undefined) },
    providerTurnLeaseId: (instanceId: string, generation: number) => `${instanceId}:${generation}`,
    log: { debug: vi.fn() },
  };
  installSessionTurnObserver(deps, session);
  return { deps, start: () => observer!.beforeProviderStart(1), dispatch: () => observer!.onDispatching?.() };
}

describe('installSessionTurnObserver provider precheck', () => {
  beforeEach(() => {
    h.verdict.mockReset();
    h.provider.mockReset();
    h.ensureLlama.mockClear();
    h.preparePermission.mockReset().mockResolvedValue(() => {});
    h.verdict.mockResolvedValue({ kind: 'reject', reason: 'explicit-source-unavailable' });
    h.provider.mockReturnValue('magpie-2e446a11');
  });

  it('checks captured Bot permissions again at the synchronous provider boundary', async () => {
    let current = true;
    h.preparePermission.mockResolvedValue(() => { if (!current) throw new Error('permission changed'); });
    h.verdict.mockResolvedValue({ kind: 'pass' });
    const { start, dispatch } = setup({});
    await start();
    expect(() => dispatch()).not.toThrow();
    current = false;
    expect(() => dispatch()).toThrow('permission changed');
  });

  it('heals a stale builtin provider binding before resuming the turn', async () => {
    h.verdict
      .mockResolvedValueOnce({ kind: 'reroute', providerId: 'opencode-go', reason: 'stale-explicit-provider' })
      .mockResolvedValueOnce({ kind: 'pass' });
    const heal = vi.fn(async () => true);
    const { deps, start } = setup({}, heal);
    await expect(start()).resolves.toBeUndefined();
    expect(heal).toHaveBeenCalledWith('s1', 'some-model', 'opencode-go');
    expect(h.verdict).toHaveBeenCalledTimes(2);
    expect(deps.sessionTurnLeaseTracker.markTurnStarted).toHaveBeenCalledWith('s1', 'i1:1');
  });

  it('rejects a stale builtin provider binding when the safe reroute cannot be written', async () => {
    h.verdict.mockResolvedValue({ kind: 'reroute', providerId: 'opencode-go', reason: 'stale-explicit-provider' });
    const { deps, start } = setup({});
    await expect(start()).rejects.toMatchObject({ message: expect.stringContaining('magpie-2e446a11') });
    expect(deps.healStaleExplicitProviderRoute).toHaveBeenCalledWith('s1', 'some-model', 'opencode-go');
    expect(deps.sessionTurnLeaseTracker.markTurnStarted).not.toHaveBeenCalled();
  });

  it('still rejects a local session whose explicit source is gone from this computer', async () => {
    const { deps, start } = setup({});
    await expect(start()).rejects.toMatchObject({ message: expect.stringContaining('magpie-2e446a11') });
    expect(h.verdict).toHaveBeenCalledWith('pi', 'some-model', 'magpie-2e446a11');
    expect(deps.sessionTurnLeaseTracker.markTurnStarted).not.toHaveBeenCalled();
  });

  it('does not treat a source missing from this computer as gone when the Agent runs elsewhere', async () => {
    for (const agentDeviceId of ['share:abc', 'device-2']) {
      h.verdict.mockClear();
      const { deps, start } = setup({ agentDeviceId });
      await expect(start()).resolves.toBeUndefined();
      expect(h.verdict).toHaveBeenCalledWith('pi', 'some-model', 'magpie-2e446a11');
      expect(deps.beforeLocalProviderStart).toHaveBeenCalledTimes(1);
      expect(deps.silentStopTurnLeaseGate.supersede).toHaveBeenCalledWith('s1');
      expect(deps.sessionTurnLeaseTracker.markTurnStarted).toHaveBeenCalledWith('s1', 'i1:1');
    }
  });

  it('keeps the paid-model gate for an Agent on your own other computer', async () => {
    h.verdict.mockResolvedValue({ kind: 'reject', reason: 'payment-required' });
    const rejected = setup({ agentDeviceId: 'device-2' });
    await expect(rejected.start()).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(rejected.deps.sessionTurnLeaseTracker.markTurnStarted).not.toHaveBeenCalled();
    h.verdict.mockResolvedValue({ kind: 'reroute', providerId: 'paid', reason: 'payment-required' });
    const rerouted = setup({ agentDeviceId: 'device-2' });
    await expect(rerouted.start()).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
  });

  it('stops a send to a supplier model that requires an upstream application', async () => {
    h.verdict.mockResolvedValue({ kind: 'reject', reason: 'upstream-application-required' });
    const rejected = setup({});
    await expect(rejected.start()).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
      message: expect.stringContaining('apply for access'),
    });
    expect(rejected.deps.sessionTurnLeaseTracker.markTurnStarted).not.toHaveBeenCalled();
  });

  it('lets a shared-provider run send even when this account marks the model requires_payment', async () => {
    for (const verdict of [
      { kind: 'reject', reason: 'payment-required' },
      { kind: 'reroute', providerId: 'paid', reason: 'payment-required' },
    ]) {
      h.verdict.mockClear();
      h.verdict.mockResolvedValue(verdict);
      const { deps, start } = setup({ agentDeviceId: 'share:abc' });
      await expect(start()).resolves.toBeUndefined();
      expect(deps.sessionTurnLeaseTracker.markTurnStarted).toHaveBeenCalledWith('s1', 'i1:1');
    }
  });

  it("does not start this computer's managed llama.cpp for an Agent on another computer", async () => {
    h.provider.mockReturnValue(MANAGED_LLAMACPP_PROVIDER_ID);
    const remote = setup({ agentDeviceId: 'device-2' });
    await remote.start();
    expect(h.ensureLlama).not.toHaveBeenCalled();
    h.verdict.mockResolvedValue({ kind: 'pass' });
    const local = setup({});
    await local.start();
    expect(h.ensureLlama).toHaveBeenCalledTimes(1);
    expect(h.ensureLlama).toHaveBeenCalledWith({ providerId: MANAGED_LLAMACPP_PROVIDER_ID, onlyIfStopped: true, signal: undefined });
  });

  it('starts the managed Ollama sidecar for an existing local session turn', async () => {
    h.provider.mockReturnValue(MANAGED_OLLAMA_PROVIDER_ID);
    h.verdict.mockResolvedValue({ kind: 'pass' });
    const { deps, start } = setup({});
    await start();
    expect(h.ensureLlama).toHaveBeenCalledTimes(1);
    expect(h.ensureLlama).toHaveBeenCalledWith({ providerId: MANAGED_OLLAMA_PROVIDER_ID, onlyIfStopped: true, signal: undefined });
    expect(deps.sessionTurnLeaseTracker.markTurnStarted).toHaveBeenCalledWith('s1', 'i1:1');
  });

  it("does not start this computer's managed Ollama for an Agent on another computer", async () => {
    h.provider.mockReturnValue(MANAGED_OLLAMA_PROVIDER_ID);
    const remote = setup({ agentDeviceId: 'device-2' });
    await remote.start();
    expect(h.ensureLlama).not.toHaveBeenCalled();
    expect(remote.deps.sessionTurnLeaseTracker.markTurnStarted).toHaveBeenCalledWith('s1', 'i1:1');
  });

  it('does not touch the managed sidecar for an unrelated provider', async () => {
    h.verdict.mockResolvedValue({ kind: 'pass' });
    const { start } = setup({});
    await start();
    expect(h.ensureLlama).not.toHaveBeenCalled();
  });

  it('aborts the turn before lease start when the managed sidecar restore fails', async () => {
    h.provider.mockReturnValue(MANAGED_OLLAMA_PROVIDER_ID);
    h.verdict.mockResolvedValue({ kind: 'pass' });
    h.ensureLlama.mockRejectedValueOnce(
      new Error('[LOCAL_OLLAMA_NOT_READY] Local model service is not ready (absent). Open Settings → Model Providers → Ollama.'),
    );
    const { deps, start } = setup({});
    await expect(start()).rejects.toMatchObject({
      message: expect.stringContaining('LOCAL_OLLAMA_NOT_READY'),
    });
    expect(deps.sessionTurnLeaseTracker.markTurnStarted).not.toHaveBeenCalled();
    expect(deps.silentStopTurnLeaseGate.supersede).not.toHaveBeenCalled();
  });

  it('keeps the SSH early return unchanged', async () => {
    const { deps, start } = setup({ remoteHostId: 'ssh-host' });
    await start();
    expect(h.verdict).not.toHaveBeenCalled();
    expect(deps.beforeLocalProviderStart).not.toHaveBeenCalled();
    expect(deps.sessionTurnLeaseTracker.markTurnStarted).not.toHaveBeenCalled();
  });

  it('synchronizes session provider store when a local Pi session reconciles its runtime route', async () => {
    let observer: Observer | null = null;
    const routeListeners = new Set<(route: { model: string; providerId: string | null }) => void>();
    let liveModel = 'model-b';
    let storedProvider: string | null = 'provider-b';
    h.provider.mockImplementation(() => storedProvider);
    h.reconcileProvider.mockImplementation((_sessionId, providerId) => {
      storedProvider = providerId;
    });
    h.verdict.mockImplementation(async (_agent, model, providerId) =>
      model === 'model-a' && providerId === 'provider-a'
        ? { kind: 'pass' }
        : { kind: 'reject', reason: 'explicit-source-unavailable' },
    );
    const session = {
      id: 's1',
      instanceId: 'i1',
      agentKind: 'pi',
      get model() { return liveModel; },
      workDir: '/work',
      remoteHostId: null,
      agentDeviceId: null,
      setTurnLifecycleObserver: (next: Observer | null) => { observer = next; },
      onModelRouteReconciled: (listener: (route: { model: string; providerId: string | null }) => void) => {
        routeListeners.add(listener);
        return () => { routeListeners.delete(listener); };
      },
      claimHostTurnContinuation: vi.fn(),
      getCurrentTurnOrigin: () => null,
    } as unknown as Session;
    const deps = {
      beforeLocalProviderStart: vi.fn(async () => undefined),
      silentStopTurnLeaseGate: { supersede: vi.fn(), schedule: vi.fn(), supersedeOwnedBy: vi.fn() },
      healStaleExplicitProviderRoute: vi.fn(async () => false),
      sessionTurnLeaseTracker: { markTurnStarted: vi.fn(async () => undefined), markTurnEnded: vi.fn(async () => undefined) },
      providerTurnLeaseId: (instanceId: string, generation: number) => `${instanceId}:${generation}`,
      log: { debug: vi.fn() },
    };
    const dispose = installSessionTurnObserver(deps, session);

    liveModel = 'model-a';
    for (const listener of routeListeners) listener({ model: 'model-a', providerId: 'provider-a' });
    expect(h.reconcileProvider).toHaveBeenCalledWith('s1', 'provider-a');
    await expect(observer!.beforeProviderStart(1)).resolves.toBeUndefined();
    expect(h.verdict).toHaveBeenCalledWith('pi', 'model-a', 'provider-a');

    dispose();
    h.reconcileProvider.mockClear();
    for (const listener of routeListeners) listener({ model: 'model-c', providerId: 'provider-c' });
    expect(h.reconcileProvider).not.toHaveBeenCalled();
  });
});
