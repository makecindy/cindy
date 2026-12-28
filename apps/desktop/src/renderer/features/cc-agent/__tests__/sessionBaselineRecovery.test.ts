// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { afterEach, expect, it, vi } from 'vitest';
import { __testing as ownerTesting, getDataOwnerGeneration, isDataOwnerGenerationCurrent, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { renderHook } from '@testing-library/react';
import { useVendorAuthGate } from '../../../hooks/useVendorAuthGate';
import { modelCatalogKey } from '../../../../shared/controlledModelCatalog';
import { matchNavigationCommandName, matchWindowSlashCommandName, tryHandleNavigationCommand } from '../../../lib/navigationCommands';

const { revalidate, confirm, navigate, cachedProviders, receivedShare } = vi.hoisted(() => ({
  revalidate: vi.fn(), confirm: vi.fn(async () => false), navigate: vi.fn(),
  cachedProviders: vi.fn(() => null as unknown),
  receivedShare: vi.fn(() => null as unknown),
}));
vi.mock('react-router-dom', () => ({ useNavigate: () => navigate }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm }) }));
vi.mock('@/hooks/useVendorReadiness', () => ({ useVendorReadiness: () => ({ revalidate }) }));
vi.mock('@/hooks/useDeviceProviders', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/hooks/useDeviceProviders')>()),
  getCachedDeviceProviders: () => cachedProviders(),
}));
vi.mock('@/features/provider-share/providerShareStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/features/provider-share/providerShareStore')>()),
  getReceivedProviderShare: () => receivedShare(),
}));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  remoteProjectsStore: { getDeviceName: () => 'Source Mac' },
}));
afterEach(() => {
  ownerTesting.reset();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  cachedProviders.mockReturnValue(null);
  receivedShare.mockReturnValue(null);
});
import { projectSessionRuntimeControl } from '../../../../main/maker-ipc/sessionRuntimeControl';
import { dbToMakerAgentKind } from '../../../../shared/agentKindConversion';
import { isPluginEngineKind } from '../../../../shared/pluginEngines';
import {
  PI_RUNTIME_SKILL_RETRY_DELAYS_MS,
  commandsForHelpCard,
  findSelectedWindowCollision,
  leadingSlashInvocation,
  reconcilePiRuntimeCommandForDispatch,
  reconcilePiRuntimeCommandForSessionDispatch,
  rewriteAgentSkillInvocationForDispatch,
  type UnifiedCommand,
} from '../../../lib/slashCommands';

