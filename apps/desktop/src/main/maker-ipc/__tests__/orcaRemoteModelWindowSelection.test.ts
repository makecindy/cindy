import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';
import { resolveDeviceHandoffWindow, type DeviceProviderCatalogRead } from '../../remote-agent/controller/deviceCatalog';
import { readSessionContextWindowBudget } from '../../maker-host/session-context-budget-store';
import { clearSessionProvider } from '../../maker-host/session-provider-store';
import { sanitizePendingManualModelChoice } from '../pendingRemoteModelChoice';
import { testModelChoiceStore } from './helpers/modelChoiceStore';
import { estimateHandoffTokens } from '../agentHandoff';
import { createAgentDeviceRuntimeSelection } from '../agentDeviceRuntimeSelection';
import { createContextOverflowRollover } from '../contextOverflowRollover';
import { applyPendingAgentSwitchIfIdle, createPendingAgentSwitchRegistry, projectPendingAgentSwitchIntent,
  type MakerSessionAgentSwitchHandlerDeps, type PendingAgentSwitchIntent } from '../sessionAgentSwitchHandler';
import { runDeviceLinkInvokeContext } from '../../device-link/invoke-context';
import { createPendingSessionRuntimeControlSettlement } from '../pendingSessionRuntimeControlSettlement';
import { createResolvePendingRuntimeAxisPatch } from '../pendingRuntimeAxisPatch';
import { createSessionControlRuntimeWriter } from '../sessionControlRuntimeWriter';
import { createSelectSameAgentModel } from '../sessionRuntimeSelectionLanding';
import type { ApplySessionRuntimeSelection } from '../sessionRuntimeSelectionApply';
import { acceptSessionRuntimeMutation, clearSessionRuntimeControlState,
  getPendingSessionRuntimeMutation, getSessionRuntimeControlSnapshot, type SessionRuntimeProfile } from '../sessionRuntimeControl';

vi.mock('../../maker-host/session-context-budget-store.js', () => ({ readSessionContextWindowBudget: vi.fn(() => null) }));

beforeEach(() => {
  vi.mocked(readSessionContextWindowBudget).mockReset();
  clearSessionProvider('s1');
  clearSessionRuntimeControlState('s1');
});

function setup(
  agent: 'cc' | 'codex' | 'pi' = 'codex', role: string | null = 'worker', cold = false,
  pending = createPendingAgentSwitchRegistry(),
) {
  const agentKind = agent === 'cc' ? 'claude-code' : agent;
  const state = { tokens: 1000, window: 200000, verified: true, stale: false };
  const row = { source: null, status: 'active', orcaRole: role, agentKind: agent, model: 'old', providerId: 'provider',
    agentDeviceId: 'executor', effort: 'high', fastMode: false, remoteHostId: null, sdkSessionId: 'native', clearedAt: null };
  const runtime = { isTurnRunning: () => false, getUsageSnapshot: () => ({ contextTokens: state.tokens, contextWindow: 1000000 }),
    getContextUsage: vi.fn(async () => ({ model: 'new', maxTokens: state.window, totalTokens: state.tokens })),
    setModel: vi.fn(), setFastMode: vi.fn(), requiresModelSwitchRebuild: vi.fn(async () => false) };
  let live: typeof runtime | undefined = cold ? undefined : runtime;
  const close = vi.fn(async () => { live = undefined; });
  const rebuild = vi.fn<(id: string, handoff: string, meta: { handoffCoverage?: string }) => Promise<void>>();
  const history = [{ role: 'user', content: 'history', clientId: 'u1', createdAt: 1 }];
  const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
  const drainPersistQueue = vi.fn(async () => {});
  const rollover = createContextOverflowRollover({
    getSessionRow: async () => ({ ...row, contextTokens: state.tokens, contextWindow: 1000000 }),
    getLiveSession: () => live, rehydrateColdPiRuntimeForWindowVerification: async () => { live = runtime; },
    drainPersistQueue, closeSession: close, commitRebuild: rebuild,
    listMessages: async () => history,
    findLatestRebuildMeta: async () => null, setPendingHandoff: vi.fn(),
    replayUserMessage: async () => ({ accepted: true }),
    withCloseSuppressed: async (_id, run) => run(), log,
  });
  const readProviders = vi.fn(async (): Promise<DeviceProviderCatalogRead> => ({
    stale: state.stale,
    views: [{
      id: 'provider', routing: { [agentKind]: {} }, models: { [agentKind]: [
        { id: 'new', contextWindow: state.window, contextWindowVerified: state.verified },
      ] },
    } as unknown as ProviderView],
  }));
  const persist = vi.fn(async () => {});
  const clearProviderGroupBinding = vi.fn(async () => {});
  const bindings = {
    broadcastSessionPatched: vi.fn(),
    maker: { getSession: () => live, closeSession: close, closeSessionIfCurrent: close }, agentSwitchPending: pending,
    isSessionInTurn: () => false,
    assertAgentDeviceRouteUsable: vi.fn(async () => null), readUsableAgentDeviceCatalog: readProviders,
    resolveHandoffWindow: async () => null, contextOverflowRolloverHolder: rollover,
    agentSwitchDeps: { onPendingSwitchChanged: vi.fn(), clearProviderGroupBinding },
    wakeSessionInputAfterCredentialSwitch: vi.fn(), persistSessionFields: persist,
    updateScheduledPreference: vi.fn(async () => {}),
    reconcileBotModelRoute: { acceptTaskChoice: vi.fn(async () => {}) },
    markRemoteSettingPersistedInsideHandler: vi.fn(),
    broadcastSessionRuntimeProjection: async () => {}, log,
  };
  const applyRemote = createAgentDeviceRuntimeSelection(() => bindings as unknown as ReturnType<Parameters<typeof createAgentDeviceRuntimeSelection>[0]>);
  const assertRuntimeOwnerCurrent = vi.fn();
  const selectSameAgentModel = createSelectSameAgentModel({
    applySessionRuntimeSelection: (sessionId, model, providerId, selection, internalOptions) => applyRemote({
      sessionId, model, providerId, atomicSelection: selection, internalOptions, runtimeStatus: row,
      confirmedContextWindow: selection.confirmedContextWindow,
      assertRuntimeOwnerCurrent: () => { internalOptions.pendingSelectionAccess?.(); assertRuntimeOwnerCurrent(); },
      assertSharedTaskCurrent: internalOptions.pendingSelectionAccess ?? { admit: vi.fn() },
      supersededByOwnerBoundary: () => { internalOptions.pendingSelectionAccess?.(); return false; },
    }),
  });
  const deps = { pendingSwitches: pending, getLiveSession: () => live, getSessionRow: async () => row,
    assertAgentDeviceRouteUsable: bindings.assertAgentDeviceRouteUsable, selectSameAgentModel, log } as unknown as MakerSessionAgentSwitchHandlerDeps;
  const stage = (confirmedContextWindow?: number, model = 'new') => selectSameAgentModel('s1', {
    sameAgentSelection: true, targetAgentKind: agentKind, model, providerId: 'provider', effort: 'high', fastMode: false,
    ...(confirmedContextWindow !== undefined ? { confirmedContextWindow } : {}),
  } satisfies PendingAgentSwitchIntent, false);
  const fallback = () => applyRemote({ sessionId: 's1', model: 'new', providerId: 'other',
    atomicSelection: { effort: 'high', fastMode: true }, internalOptions: { source: 'fallback' }, runtimeStatus: row,
    assertRuntimeOwnerCurrent, assertSharedTaskCurrent: { admit: vi.fn() }, supersededByOwnerBoundary: () => false });
  return { row, state, stage, fallback, history, clearProviderGroupBinding,
    send: (nextInputChars?: number) => applyPendingAgentSwitchIfIdle(deps, 's1', { nextInputChars }),
    readProviders, pending, runtime, close, rebuild, persist, rollover, drainPersistQueue, assertRuntimeOwnerCurrent };
}

