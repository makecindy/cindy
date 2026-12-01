import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';
import { resolveDeviceHandoffWindow, type DeviceProviderCatalogRead } from '../../remote-agent/controller/deviceCatalog';
import { estimateHandoffTokens } from '../agentHandoff';
import { createContextOverflowRollover } from '../contextOverflowRollover';
import { applyPendingAgentSwitchIfIdle, createPendingAgentSwitchRegistry, projectPendingAgentSwitchIntent,
  type MakerSessionAgentSwitchHandlerDeps, type PendingAgentSwitchIntent } from '../sessionAgentSwitchHandler';
import { readDeviceLinkModelSelectionOrigin, runDeviceLinkInvokeContext } from '../../device-link/invoke-context';
import type { createSharedTaskPendingSelectionGuard } from '../sharedTaskSetting';
import { effectiveSourceIdForModel, findCatalogModel } from '@cindy/model-providers';
import { createPendingSessionRuntimeControlSettlement } from '../pendingSessionRuntimeControlSettlement';
import { createResolvePendingRuntimeAxisPatch } from '../pendingRuntimeAxisPatch';
import { createSessionControlRuntimeWriter } from '../sessionControlRuntimeWriter';
import { acceptSessionRuntimeMutation, clearSessionRuntimeControlState, deferSessionRuntimeAxisMutation,
  getPendingSessionRuntimeMutation, getSessionRuntimeControlSnapshot, recordSessionRuntimeRouteChange,
  recordUserSessionRuntimeMutation, resolveSessionRuntimeAxes, settlePendingSessionRuntimeMutation,
  type SessionRuntimeProfile } from '../sessionRuntimeControl';

// Run the production remote-selection adapter, send boundary and window rollover
// together. Only device I/O, native processes and persistent writes are replaced.
const source = ts.createSourceFile('register.ts', readFileSync(new URL('../register.ts', import.meta.url), 'utf8'),
  ts.ScriptTarget.Latest, true);
let remoteSelection = '';
let selectionAdapter = '';
function visit(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'applyAgentDeviceRuntimeSelection') {
    remoteSelection = node.initializer!.getText(source);
  }
  ts.forEachChild(node, visit);
}
visit(source);