const source = ts.createSourceFile('CCAgentSessionView.tsx', readFileSync(
  join(__dirname, '../CCAgentSessionView.tsx'), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const callbacks = new Map<string, ts.Expression>();
function visit(node: ts.Node) {
  if (ts.isVariableDeclaration(node) &&
      ['handleSend', 'maybeDispatchDesktopSlashCommand', 'getHelpCommandsSnapshot'].includes(node.name.getText(source)) &&
      node.initializer && ts.isCallExpression(node.initializer)) callbacks.set(node.name.getText(source), node.initializer.arguments[0]);
  ts.forEachChild(node, visit);
}
visit(source);
function callbackCode(name: string) {
  const callback = callbacks.get(name);
  if (!callback) throw new Error(`SessionView ${name} callback missing`);
  return ts.transpileModule('(' + callback.getText(source) + ')', {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
}
const code = callbackCode('handleSend');
const slashCode = callbackCode('maybeDispatchDesktopSlashCommand');
const catalogCode = callbackCode('getHelpCommandsSnapshot');

function bindSend(env: Record<string, unknown>) {
  return runInNewContext(code, {
    window,
    effectiveManagedBinding: null, usageSwitchPending: false, allowManagedSourceSwitch: false,
    ...env,
  });
}

it.each(['recovery', 'gateway-recovery', 'gateway-running', 'ordinary', 'missing-offer', 'pending', 'new-provider', 'new-model', 'new-intent', 'no-composer-offer'])(
  'defers old-Harness authentication only for the unchanged recovery route (%s)', async (scenario) => {
    const auth = vi.fn(async () => ({ proceed: false }));
    const beforeEnqueue = vi.fn(async () => false);
    const gateway = scenario.startsWith('gateway-');
    const route = { agentKind: 'codex', model: 'retired', providerId: gateway ? 'xd' : 'removed' };
    const session = { source: gateway || scenario === 'ordinary' ? 'desktop' : 'bot',
      runtimeBaselineRecoveryPending: scenario !== 'missing-offer',
      runtimePending: scenario === 'pending' ? route : null, runtimeEffective: route };
    const send = bindSend({ readOnly: false, cindyMakeInputLocked: false, awaitingSessionCreation: false, creationFailed: false,
      sessionHandoffPreparing: false, invalidateHistoryRecoveryNavigation: vi.fn(), getDataOwnerGeneration: () => 1,
      remoteDeviceId: null, catalogDeviceId: undefined, displayAgentKind: 'codex', isCodex: true, session,
      pluginEngineTask: false, pluginEngineSwitchIntent: null,
      allowGatewaySilentSwitch: gateway, isRunningRef: { current: scenario === 'gateway-running' },
      agentSwitchIntent: scenario === 'new-intent' ? { target: 'pi' } : null,
      vendorAuthGate: { checkAndConfirm: auth },
    });
    await send('hello', scenario === 'new-model' ? 'new' : 'retired', '', 'ask', undefined, undefined, {
      literalText: true, baselineRecovery: scenario !== 'no-composer-offer',
      providerId: scenario === 'new-provider' ? 'new' : route.providerId, beforeEnqueue,
    });
    const recovering = scenario === 'recovery' || scenario === 'gateway-recovery';
    expect(auth).toHaveBeenCalledTimes(recovering ? 0 : 1);
    expect(beforeEnqueue).toHaveBeenCalledTimes(recovering ? 1 : 0);
  });

it('authenticates the recovered Harness on subsequent sends after a legacy projection patch', async () => {
  const recovered = { agentKind: 'pi' as const, model: 'saved', providerId: 'connected', effort: null, fastMode: false };
  const session = { source: 'bot', agentKind: 'codex', runtimeBaselineRecoveryPending: true,
    ...projectSessionRuntimeControl('recovered-companion', recovered) };
  const auth = vi.fn(async (vendor: string) => ({ proceed: vendor === 'pi' }));
  const beforeEnqueue = vi.fn(async () => false);
  const displayAgentKind = dbToMakerAgentKind(session.agentKind);
  const send = bindSend({ readOnly: false, cindyMakeInputLocked: false, awaitingSessionCreation: false, creationFailed: false,
    sessionHandoffPreparing: false, invalidateHistoryRecoveryNavigation: vi.fn(), getDataOwnerGeneration: () => 1,
    remoteDeviceId: null, catalogDeviceId: undefined, displayAgentKind, isCodex: displayAgentKind === 'codex', session,
    pluginEngineTask: false, pluginEngineSwitchIntent: null, agentSwitchIntent: null, vendorAuthGate: { checkAndConfirm: auth },
  });
  await send('hello again', recovered.model, '', 'ask', undefined, undefined, {
    literalText: true, providerId: recovered.providerId, beforeEnqueue,
  });
  expect(auth).toHaveBeenCalledWith('pi', expect.anything());
  expect(beforeEnqueue).toHaveBeenCalledOnce();
});

function setup(options: {
  proceed: boolean; remoteDeviceId?: string | null; rebalance?: boolean; status?: string;
  catalogDeviceId?: string; remoteHostId?: string; gate?: ReturnType<typeof useVendorAuthGate>;
  vendor?: 'codex' | 'claude-code' | 'pi'; pendingVendor?: 'pi'; switchAgentDeviceId?: string | null;
  switchTarget?: 'claude-code' | 'codex' | 'pi'; pluginEngineTask?: boolean;
  currentAgentDeviceId?: string; catalogHostDeviceId?: string;
  agentKind?: 'codex' | 'claude-code' | 'pi'; slashCatalog?: Promise<UnifiedCommand[]>;
  cachedCommands?: UnifiedCommand[];
  allowManagedSourceSwitch?: boolean;
  runtimeEffective?: { agentKind: 'codex' | 'claude-code' | 'pi'; model: string; providerId: string | null; agentDeviceId?: string | null };
  running?: boolean;
}) {
  const order: string[] = [];
  const auth = vi.fn(async () => {
    order.push('auth');
    return { proceed: options.proceed };
  });
  const recordRebalance = vi.fn(async () => { order.push('rebalance'); });
  let storeOpts: { beforeEnqueue?: () => Promise<boolean>; onInputCreated?: (id: string) => void } | undefined;
  const enqueue = vi.fn();
  const storeSend = vi.fn(async (...args: unknown[]) => {
    order.push('store');
    storeOpts = args[7] as typeof storeOpts;
    storeOpts?.onInputCreated?.('client-1');
    if (storeOpts?.beforeEnqueue && !await storeOpts.beforeEnqueue()) return false;
    enqueue();
    return true;
  });
  const dispatchCommand = vi.fn(async () => undefined);
  const insertSystemCard = vi.fn();
  const agentKind = options.agentKind ?? options.vendor ?? 'claude-code';
  const environment = {
    readOnly: false, cindyMakeInputLocked: false, awaitingSessionCreation: false, creationFailed: false,
    invalidateHistoryRecoveryNavigation: vi.fn(),
    remoteDeviceId: options.remoteDeviceId ?? null, catalogDeviceId: options.catalogDeviceId,
    displayAgentKind: options.pendingVendor ?? options.switchTarget ?? agentKind,
    isCodex: !options.pendingVendor && !options.switchTarget && agentKind === 'codex',
    pluginEngineTask: options.pluginEngineTask === true, pluginEngineSwitchIntent: null,
    agentSwitchIntent: options.switchTarget !== undefined
      ? { target: options.switchTarget, agentDeviceId: options.switchAgentDeviceId }
      : options.switchAgentDeviceId !== undefined
      ? { target: options.pendingVendor ?? agentKind, agentDeviceId: options.switchAgentDeviceId } : null,
    modelCatalogKey, controlledModelRoute: { catalogHostDeviceId: options.catalogHostDeviceId },
    vendorAuthGate: options.gate ?? { checkAndConfirm: auth },
    allowManagedSourceSwitch: options.allowManagedSourceSwitch ?? false,
    session: { id: 'session-1', agentKind: options.pluginEngineTask ? 'acp' : agentKind === 'claude-code' ? 'cc' : agentKind,
      model: options.runtimeEffective?.model ?? 'model',
      providerId: options.runtimeEffective?.providerId ?? null,
      runtimeEffective: options.runtimeEffective ?? null,
      agentDeviceId: options.currentAgentDeviceId, remoteHostId: options.remoteHostId,
      source: 'user', status: options.status ?? 'active', workingDir: '/repo' }, sessionId: 'session-1',
    folderPickerOpen: false, sessionHandoffPreparing: false, isOrcaLeadSession: () => false,
    isRunningRef: { current: options.running ?? false }, confirmSessionAction: vi.fn(), t: (key: string) => key,
    offerSessionRebalance: async () => (options.rebalance ? recordRebalance : undefined),
    botChatIdentity: null, readSendFollowCancelGeneration: () => 0, requestFollowLatest: vi.fn(),
    sendMessage: storeSend, steerMessage: storeSend,
    dispatchDeferredUiAssignment: async () => undefined,
    dbToMakerAgentKind, isPluginEngineKind, CINDY_MAKE_ENABLED: true, isRemoteSession: false,
    allCommandsRef: { current: options.cachedCommands ?? [] }, allCommandsSessionIdRef: { current: 'session-1' }, setAllCommands: vi.fn(),
    loadAllCommands: vi.fn(async () => await (options.slashCatalog ?? Promise.resolve([]))),
    PI_RUNTIME_SKILL_RETRY_DELAYS_MS, leadingSlashInvocation,
    reconcilePiRuntimeCommandForDispatch, reconcilePiRuntimeCommandForSessionDispatch,
    rewriteAgentSkillInvocationForDispatch, dispatchCommand,
    window, matchWindowSlashCommandName, matchNavigationCommandName, tryHandleNavigationCommand, navigate,
    commandsForHelpCard, findSelectedWindowCollision, insertSystemCard,
    getDataOwnerGeneration, isDataOwnerGenerationCurrent,
    sessionNavigationVersionRef: { current: 0 }, canNavigateSession: true, navigationMode: 'route',
  };
  Object.assign(environment, { getHelpCommandsSnapshot: runInNewContext(catalogCode, environment) });
  const dispatchPendingSlash = runInNewContext(slashCode, environment);
  Object.assign(environment, { maybeDispatchDesktopSlashCommand: dispatchPendingSlash });
  const send = bindSend(environment);
  return { send, auth, storeSend, enqueue, dispatchCommand, dispatchPendingSlash, insertSystemCard, recordRebalance, order, loadAllCommands: environment.loadAllCommands, getStoreOpts: () => storeOpts };
}

it.each(['codex', 'claude-code', 'pi'] as const)(
  'dispatches %s /help on Desktop after the pending catalog loads under the steer default', async (agentKind) => {
    let finish!: (commands: UnifiedCommand[]) => void;
    const slashCatalog = new Promise<UnifiedCommand[]>((resolve) => { finish = resolve; });
    const { send, storeSend, dispatchCommand } = setup({ proceed: true, agentKind, slashCatalog });
    const pending = send('/help', 'model', '', 'ask', undefined, undefined, { deliveryMode: 'steer' });
    await Promise.resolve();
    expect(storeSend).not.toHaveBeenCalled();
    expect(dispatchCommand).not.toHaveBeenCalled();
    finish([{ kind: 'desktop', name: 'help', description: '' }]);
    await expect(pending).resolves.toBe(true);
    expect(dispatchCommand).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ kind: 'desktop', name: 'help' }),
      { sessionId: 'session-1', workingDir: '/repo' },
    );
    expect(storeSend).not.toHaveBeenCalled();
  },
);

it.each(['withdrawn', 'current', 'not selected'] as const)(
  'revalidates explicitly selected /help before steer (%s)', async (scenario) => {
    vi.stubGlobal('electronAPI', { hostClientMode: true });
    const skill = { kind: 'agent-skill', name: 'help', source: 'skill', path: '/fixture/help/SKILL.md' } as const;
    const help = { kind: 'desktop', name: 'help', description: '' } as const;
    const { send, storeSend, insertSystemCard, loadAllCommands } = setup({
      proceed: true,
      cachedCommands: [help, skill],
      slashCatalog: Promise.resolve(scenario === 'current' ? [help, skill] : [help]),
    });

    await send('/help', 'model', '', 'ask', [], [], {
      deliveryMode: 'steer',
      selectedSlashCommand: scenario === 'not selected' ? undefined : skill,
    });

    expect(storeSend).toHaveBeenCalledTimes(scenario === 'current' ? 1 : 0);
    expect(insertSystemCard).toHaveBeenCalledTimes(scenario === 'current' ? 0 : 1);
    if (scenario === 'not selected') {
      expect(loadAllCommands).not.toHaveBeenCalled();
    } else {
      expect(loadAllCommands).toHaveBeenCalledExactlyOnceWith(
        'claude-code', '/repo', expect.objectContaining({ forceReload: true, sessionId: 'session-1' }), null,
      );
    }
  },
);

it.each([false, true])('does not dispatch Desktop /help after an explicit first-message Skill choice (available=%s)', async (available) => {
  vi.stubGlobal('electronAPI', { hostClientMode: true });
  const skill = { kind: 'agent-skill', name: 'help', source: 'skill', path: '/fixture/help/SKILL.md' } as const;
  const help = { kind: 'desktop', name: 'help', description: '' } as const;
  const { dispatchPendingSlash, dispatchCommand, loadAllCommands } = setup({
    proceed: true, cachedCommands: [help, skill],
    slashCatalog: Promise.resolve(available ? [help, skill] : [help]),
  });

  await expect(dispatchPendingSlash('/help', [], { selectedSlashCommand: skill })).resolves.toEqual({
    handled: !available, accepted: false, message: '/help',
  });
  expect(loadAllCommands).toHaveBeenCalledExactlyOnceWith(
    'claude-code', '/repo', expect.objectContaining({ forceReload: true, sessionId: 'session-1' }), null,
  );
  expect(dispatchCommand).not.toHaveBeenCalled();
});

it.each(['queue', 'steer'] as const)('navigates /jump-session independently of %s delivery', async (deliveryMode) => {
  const get = vi.fn(async () => ({ id: 'jump-target', status: 'active', source: 'user' }));
  vi.stubGlobal('electronAPI', { hostClientMode: true, localDb: { sessions: { get } } });
  const { send, storeSend, dispatchCommand } = setup({
    proceed: true,
    slashCatalog: Promise.resolve([{ kind: 'desktop', name: 'jump-session', description: '' }]),
  });
  await expect(send('/jump-session jump-target', 'model', '', 'ask', undefined, undefined, { deliveryMode }))
    .resolves.toBeUndefined();
  expect(get).toHaveBeenCalledExactlyOnceWith('jump-target', {
    dataOwnerId: null, ownerGeneration: 0,
  });
  expect(navigate).toHaveBeenCalledExactlyOnceWith('/cc-agent/jump-target');
  expect(storeSend).not.toHaveBeenCalled();
  expect(dispatchCommand).not.toHaveBeenCalled();
});

it('uses the parent unscoped detail call for embedded navigation', async () => {
  const get = vi.fn(async () => ({ id: 'jump-target', status: 'active' }));
  vi.stubGlobal('electronAPI', { hostClientMode: false, localDb: { sessions: { get } } });
  const { send, storeSend } = setup({ proceed: true });
  await send('/jump-session jump-target', 'model', '', 'ask');
  expect(get).toHaveBeenCalledExactlyOnceWith('jump-target');
  expect(navigate).toHaveBeenCalledExactlyOnceWith('/cc-agent/jump-target');
  expect(storeSend).not.toHaveBeenCalled();
});

it('discards /jump-session across a change of renderer owner generation', async () => {
  setDataOwnerGeneration('first', 1);
  let reply!: (session: { id: string; status: string; source: string }) => void;
  const get = vi.fn(() => new Promise((resolve) => { reply = resolve; }));
  vi.stubGlobal('electronAPI', { hostClientMode: true, localDb: { sessions: { get } } });
  const { send, storeSend } = setup({ proceed: true });
  const pending = send('/jump-session jump-target', 'model', '', 'ask');
  expect(get).toHaveBeenCalledExactlyOnceWith('jump-target', {
    dataOwnerId: 'first', ownerGeneration: 1,
  });
  setDataOwnerGeneration('second', 2);
  reply({ id: 'jump-target', status: 'active', source: 'user' });
  await pending;
  expect(navigate).not.toHaveBeenCalled();
  expect(storeSend).not.toHaveBeenCalled();
});

it('keeps client /help local and preserves the composer without the directory', async () => {
  vi.stubGlobal('electronAPI', { hostClientMode: true });
  const { send, storeSend, insertSystemCard } = setup({ proceed: true });
  await expect(send('/help', 'model', '', 'ask')).resolves.toBe(false);
  expect(insertSystemCard).toHaveBeenCalledExactlyOnceWith('help', { commands: [] });
  expect(storeSend).not.toHaveBeenCalled();
});

it('does not navigate a hidden row returned by an older scoped Host', async () => {
  const get = vi.fn(async () => ({ id: 'background', status: 'active', hiddenAt: '1970-01-01T00:00:02Z' }));
  vi.stubGlobal('electronAPI', { hostClientMode: true, localDb: { sessions: { get } } });
  const { send, storeSend } = setup({ proceed: true });
  await send('/jump-session background', 'model', '', 'ask');
  expect(navigate).not.toHaveBeenCalled();
  expect(storeSend).not.toHaveBeenCalled();
});

it.each(['queue', 'steer'] as const)(
  'checks vendor readiness at the appropriate boundary for %s sends', async (deliveryMode) => {
    const { send, order, storeSend } = setup({ proceed: true, rebalance: true });
    await expect(send('hello', 'model', '', 'ask', undefined, undefined, {
      literalText: true, deliveryMode,
    })).resolves.toBe(true);
    expect(storeSend).toHaveBeenCalledOnce();
    expect(order).toEqual(deliveryMode === 'steer' ? ['auth', 'store'] : ['store', 'auth', 'rebalance']);
  });

it.each([
  ['auto', 'cc', true],
  ['steer', 'cc', true],
  ['queue', 'pi', false],
] as const)('authenticates %s sends against the %s running engine while a Pi switch is pending', async (deliveryMode, vendor, running) => {
  const { send, auth, storeSend } = setup({
    proceed: true, agentKind: 'claude-code', pendingVendor: 'pi', switchAgentDeviceId: 'device-2', running,
  });
  await expect(send('hello', 'model', '', 'ask', undefined, undefined, {
    literalText: true, deliveryMode,
  })).resolves.toBe(true);
  expect(auth).toHaveBeenCalledWith(vendor, expect.anything());
  expect(storeSend).toHaveBeenCalledOnce();
});

it.each(['auto', 'queue'] as const)('authenticates idle %s sends against the pending Pi target', async (deliveryMode) => {
  const check = vi.fn(async (vendor: string) => ({ proceed: vendor === 'pi' }));
  const { send, storeSend, enqueue } = setup({
    proceed: false, agentKind: 'claude-code', pendingVendor: 'pi', switchAgentDeviceId: 'device-2',
    gate: { checkAndConfirm: check } as unknown as ReturnType<typeof useVendorAuthGate>,
  });
  await expect(send('hello', 'model', '', 'ask', undefined, undefined, {
    literalText: true, deliveryMode,
  })).resolves.toBe(true);
  expect(check).toHaveBeenCalledWith('pi', expect.anything());
  expect(storeSend).toHaveBeenCalledOnce();
  expect(enqueue).toHaveBeenCalledOnce();
});

it('bypasses built-in auth for an Auto send into a running plugin engine while a built-in switch is pending', async () => {
  const { send, auth, storeSend } = setup({
    proceed: false, pluginEngineTask: true, switchTarget: 'claude-code', running: true,
  });
  await expect(send('hello', 'model', '', 'ask', undefined, undefined, {
    literalText: true, deliveryMode: 'auto',
  })).resolves.toBe(true);
  expect(auth).not.toHaveBeenCalled();
  expect(storeSend).toHaveBeenCalledOnce();
});

it('still authenticates a Queue send into a plugin engine while a built-in switch is pending', async () => {
  const { send, auth, storeSend } = setup({
    proceed: false, pluginEngineTask: true, switchTarget: 'claude-code',
  });
  await expect(send('hello', 'model', '', 'ask', undefined, undefined, {
    literalText: true, deliveryMode: 'queue',
  })).resolves.toBe(false);
  expect(auth).toHaveBeenCalledWith('cc', expect.anything());
  expect(storeSend).toHaveBeenCalledOnce();
});

it('rejects through beforeEnqueue so the store rolls the bubble back and the composer restores', async () => {
  const { send, order, recordRebalance } = setup({ proceed: false, rebalance: true });
  await expect(send('hello', 'model', '', 'ask', undefined, undefined, { literalText: true }))
    .resolves.toBe(false);
  expect(order).toEqual(['store', 'auth']);
  expect(recordRebalance).not.toHaveBeenCalled();
});

it('leaves device-link sends to the task computer without a renderer check', async () => {
  const { send, auth, getStoreOpts } = setup({ proceed: false, remoteDeviceId: 'device-1' });
  await expect(send('hello', 'model', '', 'ask', undefined, undefined, { literalText: true }))
    .resolves.toBe(true);
  expect(auth).not.toHaveBeenCalled();
  expect(getStoreOpts()?.beforeEnqueue).toBeUndefined();
});

it.each(['archived', 'steer'] as const)('rejects %s sends before dispatch or unarchive', async (scenario) => {
  const { send, order, storeSend } = setup({ proceed: false,
    status: scenario === 'archived' ? 'archived' : 'active' });
  await expect(send('hello', 'model', '', 'ask', undefined, undefined, {
    literalText: true, deliveryMode: scenario === 'steer' ? 'steer' : 'queue',
  })).resolves.toBe(false);
  expect(order).toEqual(['auth']);
  expect(storeSend).not.toHaveBeenCalled();
});

it.each([
  ['queue', 'source-mac', undefined],
  ['steer', 'source-mac', undefined],
  ['queue', 'share:source', 'task-host'],
] as const)('sends through the selected remote catalog (%s, %s)', async (deliveryMode, sourceId, taskHost) => {
  revalidate.mockResolvedValue('unauthenticated');
  const invoke = vi.fn(async (_device: string, channel: string, args: unknown[]) => {
    const operation = taskHost ? (args[0] as { channel: string }).channel : channel;
    return operation === 'maker:agent:status'
      ? { binaryReady: true, authReady: true }
      : { providers: [{ id: 'remote', name: 'Remote', connected: true, agents: ['codex'], routing: { codex: {} }, models: { codex: [] } }] };
  });
  vi.stubGlobal('electronAPI', { deviceLink: { invoke } });
  const { result } = renderHook(() => useVendorAuthGate());
  const { send, storeSend } = setup({ proceed: false, vendor: 'codex', gate: result.current,
    catalogDeviceId: modelCatalogKey(sourceId, taskHost) });
  await expect(send('second message', 'model', '', 'ask', undefined, undefined, {
    literalText: true, deliveryMode,
  })).resolves.toBe(true);
  expect(storeSend).toHaveBeenCalledOnce();
  expect(revalidate).not.toHaveBeenCalled();
  expect(confirm).not.toHaveBeenCalled();
  if (taskHost) {
    expect(invoke).toHaveBeenCalledWith(taskHost, 'maker:model-catalog:read', [{
      op: 'read', agentDeviceId: sourceId, channel: 'maker:agent:status', args: ['codex'],
    }]);
  } else {
    expect(invoke).toHaveBeenCalledWith(sourceId, 'maker:agent:status', ['codex']);
  }
});

it.each([
  ['source', 'logic.confirm.remoteCodexNoSourceTitle'],
  ['binary', 'logic.confirm.remoteCodexBinaryMissingTitle'],
  ['offline', 'newChat.modelSelector.remoteLoadFailedShort'],
] as const)('refuses an unavailable remote %s even when local credentials are ready', async (failure, title) => {
  revalidate.mockResolvedValue('ready');
  const invoke = vi.fn(async (_device: string, channel: string) => {
    if (failure === 'offline') throw new Error('offline');
    return channel === 'maker:agent:status'
      ? { binaryReady: failure !== 'binary', authReady: false }
      : { providers: [] };
  });
  vi.stubGlobal('electronAPI', { deviceLink: { invoke } });
  const { result } = renderHook(() => useVendorAuthGate());
  const { send } = setup({ proceed: true, vendor: 'codex', gate: result.current, catalogDeviceId: 'source-mac' });
  await expect(send('second message', 'model', '', 'ask', undefined, undefined, { literalText: true }))
    .resolves.toBe(false);
  expect(revalidate).not.toHaveBeenCalled();
  expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title }));
  expect(navigate).not.toHaveBeenCalled();
});