describe('device-link owner switching an existing Pi session on another computer', () => {
  const fromPhone = (stage: () => Promise<unknown>) =>
    runDeviceLinkInvokeContext({ controllerDeviceId: 'controller', channel: 'maker:switch-session-agent' }, stage);

  it.each([
    { change: 'model', cold: false, model: 'old', providerId: 'provider' },
    { change: 'provider', cold: true, model: 'new', providerId: 'previous' },
  ])('applies a verified $change change once on send (cold=$cold)', async ({ cold, model, providerId }) => {
    const h = setup('pi', null, cold);
    Object.assign(h.row, { model, providerId });
    h.state.tokens = 140_000;
    h.state.window = 300_000;
    await fromPhone(() => h.stage());
    expect(h.pending.get('s1')).toMatchObject({ deviceLinkModelSelectionOrigin: 'owner', targetAgentDeviceId: 'executor' });
    expect(h.persist).not.toHaveBeenCalled();
    await h.send();
    expect(h.pending.get('s1')).toBeUndefined();
    await h.send();
    expect(h.readProviders).toHaveBeenCalledExactlyOnceWith('executor', 'pi', 'new', 'provider');
    expect(h.runtime.setModel).toHaveBeenCalledExactlyOnceWith('new', { providerId: 'provider', effort: 'high' });
    expect(h.persist).toHaveBeenCalledExactlyOnceWith('s1', expect.objectContaining({ model: 'new', providerId: 'provider' }), undefined);
    expect(h.rebuild).not.toHaveBeenCalled();
    expect(h.close).not.toHaveBeenCalled();
  });

  it('hands off before switching when the task budget is smaller than the Pi catalog window', async () => {
    const h = setup('pi', null);
    vi.mocked(readSessionContextWindowBudget).mockReturnValue(100_000);
    h.state.window = 300_000;
    h.state.tokens = 95_000;
    const prepare = vi.spyOn(h.rollover, 'prepareModelWindowSwitch');
    await fromPhone(() => h.stage());
    await h.send();
    expect(prepare).toHaveBeenCalledExactlyOnceWith('s1', expect.objectContaining({
      contextWindow: 100_000, verifiedHandoffWindow: 100_000,
    }));
    expect(h.runtime.setModel).not.toHaveBeenCalled();
    expect(h.runtime.getContextUsage).not.toHaveBeenCalled();
    expect(h.rebuild).toHaveBeenCalledOnce();
    expect(h.persist).toHaveBeenCalledOnce();
  });

  it.each([
    { cached: 95_000, final: 100_000 },
    { cached: 20_000, final: 200_000 },
  ])('uses the executor reading before committing a hot switch (final window $final)', async ({ cached, final }) => {
    const h = setup('pi', null);
    h.state.tokens = cached;
    h.runtime.getContextUsage.mockResolvedValue({ model: 'new', maxTokens: final, totalTokens: final * 0.95 });
    const prepare = vi.spyOn(h.rollover, 'prepareModelWindowSwitch');
    await fromPhone(() => h.stage());
    await h.send(120);
    expect(h.runtime.setModel).toHaveBeenCalledBefore(h.runtime.getContextUsage);
    expect(prepare).toHaveBeenLastCalledWith('s1', expect.objectContaining({
      contextWindow: final, verifiedHandoffWindow: final, nextInputChars: 120,
    }));
    expect(h.rebuild).toHaveBeenCalledOnce();
    expect(h.rebuild).toHaveBeenCalledBefore(h.persist);
    expect(h.pending.get('s1')).toBeUndefined();
  });

  it.each([{ model: 'old', maxTokens: 300_000 }, { model: 'new', maxTokens: 0 }])(
    'retires a switched runtime with an unverified final window (%j)', async reading => {
      const h = setup('pi', null);
      h.runtime.getContextUsage.mockResolvedValue({ ...reading, totalTokens: 10_000 });
      await fromPhone(() => h.stage());
      await expect(h.send()).rejects.toMatchObject({ code: 'MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN' });
      expect(h.close).toHaveBeenCalledOnce();
      expect(h.persist).not.toHaveBeenCalled();
      expect(h.pending.get('s1')?.requiresModelReselection).toBe(true);
    },
  );

  it('rechecks a saved owner choice after restart before committing it to the session', async () => {
    const store = testModelChoiceStore(() => 'account');
    const initial = setup('pi', null, false, createPendingAgentSwitchRegistry(store));
    await fromPhone(() => initial.stage());
    const saved = await store.read('s1');
    const restored = setup('pi', null, true, createPendingAgentSwitchRegistry(store));
    restored.state.tokens = 190_000;
    await restored.send();
    expect(restored.readProviders).toHaveBeenCalledExactlyOnceWith('executor', 'pi', 'new', 'provider');
    expect(restored.rebuild).toHaveBeenCalledOnce();
    expect(restored.persist).toHaveBeenCalledExactlyOnceWith('s1', expect.objectContaining({ model: 'new' }),
      { modelChoiceCommit: { expected: saved?.raw, binding: null } });
    expect(restored.pending.get('s1')).toBeUndefined();
  });

  it.each([
    { targetAgentDeviceId: null },
    { targetAgentDeviceId: 'share:source' },
    { deviceLinkModelSelectionOrigin: 'scoped' },
    { runtimeSource: 'agent' },
    { sameAgentSelection: false },
  ])('does not restore owner status for an ineligible choice %j', override => {
    const intent = sanitizePendingManualModelChoice({
      sameAgentSelection: true, targetAgentKind: 'pi', targetAgentDeviceId: 'executor',
      deviceLinkModelSelectionOrigin: 'owner', model: 'new', providerId: 'provider', ...override,
    });
    expect(intent).toBeDefined();
    expect(intent).not.toHaveProperty('deviceLinkModelSelectionOrigin');
  });

  it('keeps the old route when the execution computer rejects the Pi switch', async () => {
    const h = setup('pi', null);
    await fromPhone(() => h.stage());
    h.runtime.setModel.mockRejectedValueOnce(new Error('Pi did not confirm the requested model and context window'));
    await expect(h.send()).rejects.toThrow('Pi did not confirm');
    expect(h.persist).not.toHaveBeenCalled();
    expect(h.pending.get('s1')).toMatchObject({ model: 'new', deviceLinkModelSelectionOrigin: 'owner' });
  });

  it('retries a stale catalog and hands off under pressure using the refreshed window', async () => {
    const h = setup('pi', null);
    await fromPhone(() => h.stage(1_000_000));
    h.state.tokens = 190_000;
    h.state.stale = true;
    await expect(h.send()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED', message: expect.stringContaining('catalog is stale') });
    expect(h.rebuild).not.toHaveBeenCalled();
    expect(h.persist).not.toHaveBeenCalled();
    h.state.stale = false;
    await h.send();
    expect(h.rebuild).toHaveBeenCalledOnce();
    expect(h.runtime.setModel).not.toHaveBeenCalled();
    expect(h.persist).toHaveBeenCalledOnce();
    expect(h.pending.get('s1')).toBeUndefined();
  });

  it('requires a new choice when a fresh catalog cannot verify the Pi window', async () => {
    const h = setup('pi', null);
    await fromPhone(() => h.stage(300_000));
    h.state.verified = false;
    await expect(h.send()).rejects.toMatchObject({ code: 'MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN' });
    expect(h.pending.get('s1')?.requiresModelReselection).toBe(true);
    await expect(h.send()).rejects.toMatchObject({ code: 'MODEL_WINDOW_TARGET_CONTEXT_UNKNOWN' });
    expect(h.readProviders).toHaveBeenCalledOnce();
    expect(h.runtime.setModel).not.toHaveBeenCalled();
    expect(h.rebuild).not.toHaveBeenCalled();
    expect(h.persist).not.toHaveBeenCalled();
    h.state.verified = true;
    await fromPhone(() => h.stage());
    await h.send();
    expect(h.persist).toHaveBeenCalledOnce();
    expect(h.pending.get('s1')).toBeUndefined();
  });
});

describe('Orca remote-Agent window protection at send', () => {
  it.each([
    { stale: true, verified: true, diagnostic: 'The remote model catalog is stale' },
    { stale: false, verified: false, diagnostic: 'The target context window could not be verified in the remote catalog' },
  ])('explains a blocked remote switch and allows a verified retry (stale=$stale)', async ({ stale, verified, diagnostic }) => {
    const h = setup('cc', null, true);
    await runDeviceLinkInvokeContext({ controllerDeviceId: 'controller', channel: 'maker:switch-session-agent' }, () => h.stage());
    h.state.stale = stale;
    h.state.verified = verified;
    const pending = h.pending.get('s1');
    await expect(h.send()).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: expect.stringContaining(`Cannot switch from old to new. ${diagnostic}. Select the previous model`),
    });
    expect(h.pending.get('s1')).toBe(pending);
    expect(h.persist).not.toHaveBeenCalled();
    expect(h.rebuild).not.toHaveBeenCalled();
    expect(h.runtime.setModel).not.toHaveBeenCalled();
    h.state.stale = false;
    h.state.verified = true;
    await h.send();
    expect(h.persist).toHaveBeenCalledOnce();
    expect(h.pending.get('s1')).toBeUndefined();
  });

  it('keeps untrusted route text out of the remote window diagnostic', async () => {
    const h = setup('cc', null, true);
    await runDeviceLinkInvokeContext({ controllerDeviceId: 'controller', channel: 'maker:switch-session-agent' },
      () => h.stage(undefined, 'folder/private/model'));
    await expect(h.send()).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: expect.stringContaining('from old to [redacted].'),
    });
  });

  it('uses the owner intent, rechecks the executor window and rebuilds only on send', async () => {
    const h = setup('cc', 'lead', true);
    h.state.tokens = 240_000;
    await runDeviceLinkInvokeContext({ controllerDeviceId: 'controller', channel: 'maker:switch-session-agent' }, () => h.stage());
    expect(h.pending.get('s1')).toMatchObject({ deviceLinkModelSelectionOrigin: 'owner' });
    expect(projectPendingAgentSwitchIntent(h.pending.get('s1')!)).not.toHaveProperty('deviceLinkModelSelectionOrigin');
    expect(h.rebuild).not.toHaveBeenCalled();
    h.state.verified = false;
    await expect(h.send()).rejects.toThrow('target context window could not be verified');
    expect(h.persist).not.toHaveBeenCalled();
    expect(h.rebuild).not.toHaveBeenCalled();
    h.state.verified = true;
    h.history.push({ role: 'assistant', content: 'Prior output '.repeat(8_000), clientId: 'a1', createdAt: 2 });
    await h.send(105_000);
    expect(h.rebuild).toHaveBeenCalledOnce();
    const [, handoff, marker] = h.rebuild.mock.calls[0]!;
    expect(marker.handoffCoverage).toBe('condensed');
    expect(handoff).toContain('history');
    expect(handoff.length).toBeGreaterThan(16_000);
    expect(estimateHandoffTokens(handoff)).toBeLessThanOrEqual(25_000);
    expect(h.persist).toHaveBeenCalledOnce();
    expect(h.pending.get('s1')).toBeUndefined();
  });

  const cases = (['cc', 'pi'] as const).flatMap(agent => ['lead', 'worker'].flatMap(role =>
    [false, true].map(cold => ({ agent, role, cold }))));
  it.each(cases)('rechecks pressure for $agent $role cold=$cold and retains an unconfirmed intent', async ({ agent, role, cold }) => {
    const h = setup(agent, role, cold);
    await h.stage();
    expect(h.readProviders).not.toHaveBeenCalled();
    h.state.tokens = 190000;
    await expect(h.send()).rejects.toThrow('select the model again');
    expect(h.readProviders).toHaveBeenCalledWith('executor', agent === 'cc' ? 'claude-code' : agent, 'new', 'provider');
    expect(h.pending.get('s1')).toBeDefined();
    expect(h.runtime.setModel).not.toHaveBeenCalled();
    expect(h.close).not.toHaveBeenCalled();
    expect(h.rebuild).not.toHaveBeenCalled();
    expect(h.persist).not.toHaveBeenCalled();
    h.state.tokens = 1000;
    await h.send();
    expect(h.pending.get('s1')).toBeUndefined();
    expect(h.persist).toHaveBeenCalledOnce();
    if (!cold || agent === 'pi') {
      expect(h.runtime.setModel).toHaveBeenCalledExactlyOnceWith('new', { providerId: 'provider', effort: 'high' });
    } else {
      expect(h.runtime.setModel).not.toHaveBeenCalled();
    }
  });

  it.each(['lead', 'worker'].flatMap(role => [false, true].map(cold => ({ role, cold }))))(
    'keeps native Codex history for $role cold=$cold despite target pressure', async ({ role, cold }) => {
      const h = setup('codex', role, cold);
      await h.stage(1000000);
      h.state.tokens = 190000;
      await h.send();
      expect(h.readProviders).toHaveBeenCalledWith('executor', 'codex', 'new', 'provider');
      expect(h.pending.get('s1')).toBeUndefined();
      expect(h.persist).toHaveBeenCalledOnce();
      expect(h.close).not.toHaveBeenCalled();
      expect(h.rebuild).not.toHaveBeenCalled();
      if (cold) expect(h.runtime.setModel).not.toHaveBeenCalled();
      else expect(h.runtime.setModel).toHaveBeenCalledExactlyOnceWith('new', { providerId: 'provider', effort: 'high' });
    },
  );

  it('does not treat an unverified catalog window or its old acknowledgement as permission to rebuild', async () => {
    const h = setup();
    await h.stage(200000);
    h.state.verified = false;
    h.state.tokens = 190000;
    await h.send();
    expect(h.readProviders).toHaveBeenCalledOnce();
    expect(h.close).not.toHaveBeenCalled();
    expect(h.rebuild).not.toHaveBeenCalled();
    expect(h.runtime.setModel).toHaveBeenCalledOnce();
    expect(h.pending.get('s1')).toBeUndefined();
  });

  it('preserves ordinary task selection without adding the Orca send-time catalog read', async () => {
    const h = setup('codex', null);
    await h.stage();
    await h.send();
    expect(h.readProviders).not.toHaveBeenCalled();
    expect(h.runtime.setModel).toHaveBeenCalledOnce();
    expect(h.persist).toHaveBeenCalledOnce();
  });

  it('does not persist a cold selection if the owner changes during window verification', async () => {
    const h = setup('codex', 'worker', true);
    await h.stage();
    vi.spyOn(h.rollover, 'prepareModelWindowSwitch').mockImplementation(async () => {
      h.assertRuntimeOwnerCurrent.mockImplementation(() => { throw new Error('owner changed'); });
      return 'not-needed';
    });
    await expect(h.send()).rejects.toThrow('owner changed');
    expect(h.pending.get('s1')).toBeDefined();
    expect(h.persist).not.toHaveBeenCalled();
  });

  it('does not substitute a stale acknowledged window for the fresh execution-device catalog', async () => {
    const h = setup('cc');
    await h.stage(1000000);
    h.state.tokens = 190000;
    await expect(h.send()).rejects.toThrow('select the model again');
    expect(h.close).not.toHaveBeenCalled();
    expect(h.rebuild).not.toHaveBeenCalled();
    await h.stage(200000);
    await h.send();
    expect(h.rebuild).toHaveBeenCalledOnce();
    expect(h.runtime.setModel).not.toHaveBeenCalled();
    expect(h.pending.get('s1')).toBeUndefined();
  });

  it.each(['unknown-context', 'in-flight', 'remote-unsupported'] as const)('keeps the intent and route on %s', async prepared => {
    const h = setup();
    vi.spyOn(h.rollover, 'prepareModelWindowSwitch').mockResolvedValue(prepared);
    await h.stage();
    await expect(h.send()).rejects.toThrow('could not be verified');
    expect(h.pending.get('s1')).toBeDefined();
    expect(h.persist).not.toHaveBeenCalled();
    expect(h.runtime.setModel).not.toHaveBeenCalled();
  });

  it('does not mutate the route when the execution computer cannot be rechecked', async () => {
    const h = setup();
    await h.stage();
    h.readProviders.mockRejectedValueOnce(new Error('executor unavailable'));
    await expect(h.send()).rejects.toThrow('executor unavailable');
    expect(h.pending.get('s1')).toBeDefined();
    expect(h.runtime.setModel).not.toHaveBeenCalled();
    expect(h.persist).not.toHaveBeenCalled();
  });

  it('verifies a cold zero-token remote Claude worker re-selecting the same model using the executor catalog window', async () => {
    const agentKind = 'claude-code' as const;
    const row = {
      source: null, status: 'active', orcaRole: 'worker', agentKind: 'cc', model: 'claude-fable-5-2',
      providerId: 'anthropic', agentDeviceId: 'executor', effort: 'max', fastMode: false,
      remoteHostId: null, sdkSessionId: 'native-empty', clearedAt: null, contextTokens: 0, contextWindow: 0,
    };
    const pending = createPendingAgentSwitchRegistry();
    const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    const rebuild = vi.fn();
    const persist = vi.fn(async () => {});
    const rollover = createContextOverflowRollover({
      getSessionRow: async () => ({ ...row }),
      getLiveSession: () => undefined,
      drainPersistQueue: vi.fn(async () => {}),
      closeSession: vi.fn(async () => {}),
      commitRebuild: rebuild,
      listMessages: async () => [{ role: 'user', content: 'solve', clientId: 'u1', createdAt: 1 }],
      findLatestRebuildMeta: async () => null,
      setPendingHandoff: vi.fn(),
      replayUserMessage: async () => ({ accepted: true }),
      withCloseSuppressed: async (_id, run) => run(),
      resolveVerifiedWindow: () => null,
      log,
    });
    const readProviders = vi.fn(async (): Promise<DeviceProviderCatalogRead> => ({
      stale: false,
      views: [{
        id: 'anthropic',
        routing: { [agentKind]: {} },
        models: { [agentKind]: [{ id: 'claude-fable-5-2', contextWindow: 1_000_000, contextWindowVerified: true }] },
      } as unknown as ProviderView],
    }));
    const applyRemote = createAgentDeviceRuntimeSelection(() => ({
      broadcastSessionPatched: vi.fn(),
      maker: { getSession: () => undefined, closeSession: vi.fn(async () => {}) },
      agentSwitchPending: pending,
      isSessionInTurn: () => false,
      assertAgentDeviceRouteUsable: vi.fn(async () => null),
      readUsableAgentDeviceCatalog: readProviders,
      resolveHandoffWindow: async () => null,
      contextOverflowRolloverHolder: rollover,
      agentSwitchDeps: { onPendingSwitchChanged: vi.fn(), clearProviderGroupBinding: vi.fn(async () => {}) },
      wakeSessionInputAfterCredentialSwitch: vi.fn(),
      persistSessionFields: persist,
      updateScheduledPreference: vi.fn(async () => {}),
      reconcileBotModelRoute: { acceptTaskChoice: vi.fn(async () => {}) },
      markRemoteSettingPersistedInsideHandler: vi.fn(),
      broadcastSessionRuntimeProjection: async () => {},
      log,
    }) as unknown as ReturnType<Parameters<typeof createAgentDeviceRuntimeSelection>[0]>);
    const selectSameAgentModel = createSelectSameAgentModel({
      applySessionRuntimeSelection: (sessionId, model, providerId, selection, internalOptions) => applyRemote({
        sessionId, model, providerId, atomicSelection: selection, internalOptions, runtimeStatus: row,
        confirmedContextWindow: selection.confirmedContextWindow,
        assertRuntimeOwnerCurrent: () => {},
        assertSharedTaskCurrent: { admit: () => {} },
        supersededByOwnerBoundary: () => false,
      }),
    });
    const deps = {
      pendingSwitches: pending, getLiveSession: () => undefined, getSessionRow: async () => row,
      assertAgentDeviceRouteUsable: vi.fn(async () => null), selectSameAgentModel, log,
    } as unknown as MakerSessionAgentSwitchHandlerDeps;
    await selectSameAgentModel('s1', {
      sameAgentSelection: true, targetAgentKind: agentKind, model: 'claude-fable-5-2',
      providerId: 'anthropic', effort: 'max', fastMode: false,
    } satisfies PendingAgentSwitchIntent, false);
    await expect(applyPendingAgentSwitchIfIdle(deps, 's1')).resolves.toBeUndefined();
    expect(rebuild).not.toHaveBeenCalled();
    expect(persist).toHaveBeenCalledOnce();
    expect(pending.get('s1')).toBeUndefined();
  });
});

