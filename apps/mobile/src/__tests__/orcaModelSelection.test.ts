import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { resolveAgentLocationPick } from '@/session/sessionAgentSwitch';
import { shouldBlockLegacyRemoteModelWindowSwitch } from '@cindy/maker-shared/agent-capabilities';

vi.mock('react-native', () => ({ Alert: { alert: vi.fn() } }));

// Run the production callbacks without mounting native controls or remote services.
const source = ts.createSourceFile('session.tsx', readFileSync(
  resolve(process.cwd(), 'app/sessions/[sessionId].tsx'), 'utf8',
), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const callbacks = new Map<string, string>();
let intentGate = '';
let remoteCatalogGate = '';
let locationLockGate = '';
function visit(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && node.initializer) {
    const name = node.name.getText(source);
    if (name === 'orcaModelSelectionUsesIntent') intentGate = node.initializer.getText(source);
    if (name === 'orcaRemoteAgentDeviceId') remoteCatalogGate = node.initializer.getText(source);
    if (name === 'orcaAgentLocationLocked') locationLockGate = node.initializer.getText(source);
    if (ts.isCallExpression(node.initializer) && ['useCallback', 'useMemo'].includes(node.initializer.expression.getText(source))) {
      callbacks.set(name, node.initializer.arguments[0].getText(source));
    }
  }
  ts.forEachChild(node, visit);
}
visit(source);