it.each([
  ['DEVICE_LINK_DEVICE_OFFLINE', 'queue', true],
  ['DEVICE_LINK_NOT_CONNECTED', 'queue', true],
  ['DEVICE_LINK_DEVICE_OFFLINE', 'steer', false],
  ['DEVICE_LINK_NOT_CONNECTED', 'steer', false],
  ['PERMISSION_DENIED', 'queue', false],
] as const)('handles an assigned remote Codex probe failure (%s, %s)', async (code, deliveryMode, proceeds) => {
  const invoke = vi.fn(async () => { throw new Error(`[${code}] probe failed`); });
  vi.stubGlobal('electronAPI', { deviceLink: { invoke } });
  const { result } = renderHook(() => useVendorAuthGate());
  const { send, enqueue } = setup({
    proceed: false, vendor: 'codex', gate: result.current,
    catalogDeviceId: 'source-mac', currentAgentDeviceId: 'source-mac',
  });
  await expect(send('next message', 'model', '', 'ask', undefined, undefined, { literalText: true, deliveryMode }))
    .resolves.toBe(proceeds);
  expect(enqueue).toHaveBeenCalledTimes(proceeds ? 1 : 0);
  expect(confirm).toHaveBeenCalledTimes(proceeds ? 0 : 1);
});