function guestContext() {
  let current = true;
  return {
    context: { controllerDeviceId: 'guest-device', channel: 'maker:input:enqueue', sharedTask: {
      author: { sharedTaskId: 'shared', sessionId: 's1', memberId: 'guest', accountId: 'guest', displayName: 'Guest' },
      isCurrent: () => current,
      authorize: (operation: string) => current && operation === 'input.send',
    } },
    revoke: () => { current = false; },
  };
}

describe('shared-task remote selection admission', () => {
  it.each([
    { role: null, rebuild: false },
    { role: null, rebuild: true },
    { role: 'worker', rebuild: false },
  ])('rejects removal during remote model preflight (role=$role rebuild=$rebuild)', async ({ role, rebuild }) => {
    const h = setup('codex', role);
    const guest = guestContext();
    await h.stage();
    h.runtime.requiresModelSwitchRebuild.mockImplementationOnce(async () => {
      guest.revoke();
      return rebuild;
    });
    await expect(runDeviceLinkInvokeContext(guest.context, h.send)).rejects.toThrow('PERMISSION_DENIED');
    expect(h.pending.get('s1')?.model).toBe('new');
    expect(h.runtime.setModel).not.toHaveBeenCalled();
    expect(h.close).not.toHaveBeenCalled();
    expect(h.persist).not.toHaveBeenCalled();
    await h.send();
    expect(h.pending.get('s1')).toBeUndefined();
    expect(h.persist).toHaveBeenCalledOnce();
  });

  it('retains a cold pending choice when membership is revoked during window verification', async () => {
    const h = setup('codex', 'worker', true);
    const guest = guestContext();
    await h.stage();
    h.drainPersistQueue.mockImplementationOnce(async () => { guest.revoke(); });
    await expect(runDeviceLinkInvokeContext(guest.context, h.send)).rejects.toThrow('PERMISSION_DENIED');
    expect(h.pending.get('s1')?.model).toBe('new');
    expect(h.close).not.toHaveBeenCalled();
    expect(h.rebuild).not.toHaveBeenCalled();
    expect(h.persist).not.toHaveBeenCalled();
  });

  it('finishes an admitted window rebuild when membership is revoked during close', async () => {
    const h = setup('cc', null);
    const guest = guestContext();
    await h.stage(200000);
    h.state.tokens = 190000;
    const close = h.close.getMockImplementation()!;
    h.close.mockImplementationOnce(async () => { await close(); guest.revoke(); });
    await runDeviceLinkInvokeContext(guest.context, h.send);
    expect(h.rebuild).toHaveBeenCalledOnce();
    expect(h.persist).toHaveBeenCalledWith('s1', expect.objectContaining({ model: 'new' }), undefined);
    expect(h.pending.get('s1')).toBeUndefined();
  });
});

