// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useStandaloneHost } from '@/session/useStandaloneHost';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const page = ts.createSourceFile('new.tsx', readFileSync(resolve(process.cwd(), 'app/sessions/new.tsx'), 'utf8'),
  ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

function find<T extends ts.Node>(matches: (node: ts.Node) => node is T, root: ts.Node = page): T {
  let found: T | undefined;
  const visit = (node: ts.Node) => {
    if (found) return;
    if (matches(node)) found = node;
    else ts.forEachChild(node, visit);
  };
  visit(root);
  if (!found) throw new Error('Missing page source');
  return found;
}

function evaluate(node: ts.Node, bindings: Record<string, unknown>) {
  const code = ts.transpileModule(`return (${node.getText(page)});`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } });
  return new Function(...Object.keys(bindings), code.outputText)(...Object.values(bindings));
}

function variableInitializer(name: string) {
  const declaration = find((node): node is ts.VariableDeclaration =>
    ts.isVariableDeclaration(node) && node.name.getText(page) === name && !!node.initializer);
  return declaration.initializer!;
}

function hookCallback(name: string) {
  return (variableInitializer(name) as ts.CallExpression).arguments[0]!;
}

const taskPicker = find((node): node is ts.JsxSelfClosingElement => ts.isJsxSelfClosingElement(node)
  && node.getText(page).includes('testID="newSession.modelSheet"'));

function pickerAttribute(name: string) {
  const attribute = find((node): node is ts.JsxAttribute =>
    ts.isJsxAttribute(node) && node.name.getText(page) === name, taskPicker);
  return (attribute.initializer as ts.JsxExpression).expression!;
}

const pick = { deviceId: 'studio', agentKind: 'pi', model: 'remote-model', providerId: 'account', effort: 'high', fastMode: false };
const catalogs = [{ deviceId: 'studio', name: 'Studio', status: 'ready', providers: [] }];
const localEngine = { providerId: 'acp:local', name: 'Local Engine', models: [{ id: 'local-m', displayName: 'Local M' }] };
const remoteEngine = { providerId: 'acp:remote', deviceId: 'studio', name: 'Remote Engine', models: [{ id: 'remote-m', displayName: 'Remote M' }] };
const localActivePlugin = { providerId: 'acp:local', modelId: 'local-m', effort: 'high', engine: localEngine };
const remoteActivePlugin = { providerId: 'acp:remote', modelId: 'remote-m', effort: 'high', engine: remoteEngine };