it.each(['different-device', 'missing-binary'] as const)('still checks the proposed remote Codex source (%s)', async (scenario) => {
  const invoke = vi.fn(async (_device: string, channel: string) => {
    if (scenario === 'missing-binary' && channel === 'maker:agent:status') {
      return { binaryReady: false, authReady: false };
    }
    throw new Error('[DEVICE_LINK_DEVICE_OFFLINE] probe failed');
  });
  vi.stubGlobal('electronAPI', { deviceLink: { invoke } });
  const { result } = renderHook(() => useVendorAuthGate());
  const { send, enqueue } = setup({
    proceed: false, vendor: 'codex', gate: result.current,
    catalogDeviceId: 'source-mac', currentAgentDeviceId: 'source-mac',
    ...(scenario === 'different-device' ? { switchAgentDeviceId: 'other-mac' } : {}),
  });
  await expect(send('next message', 'model', '', 'ask', undefined, undefined, { literalText: true, deliveryMode: 'queue' }))
    .resolves.toBe(false);
  expect(enqueue).not.toHaveBeenCalled();
  expect(confirm).toHaveBeenCalledOnce();
});

it.each([undefined, 'ssh-host'])('keeps local/SSH sends on the existing local readiness path (%s)', async remoteHostId => {
  revalidate.mockResolvedValue('ready');
  const invoke = vi.fn();
  vi.stubGlobal('electronAPI', { deviceLink: { invoke } });
  const { result } = renderHook(() => useVendorAuthGate());
  const { send } = setup({ proceed: true, vendor: 'codex', gate: result.current, remoteHostId });
  await expect(send('next message', 'model', '', 'ask', undefined, undefined, { literalText: true }))
    .resolves.toBe(true);
  expect(revalidate).toHaveBeenCalledExactlyOnceWith({ includeSuspended: true, skipBinary: Boolean(remoteHostId) });
  expect(invoke).not.toHaveBeenCalled();
});