it('applies same-location fallback to the remote runtime and retains its execution location', async () => {
  const h = setup('codex', null);
  expect(await h.fallback()).toMatchObject({ deferred: false, superseded: false });
  expect(h.runtime.setModel).toHaveBeenCalledWith('new', { providerId: 'other', effort: 'high' });
  expect(h.runtime.setFastMode).toHaveBeenCalledWith(true);
  expect(h.persist).toHaveBeenCalledWith('s1', expect.objectContaining({ model: 'new', providerId: 'other' }), undefined);
  expect(getSessionRuntimeControlSnapshot('s1').effectiveOverride).toMatchObject({
    agentDeviceId: 'executor', providerId: 'other', model: 'new',
  });
});

describe('an Agent tool changing a working task whose Agent runs on another computer', () => {
  function setupTool() {
    clearSessionRuntimeControlState('s1');
    const state = { inTurn: true };
    const row = { source: null, status: 'active', orcaRole: 'worker', agentKind: 'codex', model: 'old', providerId: 'provider',
      agentDeviceId: 'executor', effort: 'high', fastMode: false, remoteHostId: null, sdkSessionId: 'native' };
    const runtime = { setModel: vi.fn(), setEffort: vi.fn(), setFastMode: vi.fn(),
      requiresModelSwitchRebuild: vi.fn(async () => false) };
    const persist = vi.fn(async () => {});
    const catalog = vi.fn(async (): Promise<DeviceProviderCatalogRead> => ({ stale: false, views: [{
      id: 'provider', connected: true, routing: { codex: {} },
      models: { codex: [{ id: 'old', efforts: ['medium', 'high'], defaultEffort: 'high' }] },
    } as unknown as ProviderView] }));
    const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    const applyRemote = createAgentDeviceRuntimeSelection(() => ({
      maker: { getSession: () => runtime }, agentSwitchPending: createPendingAgentSwitchRegistry(),
      isSessionInTurn: () => state.inTurn, readUsableAgentDeviceCatalog: catalog,
      contextOverflowRolloverHolder: null, resolveHandoffWindow: async () => null,
      wakeSessionInputAfterCredentialSwitch: vi.fn(), persistSessionFields: persist, broadcastSessionPatched: vi.fn(),
      broadcastSessionRuntimeProjection: async () => {}, log,
    }) as unknown as ReturnType<Parameters<typeof createAgentDeviceRuntimeSelection>[0]>);
    const applySessionRuntimeSelection: ApplySessionRuntimeSelection = (sessionId, model, providerId, selection, internalOptions) => applyRemote({
      sessionId, model, providerId, atomicSelection: selection, internalOptions, runtimeStatus: row,
      assertRuntimeOwnerCurrent: () => {}, assertSharedTaskCurrent: { admit: () => {} }, supersededByOwnerBoundary: () => false,
    });
    const effective = (): SessionRuntimeProfile => getSessionRuntimeControlSnapshot('s1').effectiveOverride ??
      { agentKind: 'codex', agentDeviceId: 'executor', model: 'old', providerId: 'provider', effort: 'high', fastMode: false };
    const onTurnErrorEvent = vi.fn();
    let work: Promise<void> | undefined;
    const settle = createPendingSessionRuntimeControlSettlement({
      applySessionRuntimeSelection: applySessionRuntimeSelection as never,
      runtimeSelectionRequiresModelWindowConfirmation: () => false, broadcastSessionRuntimeProjection: async () => {},
      onTurnErrorEvent, getSessionDbAgentKind: () => 'codex', broadcastToAllWindows: vi.fn(), log,
      onSettlementWork: (_id, settling) => { work = settling; },
    });
    const write = createSessionControlRuntimeWriter({
      agentSwitchPending: createPendingAgentSwitchRegistry(), applySessionRuntimeSelection,
      readSessionRuntimeProfiles: async () => ({ effective: effective(), control: getSessionRuntimeControlSnapshot('s1') }),
      runtimeSelectionRequiresModelWindowConfirmation: () => false,
      keepSessionTaskChoice: async () => {},
      settlePendingRuntimeControlIfIdle: (id: string) => { if (!state.inTurn) settle(id, 'agent-change-after-turn-end'); },
    } as unknown as Parameters<typeof createSessionControlRuntimeWriter>[0]);
    const set = (patch: { effort: 'medium' | 'high' | 'max' | 'ultra' }) =>
      write({ targetSessionId: 's1', expectedGeneration: getSessionRuntimeControlSnapshot('s1').generation, patch });
    const settled = async () => { await work; };
    const turnEnds = async () => {
      state.inTurn = false;
      settle('s1', 'event:done');
      await settled();
    };
    return { set, turnEnds, settled, runtime, persist, catalog, onTurnErrorEvent, state };
  }

  it('queues an effort change for the turn boundary and lands it under the generation it reported', async () => {
    const h = setupTool();

    expect(await h.set({ effort: 'medium' })).toMatchObject({ ok: true, status: 'deferred', generation: 1,
      effectiveProfile: { effort: 'high' },
      pendingMutation: { generation: 1, profile: { agentDeviceId: 'executor', model: 'old', providerId: 'provider', effort: 'medium' } } });
    expect(h.catalog).toHaveBeenCalledWith('executor', 'codex', 'old', 'provider');
    expect(h.runtime.setModel).not.toHaveBeenCalled();
    expect(h.persist).not.toHaveBeenCalled();

    await h.turnEnds();
    expect(h.runtime.setModel).not.toHaveBeenCalled();
    expect(h.runtime.setEffort).toHaveBeenCalledExactlyOnceWith('medium');
    expect(h.onTurnErrorEvent).not.toHaveBeenCalled();
    expect(getSessionRuntimeControlSnapshot('s1')).toMatchObject({ generation: 1, pending: null,
      effectiveOverride: { agentDeviceId: 'executor', model: 'old', effort: 'medium' } });
    expect(await h.set({ effort: 'high' })).toMatchObject({ ok: true, status: 'applied', generation: 2 });
  });

  it('refuses a value that computer’s model does not take, before anything is queued', async () => {
    const h = setupTool();

    expect(await h.set({ effort: 'max' })).toMatchObject({ ok: false, errorCode: 'ROUTE_UNAVAILABLE',
      message: '[INVALID_PARAMS] effort "max" is unavailable for model "old"' });
    expect(getSessionRuntimeControlSnapshot('s1')).toMatchObject({ generation: 0, pending: null });
  });

  it('lets a compatible later effort choice replace the queued one', async () => {
    const h = setupTool();
    await h.set({ effort: 'medium' });
    const localCatalog = vi.fn(() => { throw new Error('this computer does not list that model'); });
    const resolve = createResolvePendingRuntimeAxisPatch({ getDesktopProviderService: localCatalog as never,
      readAgentDeviceProviders: async () => [{ id: 'provider', connected: true, routing: { codex: {} },
        models: { codex: [{ id: 'old', efforts: ['medium', 'high'], defaultEffort: 'high' }] } } as unknown as ProviderView],
      log: { debug: vi.fn() } as never });

    expect(await resolve('s1', { effort: 'high' })).toEqual({ effort: 'high' });
    expect(localCatalog).not.toHaveBeenCalled();
  });

  it('applies immediately when the turn ends during the remote catalog read', async () => {
    const h = setupTool();
    h.catalog.mockImplementationOnce(async () => {
      h.state.inTurn = false;
      return { stale: false, views: [{ id: 'provider', connected: true, routing: { codex: {} },
        models: { codex: [{ id: 'old', efforts: ['medium', 'high'], defaultEffort: 'high' }] } } as unknown as ProviderView] };
    });

    expect(await h.set({ effort: 'medium' })).toMatchObject({ ok: true, status: 'applied' });
    expect(h.runtime.setEffort).toHaveBeenCalledWith('medium');
    expect(getPendingSessionRuntimeMutation('s1')).toBeNull();
  });

  const newModelCatalog = (): DeviceProviderCatalogRead => ({ stale: false, views: [{
    id: 'provider', connected: true, routing: { codex: {} },
    models: { codex: [{ id: 'new', efforts: ['ultra'], defaultEffort: 'ultra' }] } } as unknown as ProviderView] });
  const queueModelSwitch = (model: string) => acceptSessionRuntimeMutation({ sessionId: 's1', source: 'agent', deferred: true,
    profile: { agentKind: 'codex', agentDeviceId: 'executor', model, providerId: 'provider', effort: 'ultra', fastMode: false } });

  it('keeps a queued model switch when an effort change arrives as the turn ends, and lands both', async () => {
    const h = setupTool();
    queueModelSwitch('new');
    h.catalog.mockImplementationOnce(async () => { h.state.inTurn = false; return newModelCatalog(); });

    const receipt = await h.set({ effort: 'ultra' });
    expect(receipt).toMatchObject({ ok: true, status: 'deferred',
      pendingMutation: { profile: { model: 'new', providerId: 'provider', effort: 'ultra' } } });
    expect(h.runtime.setEffort).not.toHaveBeenCalled();
    expect(h.persist).not.toHaveBeenCalledWith('s1', expect.objectContaining({ model: 'old' }));

    await h.settled();
    expect(h.runtime.setModel).toHaveBeenCalledExactlyOnceWith('new', { providerId: 'provider', effort: 'ultra' });
    expect(h.persist).toHaveBeenCalledWith('s1', expect.objectContaining({ model: 'new', effort: 'ultra' }), undefined);
    expect(h.onTurnErrorEvent).not.toHaveBeenCalled();
    expect(getSessionRuntimeControlSnapshot('s1')).toMatchObject({ pending: null,
      generation: (receipt as { generation: number }).generation });
  });

  it('keeps the queued route when an effort change starts after the turn ended but before settlement', async () => {
    const h = setupTool();
    queueModelSwitch('new');
    h.state.inTurn = false;
    h.catalog.mockResolvedValueOnce(newModelCatalog());

    const receipt = await h.set({ effort: 'ultra' });
    expect(receipt).toMatchObject({ ok: true, status: 'deferred',
      pendingMutation: { profile: { model: 'new', effort: 'ultra' } } });
    expect(h.runtime.setEffort).not.toHaveBeenCalled();
    await h.settled();
    expect(h.runtime.setModel).toHaveBeenCalledExactlyOnceWith('new', { providerId: 'provider', effort: 'ultra' });
    expect(h.persist).toHaveBeenCalledWith('s1', expect.objectContaining({ model: 'new', effort: 'ultra' }), undefined);
    expect(getSessionRuntimeControlSnapshot('s1')).toMatchObject({ pending: null });
  });

  it.each(['new', 'other'] as const)(
    'refuses an effort change when the queued route was replaced by %s while that computer was being read',
    async (replacement) => {
      const h = setupTool();
      queueModelSwitch('new');
      h.catalog.mockImplementationOnce(async () => { queueModelSwitch(replacement); return newModelCatalog(); });

      expect(await h.set({ effort: 'ultra' })).toMatchObject({ ok: false, errorCode: 'CONFLICT',
        message: expect.stringContaining('generation changed') });
      expect(getPendingSessionRuntimeMutation('s1')).toMatchObject({ profile: { model: replacement, effort: 'ultra' } });
      expect(h.runtime.setEffort).not.toHaveBeenCalled();
    },
  );

  it('keeps a queued remote model switch compatible with a later effort choice', async () => {
    const h = setupTool();
    acceptSessionRuntimeMutation({ sessionId: 's1', source: 'agent', deferred: true,
      profile: { agentKind: 'codex', agentDeviceId: 'executor', model: 'new', providerId: 'provider',
        effort: 'ultra', fastMode: false } });
    const resolve = createResolvePendingRuntimeAxisPatch({ getDesktopProviderService: vi.fn() as never,
      readAgentDeviceProviders: async () => [{ id: 'provider', connected: true, routing: { codex: {} },
        models: { codex: [{ id: 'new', efforts: ['ultra'], defaultEffort: 'ultra' }] } } as unknown as ProviderView],
      log: { debug: vi.fn() } as never });

    expect(await resolve('s1', { effort: 'max' })).toEqual({ effort: 'ultra' });
    expect(h.runtime.setModel).not.toHaveBeenCalled();
  });

  it('still queues an effort change when that computer’s catalog cannot be read', async () => {
    const h = setupTool();
    h.catalog.mockRejectedValueOnce(new Error('unreachable'));

    expect(await h.set({ effort: 'medium' })).toMatchObject({ ok: true, status: 'deferred',
      pendingMutation: { profile: { effort: 'medium' } } });
  });

  it('clears a stale provider-group binding only when the provider changes on the same remote computer', async () => {
    const sameProvider = setup('cc', null, false);
    await sameProvider.stage();
    await sameProvider.send();
    expect(sameProvider.persist).toHaveBeenCalledOnce();
    expect(sameProvider.clearProviderGroupBinding).not.toHaveBeenCalled();

    const changedProvider = setup('cc', null, false);
    await changedProvider.fallback();
    expect(changedProvider.persist).toHaveBeenCalledOnce();
    expect(changedProvider.clearProviderGroupBinding).toHaveBeenCalledExactlyOnceWith('s1');
  });
});