// selectSameAgentModel moved verbatim into sessionRuntimeSelectionLanding.ts: the adapter is the function
// createSelectSameAgentModel returns, with the same names (throwIpcError, applySessionRuntimeSelection).
function landingSelectionAdapter(): string {
  const landing = ts.createSourceFile('sessionRuntimeSelectionLanding.ts',
    readFileSync(new URL('../sessionRuntimeSelectionLanding.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
  let adapter = '';
  const find = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === 'createSelectSameAgentModel') {
      const returned = node.body?.statements.find(ts.isReturnStatement);
      adapter = returned?.expression?.getText(landing) ?? '';
    }
    ts.forEachChild(node, find);
  };
  find(landing);
  return adapter;
}
selectionAdapter = landingSelectionAdapter();
const compile = (expression: string, bindings: Record<string, unknown>) => {
  const js = ts.transpileModule(`return ${expression};`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function(...Object.keys(bindings), js)(...Object.values(bindings));
};

function setup(agent: 'cc' | 'codex' | 'pi' = 'codex', role: string | null = 'worker', cold = false) {
  const agentKind = agent === 'cc' ? 'claude-code' : agent;
  const state = { tokens: 1000, window: 200000, verified: true };
  const row = { status: 'active', orcaRole: role, agentKind: agent, model: 'old', providerId: 'provider',
    agentDeviceId: 'executor', effort: 'high', fastMode: false, remoteHostId: null, sdkSessionId: 'native', clearedAt: null };
  const runtime = { isTurnRunning: () => false, getUsageSnapshot: () => ({ contextTokens: state.tokens, contextWindow: 1000000 }),
    setModel: vi.fn(), setFastMode: vi.fn(), requiresModelSwitchRebuild: vi.fn(async () => false) };
  let live: typeof runtime | undefined = cold ? undefined : runtime;
  const close = vi.fn(async () => { live = undefined; });
  const rebuild = vi.fn<(id: string, handoff: string, meta: { handoffCoverage?: string }) => Promise<void>>();
  const history = [{ role: 'user', content: 'history', clientId: 'u1', createdAt: 1 }];
  const pending = createPendingAgentSwitchRegistry();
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
    stale: false,
    views: [{
      id: 'provider', routing: { [agentKind]: {} }, models: { [agentKind]: [
        { id: 'new', contextWindow: state.window, contextWindowVerified: state.verified },
      ] },
    } as unknown as ProviderView],
  }));
  const persist = vi.fn(async () => {});
  const throwIpcError = (code: string, message: string): never => { throw new Error(`[${code}] ${message}`); };
  const accept = vi.fn(() => 1);
  const bindings = {
    acceptSessionRuntimeMutation: accept, broadcastSessionPatched: vi.fn(),
    maker: { getSession: () => live, closeSession: close }, agentSwitchPending: pending,
    hasSessionProvider: () => false, getSessionProvider: () => 'provider', normalizeSessionProviderId: (id: unknown) => id,
    dbToMakerAgentKind: () => agentKind, isSessionInTurn: () => false,
    assertAgentDeviceRouteUsable: vi.fn(async () => {}), readUsableAgentDeviceCatalog: readProviders,
    resolveDeviceHandoffWindow, resolveDesktopHandoffWindow: async () => null, contextOverflowRolloverHolder: rollover,
    readDeviceLinkModelSelectionOrigin, isProviderShareAgentDeviceId: () => false,
    agentSwitchDeps: { onPendingSwitchChanged: vi.fn() }, projectPendingAgentSwitchIntent,
    wakeSessionInputAfterCredentialSwitch: vi.fn(), persistSessionFields: persist,
    updateScheduledPreference: vi.fn(async () => {}),
    reconcileBotModelRoute: { acceptTaskChoice: vi.fn(async () => {}) },
    unbindModelGroupSession: vi.fn(),
    isDeviceLinkInvoke: () => false, markRemoteSettingPersistedInsideHandler: vi.fn(),
    setSessionProvider: vi.fn(), setSessionEffort: vi.fn(), setSessionFastMode: vi.fn(), getSessionEffort: () => 'high',
    recordUserSessionRuntimeMutation: () => 1, broadcastSessionRuntimeProjection: async () => {},
    recordSessionRuntimeRouteChange: vi.fn(),
    withRehydrateCloseSuppressed: async (_id: string, run: () => unknown) => run(), throwIpcError, log,
  };
  const applyRemote = compile(remoteSelection, bindings);
  const assertRuntimeOwnerCurrent = vi.fn();
  const selectSameAgentModel = compile(selectionAdapter, { throwIpcError,
    applySessionRuntimeSelection: (sessionId: string, model: string, providerId: unknown,
      selection: { effort: string; fastMode: boolean; confirmedContextWindow?: number },
      internalOptions: { pendingSelectionAccess?: ReturnType<typeof createSharedTaskPendingSelectionGuard> }) => applyRemote({
      sessionId, model, providerId, atomicSelection: selection, internalOptions, runtimeStatus: row,
      confirmedContextWindow: selection.confirmedContextWindow,
      assertRuntimeOwnerCurrent: () => { internalOptions.pendingSelectionAccess?.(); assertRuntimeOwnerCurrent(); },
      assertSharedTaskCurrent: internalOptions.pendingSelectionAccess ?? { admit: vi.fn() },
      supersededByOwnerBoundary: () => { internalOptions.pendingSelectionAccess?.(); return false; },
    }),
  });
  const deps = { pendingSwitches: pending, getLiveSession: () => live, getSessionRow: async () => row,
    assertAgentDeviceRouteUsable: bindings.assertAgentDeviceRouteUsable, selectSameAgentModel, log } as unknown as MakerSessionAgentSwitchHandlerDeps;
  const stage = (confirmedContextWindow?: number) => selectSameAgentModel('s1', {
    sameAgentSelection: true, targetAgentKind: agentKind, model: 'new', providerId: 'provider', effort: 'high', fastMode: false,
    ...(confirmedContextWindow !== undefined ? { confirmedContextWindow } : {}),
  } satisfies PendingAgentSwitchIntent, false);
  const fallback = () => applyRemote({ sessionId: 's1', model: 'new', providerId: 'other',
    atomicSelection: { effort: 'high', fastMode: true }, internalOptions: { source: 'fallback' }, runtimeStatus: row,
    assertRuntimeOwnerCurrent, assertSharedTaskCurrent: { admit: vi.fn() }, supersededByOwnerBoundary: () => false });
  return { state, stage, fallback, accept, history,
    send: (nextInputChars?: number) => applyPendingAgentSwitchIfIdle(deps, 's1', { nextInputChars }),
    readProviders, pending, runtime, close, rebuild, persist, rollover, drainPersistQueue, assertRuntimeOwnerCurrent };
}