it.each([
  ['REMOTE_AGENT_SHARE_PAUSED', 'providers', undefined, 'chat.remoteError.REMOTE_AGENT_SHARE_PAUSED'],
  ['REMOTE_AGENT_SHARE_REMOVED', 'providers', undefined, 'chat.remoteError.REMOTE_AGENT_SHARE_REMOVED'],
  ['REMOTE_AGENT_SHARE_PAUSED', 'status', undefined, 'chat.remoteError.REMOTE_AGENT_SHARE_PAUSED'],
  ['REMOTE_AGENT_SHARE_LEGACY_DISABLED', 'providers', undefined, 'chat.remoteError.REMOTE_AGENT_SHARE_LEGACY_DISABLED'],
  ['REMOTE_AGENT_SHARE_UNAVAILABLE', 'providers', undefined, 'chat.remoteError.REMOTE_AGENT_SHARE_UNAVAILABLE'],
  ['REMOTE_AGENT_DEVICE_UNREACHABLE', 'status', undefined, 'chat.remoteError.REMOTE_AGENT_SHARE_UNAVAILABLE'],
  ['DEVICE_LINK_DEVICE_OFFLINE', 'status', undefined, 'chat.remoteError.REMOTE_AGENT_SHARE_UNAVAILABLE'],
  ['DEVICE_LINK_TIMEOUT', 'providers', 'task-host', 'chat.remoteError.REMOTE_AGENT_SHARE_UNAVAILABLE'],
  ['DEVICE_LINK_NOT_CONNECTED', 'status', undefined, 'chat.remoteError.REMOTE_AGENT_SHARE_UNAVAILABLE'],
  ['DEVICE_LINK_DEVICE_UNRESPONSIVE', 'providers', undefined, 'chat.remoteError.REMOTE_AGENT_SHARE_UNAVAILABLE'],
  ['PRECONDITION_FAILED', 'providers', 'task-host', 'logic.confirm.remoteModelUnavailableDescription'],
  ['empty', 'providers', undefined, 'logic.confirm.remoteModelUnavailableDescription'],
  ['unknown', 'providers', 'task-host', 'logic.confirm.remoteModelUnavailableDescription'],
] as const)('restores a denied Pi share send with its reason (%s, %s, %s)', async (failure, failedProbe, taskHost, description) => {
  const invoke = vi.fn(async (_device: string, channel: string, args: unknown[]) => {
    const operation = taskHost ? (args[0] as { channel: string }).channel : channel;
    const probe = operation === 'maker:agent:status' ? 'status' : 'providers';
    if (probe === failedProbe && failure !== 'empty') throw new Error(
      failure === 'unknown' ? 'unexpected read failure' : `[${failure}] synthetic denial`,
    );
    return probe === 'status' ? { binaryReady: true, authReady: false } : { providers: [] };
  });
  vi.stubGlobal('electronAPI', { deviceLink: { invoke } });
  const { result } = renderHook(() => useVendorAuthGate());
  const { send, recordRebalance } = setup({ proceed: true, vendor: 'pi', gate: result.current,
    catalogDeviceId: modelCatalogKey('share:selected', taskHost), rebalance: true });
  await expect(send('keep this draft', 'model', '', 'ask', undefined, undefined, { literalText: true }))
    .resolves.toBe(false);
  expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    title: 'logic.confirm.remoteModelUnavailableTitle', description, showCancel: false,
  }));
  expect(navigate).not.toHaveBeenCalled();
  expect(recordRebalance).not.toHaveBeenCalled();
  expect(revalidate).not.toHaveBeenCalled();
});

it.each(['offline', 'stale'] as const)('queues a shared-source send during a temporary %s without a live standby', async (probeState) => {
  receivedShare.mockReturnValue({ shareId: 'selected', status: 'active', hostOnline: false });
  const providerList = { providers: [{ id: 'shared', name: 'Shared', connected: true,
    agents: ['pi'], routing: { pi: {} }, models: { pi: [{ id: 'model', name: 'Model', contextWindow: 32_000, efforts: [] }] } }] };
  cachedProviders.mockReturnValue(providerList);
  const invoke = vi.fn(async (_device: string, channel: string) => {
    if (channel === 'maker:agent:status' && probeState === 'stale') {
      return { binaryReady: true, authReady: true, providerContinuity: { stale: true, remainingMs: 60_000 } };
    }
    throw new Error('[DEVICE_LINK_DEVICE_OFFLINE] peer restarting');
  });
  vi.stubGlobal('electronAPI', { deviceLink: { invoke } });
  const { result } = renderHook(() => useVendorAuthGate());
  const { send, enqueue } = setup({ proceed: true, vendor: 'pi', gate: result.current, catalogDeviceId: 'share:selected' });

  await expect(send('wait for the source', 'model', '', 'ask', undefined, undefined, { literalText: true }))
    .resolves.toBe(true);
  expect(enqueue).toHaveBeenCalledOnce();
  expect(confirm).not.toHaveBeenCalled();
});

it('lets the first send use the queue for a selected share whose cached provider is temporarily offline', async () => {
  cachedProviders.mockReturnValue({ providers: [{ id: 'shared', name: 'Shared', connected: true,
    agents: ['pi'], routing: { pi: {} }, models: { pi: [{ id: 'model', name: 'Model', contextWindow: 32_000, efforts: [] }] } }] });
  vi.stubGlobal('electronAPI', { deviceLink: { invoke: vi.fn(async () => {
    throw new Error('[DEVICE_LINK_NOT_CONNECTED] reconnecting');
  }) } });
  const { result } = renderHook(() => useVendorAuthGate());

  await expect(result.current.checkAndConfirm('pi', { deviceId: 'share:selected' }))
    .resolves.toEqual({ proceed: true });
  expect(confirm).not.toHaveBeenCalled();
});

it('explains host offline when standby catalog returns an empty disconnected provider and status fails offline', async () => {
  receivedShare.mockReturnValue({ shareId: 'selected', status: 'active', hostOnline: false, hostDeviceOnline: false, standbyOnline: false });
  const invoke = vi.fn(async (_device: string, channel: string) => {
    if (channel === 'maker:agent:status') throw new Error("Error invoking remote method 'device-link:invoke': Error: [DEVICE_LINK_DEVICE_OFFLINE] peer offline");
    return { providers: [{ id: 'shared', name: 'Shared', connected: false, agents: [], routing: {}, models: {} }] };
  });
  vi.stubGlobal('electronAPI', { deviceLink: { invoke } });
  const { result } = renderHook(() => useVendorAuthGate());
  const { send } = setup({ proceed: true, vendor: 'pi', gate: result.current, catalogDeviceId: 'share:selected' });
  await expect(send('keep this draft', 'model', '', 'ask', undefined, undefined, { literalText: true }))
    .resolves.toBe(false);
  expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    title: 'logic.confirm.remoteModelUnavailableTitle',
    description: 'chat.remoteError.REMOTE_AGENT_SHARE_UNAVAILABLE',
    showCancel: false,
  }));
});