function setup(orcaRole: 'lead' | 'worker' | null, supported = true, agentDeviceId: string | null = null,
  windowState: { agent?: string; used?: number; current?: number; target?: number; hostGuard?: boolean; relocation?: boolean; relocateTo?: string | null; ownerRebuild?: boolean } = {}) {
  const selection = { model: 'new-model', providerId: 'provider', effort: 'high', fastMode: true };
  const write = vi.fn(async (_intent: unknown) => true);
  const setModel = vi.fn(async () => true);
  const runControlAction = vi.fn(async (action: () => Promise<unknown>) => action());
  const remoteCapabilities = vi.fn(async (_agent: string): Promise<unknown> => undefined);
  const bindings = {
    currentSession: { orcaRole, agentDeviceId, agentKind: windowState.agent ?? 'codex', model: 'old-model', effort: 'low', fastMode: false,
      contextTokens: windowState.used, contextWindow: windowState.current },
    currentAgentDeviceId: agentDeviceId,
    capabilities: windowState.relocation ? { supportsOrcaAgentRelocation: true } : null,
    remoteAgentCatalogs: ['current', 'other'].map(deviceId => ({ deviceId, providers: [] })),
    // Built-in tasks only; plugin-engine tasks never reach Orca.
    pluginEngineTask: false, pluginEngineSwitchIntent: null, currentPluginEngine: null, PLUGIN_ENGINE_DEFAULT_MODEL: 'default',
    resolvePluginEngineEffort: () => null,
    sessionAgentSwitchSupported: supported, sessionAgentKind: windowState.agent ?? 'codex', modelSheetAgentKind: windowState.agent ?? 'codex',
    canUseRemoteSessionControls: true, canConfigureSessionModel: true, controlBusy: false,
    sessionId: 's1', deviceId: 'host', deviceIdRef: { current: 'host' },
    agentLocationMovable: false,
    agentSwitchIntent: { targetAgentKind: 'codex', ...selection },
    modelSheetSelection: selection, modelSheetCapabilities: { supportsModelWindowSwitchGuard: windowState.hostGuard !== false },
    sessionMirrorAccessors: {}, composerDeviceProviders: { providers: [] },
    resolveRowSelection: () => selection, reconcileRuntimeDraftWithCapabilities: () => selection,
    resolveAgentCapability: () => ({ supportsFastMode: true, contextWindow: windowState.target ?? 200000 }),
    normalizeMobileAgentCapabilities: (value: unknown) => value ?? ({ hasFastMode: true, supportsModelWindowSwitchGuard: windowState.hostGuard !== false }),
    maker: { getCapabilities: vi.fn(), setEffort: vi.fn(), setFastMode: vi.fn() },
    executionMakerForDevice: vi.fn((_id: string) => ({ getCapabilities: remoteCapabilities })),
    isProviderShareAgentDeviceId: (id: unknown) => typeof id === 'string' && id.startsWith('share:'),
    // 隔离换机的结果，验证三条选择路径都跳过原地缩窗保护。
    resolveAgentLocationPick: windowState.relocateTo !== undefined
      ? vi.fn(() => ({ agentDeviceId: windowState.relocateTo }))
      : resolveAgentLocationPick,
    intentChangesAgentLocation: () => false,
    shouldBlockLegacyRemoteModelWindowSwitch, showRemoteModelWindowUnsupported: vi.fn(),
    hostSupportsRemoteModelWindowRebuild: windowState.ownerRebuild === true,
    modelSelectionUsesWindowIntent: windowState.ownerRebuild === true,
    showTransientNotice: vi.fn(), t: (key: string) => key,
    writeSessionAgentSwitchIntent: write, setComposerModel: setModel, runControlAction,
    setModelSheetOpen: vi.fn(), setModelSheetAgentKind: vi.fn(),
  };
  const names = ['selectComposerModelRow', 'selectUnifiedComposerModel', 'selectComposerFlatModel',
    'changeComposerSelectedEffort', 'changeComposerSelectedFastMode'];
  const compiled = ts.transpileModule(`const orcaModelSelectionUsesIntent = ${intentGate};
    const orcaAgentLocationLocked = ${locationLockGate};
    const orcaRemoteAgentDeviceId = ${remoteCatalogGate};
    const loadComposerAgentCapabilities = ${callbacks.get('loadComposerAgentCapabilities')};
    const canStageModelWindowSelection = ${callbacks.get('canStageModelWindowSelection')};
    return {${names.map(name => `${name}: ${callbacks.get(name)}`).join(',')}, loadComposerAgentCapabilities,
      catalogs: (${callbacks.get('modelSheetRemoteCatalogs')})()};`,
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const handlers = new Function(...Object.keys(bindings), compiled)(...Object.values(bindings));
  return { handlers, write, setModel, runControlAction, bindings, selection, remoteCapabilities };
}

const picks = [
  ['selectComposerModelRow', { model: { id: 'new-model', contextWindow: 200000 } }, 'provider'],
  ['selectUnifiedComposerModel', { agent: 'codex', modelId: 'new-model', providerId: 'provider', effort: 'high', fast: true }, 'provider'],
  ['selectComposerFlatModel', { id: 'new-model', contextWindow: 200000 }, null],
] as const;

describe('Orca model-only selection', () => {
  it.each(['claude-code', 'codex', 'pi'])('loads and selects %s using the current execution computer capabilities', async agent => {
    const h = setup('worker', true, 'current', { used: 1000, current: 1000000 });
    h.bindings.maker.getCapabilities.mockRejectedValue(new Error('target harness is not registered on host'));
    h.remoteCapabilities.mockResolvedValue({ hasFastMode: true, supportsModelWindowSwitchGuard: true });
    await expect(h.handlers.loadComposerAgentCapabilities(agent)).resolves.toMatchObject({ hasFastMode: true });
    await expect(h.handlers.selectUnifiedComposerModel({ agent, modelId: 'new-model', providerId: 'provider',
      effort: 'high', fast: true }, { deviceId: 'current' })).resolves.toBe(true);
    expect(h.remoteCapabilities).toHaveBeenCalledWith(agent);
    expect(h.bindings.executionMakerForDevice).toHaveBeenCalledWith('current');
    expect(h.bindings.maker.getCapabilities).not.toHaveBeenCalled();
    expect(h.write).toHaveBeenCalledWith(expect.objectContaining({ targetAgentKind: agent }));
    expect(h.write.mock.calls[0][0]).not.toHaveProperty('agentDeviceId');
  });

  it('reads capabilities for a share catalog through the controlled computer', async () => {
    const h = setup('worker', true, 'share:share-1');
    h.bindings.maker.getCapabilities.mockResolvedValue({ hasFastMode: true, supportsModelWindowSwitchGuard: true });
    await expect(h.handlers.loadComposerAgentCapabilities('codex')).resolves.toMatchObject({ hasFastMode: true });
    expect(h.bindings.executionMakerForDevice).not.toHaveBeenCalled();
    expect(h.bindings.maker.getCapabilities).toHaveBeenCalledWith('codex');
  });

  it('uses the selected computer Fast support instead of borrowing it from the task host', async () => {
    const h = setup('worker', true, 'current');
    h.remoteCapabilities.mockResolvedValue({ hasFastMode: false, supportsModelWindowSwitchGuard: true });
    await expect(h.handlers.selectUnifiedComposerModel({ agent: 'codex', modelId: 'new-model', providerId: 'provider',
      effort: 'high', fast: true }, { deviceId: 'current' })).resolves.toBe(false);
    expect(h.write).not.toHaveBeenCalled();
    expect(h.bindings.maker.getCapabilities).not.toHaveBeenCalled();
  });
  it.each(['claude-code', 'pi'])('guards all pickers before staging a pressured %s shrink', async agent => {
    for (const role of ['lead', 'worker'] as const) {
      for (const hostGuard of [true, false]) {
        for (const used of [180000, 240000]) {
          for (const [name, input] of picks) {
            const h = setup(role, true, null, { agent, used, current: 1000000, hostGuard });
            await h.handlers[name]({ ...input, ...(name === 'selectUnifiedComposerModel' ? { agent } : {}) });
            await vi.waitFor(() => expect(h.bindings.showRemoteModelWindowUnsupported).toHaveBeenCalledWith(200000));
            expect(h.write).not.toHaveBeenCalled();
            expect(h.setModel).not.toHaveBeenCalled();
            expect(h.runControlAction).not.toHaveBeenCalled();
            expect(h.bindings.currentSession.model).toBe('old-model');
          }
        }
      }
    }
  });

  it.each(['lead', 'worker'] as const)('does not apply the in-place window guard when %s moves to another computer', async role => {
    // 换电脑在新位置重建会话再交接：已用 240k 也能换到另一台的 200k 模型。
    for (const [name, input] of picks) {
      const h = setup(role, true, null, { used: 240000, current: 1000000, relocation: true, relocateTo: 'other' });
      await h.handlers[name](input, ...(name === 'selectUnifiedComposerModel' ? [{ deviceId: 'other' }] : []));
      await vi.waitFor(() => expect(h.write).toHaveBeenCalledTimes(1));
      expect(h.write.mock.calls[0][0]).toMatchObject({ agentDeviceId: 'other' });
      expect(h.bindings.showRemoteModelWindowUnsupported).not.toHaveBeenCalled();
    }
  });

  it.each([
    { used: 179999, current: 1000000 },
    { used: 240000, current: 200000 },
    { used: 240000, current: 100000 },
    { used: undefined, current: undefined },
  ])('keeps supported-host low-pressure, same/expanded and unknown windows selectable: %j', async state => {
    for (const [name, input] of picks) {
      const h = setup('worker', true, null, state);
      await h.handlers[name](input);
      await vi.waitFor(() => expect(h.write).toHaveBeenCalledTimes(1));
      expect(h.bindings.showRemoteModelWindowUnsupported).not.toHaveBeenCalled();
    }
  });

  it('keeps legacy unknown-window and Pi checks before intent registration', async () => {
    for (const agent of ['claude-code', 'codex', 'pi']) {
      const h = setup('lead', true, null, { agent, hostGuard: false });
      expect(await h.handlers.selectUnifiedComposerModel({ ...picks[1][1], agent })).toBe(false);
      expect(h.write).not.toHaveBeenCalled();
      expect(h.bindings.showRemoteModelWindowUnsupported).toHaveBeenCalledOnce();
    }
  });

  it('uses the chosen remote catalog window instead of the host catalog', async () => {
    const agent = 'claude-code';
    const h = setup('worker', true, 'current', { agent, used: 240000, current: 1000000, target: 200000 });
    expect(await h.handlers.selectUnifiedComposerModel({ ...picks[1][1], agent }, { deviceId: 'current' })).toBe(false);
    expect(h.write).not.toHaveBeenCalled();
    expect(h.bindings.showRemoteModelWindowUnsupported).toHaveBeenCalledWith(200000);
  });

  // 2026-11-18 owner Device Link decision. The picker guard used to block a known 240k/200k
  // shrink. The existing legacy cases lack the new capability. This guard-tier case runs the
  // same production select callback and observes the notice and the exact intent sent to the host.
  it('stages a pressured ordinary owner selection with a notice and without a window number', async () => {
    const agent = 'claude-code';
    const h = setup(null, true, null, { agent, used: 240000, current: 1000000, ownerRebuild: true });
    expect(await h.handlers.selectUnifiedComposerModel({ ...picks[1][1], agent })).toBe(true);
    expect(h.write).toHaveBeenCalledExactlyOnceWith({
      targetAgentKind: agent, model: 'new-model', providerId: 'provider', effort: 'high', fastMode: true,
    });
    expect(h.bindings.showTransientNotice).toHaveBeenCalledExactlyOnceWith('models.contextWindowSwitch.condensedToast');
    expect(h.setModel).not.toHaveBeenCalled();
  });

  it('does not apply the same-Agent window guard to cross-Agent picks or pending effort/Fast edits', async () => {
    const h = setup('worker', true, null, { used: 240000, current: 1000000 });
    expect(await h.handlers.selectUnifiedComposerModel({ ...picks[1][1], agent: 'pi' })).toBe(true);
    h.handlers.changeComposerSelectedEffort('medium');
    h.handlers.changeComposerSelectedFastMode(false);
    expect(h.write).toHaveBeenCalledTimes(3);
    expect(h.bindings.showRemoteModelWindowUnsupported).not.toHaveBeenCalled();
  });

  it.each(['lead', 'worker'] as const)('keeps only the current remote catalog and selects in place for %s', async role => {
    const h = setup(role, true, 'current');
    expect(h.handlers.catalogs.map((item: { deviceId: string }) => item.deviceId)).toEqual(['current']);
    expect(await h.handlers.selectUnifiedComposerModel(picks[1][1], { deviceId: 'current' })).toBe(true);
    expect(h.write).toHaveBeenCalledWith({ targetAgentKind: 'codex', model: 'new-model',
      providerId: 'provider', effort: 'high', fastMode: true });
    for (const deviceId of [null, 'other']) {
      expect(await h.handlers.selectUnifiedComposerModel(picks[1][1], { deviceId })).toBe(false);
    }
    expect(h.write).toHaveBeenCalledTimes(1);
    expect(h.setModel).not.toHaveBeenCalled();
    expect(h.bindings.currentSession.agentDeviceId).toBe('current');
  });

  it.each(['lead', 'worker'] as const)('lists every remote catalog for %s when the controlled computer allows relocation', role => {
    // 被控电脑声明 supportsOrcaAgentRelocation：协同任务与普通任务一样可换电脑，不再锁定在 Agent 当前那台。
    const h = setup(role, true, 'current', { relocation: true });
    expect(h.handlers.catalogs.map((item: { deviceId: string }) => item.deviceId)).toEqual(['current', 'other']);
  });

  it.each(['lead', 'worker'] as const)('stages all three model pickers for %s without patching the current runtime', async role => {
    for (const [name, input, providerId] of picks) {
      const h = setup(role);
      await h.handlers[name](input);
      await vi.waitFor(() => expect(h.write).toHaveBeenCalledTimes(1));
      expect(h.write).toHaveBeenCalledWith({ targetAgentKind: 'codex', model: 'new-model',
        providerId, effort: 'high', fastMode: true });
      expect(h.setModel).not.toHaveBeenCalled();
      expect(h.runControlAction).not.toHaveBeenCalled();
      expect(h.bindings.currentSession.model).toBe('old-model');
    }
  });

  it.each([['lead', false], [null, true]] as const)('preserves legacy model routing for role=%s supported=%s', async (role, supported) => {
    for (const [name, input] of picks) {
      const h = setup(role, supported);
      await h.handlers[name](input);
      await vi.waitFor(() => expect(h.setModel).toHaveBeenCalledTimes(1));
      expect(h.write).not.toHaveBeenCalled();
    }
  });

  it('does not fall back to setModel when the switch intent is rejected', async () => {
    const h = setup('worker');
    h.write.mockResolvedValue(false);
    expect(await h.handlers.selectUnifiedComposerModel(picks[1][1])).toBe(false);
    expect(h.setModel).not.toHaveBeenCalled();
    expect(h.runControlAction).not.toHaveBeenCalled();
  });

  it.each(['lead', 'worker'] as const)('updates effort and Fast on the pending model for %s', role => {
    const h = setup(role);
    h.handlers.changeComposerSelectedEffort('medium');
    h.handlers.changeComposerSelectedFastMode(false);
    expect(h.write).toHaveBeenNthCalledWith(1, { ...h.bindings.agentSwitchIntent, effort: 'medium' });
    expect(h.write).toHaveBeenNthCalledWith(2, { ...h.bindings.agentSwitchIntent, fastMode: false });
    expect(h.bindings.maker.setEffort).not.toHaveBeenCalled();
    expect(h.bindings.maker.setFastMode).not.toHaveBeenCalled();
  });

  it('updates pending claude-code switch intent effort and Fast on a plugin-engine task', () => {
    const h = setup(null, true, null, { agent: 'claude-code' });
    h.bindings.pluginEngineTask = true;
    h.bindings.agentSwitchIntent = { targetAgentKind: 'claude-code', model: 'claude-opus-4', providerId: 'anthropic', effort: 'high', fastMode: false };
    const compiled = ts.transpileModule(
      `return {
        changeComposerSelectedEffort: ${callbacks.get('changeComposerSelectedEffort')},
        changeComposerSelectedFastMode: ${callbacks.get('changeComposerSelectedFastMode')},
      };`,
      { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
    ).outputText;
    const fns = new Function(
      ...Object.keys(h.bindings),
      'orcaModelSelectionUsesIntent',
      compiled,
    )(...Object.values(h.bindings), false);
    fns.changeComposerSelectedEffort('max');
    fns.changeComposerSelectedFastMode(true);
    expect(h.write).toHaveBeenNthCalledWith(1, { ...h.bindings.agentSwitchIntent, effort: 'max' });
    expect(h.write).toHaveBeenNthCalledWith(2, { ...h.bindings.agentSwitchIntent, fastMode: true });
    expect(h.bindings.maker.setEffort).not.toHaveBeenCalled();
    expect(h.bindings.maker.setFastMode).not.toHaveBeenCalled();
  });
});