describe('Orca remote-Agent window protection at send', () => {
  // 2026-11-18 owner Device Link decision. The production pending apply and rollover must
  // accept a pressured 240k/200k owner intent without a numeric receipt, but still reject
  // unverified windows before closing. This guard-tier fixture substitutes device and DB IO.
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
    // 105K input leaves a 25K-token replay at a verified 200K window. This
    // catches losing the verified budget or losing the send's workspace reserve.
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
    // A running turn can grow after selection, before the next dispatch.
    h.state.tokens = 190000;
    await expect(h.send()).rejects.toThrow('select the model again');
    expect(h.readProviders).toHaveBeenCalledWith('executor', agent === 'cc' ? 'claude-code' : agent, 'new', 'provider');
    expect(h.pending.get('s1')).toBeDefined();
    expect(h.runtime.setModel).not.toHaveBeenCalled();
    expect(h.close).not.toHaveBeenCalled();
    expect(h.rebuild).not.toHaveBeenCalled();
    expect(h.persist).not.toHaveBeenCalled();
    // Lower pressure allows retry without losing or duplicating the selection.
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

  // Unit: remote Orca dispatch must preserve Codex native history even when the
  // fresh target window is smaller than the current turn or an old acknowledgement.
  // Covers the production send adapter for both roles and cold/live runtimes.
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

// #7825 review regression, unit: the production remote adapter must reject
// revoked guest sends before setModel/close/persistence and retain the owner choice.
// The local runtime preflight tests do not exercise either remote admission site.
// Standalone: 12.29s (11.88s collecting the existing adapter/rollover dependency
// graph, 149ms executing tests); no module resets, real I/O or timed waits added.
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
  expect(h.accept).toHaveBeenCalledWith(expect.objectContaining({ source: 'fallback',
    profile: expect.objectContaining({ agentDeviceId: 'executor', providerId: 'other', model: 'new' }) }));
});