it('blocks a share with stale continuity status when the host is offline without standby', async () => {
  receivedShare.mockReturnValue({ shareId: 'selected', status: 'active', hostOnline: false });
  cachedProviders.mockReturnValue({ providers: [{ id: 'shared', name: 'Shared', connected: true,
    agents: ['pi'], routing: { pi: {} }, models: { pi: [] } }] });
  const invoke = vi.fn(async (_device: string, channel: string) => {
    if (channel === 'maker:agent:status') return { binaryReady: true, providerContinuity: { stale: true, remainingMs: 60_000 } };
    throw new Error('unexpected provider list call when standby is absent');
  });
  vi.stubGlobal('electronAPI', { deviceLink: { invoke } });
  const { result } = renderHook(() => useVendorAuthGate());
  const { send } = setup({ proceed: true, vendor: 'pi', gate: result.current, catalogDeviceId: 'share:selected' });
  await expect(send('keep this draft', 'model', '', 'ask', undefined, undefined, { literalText: true }))
    .resolves.toBe(false);
  expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    title: 'logic.confirm.remoteModelUnavailableTitle',
    description: 'chat.remoteError.REMOTE_AGENT_SHARE_UNAVAILABLE',
    showCancel: false,
  }));
});

it.each([
  [false, true, 'DEVICE_LINK_DEVICE_OFFLINE'],
  [true, true, 'DEVICE_LINK_DEVICE_OFFLINE'],
  [false, false, 'DEVICE_LINK_DEVICE_OFFLINE'],
  [true, false, 'DEVICE_LINK_DEVICE_OFFLINE'],
  [false, true, 'DEVICE_LINK_BUSY'],
  [true, true, 'DEVICE_LINK_BUSY'],
] as const)(
  'allows sending via a live standby catalog (cached=%s, renderer standby=%s, owner error=%s)', async (useCache, standbyOnline, statusCode) => {
  receivedShare.mockReturnValue({ shareId: 'selected', status: 'active', hostOnline: standbyOnline, hostDeviceOnline: false, standbyOnline });
  const standbyProviders = { providers: [{ id: 'shared', name: 'Shared', connected: true,
    agents: ['pi'], routing: {}, models: { pi: [{ id: 'model', name: 'Model', contextWindow: 32_000, efforts: [] }] } }] };
  if (useCache) cachedProviders.mockReturnValue(standbyProviders);
  const invoke = vi.fn(async (_device: string, channel: string) => {
    if (channel === 'maker:agent:status') throw new Error(`[${statusCode}] owner status unavailable`);
    return standbyProviders;
  });
  vi.stubGlobal('electronAPI', { deviceLink: { invoke } });
  const { result } = renderHook(() => useVendorAuthGate());
  const { send } = setup({ proceed: true, vendor: 'pi', gate: result.current, catalogDeviceId: 'share:selected' });
  await expect(send('send via standby', 'model', '', 'ask', undefined, undefined, { literalText: true }))
    .resolves.toBe(true);
  expect(confirm).not.toHaveBeenCalled();
  expect(invoke).toHaveBeenCalledWith('share:selected', 'maker:provider:list', useCache ? [{ liveShareCatalog: true }] : []);
});

it.each([
  ['DEVICE_LINK_CHANNEL_NOT_ALLOWED', false],
  ['REMOTE_AGENT_SHARE_UNAVAILABLE', true],
] as const)('does not rely on a usable catalog when share status returns %s (standby=%s)', async (code, standbyOnline) => {
  receivedShare.mockReturnValue({ shareId: 'selected', status: 'active', hostOnline: standbyOnline, standbyOnline });
  const providers = { providers: [{ id: 'shared', name: 'Shared', connected: true,
    agents: ['pi'], routing: { pi: {} }, models: { pi: [] } }] };
  cachedProviders.mockReturnValue(providers);
  const invoke = vi.fn(async (_device: string, channel: string) => {
    if (channel === 'maker:agent:status') throw new Error(`[${code}] share status unavailable`);
    return providers;
  });
  vi.stubGlobal('electronAPI', { deviceLink: { invoke } });
  const { result } = renderHook(() => useVendorAuthGate());
  const { send } = setup({ proceed: true, vendor: 'pi', gate: result.current, catalogDeviceId: 'share:selected' });
  await expect(send('keep this draft', 'model', '', 'ask', undefined, undefined, { literalText: true }))
    .resolves.toBe(false);
  expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    description: 'chat.remoteError.REMOTE_AGENT_SHARE_UNAVAILABLE',
  }));
});

it.each([
  [false, 'DEVICE_LINK_DEVICE_OFFLINE'],
  [true, 'DEVICE_LINK_DEVICE_OFFLINE'],
  [true, 'DEVICE_LINK_BUSY'],
] as const)('checks the live standby behind a recently cached owner catalog (routed=%s, owner error=%s)', async (routed, statusCode) => {
  const share = 'share:selected';
  const deviceId = routed ? modelCatalogKey(share, 'controlled')! : share;
  const providers = [{ id: 'shared', name: 'Shared', connected: true, agents: ['pi'], routing: {},
    models: { pi: [{ id: 'model', name: 'Model', contextWindow: 32_000, efforts: [] }] } }];
  const invoke = vi.fn(async (_device: string, channel: string, args: unknown[]) => {
    const request = routed ? args[0] as { channel: string; args: unknown[] } : { channel, args };
    if (request.channel === 'maker:agent:status') throw new Error(`[${statusCode}] owner status unavailable`);
    if (request.args.length === 0) return { providers, providerContinuity: { stale: false, remainingMs: 60_000 } };
    expect(request.args).toEqual([{ liveShareCatalog: true }]);
    return { providers };
  });
  vi.stubGlobal('electronAPI', { deviceLink: { invoke } });
  const { result } = renderHook(() => useVendorAuthGate());
  const { send } = setup({ proceed: true, vendor: 'pi', gate: result.current, catalogDeviceId: deviceId });
  await expect(send('send via standby', 'model', '', 'ask', undefined, undefined, { literalText: true })).resolves.toBe(true);
  expect(confirm).not.toHaveBeenCalled();
  expect(invoke).toHaveBeenCalledTimes(3);
});

