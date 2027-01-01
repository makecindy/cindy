import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readProviderShareGroupSize } from '@cindy/device-link';
import { remoteInvocationModels } from '@cindy/model-providers';
import { isAgentSwitchEchoConfigConsistent, resolveAgentSwitchAckAction } from '../components/new-chat/agentSwitchConfirmation';
import { callbacksFromSessionModule } from '../features/cc-agent/__tests__/loadSidebarCallback';
import { assessModelSwitchContext, MODEL_WINDOW_SWITCH_FORCE_REBUILD_PCT,
  shouldBlockLegacyRemotePiModelWindowSwitch } from '../../shared/modelSwitchAssessment';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare';
import { resolveRemoteContextWindow } from '../../shared/sessionContextWindow';
import { normalizeContextWindowBudget } from '../../shared/sessionContextWindowBudget';

const source = ts.createSourceFile('ChatInput.tsx', readFileSync(resolve(__dirname,
  '../components/new-chat/ChatInput.tsx'), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const callbacks = new Map<string, string>();
function visit(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && node.initializer && ts.isCallExpression(node.initializer) &&
      ['confirmModelSwitchContextGuard', 'performAgentSwitch', 'handleEffortChange', 'handleFastModeChange'].includes(node.name.getText(source))) {
    callbacks.set(node.name.getText(source), node.initializer.arguments[0].getText(source));
  }
  ts.forEachChild(node, visit);
}
visit(source);

const originalWindow = (globalThis as { window?: unknown }).window;
afterEach(() => {
  const global = globalThis as { window?: unknown };
  if (originalWindow === undefined) delete global.window;
  else global.window = originalWindow;
});

function setup(options: { agent?: string; role?: string; used?: number; current?: number;
  target?: number; remote?: boolean; hostGuard?: boolean; displayedAgent?: string;
  agentLocationAware?: boolean; ownerRebuild?: boolean; agentDeviceId?: string } = {}) {
  const agent = options.agent ?? 'codex';
  let writeSeq = 0;
  const switchSessionAgent = vi.fn(async () => ({ deferred: true, switched: false }));
  const release = vi.fn();
  const finish = vi.fn();
  const context = { contextTokens: options.used ?? 240000, contextWindow: options.current ?? 1000000, isRunning: false };
  (globalThis as { window?: unknown }).window = {
    electronAPI: {
      maker: {
        getSessionContextWindowBounds: vi.fn(async () => ({
          providerId: 'provider', defaultWindow: 200000, maxWindow: 200000, modelLimit: null,
          budget: null, budgetCustomized: false, defaultEffectiveWindow: 200000,
          maxEffectiveWindow: 200000, effectiveWindowsReported: true,
        })),
      },
    },
  };
  const bindings = {
    hostSupportsRemoteModelWindowRebuild: options.ownerRebuild === true,
    sessionId: 's1', sessionOrcaRole: options.role ?? 'worker', settingsLocked: false,
    runtimeAgentKind: agent, currentModelAgentKind: options.displayedAgent ?? agent,
    activeModel: 'old-model', effectiveSourceId: 'old-provider', activeEffort: 'high',
    deviceLinkDeviceId: options.remote ? 'remote' : undefined, remoteHostId: null,
    currentSessionIdRef: { current: 's1' },
    agentLocationAware: options.agentLocationAware ?? false, agentDeviceId: options.agentDeviceId ?? null,
    effectiveAgentDeviceId: options.agentDeviceId ?? null,
    providers: [], remoteProviders: { providers: [] }, modelMemory: null,
    ccCaps: { capabilities: {} }, codexCaps: { capabilities: {} },
    piCaps: { capabilities: { supportsModelWindowSwitchGuard: options.hostGuard !== false } },
    makerChatStore: { getSnapshot: () => ({ agentStatus: context }), getAgentSwitchIntent: (): unknown => null,
      getAgentSwitchIntentRev: () => 0, noteAgentSwitchIntent: vi.fn() },
    getSessionDeviceId: () => options.remote ? 'remote' : undefined,
    hasPendingAgentSendDispatch: () => false, nextAgentSwitchWriteSeq: () => ++writeSeq, getAgentSwitchWriteSeq: () => writeSeq,
    beginAgentSwitchOperation: () => finish, reserveAgentSwitchExclusive: () => ({ ready: Promise.resolve(), release }),
    isSessionScopeCurrent: (a: string, b: string) => a === b,
    effectiveSourceIdForModel: (_providers: unknown, id: string) => id,
    resolveProviderModelContextWindow: vi.fn(() => options.target ?? 200000),
    resolveRemoteContextWindow,
    remoteInvocationModels,
    readProviderShareGroupSize,
    normalizeContextWindowBudget,
    isProviderShareAgentDeviceId,
    assessModelSwitchContext, MODEL_WINDOW_SWITCH_FORCE_REBUILD_PCT, shouldBlockLegacyRemotePiModelWindowSwitch,
    t: (key: string) => key, toast: { error: vi.fn(), warning: vi.fn(), success: vi.fn() },
    resolveModelEfforts: () => ({ efforts: ['high'], defaultEffort: 'high' }),
    resolveRequestedEffort: () => 'high', getRememberedEffort: () => undefined, resolveFastSupported: () => false,
    makerApiFor: () => ({ switchSessionAgent }), makerApiForDevice: () => ({ switchSessionAgent }),
    resolveAgentSwitchAckAction, isAgentSwitchEchoConfigConsistent,
    syncSessionDraftModelPrefs: vi.fn(), syncRelocatedModelPrefs: vi.fn(), rememberCatalogModelPrefs: vi.fn(), taskComputerModelMemory: null,
    cancelUnsupportedSlashInitialSubmit: vi.fn(), storageKeyForDraftRef: { current: 's1' },
    mapIpcErrorToI18nKey: (error: unknown) => { throw error; },
  };
  const compiled = ts.transpileModule(`const confirmModelSwitchContextGuard = ${callbacks.get('confirmModelSwitchContextGuard')};
    return ${callbacks.get('performAgentSwitch')};`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const pick = new Function(...Object.keys(bindings), compiled)(...Object.values(bindings));
  return { pick, switchSessionAgent, bindings, release, finish };
}

describe('Agent switch push and deferred acknowledgement ordering', () => {
  it.each((['effort', 'fast'] as const).flatMap(axis => [
    { axis, target: 'pi', runtime: 'pi', device: undefined, currentDevice: null },
    { axis, target: 'claude-code', runtime: 'codex', device: undefined, currentDevice: null },
    { axis, target: 'codex', runtime: 'codex', device: 'other-computer', currentDevice: null },
    { axis, target: 'codex', runtime: 'codex', device: null, currentDevice: 'other-computer' },
  ]))('keeps staged $target/$device $axis edits on their target switch path', async ({ axis, target, runtime, device, currentDevice }) => {
    const switchAgent = vi.fn(async () => true);
    const bindings = {
      sessionId: 's1', settingsLocked: false, runtimeAgentKind: runtime, agentDeviceId: currentDevice,
      activeModel: 'pending', activeEffort: 'high', effectiveSourceId: 'provider',
      makerChatStore: { getAgentSwitchIntent: () => ({ target, model: 'pending', providerId: 'provider', agentDeviceId: device }) },
      builtinAgentSwitchIntent: (intent: unknown) => intent,
      performAgentSwitch: switchAgent, performAgentSwitchRef: { current: switchAgent },
      deviceLinkDeviceId: undefined, getSessionDeviceId: () => undefined,
      modelGroups: { managedMeta: { pendingSwitch: true } },
      persistFastModeChange: vi.fn(async () => true), getDataOwnerGeneration: () => 0, isDataOwnerGenerationCurrent: () => true,
      modelMemory: null, currentModelAgentKind: null, syncSessionDraftModelPrefs: vi.fn(),
      enqueueEffortChange: vi.fn(async () => {}), effortChangeCoordinatorRef: { current: {} },
    };
    const compiled = ts.transpileModule(`return ${callbacks.get(axis === 'effort' ? 'handleEffortChange' : 'handleFastModeChange')};`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const edit = new Function(...Object.keys(bindings), compiled)(...Object.values(bindings));
    expect(await edit(axis === 'effort' ? 'low' : true)).toBe(true);
    expect(switchAgent).toHaveBeenCalledExactlyOnceWith(target, 'pending', 'provider',
      expect.objectContaining(axis === 'effort' ? { effort: 'low', axesOnly: true } : { fastMode: true, axesOnly: true }));
  });

  function setupSwitch(agentDeviceId?: string, remote = false) {
    const { pick, switchSessionAgent, bindings } = setup({ role: '', agentLocationAware: true, agentDeviceId, remote });
    let revision = 0;
    bindings.makerChatStore.getAgentSwitchIntentRev = () => revision;
    function echo(model: string, device: string | null | undefined, effort = 'high') {
      switchSessionAgent.mockImplementationOnce(async () => {
        bindings.makerChatStore.getAgentSwitchIntent = () => ({
          target: 'pi', model, providerId: 'provider', agentDeviceId: device, effort,
        });
        revision++;
        return { deferred: true, switched: false };
      });
    }
    return { pick, echo, bindings };
  }

  it('accepts the local echo without writing a second intent', async () => {
    const { pick, echo, bindings } = setupSwitch();
    echo('next', null);
    expect(await pick('pi', 'next', 'provider')).toBe(true);
    expect(bindings.makerChatStore.noteAgentSwitchIntent).not.toHaveBeenCalled();
    expect(bindings.syncSessionDraftModelPrefs).toHaveBeenCalledOnce();
  });

  it('registers the new effort when the ACK arrives before the local echo', async () => {
    const { pick, bindings } = setupSwitch();
    bindings.makerChatStore.getAgentSwitchIntentRev = () => 1;
    bindings.makerChatStore.getAgentSwitchIntent = () => ({
      target: 'pi', model: 'next', providerId: 'provider', agentDeviceId: null, effort: 'low',
    });
    expect(await pick('pi', 'next', 'provider', { effort: 'high', axesOnly: true })).toBe(true);
    expect(bindings.makerChatStore.noteAgentSwitchIntent).toHaveBeenCalledExactlyOnceWith(
      's1', 'pi', expect.objectContaining({ model: 'next', providerId: 'provider', effort: 'high' }),
    );
    expect(bindings.syncSessionDraftModelPrefs).toHaveBeenCalledExactlyOnceWith(
      'next', expect.objectContaining({ effort: 'high' }), expect.anything(),
    );
  });

  it('only confirms C when A, B and C are requested before the first ACK', async () => {
    const { pick, echo, bindings } = setupSwitch();
    const choices = ['A', 'B', 'C'].map(model => {
      echo(model, null);
      return pick('pi', model, 'provider');
    });
    expect(await Promise.all(choices)).toEqual([false, false, true]);
    expect(bindings.syncSessionDraftModelPrefs.mock.calls.map(([model]) => model)).toEqual(['C']);
  });

  it('continues to bind the local model group after its route is confirmed', async () => {
    const { pick, echo, bindings } = setupSwitch();
    const bindModelGroupSession = vi.fn(async () => true);
    const selection = { type: 'route', id: 'group' };
    const result = { outcome: 'routed', route: { agentKind: 'pi', model: 'next', providerId: 'provider' } };
    const switchGroup = callbacksFromSessionModule('CCAgentSessionView.tsx')('switchTaskByModelGroup', {
      ...bindings, hasPendingAgentSwitchOperation: () => false, sessionNavigationVersionRef: { current: 1 },
      getDataOwnerGeneration: () => 1, isDataOwnerGenerationCurrent: () => true, session: {},
      modelGroupsConfig: null, modelGroupsTaskDeviceId: null, resolveModelGroup: async () => result,
      dbToMakerAgentKind: (kind: string) => kind, bindModelGroupSession, setDetachedBindingKey: vi.fn(),
      sessionModelPickRef: { current: (route: { agent: string; modelId: string; providerId: string; agentDeviceId: null }) =>
        pick(route.agent, route.modelId, route.providerId, { agentDeviceId: route.agentDeviceId }) },
    });
    echo('next', null);
    expect(await switchGroup(selection)).toBe(true);
    expect(bindModelGroupSession).toHaveBeenCalledExactlyOnceWith('s1', selection, result, { taskEffort: false });
  });

  it.each([
    ['remote', undefined, null, false],
    ['remote', null, undefined, false],
    ['remote', null, null, true],
    [undefined, 'remote', null, false],
    ['remote', 'other', 'remote', false],
    ['remote', 'other', 'other', true],
  ] as const)('current %s, requested %s, echoed %s => %s', async (current, requested, echoed, expected) => {
    const { pick, echo } = setupSwitch(current);
    echo('next', echoed);
    expect(await pick('pi', 'next', 'provider', { agentDeviceId: requested })).toBe(expected);
  });

  it('does not treat a Device Link session as local', async () => {
    const { pick, echo } = setupSwitch(undefined, true);
    echo('next', null);
    expect(await pick('pi', 'next', 'provider')).toBe(false);
  });

  it('rejects a local echo with mismatched effort', async () => {
    const { pick, echo } = setupSwitch();
    echo('next', null, 'low');
    expect(await pick('pi', 'next', 'provider')).toBe(false);
  });
});

describe('Orca same-Agent window preflight', () => {
  it.each(['claude-code', 'pi'])('%s overflow warns and stages with the target window for either role', async agent => {
    for (const role of ['lead', 'worker']) {
      const h = setup({ agent, role });
      expect(await h.pick(agent, 'small', 'provider')).toBe(true);
      expect(h.bindings.toast.warning).toHaveBeenCalledWith(
        'newChat.chatInput.modelSwitchContextGuard.condensedToast', { duration: 4000 },
      );
      expect(h.bindings.makerChatStore.noteAgentSwitchIntent).toHaveBeenCalledOnce();
      expect(h.release).toHaveBeenCalledOnce();
      expect(h.finish).toHaveBeenCalledOnce();
      expect(h.switchSessionAgent).toHaveBeenCalledWith('s1', agent, 'small', 'provider', 'high', false,
        { confirmedContextWindow: 200000 }, undefined);
    }
  });

  it.each([100000, 150000, 180000])('allows existing local warning semantics at %i tokens', async used => {
    const h = setup({ used, agent: 'claude-code' });
    expect(await h.pick('claude-code', 'small', 'provider')).toBe(true);
    expect(h.bindings.toast.warning).toHaveBeenCalledTimes(used >= 140000 ? 1 : 0);
  });

  it('does not prompt for same/expanded windows or effort-only changes', async () => {
    for (const target of [1000000, 2000000]) {
      const h = setup({ target, used: 1200000 });
      expect(await h.pick('codex', 'large', 'provider')).toBe(true);
    }
    const h = setup();
    expect(await h.pick('codex', 'old-model', 'old-provider', { effort: 'high', fastMode: false })).toBe(true);
    expect(h.bindings.resolveProviderModelContextWindow).not.toHaveBeenCalled();
  });

  it('checks a same-id model on a different provider, using the runtime Agent even with a cross-Agent preview', async () => {
    const h = setup({ agent: 'claude-code', displayedAgent: 'pi' });
    expect(await h.pick('claude-code', 'old-model', 'small-provider')).toBe(true);
    expect(h.bindings.resolveProviderModelContextWindow).toHaveBeenCalledWith({
      providers: [], providerId: 'small-provider', modelId: 'old-model', agentKind: 'claude-code',
      sessionBudget: null, modelLimit: null,
    });
    expect(h.switchSessionAgent).toHaveBeenCalledWith('s1', 'claude-code', 'old-model', 'small-provider', 'high', false,
      { confirmedContextWindow: 200000 }, undefined);
  });

  it.each(['claude-code', 'pi'])('blocks a pressured device-link %s selection before staging', async agent => {
    for (const used of [180000, 240000]) {
      const h = setup({ remote: true, agent, used });
      expect(await h.pick(agent, 'small', 'provider')).toBe(false);
      expect(h.switchSessionAgent).not.toHaveBeenCalled();
      expect(h.bindings.toast.error).toHaveBeenCalledOnce();
    }
  });

  it('stages a pressured owner choice without confirmation numbers', async () => {
    const h = setup({ remote: true, agent: 'claude-code', ownerRebuild: true, used: 240000 });
    expect(await h.pick('claude-code', 'small', 'provider')).toBe(true);
    expect(h.switchSessionAgent).toHaveBeenCalledWith('s1', 'claude-code', 'small', 'provider', 'high', false,
      undefined, undefined);
    expect(h.bindings.toast.warning).toHaveBeenCalledOnce();
    expect(h.bindings.toast.error).not.toHaveBeenCalled();
  });

  it.each([false, true])('lets Codex stage a pressured switch without a handoff confirmation (remote=%s)', async remote => {
    for (const role of ['lead', 'worker']) {
      const h = setup({ remote, role });
      expect(await h.pick('codex', 'small', 'provider')).toBe(true);
      expect(h.bindings.toast.error).not.toHaveBeenCalled();
      expect(h.switchSessionAgent).toHaveBeenCalledWith('s1', 'codex', 'small', 'provider', 'high', false, undefined, undefined);
    }
  });

  it('retains legacy Pi protection and does not guard a true cross-Agent handoff', async () => {
    const h = setup({ remote: true, agent: 'pi', hostGuard: false, used: 10000 });
    expect(await h.pick('pi', 'small', 'provider')).toBe(false);
    expect(h.switchSessionAgent).not.toHaveBeenCalled();
    expect(await h.pick('codex', 'small', 'provider')).toBe(true);
  });

  it('skips the window preflight when the pick moves the Agent to another computer', async () => {
    for (const role of ['lead', 'worker']) {
      const h = setup({ role, agentLocationAware: true });
      expect(await h.pick('codex', 'small', 'provider', { agentDeviceId: 'share:alice-share' })).toBe(true);
      expect(h.bindings.resolveProviderModelContextWindow).not.toHaveBeenCalled();
      expect(h.switchSessionAgent).toHaveBeenCalledWith('s1', 'codex', 'small', 'provider', 'high', false,
        { agentDeviceId: 'share:alice-share' }, undefined);
    }
  });

  it('does not register a choice if the user leaves the session before staging', async () => {
    const h = setup({ agent: 'claude-code' });
    h.bindings.toast.warning.mockImplementation(() => { h.bindings.currentSessionIdRef.current = 's2'; });
    expect(await h.pick('claude-code', 'small', 'provider')).toBe(false);
    expect(h.switchSessionAgent).not.toHaveBeenCalled();
    expect(h.release).toHaveBeenCalledOnce();
  });

  it('does not turn an unknown target window into acknowledgement', async () => {
    const h = setup({ target: Number.NaN });
    expect(await h.pick('codex', 'unknown', 'provider')).toBe(true);
    expect(h.switchSessionAgent).toHaveBeenCalledWith('s1', 'codex', 'unknown', 'provider', 'high', false, undefined, undefined);
  });

  it('rechecks a pending route when selected again, while axis-only edits skip the warning', async () => {
    const h = setup({ agent: 'claude-code' });
    h.bindings.makerChatStore.getAgentSwitchIntent = () => ({ target: 'claude-code', model: 'old-model', providerId: 'old-provider' }) as never;
    expect(await h.pick('claude-code', 'old-model', 'old-provider')).toBe(true);
    expect(h.switchSessionAgent).toHaveBeenLastCalledWith('s1', 'claude-code', 'old-model', 'old-provider', 'high', false,
      { confirmedContextWindow: 200000 }, undefined);
    h.bindings.toast.warning.mockClear();
    expect(await h.pick('claude-code', 'old-model', 'old-provider', { effort: 'high', axesOnly: true })).toBe(true);
    expect(h.bindings.toast.warning).not.toHaveBeenCalled();
  });
});
