import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({ Alert: { alert: vi.fn() } }));

import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { normalizeSessionAgentSwitchIntent, resolveAgentLocationPick, sessionAgentSwitchIntentPatch } from '@/session/sessionAgentSwitch';
import { remoteSessionStore, SESSION_CONTROL_WRITES, sessionMetaWriteGuard, sessionMetaWriteQueue, sessionPendingWrites } from '@/session/remoteSessionStore';
import {
  isAgentSwitchSuperseded,
  isModelSetSuperseded,
  reconcileFailedAgentSwitch,
  reconcileImmediateAgentSwitch,
  recoverOptimisticControlPatch,
  refreshAuthoritativeSessionModelState,
  SESSION_MODEL_SELECTION_FIELDS,
} from '@/session/sessionModelSwitchControl';
import { isPluginEngineSwitchSourceAllowed, isSamePluginEngineChoice } from '@/session/pluginEngines';
import { parseHostModelGroupSessionBinding } from '@/session/hostModelGroups';
import type { RemoteSession } from '@/session/types';
import { callbackExpression } from './fixtures/callbackExpression';

const source = ts.createSourceFile('screen.tsx', readFileSync(resolve(process.cwd(), 'app/sessions/[sessionId].tsx'), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const callbacks = new Map<string, string>();
const callbackNames = [
  'loadComposerAgentCapabilities',
  'canStageModelWindowSelection',
  'selectUnifiedComposerModel',
  'requestPostSettleModelSync',
  'runControlAction',
  'updatePendingRouteDeferredEffort', 'detachSessionModelGroup', 'refreshSessionGroupBinding',
  'writeSessionAgentSwitchIntent',
  'selectComposerPluginEngine',
];
function visit(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && callbackNames.includes(node.name.getText(source))) {
    callbacks.set(node.name.getText(source), callbackExpression(node.initializer)!.getText(source));
  }
  ts.forEachChild(node, visit);
}
visit(source);
const js = ts.transpileModule(
  ['loadComposerAgentCapabilities', 'canStageModelWindowSelection', 'selectUnifiedComposerModel']
    .map(name => `const ${name} = ${callbacks.get(name)};`)
    .join('\n'),
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
).outputText;
const compileSingleCallback = (name: string) => ts.transpileModule(
  `const ${name} = ${callbacks.get(name)}; return ${name};`,
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
).outputText;
const postSettleSyncJs = compileSingleCallback('requestPostSettleModelSync');
const runControlActionJs = compileSingleCallback('runControlAction');
const writeSwitchJs = compileSingleCallback('writeSessionAgentSwitchIntent');
const pluginEngineJs = compileSingleCallback('selectComposerPluginEngine');
const studioProviders = [{ id: 'studio-account' }];

it.each([
  ['active', 'desktop', true], ['archived', 'desktop', true], ['archived', 'review', false],
])('offers every model choice regardless of archiving (%s, %s)', (status, taskSource, eligible) => {
  const values = ['pluginEngineSwitchEligible', 'sessionModelGroupsEligible'].map((name) => {
    let initializer: ts.Expression | undefined;
    const find = (node: ts.Node) => {
      if (ts.isVariableDeclaration(node) && node.name.getText(source) === name) initializer = node.initializer;
      ts.forEachChild(node, find);
    };
    find(source);
    const env = {
      currentSession: { status, source: taskSource }, deviceId: 'studio', isSharedTaskPeer: () => false,
      isPluginEngineSwitchSourceAllowed, pluginEngineTask: false, sessionAgentSwitchSupported: true,
    };
    return new Function(...Object.keys(env), `return ${initializer!.getText(source)};`)(...Object.values(env));
  });
  expect(values).toEqual([eligible, eligible]);
});

function harness(
  saved = true,
  session: Record<string, unknown> = {},
  overrides: Record<string, unknown> = {},
) {
  const state = { agent: 'codex', intent: null as any };
  const setModelSheetAgentKind = vi.fn((agent: string) => { state.agent = agent; });
  const writeSessionAgentSwitchIntent = vi.fn(async(intent:unknown)=>{if(saved) state.intent=intent;return saved;});
  const setComposerModel = vi.fn(async()=>saved);
  const resolveAgentCapability = vi.fn(() => ({ supportsFastMode: true }));
  const getCapabilities = vi.fn(async () => ({ hasFastMode: true }));
  const getRemoteCapabilities = vi.fn(async () => ({ hasFastMode: true }));
  const executionMakerForDevice = vi.fn((_deviceId: string) => ({ getCapabilities: getRemoteCapabilities }));
  const env = {
    pluginEngineTask:false,
    pluginEngineSwitchIntent:null,
    hostSupportsRemoteModelWindowRebuild:false, modelSelectionUsesWindowIntent:false, orcaModelSelectionUsesIntent:false,orcaRemoteAgentDeviceId:null,executionMakerForDevice,
    isProviderShareAgentDeviceId:(id:unknown)=>typeof id === 'string' && id.startsWith('share:'),
    agentLocationMovable:true,
    remoteAgentCatalogs:[{ deviceId:'device-studio-mac', name:'工作室 Mac', status:'ready', providers:studioProviders }],
    resolveAgentLocationPick,
    canUseRemoteSessionControls:true,
    currentSession:{effort:'low',fastMode:false,agentKind:'codex',model:'current-model',providerId:null,agentDeviceId:null,...session},controlBusy:false,
    composerDeviceProviders:{providers:[]}, resolveAgentCapability,
    lastKnownCatalogProvidersRef: { current: { deviceId: 'device', byCatalogKey: new Map() } },
    normalizeMobileAgentCapabilities:(x:unknown)=>x,
    maker:{getCapabilities,setEffort:vi.fn(),setFastMode:vi.fn()},
    deviceId:'device',deviceIdRef:{current:'device'},sessionAgentKind:'codex',sessionAgentSwitchSupported:true,
    writeSessionAgentSwitchIntent,
    setModelSheetAgentKind, setComposerModel,sessionId:'session',
    noteSafetyRefusalModelSwitched: vi.fn(),
    safetySwitchInFlightCountRef: { current: 0 }, modelPickSeqRef: { current: 0 },
    setSafetySwitchSettledSeq: vi.fn(),
    runControlAction:async(action:()=>Promise<boolean>,patch:any)=>{const ok=await action();if(ok)state.intent=patch.agentSwitchIntent;return ok;},
    ...overrides,
  };
  const render = () => new Function(...Object.keys(env), 'agentSwitchIntent', `${js}; return selectUnifiedComposerModel;`)(...Object.values(env),state.intent);
  return {
    state, render, setModelSheetAgentKind, writeSessionAgentSwitchIntent, setComposerModel,
    resolveAgentCapability,
    getCapabilities, getRemoteCapabilities, executionMakerForDevice,
  };
}
const config = {agent:'pi',providerId:'account',modelId:'model',effort:'high',fast:false};
it('keeps the new Harness for subsequent effort/Fast edits and switches back on success',async()=>{
  const h=harness();
  expect(await h.render()(config)).toBe(true);
  expect(h.state.agent).toBe('pi');
  expect(await h.render()({...config,agent:h.state.agent,effort:'max',fast:true})).toBe(true);
  expect(h.state.intent).toMatchObject({targetAgentKind:'pi',effort:'max',fastMode:true});
  expect(await h.render()({...config,agent:'codex'})).toBe(true);
  expect(h.state.agent).toBe('codex');
  expect(h.state.intent).toBeNull();
});
it('does not change the browsed Harness when intent registration fails', async () => {
  const h = harness(false);
  expect(await h.render()(config)).toBe(false);
  expect(h.setModelSheetAgentKind).not.toHaveBeenCalled();
  expect(h.state.intent).toBeNull();
});

const studio = { deviceId: 'device-studio-mac' };
const studioConfig = { ...config, agent: 'codex', providerId: 'studio-account' };
it('uses the picker capabilities for the selected computer and preserves the model window guard', async () => {
  const h = harness(true, { agentDeviceId: studio.deviceId });
  const read = vi.fn(async () => ({ hasFastMode: true, supportsModelWindowSwitchGuard: true }));
  expect(await h.render()(studioConfig, studio, read)).toBe(true);
  expect(read).toHaveBeenCalledExactlyOnceWith('codex', studio.deviceId);
  expect(h.getRemoteCapabilities).not.toHaveBeenCalled();
  expect(h.getCapabilities).not.toHaveBeenCalled();
  expect(h.setComposerModel).toHaveBeenCalledWith(expect.objectContaining({
    hostGuardSupported: true, selection: { effort: 'high', fastMode: false },
  }));
});
it('does not apply a cancelled picker selection or enable Fast without support', async () => {
  const h = harness(true, { agentDeviceId: studio.deviceId });
  const select = h.render();
  expect(await select(studioConfig, studio, async () => null)).toBe(false);
  expect(await select({ ...studioConfig, fast: true }, studio, async () => ({ hasFastMode: false }))).toBe(false);
  expect(h.getRemoteCapabilities).not.toHaveBeenCalled();
  expect(h.setComposerModel).not.toHaveBeenCalled();
  expect(h.writeSessionAgentSwitchIntent).not.toHaveBeenCalled();
});
it('switches directly between models of the same computer', async () => {
  const h = harness(true, { agentDeviceId: 'device-studio-mac' });
  expect(await h.render()(studioConfig, studio)).toBe(true);
  expect(h.writeSessionAgentSwitchIntent).not.toHaveBeenCalled();
  expect(h.setComposerModel).toHaveBeenCalledWith(expect.objectContaining({ model: 'model', providerId: 'studio-account' }));
  expect(h.resolveAgentCapability).toHaveBeenCalledWith(studioProviders, 'studio-account', 'model', 'codex');
  expect(h.executionMakerForDevice).toHaveBeenCalledWith(studio.deviceId);
  expect(h.getRemoteCapabilities).toHaveBeenCalledWith('codex');
  expect(h.getCapabilities).not.toHaveBeenCalled();
});
it('registers the selected computer for the next message without changing the running model', async () => {
  const h = harness();
  expect(await h.render()(studioConfig, studio)).toBe(true);
  expect(h.setComposerModel).not.toHaveBeenCalled();
  expect(h.writeSessionAgentSwitchIntent).toHaveBeenCalledWith({
    targetAgentKind: 'codex', model: 'model', providerId: 'studio-account', effort: 'high', fastMode: false,
    agentDeviceId: 'device-studio-mac',
  });
  expect(await h.render()({ ...studioConfig, modelId: 'other-model' }, studio)).toBe(true);
  expect(h.state.intent).toMatchObject({ model: 'other-model', agentDeviceId: 'device-studio-mac' });
});
it('clears the pending move when the user picks a model on the original computer', async () => {
  const h = harness();
  expect(await h.render()(studioConfig, studio)).toBe(true);
  expect(await h.render()({ ...config, agent: 'codex' }, { deviceId: null })).toBe(true);
  expect(h.writeSessionAgentSwitchIntent).toHaveBeenCalledTimes(1);
  expect(h.setComposerModel).toHaveBeenCalledWith(expect.objectContaining({ providerId: 'account' }));
  expect(h.state.intent).toBeNull();
});
it('registers a move back to the controlled computer', async () => {
  const h = harness(true, { agentDeviceId: 'device-studio-mac' });
  expect(await h.render()({ ...config, agent: 'codex' }, { deviceId: null })).toBe(true);
  expect(h.setComposerModel).not.toHaveBeenCalled();
  expect(h.writeSessionAgentSwitchIntent).toHaveBeenCalledWith(expect.objectContaining({
    targetAgentKind: 'codex', model: 'model', providerId: 'account', agentDeviceId: null,
  }));
  expect(h.getCapabilities).toHaveBeenCalledWith('codex');
  expect(h.getRemoteCapabilities).not.toHaveBeenCalled();
});
it('registers a single intent for a combined Harness and computer switch', async () => {
  const h = harness();
  expect(await h.render()({ ...config, providerId: 'studio-account' }, studio)).toBe(true);
  expect(h.writeSessionAgentSwitchIntent).toHaveBeenCalledTimes(1);
  expect(h.setComposerModel).not.toHaveBeenCalled();
  expect(h.state.intent).toMatchObject({ targetAgentKind: 'pi', agentDeviceId: 'device-studio-mac' });
  expect(h.state.agent).toBe('pi');
});
it('does not move the Agent when the controller may not change its location', async () => {
  const h = harness(true, {}, { agentLocationMovable: false });
  expect(await h.render()(studioConfig, studio)).toBe(false);
  expect(h.writeSessionAgentSwitchIntent).not.toHaveBeenCalled();
  expect(await h.render()({ ...config, agent: 'codex' })).toBe(true);
  expect(h.setComposerModel).toHaveBeenCalled();
});

it('forwards fresh targetCapabilities hostGuardSupported and clears pluginEngineSwitchIntent on built-in reselection', async () => {
  const patches: unknown[] = [];
  const h = harness(true, {}, {
    pluginEngineSwitchIntent: { targetAgentKind: 'acp', providerId: 'acp-plugin:demo', model: 'default' },
    maker: {
      getCapabilities: vi.fn(async () => ({ hasFastMode: true, supportsModelWindowSwitchGuard: true })),
      setEffort: vi.fn(),
      setFastMode: vi.fn(),
    },
    runControlAction: async (action: () => Promise<boolean>, patch: unknown) => {
      const ok = await action();
      if (ok) patches.push(patch);
      return ok;
    },
  });
  expect(await h.render()({ ...config, agent: 'codex' })).toBe(true);
  expect(h.setComposerModel).toHaveBeenCalledWith(expect.objectContaining({
    model: 'model',
    providerId: 'account',
    hostGuardSupported: true,
  }));
  expect(patches).toEqual([expect.objectContaining({ pluginEngineSwitchIntent: null })]);
});

it('clears stale modelGroupBinding on concrete model selection and falls back to last-known catalog providers during refresh', async () => {
  const patches: unknown[] = [];
  const cachedProviders = [{ id: 'account' }];
  const resolveAgentCapability = vi.fn((providers: unknown[]) =>
    providers.length > 0 ? { supportsFastMode: true } : null);
  const h = harness(true, {
    modelGroupBinding: { selection: { type: 'route', id: 'grp-1' }, routeName: 'Smart' },
  }, {
    composerDeviceProviders: { providers: [] },
    lastKnownCatalogProvidersRef: { current: { deviceId: 'device', byCatalogKey: new Map([['', cachedProviders]]) } },
    resolveAgentCapability,
    runControlAction: async (action: () => Promise<boolean>, patch: unknown) => {
      const ok = await action();
      if (ok) patches.push(patch);
      return ok;
    },
  });

  expect(await h.render()({ ...config, agent: 'codex' })).toBe(true);
  expect(resolveAgentCapability).toHaveBeenLastCalledWith(cachedProviders, 'account', 'model', 'codex');
  expect(patches).toEqual([expect.objectContaining({ modelGroupBinding: null })]);

  patches.length = 0;
  expect(await h.render()({ ...config, agent: 'codex' }, { deviceId: null, preserveModelGroupBinding: true })).toBe(true);
  expect(patches[0]).not.toHaveProperty('modelGroupBinding');
});

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeRemoteSession(id: string, patch: Partial<RemoteSession> = {}): RemoteSession {
  return {
    id,
    userId: 'u1',
    title: 'Task',
    workingDir: '/repo',
    workspaceKind: 'project',
    model: 'model-a',
    providerId: 'anthropic',
    effort: 'medium',
    permissionMode: 'auto',
    fastMode: false,
    status: 'active',
    agentKind: 'cc',
    userSendAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...patch,
  };
}

it('requests post-settle reseed when a newer model push is masked during immediate built-in agent switch reconciliation', async () => {
  const deviceId = 'dev-immediate-builtin';
  const sessionId = 's-immediate-builtin';
  remoteSessionStore.clear();
  remoteSessionStore.setDeviceSessions(deviceId, 'Mac', [makeRemoteSession(sessionId)]);

  const pendingFieldsAtReseed: string[][] = [];
  const staleFieldsAtReseed: string[][] = [];
  const unregister = remoteSessionStore.registerReseedHandler(deviceId, () => {
    pendingFieldsAtReseed.push(sessionPendingWrites.pendingFields(sessionId));
    const snap = sessionMetaWriteGuard.captureSnapshot(sessionId, SESSION_MODEL_SELECTION_FIELDS);
    staleFieldsAtReseed.push(snap.staleFields());
    remoteSessionStore.upsertDeviceSession(deviceId, 'Mac', makeRemoteSession(sessionId, {
      agentKind: 'codex',
      model: 'model-c',
      providerId: 'openai',
      effort: 'high',
    }));
  });

  const getSessionDeferred = createDeferred<RemoteSession>();
  const getIntentDeferred = createDeferred<unknown>();
  const maker = {
    switchSessionAgent: vi.fn(async () => ({ switched: true, deferred: false })),
    getSession: vi.fn()
      .mockImplementationOnce(() => getSessionDeferred.promise)
      .mockResolvedValue(makeRemoteSession(sessionId, {
        agentKind: 'codex',
        model: 'model-c',
        providerId: 'openai',
        effort: 'high',
        modelGroupBinding: null,
      })),
    getSessionAgentSwitchIntent: vi.fn()
      .mockImplementationOnce(() => getIntentDeferred.promise)
      .mockResolvedValue(null),
  };
  const requestPostSettleModelSync = new Function(
    'remoteSessionStore',
    'getMobileAuthOwner',
    'refreshAuthoritativeSessionModelState',
    'maker',
    'sessionMetaWriteGuard',
    'sessionPendingWrites', 'sessionMetaWriteQueue', 'SESSION_CONTROL_WRITES',
    'isMobileAuthOwnerCurrent',
    postSettleSyncJs,
  )(
    remoteSessionStore,
    getMobileAuthOwner,
    refreshAuthoritativeSessionModelState,
    maker,
    sessionMetaWriteGuard,
    sessionPendingWrites, sessionMetaWriteQueue, SESSION_CONTROL_WRITES,
    isMobileAuthOwnerCurrent,
  );
  const env = {
    deviceId,
    sessionId,
    controlBusy: false,
    canUseRemoteSessionControls: true,
    isSharedTaskPeer: () => false,
    agentSwitchWriteSeqRef: { current: 0 },
    remoteSessionStore,
    normalizeSessionAgentSwitchIntent,
    setControlBusy: vi.fn(),
    outboxConnectionDispatchBlocked: false,
    setError: vi.fn(),
    sessionMetaWriteGuard,
    SESSION_MODEL_SELECTION_FIELDS,
    sessionPendingWrites, sessionMetaWriteQueue, SESSION_CONTROL_WRITES,
    maker,
    requestPostSettleModelSync,
    isAgentSwitchSuperseded,
    reconcileFailedAgentSwitch,
    reconcileImmediateAgentSwitch,
    showTransientNotice: vi.fn(),
    t: (key: string) => key,
    formatRemoteError: (err: unknown) => String(err),
  };

  try {
    const writeSwitch = new Function(...Object.keys(env), writeSwitchJs)(...Object.values(env));
    const pendingCall = writeSwitch({
      targetAgentKind: 'codex',
      model: 'model-b',
      providerId: 'openai',
      effort: 'high',
      fastMode: false,
    });

    await Promise.resolve();
    getSessionDeferred.resolve(makeRemoteSession(sessionId, {
      agentKind: 'codex',
      model: 'model-b',
      providerId: 'openai',
      effort: 'high',
      modelGroupBinding: null,
    }));
    await Promise.resolve();

    remoteSessionStore.applyRemotePush(deviceId, 'local-db:sessions:patched', {
      sessionId,
      patch: { model: 'model-c', providerId: 'openai' },
    });
    expect(remoteSessionStore.getSessions().find((item) => item.id === sessionId)?.model).toBe('model-a');
    expect(pendingFieldsAtReseed).toHaveLength(0);

    getIntentDeferred.resolve(null);
    expect(await pendingCall).toBe(true);

    expect(pendingFieldsAtReseed).toEqual([[]]);
    expect(staleFieldsAtReseed).toEqual([[]]);
    expect(remoteSessionStore.getSessions().find((item) => item.id === sessionId)?.model).toBe('model-c');
  } finally {
    unregister();
    remoteSessionStore.clear();
  }
});

it('keeps the latest same-ACP effort when an earlier model reply settles after remount', async () => {
  const deviceId = 'dev-acp-remount';
  const sessionId = 's-acp-remount';
  const providerId = 'acp-plugin:test:engine';
  const first = createDeferred<{ effectiveEffort: string }>();
  const second = createDeferred<{ effectiveEffort: string }>();
  const setModel = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  const requestPostSettleModelSync = vi.fn();
  const current = () => remoteSessionStore.getSessions().find(row => row.id === sessionId);
  function selectOnMount(modelId: string) {
    const env = {
      deviceId, sessionId, currentSession: current(), maker: { setModel },
      sessionMetaWriteGuard, sessionPendingWrites, sessionMetaWriteQueue, SESSION_CONTROL_WRITES, remoteSessionStore, requestPostSettleModelSync,
      canUseRemoteSessionControls: true, controlBusy: false, outboxConnectionDispatchBlocked: false,
      setControlBusy: vi.fn(), setError: vi.fn(), formatRemoteError: String, recoverOptimisticControlPatch,
      pluginEngineTask: true, currentPluginEngineIsRemote: false, isBoundByokRoute: () => false,
      isSamePluginEngineChoice, isModelSetSuperseded, noteSafetyRefusalModelSwitched: vi.fn(),
      safetySwitchInFlightCountRef: { current: 0 }, modelPickSeqRef: { current: 0 }, setSafetySwitchSettledSeq: vi.fn(),
    };
    const runControlAction = new Function(...Object.keys(env), runControlActionJs)(...Object.values(env));
    const select = new Function(...Object.keys(env), 'runControlAction', pluginEngineJs)(...Object.values(env), runControlAction);
    return select({ providerId, modelId });
  }

  remoteSessionStore.clear();
  remoteSessionStore.setDeviceSessions(deviceId, 'Mac', [
    makeRemoteSession(sessionId, { agentKind: 'acp', providerId, effort: 'low' }),
  ]);
  try {
    const selectingB = selectOnMount('model-b');
    const selectingC = selectOnMount('model-c');
    first.resolve({ effectiveEffort: 'medium' });
    await selectingB;
    const afterB = current()?.effort;
    second.resolve({ effectiveEffort: 'high' });
    expect(await selectingC).toBe(true);
    expect(current()).toMatchObject({ model: 'model-c', effort: 'high' });
    expect(afterB).toBe('low');
    expect(requestPostSettleModelSync).not.toHaveBeenCalled();
  } finally {
    remoteSessionStore.clear();
  }
});

it('requests post-settle reseed when a newer model push is masked during immediate plugin-engine switch reconciliation', async () => {
  const deviceId = 'dev-immediate-acp';
  const sessionId = 's-immediate-acp';
  remoteSessionStore.clear();
  const initialSession = makeRemoteSession(sessionId);
  remoteSessionStore.setDeviceSessions(deviceId, 'Mac', [initialSession]);

  const pendingFieldsAtReseed: string[][] = [];
  const unregister = remoteSessionStore.registerReseedHandler(deviceId, () => {
    pendingFieldsAtReseed.push(sessionPendingWrites.pendingFields(sessionId));
    remoteSessionStore.upsertDeviceSession(deviceId, 'Mac', makeRemoteSession(sessionId, {
      agentKind: 'acp',
      model: 'model-c',
      providerId: 'acp-plugin:demo',
      effort: 'high',
    }));
  });

  const getSessionDeferred = createDeferred<RemoteSession>();
  const getIntentDeferred = createDeferred<unknown>();
  const maker = {
    switchSessionAgent: vi.fn(async () => ({ switched: true, deferred: false })),
    getSession: vi.fn()
      .mockImplementationOnce(() => getSessionDeferred.promise)
      .mockResolvedValue(makeRemoteSession(sessionId, {
        agentKind: 'acp',
        model: 'model-c',
        providerId: 'acp-plugin:demo',
        effort: 'high',
        modelGroupBinding: null,
      })),
    getSessionAgentSwitchIntent: vi.fn()
      .mockImplementationOnce(() => getIntentDeferred.promise)
      .mockResolvedValue(null),
    setModel: vi.fn(),
  };
  const requestPostSettleModelSync = new Function(
    'remoteSessionStore',
    'getMobileAuthOwner',
    'refreshAuthoritativeSessionModelState',
    'maker',
    'sessionMetaWriteGuard',
    'sessionPendingWrites', 'sessionMetaWriteQueue', 'SESSION_CONTROL_WRITES',
    'isMobileAuthOwnerCurrent',
    postSettleSyncJs,
  )(
    remoteSessionStore,
    getMobileAuthOwner,
    refreshAuthoritativeSessionModelState,
    maker,
    sessionMetaWriteGuard,
    sessionPendingWrites, sessionMetaWriteQueue, SESSION_CONTROL_WRITES,
    isMobileAuthOwnerCurrent,
  );
  const env = {
    deviceId,
    sessionId,
    currentSession: initialSession,
    controlBusy: false,
    canUseRemoteSessionControls: true,
    safetySwitchInFlightCountRef: { current: 0 }, modelPickSeqRef: { current: 0 },
    setSafetySwitchSettledSeq: vi.fn(),
    currentPluginEngineIsRemote: false,
    isBoundByokRoute: () => false,
    pluginEngineTask: false,
    isSamePluginEngineChoice,
    runControlAction: vi.fn(),
    pluginEngineSwitchEligible: true,
    sessionAgentSwitchSupported: true,
    agentSwitchWriteSeqRef: { current: 0 },
    setControlBusy: vi.fn(),
    sessionMetaWriteGuard,
    SESSION_MODEL_SELECTION_FIELDS,
    remoteSessionStore,
    sessionPendingWrites, sessionMetaWriteQueue, SESSION_CONTROL_WRITES,
    maker,
    requestPostSettleModelSync,
    isAgentSwitchSuperseded,
    isModelSetSuperseded,
    reconcileFailedAgentSwitch,
    reconcileImmediateAgentSwitch,
    noteSafetyRefusalModelSwitched: vi.fn(),
    showTransientNotice: vi.fn(),
    t: (key: string) => key,
    setError: vi.fn(),
    formatRemoteError: (err: unknown) => String(err),
  };

  try {
    const selectPluginEngine = new Function(...Object.keys(env), pluginEngineJs)(...Object.values(env));
    const pendingCall = selectPluginEngine({
      providerId: 'acp-plugin:demo',
      modelId: 'model-b',
      effort: 'high',
      deviceId: null,
    });

    await Promise.resolve();
    getSessionDeferred.resolve(makeRemoteSession(sessionId, {
      agentKind: 'acp',
      model: 'model-b',
      providerId: 'acp-plugin:demo',
      effort: 'high',
      modelGroupBinding: null,
    }));
    await Promise.resolve();

    remoteSessionStore.applyRemotePush(deviceId, 'local-db:sessions:patched', {
      sessionId,
      patch: { model: 'model-c', providerId: 'acp-plugin:demo' },
    });
    expect(remoteSessionStore.getSessions().find((item) => item.id === sessionId)?.model).toBe('model-a');
    expect(pendingFieldsAtReseed).toHaveLength(0);

    getIntentDeferred.resolve(null);
    expect(await pendingCall).toBe(true);

    expect(pendingFieldsAtReseed).toEqual([[]]);
    expect(remoteSessionStore.getSessions().find((item) => item.id === sessionId)?.model).toBe('model-c');
  } finally {
    unregister();
    remoteSessionStore.clear();
  }
});

it('recovers masked effort and Fast pushes directly in the focused session even when Home has no active reseed handler', async () => {
  const deviceId = 'dev-focused-no-home-reseed';
  const sessionId = 's-focused-no-home-reseed';
  remoteSessionStore.clear();
  const initialSession = makeRemoteSession(sessionId, {
    effort: 'low',
    fastMode: false,
  });
  remoteSessionStore.setDeviceSessions(deviceId, 'Mac', [initialSession]);

  const pendingFieldsAtRefetch: string[][] = [];
  const refetchDone = createDeferred<void>();
  const controlDeferred = createDeferred<boolean>();
  const maker = {
    getSession: vi.fn(async () => {
      pendingFieldsAtRefetch.push(sessionPendingWrites.pendingFields(sessionId));
      return makeRemoteSession(sessionId, {
        effort: 'max',
        fastMode: false,
        modelGroupBinding: null,
      });
    }),
    getSessionAgentSwitchIntent: vi.fn(async () => null),
  };
  const basePostSettleSync = new Function(
    'remoteSessionStore',
    'getMobileAuthOwner',
    'refreshAuthoritativeSessionModelState',
    'maker',
    'sessionMetaWriteGuard',
    'sessionPendingWrites', 'sessionMetaWriteQueue', 'SESSION_CONTROL_WRITES',
    'isMobileAuthOwnerCurrent',
    postSettleSyncJs,
  )(
    remoteSessionStore,
    getMobileAuthOwner,
    async (args: Parameters<typeof refreshAuthoritativeSessionModelState>[0]) => {
      await refreshAuthoritativeSessionModelState(args);
      refetchDone.resolve();
    },
    maker,
    sessionMetaWriteGuard,
    sessionPendingWrites, sessionMetaWriteQueue, SESSION_CONTROL_WRITES,
    isMobileAuthOwnerCurrent,
  );

  const env = {
    controlBusy: false,
    canUseRemoteSessionControls: true,
    setControlBusy: vi.fn(),
    outboxConnectionDispatchBlocked: false,
    setError: vi.fn(),
    deviceId,
    sessionId,
    currentSession: initialSession,
    sessionPendingWrites, sessionMetaWriteQueue, SESSION_CONTROL_WRITES,
    sessionMetaWriteGuard,
    remoteSessionStore,
    recoverOptimisticControlPatch,
    maker,
    requestPostSettleModelSync: basePostSettleSync,
    formatRemoteError: (err: unknown) => String(err),
  };

  try {
    const runControl = new Function(...Object.keys(env), runControlActionJs)(...Object.values(env));
    const pendingWrite = runControl(
      () => controlDeferred.promise,
      { effort: 'high', fastMode: true },
      { recover: 'refetch', protectModelSelection: true },
    );

    remoteSessionStore.applyRemotePush(deviceId, 'local-db:sessions:patched', {
      sessionId,
      patch: { effort: 'max', fastMode: false },
    });
    expect(remoteSessionStore.getSessions().find((item) => item.id === sessionId)).toMatchObject({
      effort: 'high',
      fastMode: true,
    });

    controlDeferred.resolve(true);
    expect(await pendingWrite).toBe(true);
    await refetchDone.promise;

    expect(pendingFieldsAtRefetch).toEqual([[]]);
    expect(remoteSessionStore.getSessions().find((item) => item.id === sessionId)).toMatchObject({
      effort: 'max',
      fastMode: false,
    });
  } finally {
    remoteSessionStore.clear();
  }
});

function runReconnectEffect(env: Record<string, unknown>): () => void {
  const code = source.getFullText();
  const start = code.lastIndexOf('useEffect(() => {', code.indexOf('const seq = ++agentSwitchIntentLoadSeqRef.current'));
  const effect = ts.transpileModule(code.slice(start, code.indexOf('const syncSession = ', start)), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  let cleanup!: () => void;
  new Function('useEffect', ...Object.keys(env), effect)(
    (start: () => () => void) => { cleanup = start(); }, ...Object.values(env),
  );
  return cleanup;
}

it.each(['quiet', 'burst', 'busy', 'intent', 'write', 'unmount', 'account', 'reconnect', 'error'] as const)(
  'coalesces separate model and binding pushes during intent recovery: %s', async event => {
    vi.useFakeTimers();
    const sessionId = 'burst-' + event;
    const deviceId = 'desk';
    const reads = Array.from({ length: 4 }, () => createDeferred<unknown>());
    const maker = { getSessionAgentSwitchIntent: vi.fn(() => reads.shift()!.promise) };
    const [first, second, third, fourth] = reads;
    const plugin = { targetAgentKind: 'acp', model: 'new', providerId: 'acp-plugin:test:engine' };
    const push = (patch: Record<string, unknown>) =>
      remoteSessionStore.applyRemotePush(deviceId, 'local-db:sessions:patched', { sessionId, patch });
    const seq = { current: 0 };
    let active = true;
    remoteSessionStore.clear();
    remoteSessionStore.setDeviceSessions(deviceId, 'Mac', [makeRemoteSession(sessionId)]);
    const cleanup = runReconnectEffect({
      deviceId, sessionId, maker, remoteSessionStore, sessionMetaWriteGuard, sessionPendingWrites, sessionMetaWriteQueue, SESSION_CONTROL_WRITES,
      getMobileAuthOwner, isMobileAuthOwnerCurrent: () => active, sessionAgentSwitchIntentPatch,
      creationBlocksReads: false, sessionAgentSwitchSupported: true, connectionEpoch: 1,
      agentSwitchIntentLoadSeqRef: seq, openLink: async () => {}, mobileDebugLog: vi.fn(),
      withTransientRemoteRetry: (read: () => Promise<unknown>) => read(),
    });
    try {
      await vi.advanceTimersByTimeAsync(0);
      push({ model: 'running' });
      first.resolve(plugin);
      await vi.advanceTimersByTimeAsync(0);
      expect(maker.getSessionAgentSwitchIntent).toHaveBeenCalledTimes(2);
      push({ modelGroupBinding: null });
      second.resolve(plugin);
      await vi.advanceTimersByTimeAsync(0);
      expect(maker.getSessionAgentSwitchIntent).toHaveBeenCalledTimes(2);
      if (event === 'intent') push({ agentSwitchIntent: { ...plugin, model: 'other' } });
      if (event === 'write') sessionMetaWriteGuard.begin(sessionId, SESSION_MODEL_SELECTION_FIELDS).markSettled();
      if (event === 'unmount') cleanup();
      if (event === 'account') active = false;
      if (event === 'reconnect') seq.current++;
      if (event === 'busy') {
        const release = sessionPendingWrites.track(sessionId, ['modelGroupBinding']);
        try {
          await vi.advanceTimersByTimeAsync(500);
          expect(maker.getSessionAgentSwitchIntent).toHaveBeenCalledTimes(2);
        } finally {
          release();
        }
        push({ model: 'another' });
        await vi.advanceTimersByTimeAsync(250);
        expect(maker.getSessionAgentSwitchIntent).toHaveBeenCalledTimes(2);
      }
      await vi.advanceTimersByTimeAsync(1000);
      const resuming = ['quiet', 'burst', 'busy', 'error'].includes(event);
      expect(maker.getSessionAgentSwitchIntent).toHaveBeenCalledTimes(resuming ? 3 : 2);
      if (event === 'burst') {
        push({ model: 'changed' });
        push({ modelGroupBinding: null });
        third.resolve(null);
        await vi.advanceTimersByTimeAsync(1000);
        fourth.resolve(plugin);
      } else if (event === 'error') third.reject(new Error('unavailable'));
      else third.resolve(plugin);
      await vi.advanceTimersByTimeAsync(3000);
      expect(maker.getSessionAgentSwitchIntent).toHaveBeenCalledTimes(event === 'burst' ? 4 : resuming ? 3 : 2);
      const current = remoteSessionStore.getSessions().find(row => row.id === sessionId);
      expect(current?.pluginEngineSwitchIntent?.model)
        .toBe(event === 'intent' ? 'other' : resuming && event !== 'error' ? 'new' : undefined);
    } finally {
      cleanup();
      remoteSessionStore.clear();
      vi.useRealTimers();
    }
  },
);

it.each(['fresh', 'writing', 'settled', 'push', 'plugin', 'binding', 'model', 'push-during-recheck'] as const)(
  'keeps the latest intent when the reconnect read returns after %s', async (event) => {
    const sessionId = 'reconnect-' + event;
    const deviceId = 'desk';
    const read = createDeferred<unknown>();
    const recheck = createDeferred<unknown>();
    const maker = { getSessionAgentSwitchIntent: vi.fn(() => recheck.promise).mockReturnValueOnce(read.promise) };
    const next = { targetAgentKind: 'codex', model: 'next', providerId: 'openai' };
    const plugin = { targetAgentKind: 'acp', model: 'plugin-next', providerId: 'acp-plugin:test:engine' };
    const env = {
      deviceId, sessionId, maker, remoteSessionStore, sessionMetaWriteGuard, sessionPendingWrites, sessionMetaWriteQueue, SESSION_CONTROL_WRITES,
      getMobileAuthOwner, isMobileAuthOwnerCurrent, sessionAgentSwitchIntentPatch,
      creationBlocksReads: false, sessionAgentSwitchSupported: true, connectionEpoch: 1, mobileDebugLog: vi.fn(),
      agentSwitchIntentLoadSeqRef: { current: 0 }, openLink: async () => {},
      withTransientRemoteRetry: (read: () => Promise<unknown>) => read(),
    };
    remoteSessionStore.clear();
    remoteSessionStore.setDeviceSessions(deviceId, 'Mac', [makeRemoteSession(sessionId)]);
    const begin = () => {
      const guard = sessionMetaWriteGuard.begin(sessionId, SESSION_MODEL_SELECTION_FIELDS);
      const release = sessionPendingWrites.track(sessionId, SESSION_MODEL_SELECTION_FIELDS);
      remoteSessionStore.applySessionPatch(deviceId, sessionId, sessionAgentSwitchIntentPatch(next));
      return () => { guard.markSettled(); release(); };
    };
    const finish = event === 'writing' ? begin() : undefined;
    try {
      runReconnectEffect(env);
      await Promise.resolve();
      expect(maker.getSessionAgentSwitchIntent).toHaveBeenCalledOnce();
      if (event === 'settled') begin()();
      if (event === 'push' || event === 'plugin') {
        remoteSessionStore.applyRemotePush(deviceId, 'local-db:sessions:patched', {
          sessionId, patch: { agentSwitchIntent: event === 'plugin' ? plugin : next },
        });
      }
      const recheckNeeded = event === 'binding' || event === 'model' || event === 'push-during-recheck';
      if (recheckNeeded) {
        remoteSessionStore.applyRemotePush(deviceId, 'local-db:sessions:patched', {
          sessionId, patch: event === 'model' ? { model: 'current' } : { modelGroupBinding: null },
        });
      }
      const previous = { ...next, model: 'previous' };
      read.resolve(event === 'settled' ? null : previous);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(maker.getSessionAgentSwitchIntent).toHaveBeenCalledTimes(recheckNeeded ? 2 : 1);
      if (recheckNeeded) {
        expect(remoteSessionStore.getSessions().find(item => item.id === sessionId)?.agentSwitchIntent).toBeFalsy();
        if (event === 'push-during-recheck') {
          remoteSessionStore.applyRemotePush(deviceId, 'local-db:sessions:patched', {
            sessionId, patch: { agentSwitchIntent: next },
          });
        }
        recheck.resolve(plugin);
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      const row = remoteSessionStore.getSessions().find(item => item.id === sessionId)!;
      const expectPlugin = event === 'plugin' || event === 'binding' || event === 'model';
      expect(row.agentSwitchIntent?.model ?? row.pluginEngineSwitchIntent?.model)
        .toBe(event === 'fresh' ? 'previous' : expectPlugin ? 'plugin-next' : 'next');
      if (expectPlugin) expect(row.agentSwitchIntent).toBeNull();
    } finally {
      finish?.();
      remoteSessionStore.clear();
    }
  },
);

it('preserves a newer authoritative host push that arrives while a post-settle read is in flight', async () => {
  const deviceId = 'dev-post-settle-push-race';
  const sessionId = 's-post-settle-push-race';
  remoteSessionStore.clear();
  remoteSessionStore.setDeviceSessions(deviceId, 'Mac', [makeRemoteSession(sessionId, {
    model: 'model-a',
    effort: 'low',
    fastMode: false,
  })]);

  const getSessionDeferred = createDeferred<RemoteSession>();
  const getIntentDeferred = createDeferred<unknown>();
  const refetch = refreshAuthoritativeSessionModelState({
    deviceId,
    sessionId,
    maker: {
      getSession: () => getSessionDeferred.promise,
      getSessionAgentSwitchIntent: () => getIntentDeferred.promise,
    },
    store: remoteSessionStore,
    guard: sessionMetaWriteGuard,
    pendingWrites: sessionPendingWrites,
    isCurrent: () => true,
  });

  getSessionDeferred.resolve(makeRemoteSession(sessionId, {
    model: 'model-b',
    providerId: 'openai',
    effort: 'high',
    fastMode: false,
    modelGroupBinding: null,
  }));
  await Promise.resolve();

  remoteSessionStore.applyRemotePush(deviceId, 'local-db:sessions:patched', {
    sessionId,
    patch: { model: 'model-c', providerId: 'anthropic' },
  });
  expect(remoteSessionStore.getSessions().find((item) => item.id === sessionId)).toMatchObject({
    model: 'model-c',
    providerId: 'anthropic',
  });

  getIntentDeferred.resolve(null);
  await refetch;

  expect(remoteSessionStore.getSessions().find((item) => item.id === sessionId)).toMatchObject({
    model: 'model-c',
    providerId: 'anthropic',
    effort: 'high',
    modelGroupBinding: null,
  });
  remoteSessionStore.clear();
});

it.each(['detach', 'push', 'fresh', 'new-route'] as const)('guards a deferred effort binding read after %s', async (event) => {
  const deviceId = 'desk';
  const sessionId = 'route-read-' + event;
  const raw = { selection: { type: 'route', id: 'group' }, routeName: 'Group', pendingSwitch: true };
  const activeSessionModelGroupBinding = parseHostModelGroupSessionBinding(raw)!;
  const currentSession = makeRemoteSession(sessionId, { modelGroupBinding: activeSessionModelGroupBinding });
  remoteSessionStore.clear();
  remoteSessionStore.setDeviceSessions(deviceId, 'Mac', [currentSession]);
  const read = createDeferred<unknown>();
  const maker = {
    setEffort: async () => true,
    getModelGroupSessionBinding: vi.fn(() => read.promise),
    unbindModelGroupSession: async () => ({ unbound: true }),
  };
  const env = {
    controlBusy: false, canUseRemoteSessionControls: true, deviceId, sessionId, currentSession,
    activeSessionModelGroupBinding, deviceIdRef: { current: deviceId }, maker, remoteSessionStore,
    modelPickSeqRef: { current: 0 },
    sessionPendingWrites, sessionMetaWriteQueue, SESSION_CONTROL_WRITES, sessionMetaWriteGuard, parseHostModelGroupSessionBinding,
    getMobileAuthOwner, isMobileAuthOwnerCurrent, SESSION_MODEL_SELECTION_FIELDS,
    clearStagedSafetyRefusalModelSwitch: vi.fn(), showTransientNotice: vi.fn(), t: vi.fn(),
    setControlBusy: vi.fn(), setError: vi.fn(), outboxConnectionDispatchBlocked: false,
    requestPostSettleModelSync: vi.fn(), recoverOptimisticControlPatch, formatRemoteError: String,
  };
  const build = (name: string, deps: Record<string, unknown>) =>
    new Function(...Object.keys(deps), compileSingleCallback(name))(...Object.values(deps));
  const change = build('updatePendingRouteDeferredEffort', {
    ...env,
    runControlAction: build('runControlAction', env),
    refreshSessionGroupBinding: build('refreshSessionGroupBinding', env),
  });
  const binding = () => remoteSessionStore.getSessions().find(s => s.id === sessionId)?.modelGroupBinding;
  try {
    expect(await change('high')).toBe(true);
    expect(maker.getModelGroupSessionBinding).toHaveBeenCalledOnce();
    if (event === 'detach') {
      expect(await build('detachSessionModelGroup', env)()).toBe(true);
      expect(binding()).toBeNull();
    } else if (event === 'new-route') {
      maker.getModelGroupSessionBinding.mockResolvedValueOnce({
        ...raw, selection: { type: 'route', id: 'new' }, routeName: 'New',
      });
      build('refreshSessionGroupBinding', env)(deviceId);
      await Promise.resolve();
      expect(binding()?.selection.id).toBe('new');
    } else if (event === 'push') {
      remoteSessionStore.applyRemotePush(deviceId, 'local-db:sessions:patched', {
        sessionId, patch: { modelGroupBinding: { ...activeSessionModelGroupBinding, deferredEffort: 'low' } },
      });
      expect(binding()?.deferredEffort).toBe('low');
    }
    read.resolve({ ...raw, deferredEffort: 'max' });
    await read.promise;
    await Promise.resolve();
    if (event === 'detach') expect(binding()).toBeNull();
    else if (event === 'new-route') expect(binding()?.selection.id).toBe('new');
    else expect(binding()?.deferredEffort).toBe(event === 'push' ? 'low' : 'max');
  } finally {
    remoteSessionStore.clear();
  }
});

it('drops stale immediate switch reconciliation from an unmounted instance after a remounted screen selects a newer model', async () => {
  const deviceId = 'dev-remount-switch';
  const sessionId = 's-remount-switch';
  remoteSessionStore.clear();
  remoteSessionStore.setDeviceSessions(deviceId, 'Mac', [makeRemoteSession(sessionId)]);

  const firstGetSession = createDeferred<RemoteSession>();
  const firstGetIntent = createDeferred<unknown>();
  const firstEnv = {
    deviceId,
    sessionId,
    controlBusy: false,
    canUseRemoteSessionControls: true,
    isSharedTaskPeer: () => false,
    agentSwitchWriteSeqRef: { current: 0 },
    remoteSessionStore,
    normalizeSessionAgentSwitchIntent,
    setControlBusy: vi.fn(),
    outboxConnectionDispatchBlocked: false,
    setError: vi.fn(),
    sessionMetaWriteGuard,
    SESSION_MODEL_SELECTION_FIELDS,
    sessionPendingWrites, sessionMetaWriteQueue, SESSION_CONTROL_WRITES,
    maker: {
      switchSessionAgent: vi.fn(async () => ({ switched: true, deferred: false })),
      getSession: vi.fn(() => firstGetSession.promise),
      getSessionAgentSwitchIntent: vi.fn(() => firstGetIntent.promise),
    },
    requestPostSettleModelSync: vi.fn(),
    isAgentSwitchSuperseded,
    reconcileFailedAgentSwitch,
    reconcileImmediateAgentSwitch,
    showTransientNotice: vi.fn(),
    t: (key: string) => key,
    formatRemoteError: (err: unknown) => String(err),
  };

  const remountedEnv = {
    ...firstEnv,
    agentSwitchWriteSeqRef: { current: 0 },
    maker: {
      switchSessionAgent: vi.fn(async () => ({ switched: true, deferred: false })),
      getSession: vi.fn(async () => makeRemoteSession(sessionId, {
        agentKind: 'pi',
        model: 'model-c',
        providerId: 'openai',
        effort: 'max',
        modelGroupBinding: null,
      })),
      getSessionAgentSwitchIntent: vi.fn(async () => null),
    },
  };

  try {
    const firstWrite = new Function(...Object.keys(firstEnv), writeSwitchJs)(...Object.values(firstEnv));
    const remountedWrite = new Function(...Object.keys(remountedEnv), writeSwitchJs)(...Object.values(remountedEnv));

    const staleCall = firstWrite({
      targetAgentKind: 'codex',
      model: 'model-b',
      providerId: 'openai',
      effort: 'high',
      fastMode: false,
    });
    await Promise.resolve();

    expect(await remountedWrite({
      targetAgentKind: 'pi',
      model: 'model-c',
      providerId: 'openai',
      effort: 'max',
      fastMode: false,
    })).toBe(true);
    expect(remoteSessionStore.getSessions().find((item) => item.id === sessionId)).toMatchObject({
      agentKind: 'pi',
      model: 'model-c',
      effort: 'max',
    });

    firstGetSession.resolve(makeRemoteSession(sessionId, {
      agentKind: 'codex',
      model: 'model-b',
      providerId: 'openai',
      effort: 'high',
      modelGroupBinding: null,
    }));
    firstGetIntent.resolve(null);
    expect(await staleCall).toBe(true);

    expect(remoteSessionStore.getSessions().find((item) => item.id === sessionId)).toMatchObject({
      agentKind: 'pi',
      model: 'model-c',
      effort: 'max',
    });
  } finally {
    remoteSessionStore.clear();
  }
});

it('recovers a masked model push when a wider switch write is superseded only on a narrower field across remounts', async () => {
  const deviceId = 'dev-narrow-overlap';
  const sessionId = 's-narrow-overlap';
  remoteSessionStore.clear();
  const initialSession = makeRemoteSession(sessionId, {
    agentKind: 'cc',
    model: 'model-a',
    providerId: 'openai',
    effort: 'low',
    fastMode: false,
    modelGroupBinding: null,
  });
  remoteSessionStore.setDeviceSessions(deviceId, 'Mac', [initialSession]);

  const switchDeferred = createDeferred<{ switched: boolean; deferred: boolean }>();
  const effortDeferred = createDeferred<void>();
  const refetchDone = createDeferred<void>();
  const maker = {
    switchSessionAgent: vi.fn(() => switchDeferred.promise),
    setEffort: vi.fn(() => effortDeferred.promise),
    getSession: vi.fn(async () => makeRemoteSession(sessionId, {
      agentKind: 'pi',
      model: 'model-c',
      providerId: 'openai',
      effort: 'max',
      fastMode: false,
      modelGroupBinding: null,
    })),
    getSessionAgentSwitchIntent: vi.fn(async () => null),
  };
  const basePostSettleSync = new Function(
    'remoteSessionStore',
    'getMobileAuthOwner',
    'refreshAuthoritativeSessionModelState',
    'maker',
    'sessionMetaWriteGuard',
    'sessionPendingWrites', 'sessionMetaWriteQueue', 'SESSION_CONTROL_WRITES',
    'isMobileAuthOwnerCurrent',
    postSettleSyncJs,
  )(
    remoteSessionStore,
    getMobileAuthOwner,
    async (args: Parameters<typeof refreshAuthoritativeSessionModelState>[0]) => {
      await refreshAuthoritativeSessionModelState(args);
      refetchDone.resolve();
    },
    maker,
    sessionMetaWriteGuard,
    sessionPendingWrites, sessionMetaWriteQueue, SESSION_CONTROL_WRITES,
    isMobileAuthOwnerCurrent,
  );
  const requestPostSettleModelSync = vi.fn(basePostSettleSync);

  const switchEnv = {
    deviceId,
    sessionId,
    controlBusy: false,
    canUseRemoteSessionControls: true,
    isSharedTaskPeer: () => false,
    agentSwitchWriteSeqRef: { current: 0 },
    remoteSessionStore,
    normalizeSessionAgentSwitchIntent,
    setControlBusy: vi.fn(),
    outboxConnectionDispatchBlocked: false,
    setError: vi.fn(),
    sessionMetaWriteGuard,
    SESSION_MODEL_SELECTION_FIELDS,
    sessionPendingWrites, sessionMetaWriteQueue, SESSION_CONTROL_WRITES,
    maker,
    requestPostSettleModelSync,
    isAgentSwitchSuperseded,
    reconcileFailedAgentSwitch,
    reconcileImmediateAgentSwitch,
    showTransientNotice: vi.fn(),
    t: (key: string) => key,
    formatRemoteError: (err: unknown) => String(err),
  };
  const effortEnv = {
    controlBusy: false,
    canUseRemoteSessionControls: true,
    setControlBusy: vi.fn(),
    outboxConnectionDispatchBlocked: false,
    setError: vi.fn(),
    deviceId,
    sessionId,
    currentSession: initialSession,
    sessionPendingWrites, sessionMetaWriteQueue, SESSION_CONTROL_WRITES,
    sessionMetaWriteGuard,
    remoteSessionStore,
    recoverOptimisticControlPatch,
    maker,
    requestPostSettleModelSync,
    formatRemoteError: (err: unknown) => String(err),
  };

  try {
    const writeSwitch = new Function(...Object.keys(switchEnv), writeSwitchJs)(...Object.values(switchEnv));
    const runControl = new Function(...Object.keys(effortEnv), runControlActionJs)(...Object.values(effortEnv));

    const wideSwitch = writeSwitch({
      targetAgentKind: 'codex',
      model: 'model-b',
      providerId: 'openai',
      effort: 'high',
      fastMode: false,
    });
    const narrowEffort = runControl(
      () => effortDeferred.promise,
      { effort: 'max' },
      { recover: 'refetch', protectModelSelection: true },
    );

    remoteSessionStore.applyRemotePush(deviceId, 'local-db:sessions:patched', {
      sessionId,
      patch: { agentKind: 'pi', model: 'model-c', providerId: 'openai' },
    });

    switchDeferred.resolve({ switched: true, deferred: false });
    expect(await wideSwitch).toBe(true);

    effortDeferred.resolve();
    expect(await narrowEffort).toBe(true);

    expect(requestPostSettleModelSync).toHaveBeenCalledWith(deviceId, sessionId);
    await refetchDone.promise;
    expect(remoteSessionStore.getSessions().find((item) => item.id === sessionId)).toMatchObject({
      agentKind: 'pi',
      model: 'model-c',
      effort: 'max',
      agentSwitchIntent: null,
    });
  } finally {
    remoteSessionStore.clear();
  }
});

it('recovers a masked model push when runControlAction is superseded only on modelGroupBinding by detachSessionModelGroup', async () => {
  const deviceId = 'dev-narrow-overlap-2';
  const sessionId = 's-narrow-overlap-2';
  remoteSessionStore.clear();
  const initialSession = makeRemoteSession(sessionId, {
    agentKind: 'cc',
    model: 'model-a',
    providerId: 'openai',
    effort: 'low',
    fastMode: false,
    modelGroupBinding: {
      selection: { type: 'route', id: 'grp-1' },
      routeName: 'Route 1',
      autoSwitch: false,
    },
  });
  remoteSessionStore.setDeviceSessions(deviceId, 'Mac', [initialSession]);

  const wideControlDeferred = createDeferred<boolean>();
  const detachDeferred = createDeferred<{ unbound: boolean }>();
  const refetchDone = createDeferred<void>();
  const maker = {
    unbindModelGroupSession: vi.fn(() => detachDeferred.promise),
    getSession: vi.fn(async () => makeRemoteSession(sessionId, {
      agentKind: 'cc',
      model: 'model-c',
      providerId: 'p3',
      effort: 'low',
      fastMode: false,
      modelGroupBinding: null,
    })),
    getSessionAgentSwitchIntent: vi.fn(async () => null),
  };
  const basePostSettleSync = new Function(
    'remoteSessionStore',
    'getMobileAuthOwner',
    'refreshAuthoritativeSessionModelState',
    'maker',
    'sessionMetaWriteGuard',
    'sessionPendingWrites', 'sessionMetaWriteQueue', 'SESSION_CONTROL_WRITES',
    'isMobileAuthOwnerCurrent',
    postSettleSyncJs,
  )(
    remoteSessionStore,
    getMobileAuthOwner,
    async (args: Parameters<typeof refreshAuthoritativeSessionModelState>[0]) => {
      await refreshAuthoritativeSessionModelState(args);
      refetchDone.resolve();
    },
    maker,
    sessionMetaWriteGuard,
    sessionPendingWrites, sessionMetaWriteQueue, SESSION_CONTROL_WRITES,
    isMobileAuthOwnerCurrent,
  );
  const requestPostSettleModelSync = vi.fn(basePostSettleSync);

  const runControl = new Function(
    'controlBusy',
    'canUseRemoteSessionControls',
    'setControlBusy',
    'outboxConnectionDispatchBlocked',
    'setError',
    'deviceId',
    'sessionId',
    'currentSession',
    'sessionPendingWrites', 'sessionMetaWriteQueue', 'SESSION_CONTROL_WRITES',
    'sessionMetaWriteGuard',
    'remoteSessionStore',
    'recoverOptimisticControlPatch',
    'maker',
    'requestPostSettleModelSync',
    'formatRemoteError',
    runControlActionJs,
  )(
    false,
    true,
    vi.fn(),
    false,
    vi.fn(),
    deviceId,
    sessionId,
    initialSession,
    sessionPendingWrites, sessionMetaWriteQueue, SESSION_CONTROL_WRITES,
    sessionMetaWriteGuard,
    remoteSessionStore,
    recoverOptimisticControlPatch,
    maker,
    requestPostSettleModelSync,
    (err: unknown) => String(err),
  );
  const detachFn = new Function(
    'sessionId',
    'deviceId',
    'canUseRemoteSessionControls',
    'controlBusy',
    'maker',
    'sessionMetaWriteGuard',
    'remoteSessionStore',
    'sessionPendingWrites', 'sessionMetaWriteQueue', 'SESSION_CONTROL_WRITES',
    'clearStagedSafetyRefusalModelSwitch',
    'showTransientNotice',
    't',
    'requestPostSettleModelSync',
    'modelPickSeqRef',
    compileSingleCallback('detachSessionModelGroup'),
  )(
    sessionId,
    deviceId,
    true,
    false,
    maker,
    sessionMetaWriteGuard,
    remoteSessionStore,
    sessionPendingWrites, sessionMetaWriteQueue, SESSION_CONTROL_WRITES,
    vi.fn(),
    vi.fn(),
    (key: string) => key,
    requestPostSettleModelSync,
    { current: 0 },
  );

  try {
    const wideControl = runControl(
      () => wideControlDeferred.promise,
      { model: 'model-b', providerId: 'p2', modelGroupBinding: null },
      { recover: 'refetch', protectModelSelection: true },
    );
    const narrowDetach = detachFn();

    remoteSessionStore.applyRemotePush(deviceId, 'local-db:sessions:patched', {
      sessionId,
      patch: { model: 'model-c', providerId: 'p3' },
    });

    wideControlDeferred.resolve(true);
    expect(await wideControl).toBe(true);
    detachDeferred.resolve({ unbound: true });
    expect(await narrowDetach).toBe(true);

    expect(requestPostSettleModelSync).toHaveBeenCalledTimes(1);
    await refetchDone.promise;
    expect(remoteSessionStore.getSessions().find((item) => item.id === sessionId)).toMatchObject({
      model: 'model-c',
      providerId: 'p3',
      modelGroupBinding: null,
    });
  } finally {
    remoteSessionStore.clear();
  }
});

it('recovers a masked model push for selectComposerPluginEngine when superseded only on effort, and defers refetch on equal-width overlap', async () => {
  const deviceId = 'dev-plugin-narrow-overlap';
  const sessionId = 's-plugin-narrow-overlap';
  remoteSessionStore.clear();
  const initialSession = makeRemoteSession(sessionId, {
    agentKind: 'cc',
    model: 'model-a',
    providerId: 'openai',
    effort: 'low',
    fastMode: false,
    modelGroupBinding: null,
  });
  remoteSessionStore.setDeviceSessions(deviceId, 'Mac', [initialSession]);

  const switchDeferred = createDeferred<{ switched: boolean; deferred: boolean }>();
  const effortDeferred = createDeferred<void>();
  const refetchDone = createDeferred<void>();
  const maker = {
    switchSessionAgent: vi.fn(() => switchDeferred.promise),
    setEffort: vi.fn(() => effortDeferred.promise),
    getSession: vi.fn(async () => makeRemoteSession(sessionId, {
      agentKind: 'pi',
      model: 'model-c',
      providerId: 'p3',
      effort: 'max',
      fastMode: false,
      modelGroupBinding: null,
    })),
    getSessionAgentSwitchIntent: vi.fn(async () => null),
  };
  const basePostSettleSync = new Function(
    'remoteSessionStore',
    'getMobileAuthOwner',
    'refreshAuthoritativeSessionModelState',
    'maker',
    'sessionMetaWriteGuard',
    'sessionPendingWrites', 'sessionMetaWriteQueue', 'SESSION_CONTROL_WRITES',
    'isMobileAuthOwnerCurrent',
    postSettleSyncJs,
  )(
    remoteSessionStore,
    getMobileAuthOwner,
    async (args: Parameters<typeof refreshAuthoritativeSessionModelState>[0]) => {
      await refreshAuthoritativeSessionModelState(args);
      refetchDone.resolve();
    },
    maker,
    sessionMetaWriteGuard,
    sessionPendingWrites, sessionMetaWriteQueue, SESSION_CONTROL_WRITES,
    isMobileAuthOwnerCurrent,
  );
  const requestPostSettleModelSync = vi.fn(basePostSettleSync);

  const pluginEnv = {
    canUseRemoteSessionControls: true,
    currentSession: initialSession,
    controlBusy: false,
    deviceId,
    isBoundByokRoute: () => false,
    boundByokEngines: [],
    isBoundByokSelectionAvailable: () => true,
    findPluginEngine: () => undefined,
    setError: vi.fn(),
    t: (key: string) => key,
    safetySwitchInFlightCountRef: { current: 0 }, modelPickSeqRef: { current: 0 },
    currentPluginEngineIsRemote: false,
    pluginEngineTask: false,
    isSamePluginEngineChoice,
    pluginEngineSwitchEligible: true,
    sessionAgentSwitchSupported: true,
    agentSwitchWriteSeqRef: { current: 0 },
    setControlBusy: vi.fn(),
    sessionMetaWriteGuard,
    sessionId,
    SESSION_MODEL_SELECTION_FIELDS,
    remoteSessionStore,
    sessionPendingWrites, sessionMetaWriteQueue, SESSION_CONTROL_WRITES,
    maker,
    isAgentSwitchSuperseded,
    reconcileFailedAgentSwitch,
    reconcileImmediateAgentSwitch,
    showTransientNotice: vi.fn(),
    noteSafetyRefusalModelSwitched: vi.fn(),
    formatRemoteError: (err: unknown) => String(err),
    parseAgentErrorCode: () => null,
    requestPostSettleModelSync,
    setSafetySwitchSettledSeq: vi.fn(),
    runControlAction: vi.fn(),
    isModelSetSuperseded,
  };
  const effortEnv = {
    controlBusy: false,
    canUseRemoteSessionControls: true,
    setControlBusy: vi.fn(),
    outboxConnectionDispatchBlocked: false,
    setError: vi.fn(),
    deviceId,
    sessionId,
    currentSession: initialSession,
    sessionPendingWrites, sessionMetaWriteQueue, SESSION_CONTROL_WRITES,
    sessionMetaWriteGuard,
    remoteSessionStore,
    recoverOptimisticControlPatch,
    maker,
    requestPostSettleModelSync,
    formatRemoteError: (err: unknown) => String(err),
  };

  try {
    const selectPlugin = new Function(...Object.keys(pluginEnv), pluginEngineJs)(...Object.values(pluginEnv));
    const runControl = new Function(...Object.keys(effortEnv), runControlActionJs)(...Object.values(effortEnv));

    const wideSwitch = selectPlugin({
      providerId: 'plugin-a',
      modelId: 'model-b',
      effort: 'high',
    });
    const narrowEffort = runControl(
      () => effortDeferred.promise,
      { effort: 'max' },
      { recover: 'refetch', protectModelSelection: true },
    );

    remoteSessionStore.applyRemotePush(deviceId, 'local-db:sessions:patched', {
      sessionId,
      patch: { agentKind: 'pi', model: 'model-c', providerId: 'p3' },
    });

    switchDeferred.resolve({ switched: true, deferred: false });
    expect(await wideSwitch).toBe(true);
    effortDeferred.resolve();
    expect(await narrowEffort).toBe(true);

    expect(requestPostSettleModelSync).toHaveBeenCalledTimes(1);
    await refetchDone.promise;
    expect(remoteSessionStore.getSessions().find((item) => item.id === sessionId)).toMatchObject({
      agentKind: 'pi',
      model: 'model-c',
      providerId: 'p3',
      effort: 'max',
      pluginEngineSwitchIntent: null,
    });

    requestPostSettleModelSync.mockClear();
    const firstSwitch = createDeferred<{ switched: boolean; deferred: boolean }>();
    const secondSwitch = createDeferred<{ switched: boolean; deferred: boolean }>();
    maker.switchSessionAgent
      .mockReturnValueOnce(firstSwitch.promise)
      .mockReturnValueOnce(secondSwitch.promise);
    const selectPlugin2 = new Function(...Object.keys(pluginEnv), pluginEngineJs)(
      ...Object.values({ ...pluginEnv, agentSwitchWriteSeqRef: { current: 0 } }),
    );
    const w1 = selectPlugin({ providerId: 'plugin-a', modelId: 'model-x' });
    const w2 = selectPlugin2({ providerId: 'plugin-b', modelId: 'model-y' });
    remoteSessionStore.applyRemotePush(deviceId, 'local-db:sessions:patched', {
      sessionId,
      patch: { agentKind: 'pi', model: 'model-z', providerId: 'p4' },
    });
    firstSwitch.resolve({ switched: true, deferred: false });
    expect(await w1).toBe(true);
    expect(requestPostSettleModelSync).not.toHaveBeenCalled();
    secondSwitch.resolve({ switched: true, deferred: false });
    expect(await w2).toBe(true);
    expect(requestPostSettleModelSync).toHaveBeenCalledTimes(1);
  } finally {
    remoteSessionStore.clear();
  }
});