it.each(['standby', 'remembered owner', 'denied'])(
  'keeps the routed send decision trustworthy with an older controlled host (%s)', async outcome => {
    const deviceId = modelCatalogKey('share:selected', 'controlled')!;
    const catalog = { providers: [{ id: 'shared', name: 'Shared', connected: true, agents: ['pi'], routing: {},
      models: { pi: [{ id: 'model', name: 'Model', contextWindow: 32_000, efforts: [] }] } }] };
    const remembered = { ...catalog, providerContinuity: { stale: false, remainingMs: 60_000 } };
    const reads: unknown[][] = [];
    const invoke = vi.fn(async (_device: string, _channel: string, args: unknown[]) => {
      const request = args[0] as { channel: string; args: unknown[] };
      if (request.channel === 'maker:agent:status') throw new Error('[DEVICE_LINK_DEVICE_OFFLINE] owner device offline');
      reads.push(request.args);
      if (request.args.length > 0) {
        throw new Error(outcome === 'denied' ? '[REMOTE_AGENT_SHARE_PAUSED] paused'
          : '[INVALID_PARAMS] Invalid model catalog arguments');
      }
      return reads.length === 1 || outcome === 'remembered owner' ? remembered : catalog;
    });
    vi.stubGlobal('electronAPI', { deviceLink: { invoke } });
    const { result } = renderHook(() => useVendorAuthGate());
    const { send, enqueue } = setup({ proceed: true, vendor: 'pi', gate: result.current, catalogDeviceId: deviceId });
    await expect(send('send via standby', 'model', '', 'ask', undefined, undefined, { literalText: true }))
      .resolves.toBe(outcome !== 'denied');
    const expectedReads: unknown[][] = [[], [{ liveShareCatalog: true }]];
    if (outcome !== 'denied') expectedReads.push([]);
    expect(reads).toEqual(expectedReads);
    if (outcome === 'denied') {
      expect(enqueue).not.toHaveBeenCalled();
      expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        description: 'chat.remoteError.REMOTE_AGENT_SHARE_PAUSED',
      }));
    } else {
      expect(enqueue).toHaveBeenCalledOnce();
      expect(confirm).not.toHaveBeenCalled();
    }
  },
);

it.each([
  ['DEVICE_LINK_DEVICE_OFFLINE', true],
  ['DEVICE_LINK_BUSY', false],
] as const)('only queues a send backed by remembered share metadata on a temporary disconnect (%s)', async (statusCode, shouldQueue) => {
  receivedShare.mockReturnValue({ shareId: 'selected', status: 'active', hostOnline: true, hostDeviceOnline: false, standbyOnline: true });
  const invoke = vi.fn(async (_device: string, channel: string) => {
    if (channel === 'maker:agent:status') throw new Error(`[${statusCode}] owner status unavailable`);
    return { providers: [{ id: 'shared', name: 'Shared', connected: true, agents: ['pi'], routing: { pi: {} }, models: { pi: [] } }],
      providerContinuity: { stale: false, remainingMs: 12_000 } };
  });
  vi.stubGlobal('electronAPI', { deviceLink: { invoke } });
  const { result } = renderHook(() => useVendorAuthGate());
  const { send, enqueue } = setup({ proceed: true, vendor: 'pi', gate: result.current, catalogDeviceId: 'share:selected' });
  await expect(send('send with remembered metadata', 'model', '', 'ask', undefined, undefined, { literalText: true }))
    .resolves.toBe(shouldQueue);
  expect(invoke).toHaveBeenCalledWith('share:selected', 'maker:provider:list', [{ liveShareCatalog: true }]);
  if (shouldQueue) {
    expect(enqueue).toHaveBeenCalledOnce();
    expect(confirm).not.toHaveBeenCalled();
  } else {
    expect(enqueue).not.toHaveBeenCalled();
    expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      description: 'logic.confirm.remoteModelUnavailableDescription',
    }));
  }
});

it('blocks a cached standby share when standby also becomes unavailable', async () => {
  receivedShare.mockReturnValue({ shareId: 'selected', status: 'active', hostOnline: true, hostDeviceOnline: false, standbyOnline: true });
  cachedProviders.mockReturnValue({ providers: [{ id: 'shared', name: 'Shared', connected: true,
    agents: ['pi'], routing: { pi: {} }, models: { pi: [] } }] });
  const invoke = vi.fn(async (_device: string, channel: string) => {
    if (channel === 'maker:agent:status') throw new Error('[DEVICE_LINK_DEVICE_OFFLINE] owner device offline');
    return { providers: [{ id: 'shared', name: 'Shared', connected: false, agents: [], routing: {}, models: {} }] };
  });
  vi.stubGlobal('electronAPI', { deviceLink: { invoke } });
  const { result } = renderHook(() => useVendorAuthGate());
  const { send } = setup({ proceed: true, vendor: 'pi', gate: result.current, catalogDeviceId: 'share:selected' });
  await expect(send('keep this draft', 'model', '', 'ask', undefined, undefined, { literalText: true }))
    .resolves.toBe(false);
  expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    title: 'logic.confirm.remoteModelUnavailableTitle',
    description: 'chat.remoteError.REMOTE_AGENT_SHARE_UNAVAILABLE',
  }));
});

it('allows sending when the host recovers online before local share presence refreshes', async () => {
  receivedShare.mockReturnValue({ shareId: 'selected', status: 'active', hostOnline: false });
  const invoke = vi.fn(async (_device: string, channel: string) => (
    channel === 'maker:agent:status'
      ? { binaryReady: true, providerContinuity: { stale: false, remainingMs: 60_000 } }
      : { providers: [{ id: 'shared', name: 'Shared', connected: true, agents: ['pi'], routing: { pi: {} }, models: { pi: [] } }],
          providerContinuity: { stale: false, remainingMs: 60_000 } }
  ));
  vi.stubGlobal('electronAPI', { deviceLink: { invoke } });
  const { result } = renderHook(() => useVendorAuthGate());
  const { send } = setup({ proceed: true, vendor: 'pi', gate: result.current, catalogDeviceId: 'share:selected' });
  await expect(send('host is back', 'model', '', 'ask', undefined, undefined, { literalText: true }))
    .resolves.toBe(true);
  expect(confirm).not.toHaveBeenCalled();
});

it.each(['claude-code', 'codex', 'pi'] as const)(
  'rejects a cached %s share on a typed status denial, then allows the next send after recovery', async (agentKind) => {
  const providers = { providers: [{ id: 'shared', name: 'Shared', connected: true,
    agents: [agentKind], routing: { [agentKind]: {} }, models: { [agentKind]: [] } }] };
  cachedProviders.mockReturnValue(providers);
  const invoke = vi.fn().mockRejectedValueOnce(new Error('[REMOTE_AGENT_SHARE_PAUSED] synthetic denial'))
    .mockResolvedValue({ binaryReady: true, authReady: true });
  vi.stubGlobal('electronAPI', { deviceLink: { invoke } });
  const { result } = renderHook(() => useVendorAuthGate());
  const { send } = setup({ proceed: true, vendor: agentKind, gate: result.current, catalogDeviceId: 'share:selected' });
  await expect(send('keep this draft', 'model', '', 'ask', undefined, undefined, { literalText: true }))
    .resolves.toBe(false);
  expect(confirm).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    description: 'chat.remoteError.REMOTE_AGENT_SHARE_PAUSED',
  }));
  await expect(send('retry this draft', 'model', '', 'ask', undefined, undefined, { literalText: true }))
    .resolves.toBe(true);
  expect(confirm).toHaveBeenCalledOnce();
  expect(invoke.mock.calls).toEqual([
    ['share:selected', 'maker:agent:status', [agentKind]],
    ['share:selected', 'maker:agent:status', [agentKind]],
  ]);
});

it('keeps an unknown cached-share status failure neutral and restores the draft', async () => {
  cachedProviders.mockReturnValue({ providers: [{ id: 'shared', name: 'Shared', connected: true,
    agents: ['claude-code'], routing: { 'claude-code': {} }, models: { 'claude-code': [] } }] });
  vi.stubGlobal('electronAPI', { deviceLink: { invoke: vi.fn().mockRejectedValue(new Error('read failed')) } });
  const { result } = renderHook(() => useVendorAuthGate());
  const { send } = setup({ proceed: true, vendor: 'claude-code', gate: result.current, catalogDeviceId: 'share:selected' });
  await expect(send('keep this draft', 'model', '', 'ask', undefined, undefined, { literalText: true }))
    .resolves.toBe(false);
  expect(confirm).toHaveBeenCalledWith(expect.objectContaining({
    title: 'logic.confirm.remoteModelUnavailableTitle', description: 'logic.confirm.remoteModelUnavailableDescription',
  }));
});