describe('new task on a standalone Host', () => {
  let root: Root;
  let isHost: boolean;
  const reply = (runtimeKind?: string) => ({
    version: 1, runtimeId: 'runtime', ownerGeneration: 1, domains: [], managementV1: false, ...(runtimeKind ? { runtimeKind } : {}),
  });
  function Probe(props: Parameters<typeof useStandaloneHost>[0]) {
    isHost = useStandaloneHost(props);
    return null;
  }
  const render = (invoke: Parameters<typeof useStandaloneHost>[0]['invoke'], props: Partial<Parameters<typeof useStandaloneHost>[0]> = {}) =>
    act(async () => root.render(createElement(Probe, {
      deviceId: 'computer', enabled: true, connectionEpoch: 1, devicePresenceEpoch: 1, invoke, ...props,
    })));

  beforeEach(() => { root = createRoot(document.createElement('div')); isHost = false; });
  afterEach(() => act(async () => root.unmount()));

  it('recognizes only a computer that reports itself as a Host', async () => {
    await render(vi.fn(async () => reply('host')));
    expect(isHost).toBe(true);
  });

  it.each([
    ['desktop', async () => reply('desktop')],
    ['an older version without the field', async () => reply()],
    ['an unreadable reply', async () => null],
    ['a computer that rejects the request', async () => { throw new Error('CHANNEL_NOT_ALLOWED'); }],
  ])('keeps the current behavior for %s', async (_name, invoke) => {
    await render(vi.fn(invoke));
    expect(isHost).toBe(false);
  });

  it('asks once per known Host or Desktop connection and re-checks when the computer reconnects', async () => {
    const hostInvoke = vi.fn(async () => reply('host'));
    await render(hostInvoke, { enabled: false });
    expect(hostInvoke).not.toHaveBeenCalled();
    await render(hostInvoke);
    await render(hostInvoke, { enabled: false });
    await render(hostInvoke);
    expect(hostInvoke).toHaveBeenCalledTimes(1);
    expect(isHost).toBe(true);
    await render(hostInvoke, { connectionEpoch: 2 });
    expect(hostInvoke).toHaveBeenCalledTimes(2);
    await render(hostInvoke, { connectionEpoch: 2, devicePresenceEpoch: 2 });
    expect(hostInvoke).toHaveBeenCalledTimes(3);

    let desktopReply = reply('desktop');
    const desktopInvoke = vi.fn(async () => desktopReply);
    await render(desktopInvoke, { deviceId: 'desktop', connectionEpoch: 1, devicePresenceEpoch: 1 });
    await render(desktopInvoke, { deviceId: 'desktop', enabled: false, connectionEpoch: 1, devicePresenceEpoch: 1 });
    await render(desktopInvoke, { deviceId: 'desktop', enabled: true, connectionEpoch: 1, devicePresenceEpoch: 1 });
    expect(desktopInvoke).toHaveBeenCalledTimes(1);
    expect(isHost).toBe(false);
    desktopReply = reply('host');
    await render(desktopInvoke, { deviceId: 'desktop', enabled: true, connectionEpoch: 1, devicePresenceEpoch: 2 });
    expect(desktopInvoke).toHaveBeenCalledTimes(2);
    expect(isHost).toBe(true);
  });

  it('does not carry a late Host reply over to the next computer', async () => {
    let answer!: (value: unknown) => void;
    const invoke = vi.fn((deviceId: string) => deviceId === 'computer'
      ? new Promise<unknown>((done) => { answer = done; })
      : Promise.resolve(reply('desktop')));
    await render(invoke);
    await render(invoke, { deviceId: 'desktop' });
    await act(async () => answer(reply('host')));
    expect(isHost).toBe(false);
    await render(vi.fn(async () => reply('host')), { deviceId: 'computer' });
    expect(isHost).toBe(true);
    await render(invoke, { deviceId: 'desktop' });
    expect(isHost).toBe(false);
  });

  it('probes standalone Host using device presence epoch and when a remote plugin engine is selected', () => {
    const readProbeArgs = (overrides: Record<string, unknown>) => {
      let captured: Record<string, unknown> | undefined;
      evaluate(variableInitializer('standaloneHost'), {
        useStandaloneHost: (args: Record<string, unknown>) => { captured = args; return false; },
        selectedDeviceId: 'computer', remoteAgentSupported: true, pluginEngineDraftEligible: true,
        modelSheetOpen: false, remoteAgentPick: null, pluginEngineKeepDeviceIds: [],
        connectionEpoch: 3, worktreePresenceEpoch: 7, invoke: vi.fn(), ...overrides,
      });
      return captured!;
    };
    expect(readProbeArgs({})).toMatchObject({ enabled: false, connectionEpoch: 3, devicePresenceEpoch: 7 });
    expect(readProbeArgs({ pluginEngineKeepDeviceIds: ['studio'] })).toMatchObject({ enabled: true, devicePresenceEpoch: 7 });
    expect(readProbeArgs({ remoteAgentSupported: false, modelSheetOpen: true })).toMatchObject({ enabled: true });
    expect(readProbeArgs({ remoteAgentPick: pick })).toMatchObject({ enabled: true });
  });

  const pickerRemote = (standaloneHost: boolean) => evaluate(pickerAttribute('unified'), {
    auth: {}, selectedDeviceId: 'computer', selectedDeviceLabel: 'Computer', draftModelWarning: null, newSessionPickerAgents: [],
    loadNewSessionCapabilities: null, selectUnifiedModel: null, draftPluginEngineOptions: null, draftModelGroupOptions: null,
    remoteAgentSupported: true, collabDraft: null, workerAgentLocationSupported: false, remoteAgentCatalogs: catalogs,
    remoteAgentPick: null, standaloneHost,
  }).remote;

  it('offers models from other computers unless the selected computer is a Host', () => {
    expect(pickerRemote(false)).toMatchObject({ catalogs, hostDeviceId: 'computer' });
    expect(pickerRemote(true)).toBeUndefined();
  });

  it('hides remote plugin engines on a standalone Host while keeping local plugin engines', () => {
    const readOptions = (overrides: Record<string, unknown>) => evaluate(hookCallback('draftPluginEngineOptions'), {
      pluginEngineDraftEligible: true, allDraftPluginEngines: [localEngine, remoteEngine],
      activePluginEngine: remoteActivePlugin, selectPluginEngineForDraft: vi.fn(),
      configurePluginEngineForDraft: vi.fn(), pluginEngines: { refresh: vi.fn() }, standaloneHost: false, ...overrides,
    })();
    const desktopOptions = readOptions({ standaloneHost: false });
    expect(desktopOptions.engines).toEqual([localEngine, remoteEngine]);
    expect(desktopOptions.active).toMatchObject({ providerId: 'acp:remote', deviceId: 'studio' });

    const hostWithRemoteActive = readOptions({ standaloneHost: true });
    expect(hostWithRemoteActive.engines).toEqual([localEngine]);
    expect(hostWithRemoteActive.active).toBeNull();

    const hostWithLocalActive = readOptions({ standaloneHost: true, activePluginEngine: localActivePlugin });
    expect(hostWithLocalActive.engines).toEqual([localEngine]);
    expect(hostWithLocalActive.active).toMatchObject({ providerId: 'acp:local', modelId: 'local-m' });

    expect(readOptions({ standaloneHost: true, allDraftPluginEngines: [remoteEngine] })).toBeUndefined();
  });

  it('requires reselection for selected or restored remote plugin engines on a Host but allows local ones', () => {
    const needsReselection = (overrides: Record<string, unknown>) => evaluate(variableInitializer('remoteAgentNeedsReselection'), {
      standaloneHost: true, remoteAgentPick: null, pluginEnginePick: null,
      pluginEngineKeepDeviceIds: [], effectiveModelGroupId: null, ...overrides,
    });
    const remotePluginPick = { providerId: 'acp:remote', model: 'remote-m', effort: 'high', permissionMode: 'ask', agentDeviceId: 'studio' };
    const localPluginPick = { providerId: 'acp:local', model: 'local-m', effort: 'high', permissionMode: 'ask' };
    expect(needsReselection({ pluginEnginePick: remotePluginPick, pluginEngineKeepDeviceIds: ['studio'] })).toBe(true);
    expect(needsReselection({ pluginEnginePick: null, pluginEngineKeepDeviceIds: ['studio'] })).toBe(true);
    expect(needsReselection({ pluginEnginePick: localPluginPick, pluginEngineKeepDeviceIds: [] })).toBe(false);
    expect(needsReselection({ pluginEnginePick: remotePluginPick, pluginEngineKeepDeviceIds: ['studio'], effectiveModelGroupId: 'mg-1' })).toBe(false);
    expect(needsReselection({ standaloneHost: false, pluginEnginePick: remotePluginPick, pluginEngineKeepDeviceIds: ['studio'] })).toBe(false);
  });

  it('marks a saved remote model as unavailable instead of showing a local model as selected', () => {
    const bindings = { remoteAgentPick: pick, hasResolvedDraftModel: true, draft: { model: 'local-model' } };
    expect(evaluate(pickerAttribute('activeModelId'), { ...bindings, remoteAgentNeedsReselection: false })).toBe('remote-model');
    expect(evaluate(pickerAttribute('activeModelId'), { ...bindings, remoteAgentNeedsReselection: true })).toBe('');
    const warning = evaluate(hookCallback('draftModelWarning'), {
      boundByokNeedsReselection: false, remoteAgentNeedsReselection: true, deviceProviders: { ready: true },
      remoteAgentPick: pick, pluginEnginePick: null, t: (key: string) => key,
    });
    expect(warning()).toBe('models.unified.draftModelUnavailable');
    const localPluginWarning = evaluate(hookCallback('draftModelWarning'), {
      boundByokNeedsReselection: false, remoteAgentNeedsReselection: false, deviceProviders: { ready: true },
      remoteAgentPick: null, pluginEnginePick: { providerId: 'acp:local', model: 'local-m', effort: '', permissionMode: 'ask' },
      effectiveModelGroupId: null, activeDraftSourceRouteId: null, t: (key: string) => key,
    });
    expect(localPluginWarning()).toBeNull();
  });

  it.each([
    ['createMessageSession', 'setError'],
    ['createGoalSession', 'setGoalError'],
  ])('%s asks for another model and keeps the draft untouched', async (name, errorSetter) => {
    const run = async (remoteAgentNeedsReselection: boolean, pluginEnginePick: unknown = null) => {
      const off = { current: false };
      const setters = {
        setError: vi.fn(), setGoalError: vi.fn(), setModelSheetOpen: vi.fn(),
        setDraft: vi.fn(), setRemoteAgentChoice: vi.fn(), setPluginEngineChoice: vi.fn(),
      };
      const prepareWorktreeCreateIntent = vi.fn(() => null);
      await evaluate(hookCallback(name), {
        ...setters, prepareWorktreeCreateIntent, remoteAgentNeedsReselection, boundByokNeedsReselection: false,
        leaveForeignOutboxRecovery: () => false, creatingRef: off, mainCheckoutBusyRef: off, voicePermissionRequestInFlightRef: off,
        voiceStartupInFlightRef: off, voiceStopInFlightRef: off, voiceIsProcessing: false, runtimePendingRef: off, goalBusy: false,
        attachmentsRef: { current: [] }, hasAttachmentInput: () => false, selectedDeviceId: 'computer',
        remoteAgentPick: pluginEnginePick ? null : pick, pluginEnginePick, effectiveModelGroupId: null,
        planModeCapability: true, activeDraftSourceRouteId: null,
        draft: { model: 'local-model', workspaceKind: 'dialogue', permissionMode: 'ask', firstMessage: 'keep me' }, t: (key: string) => key,
      })({ objective: 'keep me' });
      return { ...setters, prepareWorktreeCreateIntent };
    };
    const blocked = await run(true);
    expect(blocked.prepareWorktreeCreateIntent).not.toHaveBeenCalled();
    expect(blocked[errorSetter as 'setError']).toHaveBeenCalledExactlyOnceWith('models.unified.draftModelUnavailable');
    expect(blocked.setModelSheetOpen).toHaveBeenCalledExactlyOnceWith(true);
    expect(blocked.setDraft).not.toHaveBeenCalled();
    expect(blocked.setRemoteAgentChoice).not.toHaveBeenCalled();

    const blockedRemotePlugin = await run(true, { providerId: 'acp:remote', model: 'remote-m', effort: 'high', permissionMode: 'ask', agentDeviceId: 'studio' });
    expect(blockedRemotePlugin.prepareWorktreeCreateIntent).not.toHaveBeenCalled();
    expect(blockedRemotePlugin[errorSetter as 'setError']).toHaveBeenCalledExactlyOnceWith('models.unified.draftModelUnavailable');
    expect(blockedRemotePlugin.setModelSheetOpen).toHaveBeenCalledExactlyOnceWith(true);
    expect(blockedRemotePlugin.setDraft).not.toHaveBeenCalled();
    expect(blockedRemotePlugin.setPluginEngineChoice).not.toHaveBeenCalled();

    const allowed = await run(false);
    expect(allowed.prepareWorktreeCreateIntent).toHaveBeenCalledOnce();
    expect(allowed[errorSetter as 'setError']).not.toHaveBeenCalled();
  });
});