// set_session_runtime → the production runtime writer → register.ts's remote-Agent selection →
// the production turn-end settlement, over the real runtime control state. Device IO, the live
// runtime and persistence are replaced.
// 2026-11-28: with four tasks working on another computer, set_session_runtime({ effort }) answered
// CONFLICT "generation changed" although the generation had not moved: this path ignored
// deferWhileRunning. Gap: every case above is a user selection or a fallback; none is an Agent tool
// change. Minimal failing input: an effort-only patch while isSessionInTurn is true.
describe('an Agent tool changing a working task whose Agent runs on another computer', () => {
  function setupTool() {
    clearSessionRuntimeControlState('s1');
    const state = { inTurn: true };
    const row = { status: 'active', orcaRole: 'worker', agentKind: 'codex', model: 'old', providerId: 'provider',
      agentDeviceId: 'executor', effort: 'high', fastMode: false, remoteHostId: null, sdkSessionId: 'native' };
    const runtime = { setModel: vi.fn(), setEffort: vi.fn(), setFastMode: vi.fn(),
      requiresModelSwitchRebuild: vi.fn(async () => false) };
    const persist = vi.fn(async () => {});
    const catalog = vi.fn(async (): Promise<DeviceProviderCatalogRead> => ({ stale: false, views: [{
      id: 'provider', connected: true, routing: { codex: {} },
      models: { codex: [{ id: 'old', efforts: ['medium', 'high'], defaultEffort: 'high' }] },
    } as unknown as ProviderView] }));
    const throwIpcError = (code: string, message: string): never => { throw Object.assign(new Error(message), { code }); };
    const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    const applyRemote = compile(remoteSelection, {
      acceptSessionRuntimeMutation, deferSessionRuntimeAxisMutation, getPendingSessionRuntimeMutation,
      getSessionRuntimeControlSnapshot, recordSessionRuntimeRouteChange, recordUserSessionRuntimeMutation,
      resolveSessionRuntimeAxes, settlePendingSessionRuntimeMutation, findCatalogModel, effectiveSourceIdForModel,
      maker: { getSession: () => runtime }, agentSwitchPending: createPendingAgentSwitchRegistry(),
      hasSessionProvider: () => false, getSessionProvider: () => 'provider', normalizeSessionProviderId: (id: unknown) => id,
      dbToMakerAgentKind: () => 'codex', isSessionInTurn: () => state.inTurn, readUsableAgentDeviceCatalog: catalog,
      isProviderShareAgentDeviceId: () => false, contextOverflowRolloverHolder: null,
      wakeSessionInputAfterCredentialSwitch: vi.fn(), persistSessionFields: persist, broadcastSessionPatched: vi.fn(),
      setSessionProvider: vi.fn(), setSessionEffort: vi.fn(), setSessionFastMode: vi.fn(), getSessionEffort: () => 'high',
      broadcastSessionRuntimeProjection: async () => {}, throwIpcError, log,
    });
    const applySessionRuntimeSelection = (sessionId: string, model: string, providerId: unknown,
      selection: { effort: SessionRuntimeProfile['effort']; fastMode: boolean }, internalOptions: Record<string, unknown>) => applyRemote({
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
      updateScheduledPreference: async () => true, reconcileBotModelRoute: { acceptTaskChoice: async () => {} },
      // As register.ts binds it.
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
    // The working turn is left alone.
    expect(h.runtime.setModel).not.toHaveBeenCalled();
    expect(h.persist).not.toHaveBeenCalled();

    await h.turnEnds();
    expect(h.runtime.setModel).not.toHaveBeenCalled();
    expect(h.runtime.setEffort).toHaveBeenCalledExactlyOnceWith('medium');
    expect(h.onTurnErrorEvent).not.toHaveBeenCalled();
    expect(getSessionRuntimeControlSnapshot('s1')).toMatchObject({ generation: 1, pending: null,
      effectiveOverride: { agentDeviceId: 'executor', model: 'old', effort: 'medium' } });
    // The receipt's generation is still current: the caller's next change is not a conflict.
    expect(await h.set({ effort: 'high' })).toMatchObject({ ok: true, status: 'applied', generation: 2 });
  });

  it('refuses a value that computer’s model does not take, before anything is queued', async () => {
    const h = setupTool();

    expect(await h.set({ effort: 'max' })).toMatchObject({ ok: false, errorCode: 'ROUTE_UNAVAILABLE',
      message: 'effort "max" is unavailable for model "old"' });
    expect(getSessionRuntimeControlSnapshot('s1')).toMatchObject({ generation: 0, pending: null });
  });

  // The picker's effort change must use the pending route's capabilities on its execution computer.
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

  // PR #13828 review, 2026-11-29: the turn ended during the catalog read while a model switch was
  // already queued. The effort went to the idle path: it cleared the queued switch, whose caller
  // had been told it would take effect, and wrote a value ruled on for the new model onto the old
  // one. Minimal failing input: a queued route, then { effort } whose catalog read outlives the turn.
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
    // Nothing ruled on for the new model reached the old one.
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
});