it('names Pi when a non-share remote device has no connected source', async () => {
  const invoke = vi.fn(async (_device: string, channel: string) => channel === 'maker:agent:status'
    ? { binaryReady: true, authReady: false } : { providers: [] });
  vi.stubGlobal('electronAPI', { deviceLink: { invoke } });
  const { result } = renderHook(() => useVendorAuthGate());
  const { send } = setup({ proceed: true, vendor: 'pi', gate: result.current, catalogDeviceId: 'source-mac' });
  await expect(send('keep this draft', 'model', '', 'ask', undefined, undefined, { literalText: true }))
    .resolves.toBe(false);
  expect(confirm).toHaveBeenCalledWith(expect.objectContaining({
    title: 'logic.confirm.remotePiNoSourceTitle', description: 'logic.confirm.remotePiNoSourceDescription',
  }));
});

it.each([
  ['old-remote', null, undefined],
  ['old-remote', 'next-remote', undefined],
  [undefined, 'next-remote', undefined],
  ['old-remote', 'share:next', 'task-host'],
] as const)('uses pending send location (%s -> %s)', async (current, next, taskHost) => {
  revalidate.mockResolvedValue(next === null ? 'ready' : 'unauthenticated');
  const invoke = vi.fn(async (device: string, channel: string, args: unknown[]) => {
    expect(device).toBe(taskHost ?? next);
    const operation = taskHost ? (args[0] as { channel: string }).channel : channel;
    return operation === 'maker:agent:status'
      ? { binaryReady: true, authReady: true }
      : { providers: [{ id: 'remote', name: 'Remote', connected: true, agents: ['codex'], routing: { codex: {} }, models: { codex: [] } }] };
  });
  vi.stubGlobal('electronAPI', { deviceLink: { invoke } });
  const { result } = renderHook(() => useVendorAuthGate());
  const { send } = setup({ proceed: false, vendor: 'codex', gate: result.current,
    catalogDeviceId: modelCatalogKey(current, taskHost), switchAgentDeviceId: next,
    catalogHostDeviceId: taskHost });
  await expect(send('after location switch', 'model', '', 'ask', undefined, undefined, { literalText: true }))
    .resolves.toBe(true);
  expect(confirm).not.toHaveBeenCalled();
  if (next === null) {
    expect(invoke).not.toHaveBeenCalled();
    expect(revalidate).toHaveBeenCalledExactlyOnceWith({ includeSuspended: true, skipBinary: false });
  } else {
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(revalidate).not.toHaveBeenCalled();
    if (taskHost) expect(invoke).toHaveBeenCalledWith(taskHost, 'maker:model-catalog:read', [{
      op: 'read', agentDeviceId: next, channel: 'maker:agent:status', args: ['codex'],
    }]);
  }
});

it.each([
  [undefined, 'next-remote', undefined, true, undefined],
  ['current-remote', null, undefined, true, undefined],
  ['share:current', 'next-remote', 'task-host', true, undefined],
  ['current-remote', 'next-remote', undefined, false, undefined],
  ['current-remote', 'next-remote', undefined, true, 'pi'],
] as const)('steers on current location (%s -> %s, host=%s, ready=%s, pending=%s)', async (current, next, taskHost, ready, pendingVendor) => {
  revalidate.mockResolvedValue(current ? 'unauthenticated' : 'ready');
  const invoke = vi.fn(async (device: string, channel: string, args: unknown[]) => {
    const sourceDevice = taskHost ? (args[0] as { agentDeviceId: string }).agentDeviceId : device;
    if (sourceDevice !== current || !ready) throw new Error('offline');
    const operation = taskHost ? (args[0] as { channel: string }).channel : channel;
    return operation === 'maker:agent:status'
      ? { binaryReady: (taskHost ? (args[0] as { args: string[] }).args[0] : args[0]) === 'codex', authReady: true }
      : { providers: [{ id: 'remote', name: 'Remote', connected: true, agents: ['codex'], routing: { codex: {} }, models: { codex: [] } }] };
  });
  vi.stubGlobal('electronAPI', { deviceLink: { invoke } });
  const { result } = renderHook(() => useVendorAuthGate());
  const { send, storeSend } = setup({ proceed: false, vendor: 'codex', gate: result.current,
    catalogDeviceId: modelCatalogKey(current, taskHost), currentAgentDeviceId: current,
    switchAgentDeviceId: next, catalogHostDeviceId: taskHost, pendingVendor });
  await expect(send('join running turn', 'model', '', 'ask', undefined, undefined, {
    literalText: true, deliveryMode: 'steer',
  })).resolves.toBe(ready);
  expect(storeSend).toHaveBeenCalledTimes(ready ? 1 : 0);
  if (!current) {
    expect(invoke).not.toHaveBeenCalled();
    expect(revalidate).toHaveBeenCalledExactlyOnceWith({ includeSuspended: true, skipBinary: false });
  } else {
    expect(revalidate).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledWith(taskHost ?? current,
      taskHost ? 'maker:model-catalog:read' : 'maker:agent:status',
      taskHost ? [{ op: 'read', agentDeviceId: current, channel: 'maker:agent:status', args: ['codex'] }] : ['codex']);
  }
  expect(confirm).toHaveBeenCalledTimes(ready ? 0 : 1);
});

it('skips offline remote vendorAuthGate for managed queue recovery while keeping steer gated', async () => {
  const invoke = vi.fn(async () => { throw new Error('[DEVICE_LINK_DEVICE_OFFLINE] DEVICE_OFFLINE'); });
  vi.stubGlobal('electronAPI', { deviceLink: { invoke } });
  const { result } = renderHook(() => useVendorAuthGate());
  const runtimeEffective = {
    agentKind: 'claude-code' as const,
    model: 'claude-opus-5-5',
    providerId: 'anthropic',
    agentDeviceId: 'offline-mac',
  };
  const { send, storeSend } = setup({
    proceed: false,
    vendor: 'claude-code',
    gate: result.current,
    catalogDeviceId: 'offline-mac',
    currentAgentDeviceId: 'offline-mac',
    allowManagedSourceSwitch: true,
    runtimeEffective,
  });

  await expect(send('continue via route', runtimeEffective.model, 'high', 'ask', undefined, undefined, {
    literalText: true,
    providerId: runtimeEffective.providerId,
    managedSourceRecovery: true,
    deliveryMode: 'queue',
  })).resolves.toBe(true);
  expect(storeSend).toHaveBeenCalledOnce();
  expect(invoke).not.toHaveBeenCalled();
  expect(confirm).not.toHaveBeenCalled();

  storeSend.mockClear();
  await expect(send('steer offline turn', runtimeEffective.model, 'high', 'ask', undefined, undefined, {
    literalText: true,
    providerId: runtimeEffective.providerId,
    managedSourceRecovery: true,
    deliveryMode: 'steer',
  })).resolves.toBe(false);
  expect(storeSend).not.toHaveBeenCalled();
  expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'newChat.modelSelector.remoteLoadFailedShort' }));
});
