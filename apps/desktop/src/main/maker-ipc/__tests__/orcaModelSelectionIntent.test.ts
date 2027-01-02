import { assertStandardSpeedHonored } from '../pluginEngineSessionAdmission';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { applyPendingAgentSwitchIfIdle, createPendingAgentSwitchRegistry, isUserPendingAgentSwitchIntent, rememberExplicitAgentSelection, type MakerSessionAgentSwitchHandlerDeps, type PendingAgentSwitchIntent } from '../sessionAgentSwitchHandler';
import { parseOrcaRemoteLead } from '../../../shared/orcaRemoteWorker';
import { acquireSendToSessionLock, withSendToSessionLock } from '../sendToSessionLock';
import { takeOverLocalAgentVisibleSession } from '../../local-agent/visibleSessions';
import { effectiveSourceIdForModel, findCatalogModel, isModelSelectableForNewRoute, type ProviderView } from '@cindy/model-providers';
import { resolveSessionRuntimeAxes, acceptSessionRuntimeMutation, captureSessionRuntimeControlOwnerEpoch,
  sessionRuntimeControlOwnerEpochMatches, getSessionRuntimeControlSnapshot, remapSessionRuntimeProvider,
  clearSessionRuntimeControlState, applySessionRuntimeOverrideForStart } from '../sessionRuntimeControl';
import { resolveCatalogRuntimeAxes } from '../sessionControlRuntimeWriter';
import { isLocalWorkerAcpExit, LOCAL_WORKER_ACP_EXIT_REQUIRED } from '../sessionRuntimeHarnessSelection';
import { modelGroupCandidateKey } from '../../../shared/modelGroups';
import { parseScheduledModelBaseline } from '../../../shared/scheduledModelBaseline';
import { createScheduledModelScope, type ScheduledModelSelection } from '../scheduledModelSelection';
import { withScheduledModelDispatch } from '../../remote-agent/controller/scheduledModelDispatch';
import { dbToMakerEngineKind } from '../../../shared/agentKindConversion';
import { runProviderGroupBeforeSend } from '../imSessionBootstrap';
import { prepareImFreshStart } from '../imFreshStartPreparation';
import { resolveModelGroupWithRemoteRecheck } from '../../model-groups/remoteRecheckCore';

let source = ts.createSourceFile('register.ts', readFileSync(new URL('../register.ts', import.meta.url), 'utf8'),
  ts.ScriptTarget.Latest, true);
const branches: string[] = [];
const confirmationChecks: string[] = [];
let applySelectionAdapter = '';
let piWindowOverride = '';
let directSendAdapter = '';
let scheduledAccountPreparation = '';
let scheduledExecutionSelection = '';
let subscriptionRuntimeRead = '';
let subscriptionRouteMove = '';
let directSendEntry = '';
let archivedAdmission = '';
let terminalGuard = '';
let codexReselectionAdmission = '';
let stageAxisAdapter = '';
let scheduledAxisAdapter = '';
let workerRuntimeAdapter = '';
let pendingSelectionStage = '';
function visit(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'stagePendingSelection' && node.initializer) {
    pendingSelectionStage = `const stagePendingSelection = ${node.initializer.getText(source)};`;
  }
  if (ts.isFunctionDeclaration(node) && node.name?.text === 'readSubscriptionRuntimeSession') {
    subscriptionRuntimeRead = node.getText(source);
  }
  if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'subscriptionAccountRecoveryDeps') {
    const expression = ts.isSatisfiesExpression(node.initializer!) ? node.initializer.expression : node.initializer;
    if (expression && ts.isObjectLiteralExpression(expression)) {
      const move = expression.properties.find(prop => ts.isPropertyAssignment(prop) && prop.name.getText(source) === 'moveRoute');
      if (move && ts.isPropertyAssignment(move)) subscriptionRouteMove = move.initializer.getText(source);
    }
  }
  if (ts.isFunctionDeclaration(node) && node.name?.text === 'acquirePendingAgentSwitchForDirectSend' && node.body) {
    directSendEntry = node.getText(source).replace(/^export /, '');
  }
  if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'updateSavedScheduledAxis') {
    scheduledAxisAdapter = node.initializer!.getText(source);
  }
  if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'resolveScheduledExecutionSelection') {
    scheduledExecutionSelection = node.initializer!.getText(source);
  }
  if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'stagePendingUserRuntimeAxis') {
    stageAxisAdapter = node.initializer!.getText(source);
  }
  if (ts.isBinaryExpression(node) && node.left.getText(source) === 'pendingAgentSwitchApplyHolder') {
    directSendAdapter = node.right.getText(source);
  }
  if (ts.isBinaryExpression(node) && node.left.getText(source) === 'scheduledSessionBootstrapHolder'
    && ts.isCallExpression(node.right)) {
    scheduledAccountPreparation = node.right.arguments[1]!.getText(source);
  }
  if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'canStageArchivedSelection') {
    archivedAdmission = node.initializer!.getText(source);
  }
  if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'reselectBuiltinCodexSource' && node.initializer) {
    codexReselectionAdmission = node.initializer.getText(source);
  }
  if (ts.isIfStatement(node) && node.expression.getText(source) === "runtimeStatus.status !== 'active' && !canStageArchivedSelection") {
    terminalGuard = node.getText(source);
  }
  if (ts.isPropertyAssignment(node)) {
    if (node.name.getText(source) === 'setWorkerRuntime') workerRuntimeAdapter = node.initializer.getText(source);
    if (node.name.getText(source) === 'confirmedTargetPressure' && node.initializer.getText(source).includes('localWindowRebuild')) {
      confirmationChecks.push(node.initializer.getText(source));
    }
  }
  if (ts.isIfStatement(node) && node.expression.getText(source).includes('!internalOptions.applyingUserSelectionOnSend')
    && (node.thenStatement.getText(source).includes('pendingUntilSend: true')
      || node.thenStatement.getText(source).includes('return stagePendingSelection()'))) {
    branches.push(node.thenStatement.getText(source).includes('return stagePendingSelection()')
      ? `${pendingSelectionStage}\n${node.getText(source)}` : node.getText(source));
  }
  if (ts.isIfStatement(node) && node.thenStatement.getText(source).includes('targetContextWindow = confirmedContextWindow ?? targetContextWindow')) {
    piWindowOverride = node.getText(source);
  }
  ts.forEachChild(node, visit);
}
visit(source);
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
applySelectionAdapter = landingSelectionAdapter();
source = ts.createSourceFile('agentDeviceRuntimeSelection.ts',
  readFileSync(new URL('../agentDeviceRuntimeSelection.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
visit(source);
source = ts.createSourceFile('sessionRuntimeSelectionApply.ts',
  readFileSync(new URL('../sessionRuntimeSelectionApply.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
visit(source);
source = ts.createSourceFile('sessionRuntimeAxisSettings.ts',
  readFileSync(new URL('../sessionRuntimeAxisSettings.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
visit(source);
const remoteLead = { leadDeviceId: 'lead-device', leadSessionId: 'lead-session', workerLabel: 'worker' };
const orcaIdentities = [
  { orcaRole: 'lead' },
  { orcaRole: 'worker' },
  { orcaRole: null, orcaRemoteLead: JSON.stringify(remoteLead) },
];

function compile(expression: string, bindings: Record<string, unknown>) {
  const js = ts.transpileModule(`return ${expression};`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const context = {
    readDeviceLinkModelSelectionOrigin: () => undefined,
    isProviderShareAgentDeviceId: () => false,
    getSessionRowSnapshotStrict: async () => null,
    runDesktopModelGroupBeforeSend: async () => ({ switched: false }),
    runProviderGroupBeforeSend,
    prepareImFreshStart,
    resolveModelGroupWithRemoteRecheck,
    providerGroupService: null,
    dbToMakerEngineKind,
    log: { warn: vi.fn() },
    withScheduledModelDispatch,
    ...bindings,
  };
  return new Function(...Object.keys(context), js)(...Object.values(context));
}

function axisCatalogBindings(row: object = {}) {
  const models = ['target', 'new'].map(id => ({ id, name: id, mode: 'chat', efforts: ['low', 'high'], defaultEffort: 'low', supportsFastMode: true }));
  const providers = [{ id: 'provider', connected: true, agents: ['codex', 'pi'], routing: { codex: {}, pi: {} },
    models: { codex: models, pi: models } }] as unknown as ProviderView[];
  return {
    effectiveSourceIdForModel, findCatalogModel, resolveSessionRuntimeAxes, assertStandardSpeedHonored,
    getActiveCatalog: () => ({}),
    getDesktopProviderService: () => ({ listProviders: async () => providers }),
    readUsableAgentDeviceProviders: vi.fn(async () => providers),
    agentSwitchDeps: { getSessionRow: async () => row },
    throwIpcError: (code: string, message: string) => { throw new Error(`[${code}] ${message}`); },
  };
}

it('lets the Desktop Lead stage a local ACP exit with its current authority and generation', async () => {
  const assertCurrent = vi.fn(async () => {});
  const current = { agentKind: 'acp', model: 'fixture-acp-model' };
  const next = { agentKind: 'pi', model: 'target' };
  const receipt = { ok: true, status: 'deferred', effectiveBoundary: 'next_send', generation: 2,
    effectiveProfile: current, pendingMutation: { generation: 2, source: 'agent', profile: next } };
  const write = vi.fn(async () => receipt);
  const setWorkerRuntime = compile(workerRuntimeAdapter, {
    captureOrcaTaskAuthority: async () => ({ assertCurrent }),
    orcaTeamService: { resolveWorkerSession: async () => ({ ok: true, sessionId: 'worker-s1', workerId: 'w1' }) },
    orcaRemoteWorkersForHost: undefined,
    getSessionRowSnapshot: async () => current,
    getSessionRuntimeControlSnapshot: () => ({ generation: 1 }),
    sessionRuntimeGenerationMatches: (_id: string, generation: number) => generation === 1,
    getSelfDeviceId: () => 'desktop',
    isLocalWorkerAcpExit, LOCAL_WORKER_ACP_EXIT_REQUIRED,
    sessionControlService: { setSessionRuntime: write },
  });
  const worker = { callerLeadSessionId: 'lead', workerId: 'w1' };
  const target = { harness: 'pi', model: 'target' };
  for (const patch of [{ model: 'target' }, { ...target, agentDeviceId: 'remote' }]) {
    expect(await setWorkerRuntime({ ...worker, patch })).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
  }
  expect(await setWorkerRuntime({ ...worker, expectedGeneration: 0, patch: target }))
    .toMatchObject({ ok: false, errorCode: 'CONFLICT' });
  expect(write).not.toHaveBeenCalled();

  expect(await setWorkerRuntime({ ...worker, patch: { ...target, agentDeviceId: 'desktop' } }))
    .toEqual({ ...receipt, workerId: 'w1', sessionId: 'worker-s1' });
  expect(write).toHaveBeenCalledExactlyOnceWith({
    targetSessionId: 'worker-s1', expectedGeneration: 1, beforeMutation: assertCurrent,
    patch: { ...target, agentDeviceId: null },
  });
});

describe('Worker model-group account handoff', () => {
  function setup() {
    const settleAppliedModelChoice = vi.fn();
    const performSessionAgentSwitch = vi.fn(async () => ({ switched: true }));
    const keepSessionTaskChoice = vi.fn();
    const bindModelGroupSession = vi.fn();
    const readChoice = vi.fn(async () => ({ choice: { kind: 'applied' } }));
    const setWorkerRuntime = compile(workerRuntimeAdapter, {
      ...axisCatalogBindings(),
      captureOrcaTaskAuthority: async () => ({ assertCurrent: async () => {} }),
      orcaTeamService: { resolveWorkerSession: async () => ({ ok: true, sessionId: 'worker-s1', workerId: 'w1' }) },
      orcaRemoteWorkersForHost: undefined,
      getSessionRowSnapshot: async () => ({ agentKind: 'codex' }),
      getSessionRuntimeControlSnapshot: () => ({ generation: 1 }),
      sessionRuntimeGenerationMatches: () => true,
      refreshAutoModelGroupRoutes: async () => {},
      desktopModelGroupRuntime: { resolver: { resolve: async () => ({ outcome: 'routed', route: {
        agentKind: 'codex', model: 'target', providerId: 'provider', accountId: 'next', effort: 'high',
      } }) } },
      withSendToSessionLock, readSessionBoundSubscriptionAccount: () => 'previous',
      getMaker: () => ({ getSession: () => undefined }), isSessionInTurn: () => false,
      modelChoiceStore: { read: readChoice }, settleAppliedModelChoice,
      resolveCatalogRuntimeAxes, modelGroupCandidateKey, performSessionAgentSwitch,
      routedLocalAccountStep: vi.fn(), keepSessionTaskChoice, bindModelGroupSession,
      recordUserSessionRuntimeMutation: () => 2,
    });
    return { setWorkerRuntime, readChoice, settleAppliedModelChoice, performSessionAgentSwitch, keepSessionTaskChoice, bindModelGroupSession };
  }

  it.each([
    { axes: { effort: 'max' }, reason: 'effort-unavailable' },
    { axes: { fastMode: 'ultrafast' }, reason: 'fast-unavailable' },
  ])('rejects $reason before touching the old choice or starting a handoff', async ({ axes, reason }) => {
    const h = setup();
    expect(await h.setWorkerRuntime({ callerLeadSessionId: 'lead', workerId: 'w1', patch: { modelGroup: 'group', ...axes } }))
      .toEqual({ ok: false, errorCode: 'INVALID_ARGS', message: `target model runtime axes unavailable: ${reason}` });
    expect(h.readChoice).not.toHaveBeenCalled();
    expect(h.performSessionAgentSwitch).not.toHaveBeenCalled();
    expect(h.bindModelGroupSession).not.toHaveBeenCalled();
  });

  it('reports the same explicit axes it passes to the account handoff', async () => {
    const h = setup();
    const axes = { effort: 'low', fastMode: false };
    expect(await h.setWorkerRuntime({ callerLeadSessionId: 'lead', workerId: 'w1', patch: { modelGroup: 'group', ...axes } }))
      .toMatchObject({ ok: true, status: 'applied', effectiveProfile: axes });
    expect(h.performSessionAgentSwitch).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.objectContaining(axes));
    expect(h.settleAppliedModelChoice).toHaveBeenCalledExactlyOnceWith('worker-s1');
    expect(h.keepSessionTaskChoice).toHaveBeenCalledOnce();
  });

  it('rechecks remote sources before failing a worker model-group switch', async () => {
    let remoteReady = false;
    const refreshAutoModelGroupRoutes = vi.fn(async (options?: { waitRemote?: boolean; forceRemote?: boolean }) => {
      if (options?.forceRemote) remoteReady = true;
    });
    const resolve = vi.fn(async () => (remoteReady
      ? { outcome: 'routed' as const, route: { agentKind: 'codex' as const, model: 'target', providerId: 'provider', accountId: 'next', effort: 'high' } }
      : { outcome: 'unavailable' as const, groupName: 'group', trace: [{
          agentKind: 'codex' as const, providerId: 'remote', model: 'target', agentDeviceId: 'studio', state: 'skipped' as const, why: 'unavailable' as const,
        }] }));
    const performSessionAgentSwitch = vi.fn(async () => ({ switched: true }));
    const settleAppliedModelChoice = vi.fn();
    const keepSessionTaskChoice = vi.fn();
    const bindModelGroupSession = vi.fn();
    const setWorkerRuntime = compile(workerRuntimeAdapter, {
      ...axisCatalogBindings(),
      captureOrcaTaskAuthority: async () => ({ assertCurrent: async () => {} }),
      orcaTeamService: { resolveWorkerSession: async () => ({ ok: true, sessionId: 'worker-s1', workerId: 'w1' }) },
      orcaRemoteWorkersForHost: undefined,
      getSessionRowSnapshot: async () => ({ agentKind: 'codex' }),
      getSessionRuntimeControlSnapshot: () => ({ generation: 1 }),
      sessionRuntimeGenerationMatches: () => true,
      refreshAutoModelGroupRoutes,
      desktopModelGroupRuntime: { resolver: { resolve }, refreshAutoModelGroupRoutes },
      withSendToSessionLock, readSessionBoundSubscriptionAccount: () => 'previous',
      getMaker: () => ({ getSession: () => undefined }), isSessionInTurn: () => false,
      modelChoiceStore: { read: async () => ({ choice: { kind: 'applied' } }) }, settleAppliedModelChoice,
      resolveCatalogRuntimeAxes, modelGroupCandidateKey, performSessionAgentSwitch,
      routedLocalAccountStep: vi.fn(), keepSessionTaskChoice, bindModelGroupSession,
      recordUserSessionRuntimeMutation: () => 2,
    });
    expect(await setWorkerRuntime({ callerLeadSessionId: 'lead', workerId: 'w1', patch: { modelGroup: 'group' } }))
      .toMatchObject({ ok: true, status: 'applied', modelGroup: 'group' });
    expect(refreshAutoModelGroupRoutes).toHaveBeenCalledWith({ waitRemote: true, forceRemote: true });
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(performSessionAgentSwitch).toHaveBeenCalledOnce();
  });
});

describe('owner settings during an automatic turn', () => {
  it.each([{ effort: 'high' as const }, { fastMode: true }])('saves %j against the owner model', async (patch) => {
    const baseline = { scopeId: 'run', agentKind: 'codex', model: 'target', providerId: 'provider',
      effort: 'low', fastMode: false };
    const updateScheduledPreference = vi.fn(async () => {});
    const assertCurrent = vi.fn();
    const query = { from: () => query, where: () => query, limit: async () => [{ baseline: JSON.stringify(baseline) }] };
    const update = compile(scheduledAxisAdapter, {
      ...axisCatalogBindings(), parseScheduledModelBaseline,
      getDbClient: () => ({ drizzle: { select: () => query } }),
      sessions: {}, eq: vi.fn(), updateScheduledPreference,
    });
    expect(await update('s1', patch, assertCurrent)).toBe(true);
    expect(assertCurrent).toHaveBeenCalledOnce();
    expect(updateScheduledPreference).toHaveBeenCalledExactlyOnceWith('s1', patch);
  });

  it('updates effort and admits speed against a saved plugin-engine baseline', async () => {
    const baseline = { scopeId: 'run', agentKind: 'acp', model: 'gemini-4', providerId: 'acp-plugin:agy:agy',
      effort: 'low', fastMode: false };
    const updateScheduledPreference = vi.fn(async () => {});
    const assertCurrent = vi.fn();
    const query = { from: () => query, where: () => query, limit: async () => [{ baseline: JSON.stringify(baseline) }] };
    const update = compile(scheduledAxisAdapter, {
      ...axisCatalogBindings(), parseScheduledModelBaseline,
      getDbClient: () => ({ drizzle: { select: () => query } }),
      sessions: {}, eq: vi.fn(), updateScheduledPreference,
      admitPluginEngineTarget: (target: { effort?: unknown; fastMode?: unknown }) => {
        if (target.fastMode === true) throw new Error('[ACP_SPEED_UNAVAILABLE] not offered');
        return { effort: target.effort === 'high' ? 'high' : '', fastMode: target.fastMode ?? false };
      },
    });
    expect(await update('s1', { effort: 'high' }, assertCurrent)).toBe(true);
    expect(assertCurrent).toHaveBeenCalledOnce();
    expect(updateScheduledPreference).toHaveBeenCalledExactlyOnceWith('s1', { effort: 'high' });
    await expect(update('s1', { fastMode: true }, assertCurrent)).rejects.toThrow('[ACP_SPEED_UNAVAILABLE]');
    expect(updateScheduledPreference).toHaveBeenCalledOnce();
    expect(await update('s1', { fastMode: 'ultrafast' }, assertCurrent)).toBe(true);
    expect(updateScheduledPreference).toHaveBeenLastCalledWith('s1', { fastMode: 'ultrafast' });
    expect(await update('s1', { fastMode: false }, assertCurrent)).toBe(true);
    expect(updateScheduledPreference).toHaveBeenLastCalledWith('s1', { fastMode: false });
  });

  it('admits effort updates against a remote plugin-engine baseline and pending switch via remote admission', async () => {
    const baseline = { scopeId: 'run', agentKind: 'acp', agentDeviceId: 'studio', model: 'gemini-4',
      providerId: 'acp-plugin:agy:agy', effort: 'low', fastMode: false };
    const updateScheduledPreference = vi.fn(async () => {});
    const admitPluginEngineTarget = vi.fn(() => { throw new Error('local plugin missing'); });
    const admitRemotePluginEngineTarget = vi.fn(async (_deviceId: string, target: { effort?: unknown }) => ({
      effort: target.effort === 'high' ? 'high' : '',
    }));
    const query = { from: () => query, where: () => query, limit: async () => [{ baseline: JSON.stringify(baseline) }] };
    const update = compile(scheduledAxisAdapter, {
      ...axisCatalogBindings(), parseScheduledModelBaseline,
      getDbClient: () => ({ drizzle: { select: () => query } }),
      sessions: {}, eq: vi.fn(), updateScheduledPreference,
      admitPluginEngineTarget, admitRemotePluginEngineTarget,
    });
    expect(await update('s1', { effort: 'high' }, vi.fn())).toBe(true);
    expect(admitRemotePluginEngineTarget).toHaveBeenCalledWith('studio', expect.objectContaining({
      providerId: 'acp-plugin:agy:agy', model: 'gemini-4', effort: 'high',
    }));
    expect(admitPluginEngineTarget).not.toHaveBeenCalled();
    expect(updateScheduledPreference).toHaveBeenCalledExactlyOnceWith('s1', { effort: 'high' });

    const pending = createPendingAgentSwitchRegistry();
    const intent = {
      targetAgentKind: 'acp',
      targetAgentDeviceId: 'studio',
      model: 'gemini-4',
      providerId: 'acp-plugin:agy:agy',
      effort: 'low',
      fastMode: false,
    } as PendingAgentSwitchIntent;
    pending.set('s1', intent);
    const bindings = axisCatalogBindings({ agentDeviceId: null });
    const stage = compile(stageAxisAdapter, {
      ...bindings,
      agentSwitchPending: pending,
      agentSwitchDeps: {
        ...bindings.agentSwitchDeps,
        admitPluginEngineTarget,
        admitRemotePluginEngineTarget,
        onPendingSwitchChanged: vi.fn(),
      },
      persistSessionFields: vi.fn(),
      projectPendingAgentSwitchIntent: (value: unknown) => value,
      wakeSessionInputAfterCredentialSwitch: vi.fn(),
    });
    await expect(stage('s1', intent, { effort: 'high' }, vi.fn())).resolves.toMatchObject({ pendingUntilSend: true });
    expect(admitRemotePluginEngineTarget).toHaveBeenCalledTimes(2);
    expect(admitPluginEngineTarget).not.toHaveBeenCalled();
    expect(pending.get('s1')).toMatchObject({ effort: 'high', targetAgentDeviceId: 'studio' });
  });
});

describe('pending target axis admission', () => {
  const routes = ['cross-engine', 'remote', 'remote-same-agent', 'inherited-remote', 'return-local', 'recovery'] as const;
  it.each(routes.flatMap(route => ['effort', 'fastMode'].map(axis => ({ route, axis }))))(
    'rejects stale $axis for $route without changing intent or DB', async ({ route, axis }) => {
      const row = { agentDeviceId: route === 'inherited-remote' || route === 'remote-same-agent' || route === 'return-local' ? 'old-device' : null };
      const bindings = axisCatalogBindings(row);
      const providers = [{ id: 'provider', connected: true, models: { pi: [{ id: 'target', efforts: ['low'], defaultEffort: 'low', supportsFastMode: false }] } }] as unknown as ProviderView[];
      bindings.getDesktopProviderService = () => ({ listProviders: async () => providers });
      bindings.readUsableAgentDeviceProviders.mockResolvedValue(providers);
      const pending = createPendingAgentSwitchRegistry();
      const intent = { targetAgentKind: 'pi', model: 'target', providerId: 'provider', effort: 'low', fastMode: false,
        confirmedContextWindow: 200000,
        ...(route === 'remote' ? { targetAgentDeviceId: 'target-device' } : {}),
        ...(route === 'remote-same-agent' ? { sameAgentSelection: true } : {}),
        ...(route === 'return-local' ? { targetAgentDeviceId: null } : {}),
        ...(route === 'recovery' ? { resumeFallbackRecovery: { boundaryClientId: 'boundary' } } : {}),
      } as PendingAgentSwitchIntent;
      pending.set('s1', intent);
      const persist = vi.fn();
      const changed = vi.fn();
      const stage = compile(stageAxisAdapter, { ...bindings, agentSwitchPending: pending,
        agentSwitchDeps: { ...bindings.agentSwitchDeps, onPendingSwitchChanged: changed,
          selectSameAgentModel: vi.fn(async () => ({ deferred: true })) },
        persistSessionFields: persist, projectPendingAgentSwitchIntent: (value: unknown) => value,
        wakeSessionInputAfterCredentialSwitch: vi.fn() });
      await expect(stage('s1', intent, axis === 'effort' ? { effort: 'xhigh' } : { fastMode: true }, vi.fn()))
        .rejects.toThrow('INVALID_PARAMS');
      expect(pending.get('s1')).toBe(intent);
      expect(persist).not.toHaveBeenCalled();
      expect(changed).not.toHaveBeenCalled();
      const device = route === 'remote' ? 'target-device' : route === 'inherited-remote' || route === 'remote-same-agent' ? 'old-device' : null;
      if (device) expect(bindings.readUsableAgentDeviceProviders).toHaveBeenCalledWith(device, 'pi', 'target', 'provider');
      else expect(bindings.readUsableAgentDeviceProviders).not.toHaveBeenCalled();
    });

  it.each(['valid', 'owner-changed', 'catalog-failed'] as const)('uses the target device catalog and preserves the route: %s', async mode => {
    const bindings = axisCatalogBindings();
    const localRead = vi.fn(async () => []);
    bindings.getDesktopProviderService = () => ({ listProviders: localRead });
    if (mode === 'catalog-failed') bindings.readUsableAgentDeviceProviders.mockRejectedValue(new Error('device unavailable'));
    const pending = createPendingAgentSwitchRegistry();
    const intent = { targetAgentKind: 'pi', model: 'target', providerId: 'provider', effort: 'low', fastMode: false,
      targetAgentDeviceId: 'target-device', confirmedContextWindow: 200000 } as PendingAgentSwitchIntent;
    pending.set('s1', intent);
    const stage = compile(stageAxisAdapter, { ...bindings, agentSwitchPending: pending,
      projectPendingAgentSwitchIntent: (value: unknown) => value, wakeSessionInputAfterCredentialSwitch: vi.fn() });
    const assertCurrent = () => { if (mode === 'owner-changed') throw new Error('owner changed'); };
    const result = stage('s1', intent, { effort: 'high', fastMode: true }, assertCurrent);
    if (mode === 'valid') {
      await expect(result).resolves.toMatchObject({ pendingUntilSend: true });
      expect(pending.get('s1')).toEqual({ ...intent, effort: 'high', fastMode: true });
    } else {
      await expect(result).rejects.toThrow(mode === 'owner-changed' ? 'owner changed' : 'device unavailable');
      expect(pending.get('s1')).toBe(intent);
    }
    expect(localRead).not.toHaveBeenCalled();
  });
});

describe('complete selection commit boundaries', () => {
  it.each(['saved-alias', 'temporary-alias'] as const)('hands off the effective route and preserves preferences (%s)', async mode => {
    const id = 'runtime-account-' + mode;
    const saved = { status: 'active', agentKind: 'codex', model: 'saved-model',
      providerId: mode === 'saved-alias' ? 'openai-old' : 'saved-provider', agentDeviceId: null };
    const profile = { agentKind: 'codex' as const, providerId: 'openai-old', model: 'effective-model',
      effort: 'max' as const, fastMode: 'ultrafast' as const, agentDeviceId: null };
    acceptSessionRuntimeMutation({ sessionId: id, source: 'agent', profile, deferred: false });
    const persist = vi.fn(async (_id: string, patch: object) => Object.assign(saved, patch));
    const setProvider = vi.fn();
    const bindings = { getSessionRowSnapshotStrict: async () => ({ ...saved }), dbToMakerEngineKind: (kind: string) => kind,
      captureSessionRuntimeControlOwnerEpoch, sessionRuntimeControlOwnerEpochMatches, getSessionRuntimeControlSnapshot,
      remapSessionRuntimeProvider, persistSessionFields: persist, setSessionProvider: setProvider };
    try {
      const read = compile(subscriptionRuntimeRead, bindings);
      expect(await read(id)).toMatchObject({ providerId: 'openai-old', model: 'effective-model' });
      const move = compile(subscriptionRouteMove, bindings);
      await move(id, 'openai', vi.fn(), 'openai-old');
      expect(saved).toMatchObject({ model: 'saved-model', providerId: mode === 'saved-alias' ? 'openai' : 'saved-provider' });
      expect(persist).toHaveBeenCalledTimes(mode === 'saved-alias' ? 1 : 0);
      expect(setProvider).toHaveBeenCalledWith(id, 'openai');
      const started: Parameters<typeof applySessionRuntimeOverrideForStart>[0] = { ...saved, id } as never;
      expect(applySessionRuntimeOverrideForStart(started, false)).toEqual(getSessionRuntimeControlSnapshot(id).effectiveOverride);
      expect(started).toMatchObject({ ...profile, providerId: 'openai' });
      expect(readFileSync(new URL('../register.ts', import.meta.url), 'utf8'))
        .toContain('const runtimeOverride = applySessionRuntimeOverrideForStart(o, groupDecidesSource);');
      expect(await read(id)).toMatchObject({ model: 'effective-model', providerId: 'openai' });
    } finally { clearSessionRuntimeControlState(id); }
  });

  it.each([
    [null, 'openai', 'openai-old'], ['executor', 'openai', 'openai-old'],
    [null, 'openai-sub-target', 'openai-old'], ['executor', 'openai-sub-target', 'openai-old'],
    [null, 'openai-sub-target', 'openai-sub-original'], ['executor', 'openai-sub-target', 'openai-sub-original'],
  ] as const)('retains an already migrated task on the next fire (%s, %s, %s)', async (device, target, original) => {
    const saved = { agentKind: 'codex', model: 'gpt-5', providerId: original,
      effort: 'high', fastMode: false, agentDeviceId: device } as ScheduledModelSelection;
    let row = { ...saved };
    const applied: string[] = [];
    const resolveExecution = compile(scheduledExecutionSelection, {
      getSessionRowSnapshotStrict: async () => row, dbToMakerEngineKind: (kind: string) => kind,
      isProviderShareAgentDeviceId: () => false, readMergedProviderAccount: () => 'account-a',
      resolveSubscriptionPoolProviderRef: () => ({ kind: 'openai' }), accountProviderId: () => target,
      readAccountBinding: () => undefined,
      legacyCodexAccountCanRun: () => true, findCatalogModel, isModelSelectableForNewRoute,
      readDeviceProviderViews: async () => [{ id: original, subscriptionPoolAlias: true,
        ...(target === 'openai' ? {} : { subscriptionPoolTarget: target }),
        models: { codex: [{ id: 'gpt-5', mode: 'chat' }] } }], remoteBackgroundInvoke: vi.fn(),
    });
    const applyProfile = async (_id: string, choice: ScheduledModelSelection) => {
      const resolved = await resolveExecution(_id, choice);
      applied.push(resolved.providerId!); row = { ...resolved }; return resolved;
    };
    let baseline: string | null = null;
    const scope = createScheduledModelScope({ createId: () => 'owner-baseline', isBusy: () => false,
      read: async () => ({ profile: row, baseline }),
      write: async (_id, next, _revision, _expected, restored) => {
        baseline = next ? JSON.stringify(next) : null;
        if (restored) row = { ...restored };
      }, apply: applyProfile,
    });
    const adapter = compile(directSendAdapter, {
      takeOverLocalAgentVisibleSession, acquireSendToSessionLock, agentSwitchPending: new Map(),
      isUserPendingAgentSwitchIntent, scheduledModelScope: scope,
      reconcileBotModelRoute: vi.fn(), applyPendingAgentSwitchIfIdle: vi.fn(), agentSwitchDeps: {},
      replayPendingSessionContextWindowBudgetUnderLock: vi.fn(),
      getSessionRowSnapshotStrict: async () => row,
      applyScheduledProfile: applyProfile,
      prepareUnhealthySessionForSend: async () => {
        if (applied.length !== 1) return false;
        row = { ...row, providerId: target }; return true;
      },
    });
    for (let fire = 0; fire < 2; fire++) {
      const lease = await adapter('scheduled-repeat', undefined, saved);
      try { expect(lease.selection.providerId).toBe(target); }
      finally { lease.release(); }
    }
    expect(applied).toEqual([original, target]);
    await scope.restore('scheduled-repeat');
    expect(baseline).toBeNull();
    expect(row).toMatchObject({ ...saved, providerId: target });
    expect(applied).toEqual([original, target, target]);
    expect(saved.providerId).toBe(original);
  });

  it.each(['local-model-disabled', 'local-restored', 'local-wrong-target', 'remote-model-revoked', 'remote-not-alias', 'remote-wrong-target', 'remote-missing-target'] as const)(
    'retains original admission when a saved alias cannot follow the migrated task (%s)', async mode => {
      const device = mode.startsWith('local-') ? null : 'executor';
      const selection = { agentKind: 'codex', model: 'gpt-5', providerId: 'openai-old', agentDeviceId: device };
      const resolve = compile(scheduledExecutionSelection, {
        getSessionRowSnapshotStrict: async () => ({ ...selection, providerId: 'openai-sub-target' }),
        dbToMakerEngineKind: (kind: string) => kind, isProviderShareAgentDeviceId: () => false,
        readMergedProviderAccount: () => (mode === 'local-restored' ? undefined : 'account-a'),
        resolveSubscriptionPoolProviderRef: () => ({ kind: 'openai' }),
        accountProviderId: () => mode === 'local-wrong-target' ? 'different-target' : 'openai-sub-target',
        readAccountBinding: () => undefined,
        legacyCodexAccountCanRun: () => mode !== 'local-model-disabled',
        readDeviceProviderViews: async () => [{ id: 'openai-old', subscriptionPoolAlias: mode !== 'remote-not-alias',
          subscriptionPoolTarget: mode === 'remote-missing-target' ? undefined : mode === 'remote-wrong-target' ? 'different-target' : 'openai-sub-target',
          models: { codex: mode === 'remote-model-revoked' ? [] : [{ id: 'gpt-5', mode: 'chat' }] } }],
        remoteBackgroundInvoke: vi.fn(), findCatalogModel, isModelSelectableForNewRoute,
      });
      expect(await resolve('migrated', selection)).toBe(selection);
    });

  it.each([
    ['cross-engine-baseline', { agentKind: 'claude-code', providerId: 'anthropic', agentDeviceId: null }, 'openai-sub-target', { accountId: 'account-b', via: 'openai-sub-target' }, 'openai-sub-target'],
    ['stuck-on-alias', { agentKind: 'codex', providerId: 'openai-old', agentDeviceId: null }, 'openai-sub-target', { accountId: 'account-b', via: 'openai-sub-target' }, 'openai-sub-target'],
    ['builtin-target-default-via', { agentKind: 'claude-code', providerId: 'anthropic', agentDeviceId: null }, 'openai', { accountId: 'account-b' }, 'openai'],
    ['unmigrated-alias-binding', { agentKind: 'claude-code', providerId: 'anthropic', agentDeviceId: null }, 'openai-sub-target', { accountId: 'account-a', via: 'openai-old' }, 'openai-old'],
    ['moved-bound-account', { agentKind: 'claude-code', providerId: 'anthropic', agentDeviceId: null }, 'openai-sub-target', { accountId: 'account-moved', via: 'openai-sub-target' }, 'openai-old'],
    ['model-disabled', { agentKind: 'claude-code', providerId: 'anthropic', agentDeviceId: null }, 'openai-sub-target', { accountId: 'account-b', via: 'openai-sub-target' }, 'openai-old'],
  ] as const)('resolves migrated local alias across baseline switches (%s)', async (mode, row, target, binding, expectedProvider) => {
    const selection: ScheduledModelSelection = { agentKind: 'codex', model: 'gpt-5', providerId: 'openai-old', effort: 'high', fastMode: false, agentDeviceId: null };
    const resolve = compile(scheduledExecutionSelection, {
      getSessionRowSnapshotStrict: async () => row,
      dbToMakerEngineKind: (kind: string) => kind, isProviderShareAgentDeviceId: () => false,
      readMergedProviderAccount: () => 'account-a',
      resolveSubscriptionPoolProviderRef: () => ({ kind: 'openai' }),
      accountProviderId: (_kind: string, id: string) => (id === 'account-moved' ? 'different-target' : target),
      readAccountBinding: (key: string, kind: string) => (key === 'task:s1' && kind === 'openai' ? binding : undefined),
      legacyCodexAccountCanRun: () => mode !== 'model-disabled',
    });
    const resolved = await resolve('s1', selection);
    expect(resolved.providerId).toBe(expectedProvider);
  });

  it.each(['fresh-blocked', 'fresh-healthy', 'existing-blocked'] as const)(
    'prepares only the current scheduled startup source (%s)', async mode => {
      const saved = { id: 'new-fire-id', agentKind: 'codex', model: 'gpt-5', providerId: 'openai-old' };
      const options = { ...saved };
      let row = mode === 'existing-blocked' ? { ...saved } : null;
      const assertCurrent = vi.fn();
      const failover = vi.fn(async (id: string, deps: { readSession(id: string): Promise<Record<string, unknown>>;
        moveRoute(id: string, provider: string, assert: () => void): Promise<void> }) => {
        expect(id).toBe(saved.id);
        expect(await deps.readSession(id)).toMatchObject({ providerId: 'openai-old', sdkSessionId: null });
        if (mode === 'fresh-healthy') return false;
        await deps.moveRoute(id, 'openai', assertCurrent);
        return true;
      });
      const prepareSaved = vi.fn(async () => { row = { ...saved, providerId: 'openai' }; return true; });
      const prepare = compile(scheduledAccountPreparation, {
        maker: { getSession: () => null }, getSessionRowSnapshotStrict: async () => row,
        prepareUnhealthySessionForSend: prepareSaved, remoteBackgroundInvoke: vi.fn(),
        prepareSubscriptionAccountForSend: vi.fn(async () => false), prepareSubscriptionAccountFailover: failover,
      });
      expect(await prepare(options, assertCurrent)).toBe(mode !== 'fresh-healthy');
      expect(options.providerId).toBe(mode === 'fresh-healthy' ? 'openai-old' : 'openai');
      expect(saved.providerId).toBe('openai-old');
      expect(prepareSaved).toHaveBeenCalledTimes(mode === 'existing-blocked' ? 1 : 0);
      expect(failover).toHaveBeenCalledTimes(mode === 'existing-blocked' ? 0 : 1);
    });

  it.each(['unchanged', 'recovered', 'provider-group'] as const)('returns the admitted automation route without changing its saved selection (%s)', async route => {
    const saved: ScheduledModelSelection = { agentKind: route === 'provider-group' ? 'acp' : 'codex', model: 'model',
      providerId: 'openai-old', effort: 'high', fastMode: false, agentDeviceId: 'executor' };
    let row = { ...saved, providerId: 'openai' };
    const beforeSend = vi.fn(async () => { row = { ...row, agentDeviceId: 'alternate-executor' }; });
    const adapter = compile(directSendAdapter, {
      takeOverLocalAgentVisibleSession, acquireSendToSessionLock,
      agentSwitchPending: new Map(), isUserPendingAgentSwitchIntent,
      scheduledModelScope: { begin: vi.fn() }, reconcileBotModelRoute: vi.fn(),
      applyPendingAgentSwitchIfIdle: vi.fn(), agentSwitchDeps: {},
      replayPendingSessionContextWindowBudgetUnderLock: vi.fn(),
      applyScheduledProfile: vi.fn(async (_id, selection) => selection),
      prepareUnhealthySessionForSend: vi.fn(async () => route === 'recovered'),
      getSessionRowSnapshotStrict: async () => row,
      providerGroupService: route === 'provider-group' ? { beforeSend } : null,
    });
    const lease = await adapter('scheduled-legacy', undefined, saved);
    try {
      expect(lease.selection).toEqual(route === 'unchanged' ? saved : row);
      expect(saved.providerId).toBe('openai-old');
      expect(saved.agentDeviceId).toBe('executor');
      expect(beforeSend).toHaveBeenCalledTimes(route === 'provider-group' ? 1 : 0);
    } finally { lease.release(); }
  });

  it.each(['explicit', 'legacy', 'ordinary'])('applies only the next send route (%s)', async route => {
    const owner: ScheduledModelSelection = {
      agentKind: 'codex', model: 'owner-model', providerId: 'provider', effort: 'high', fastMode: false,
    };
    const automatic = { ...owner, model: 'automatic-model' };
    let profile = owner;
    let baseline: string | null = null;
    const transitions: string[] = [];
    const apply = async (_id: string, next: ScheduledModelSelection) => {
      transitions.push(next.model);
      profile = next;
      return next;
    };
    const deps = {
      createId: () => 'saved-owner', read: async () => ({ profile, baseline }),
      write: async (_id: string, saved: unknown) => { baseline = saved ? JSON.stringify(saved) : null; },
      isBusy: () => false,
      apply: async (id: string, next: ScheduledModelSelection) => { await apply(id, next); },
    };
    await createScheduledModelScope(deps).begin('scheduled-task');
    profile = automatic;
    const recoverRenamedSessionModelOnSend = vi.fn(async () => {});
    const adapter = compile(directSendAdapter, {
      takeOverLocalAgentVisibleSession,
      scheduledModelScope: createScheduledModelScope(deps),
      acquireSendToSessionLock, agentSwitchPending: new Map(),
      isUserPendingAgentSwitchIntent, reconcileBotModelRoute: vi.fn(),
      applyPendingAgentSwitchIfIdle: vi.fn(), agentSwitchDeps: {},
      recoverRenamedSessionModelOnSend,
      applyScheduledProfile: apply, prepareUnhealthySessionForSend: vi.fn(async () => false),
      reconcileSessionContextWindowBudgetUnderLock: vi.fn(async () => {}),
      replayPendingSessionContextWindowBudgetUnderLock: vi.fn(async () => {}),
      appliedContextWindowBudgets: new Map<string, number | null>(),
      pendingSessionContextWindowBudgetReconciles: new Set<string>(),
    });
    const directSend = compile(directSendEntry, { pendingAgentSwitchApplyHolder: adapter });
    const lease = await directSend('scheduled-task', undefined,
      route === 'explicit' ? automatic : undefined, route === 'legacy');
    if (route === 'legacy') await apply('scheduled-task', automatic);
    if (typeof lease === 'function') lease();
    else lease.release();
    expect(transitions).toEqual([route === 'ordinary' ? owner.model : automatic.model]);
    expect(profile.model).toBe(route === 'ordinary' ? owner.model : automatic.model);
    expect(baseline === null).toBe(route === 'ordinary');
    expect(recoverRenamedSessionModelOnSend).toHaveBeenCalledTimes(route === 'ordinary' ? 1 : 0);

    if (route === 'ordinary') {
      const prepareSpy = vi.fn(async () => false);
      const skipAdapter = compile(directSendAdapter, {
        takeOverLocalAgentVisibleSession, scheduledModelScope: { restoreBeforeSend: vi.fn(async () => {}), begin: vi.fn() },
        acquireSendToSessionLock, agentSwitchPending: new Map(),
        isUserPendingAgentSwitchIntent, reconcileBotModelRoute: vi.fn(),
        applyPendingAgentSwitchIfIdle: vi.fn(), agentSwitchDeps: {},
        recoverRenamedSessionModelOnSend: vi.fn(),
        applyScheduledProfile: vi.fn(), prepareUnhealthySessionForSend: prepareSpy,
        replayPendingSessionContextWindowBudgetUnderLock: vi.fn(async () => {}),
        runDesktopModelGroupBeforeSend: vi.fn(async () => {}),
      });
      const skipDirectSend = compile(directSendEntry, { pendingAgentSwitchApplyHolder: skipAdapter });
      const skipLease = await skipDirectSend('retry-task', undefined, undefined, undefined, { skipPrepareUnhealthySession: true });
      if (typeof skipLease === 'function') skipLease();
      else skipLease.release();
      expect(prepareSpy).not.toHaveBeenCalled();
    }
  });

  it.each(['waiting', 'preparing'] as const)('cancels direct-send %s without leaking its route lease', async phase => {
    const id = `cancelled-direct-send-${phase}`;
    const release = phase === 'waiting' ? await acquireSendToSessionLock(id) : () => {};
    let finishPreparation!: () => void;
    const preparation = new Promise<void>(resolve => { finishPreparation = resolve; });
    let preparationEntered!: () => void;
    const entered = new Promise<void>(resolve => { preparationEntered = resolve; });
    const restore = vi.fn(async () => {});
    const rebuild = vi.fn(async () => {});
    const adapter = compile(directSendAdapter, {
      takeOverLocalAgentVisibleSession, acquireSendToSessionLock,
      scheduledModelScope: { restoreBeforeSend: restore }, agentSwitchPending: new Map(),
      isUserPendingAgentSwitchIntent, reconcileBotModelRoute: vi.fn(),
      applyPendingAgentSwitchIfIdle: rebuild, agentSwitchDeps: {},
      recoverRenamedSessionModelOnSend: vi.fn(),
      replayPendingSessionContextWindowBudgetUnderLock: vi.fn(),
      prepareUnhealthySessionForSend: vi.fn(async () => {
        if (phase === 'preparing') { preparationEntered(); await preparation; }
        return false;
      }),
    });
    const abort = new AbortController();
    let failure: unknown;
    const pending = adapter(id, abort.signal).catch((error: unknown) => { failure = error; });
    if (phase === 'preparing') await entered;
    else for (let n = 0; n < 10; n++) await Promise.resolve();
    abort.abort();
    finishPreparation();
    try {
      await vi.waitFor(() => expect(failure).toBe(abort.signal.reason));
      if (phase === 'waiting') {
        expect(restore).not.toHaveBeenCalled();
        expect(rebuild).not.toHaveBeenCalled();
      }
    } finally { release(); finishPreparation(); await pending; }
    await withSendToSessionLock(id, async () => {});
  });

  it('reads a picker intent staged while the direct send waits for the real route lock', async () => {
    const pending = createPendingAgentSwitchRegistry();
    let status = 'archived';
    let finishPicker!: () => void;
    let pickerStarted!: () => void;
    const started = new Promise<void>(resolve => { pickerStarted = resolve; });
    const picker = withSendToSessionLock('queued-picker', async () => {
      pickerStarted();
      await new Promise<void>(resolve => { finishPicker = resolve; });
      pending.set('queued-picker', { targetAgentKind: 'codex', model: 'new', providerId: null, sameAgentSelection: true });
    });
    await started;
    const selected = vi.fn(async () => {
      if (status !== 'active') throw new Error('archived selection applied');
      return {};
    });
    const deps = { pendingSwitches: pending, getLiveSession: () => null, selectSameAgentModel: selected,
      bootstrapSwitchedSession: vi.fn(), log: { warn: vi.fn() } } as unknown as MakerSessionAgentSwitchHandlerDeps;
    const directSend = compile(directSendAdapter, { agentSwitchPending: pending, acquireSendToSessionLock,
      takeOverLocalAgentVisibleSession,
      scheduledModelScope: { restoreBeforeSend: vi.fn(async () => {}) },
      restoreArchivedSessionForSend: async () => { status = 'active'; },
      reconcileBotModelRoute: vi.fn(), applyPendingAgentSwitchIfIdle, isUserPendingAgentSwitchIntent,
      recoverRenamedSessionModelOnSend: vi.fn(async () => {}),
      agentSwitchDeps: deps, prepareUnhealthySessionForSend: vi.fn(async () => false),
      reconcileSessionContextWindowBudgetUnderLock: vi.fn(async () => {}),
      replayPendingSessionContextWindowBudgetUnderLock: vi.fn(async () => {}),
      appliedContextWindowBudgets: new Map<string, number | null>(),
      pendingSessionContextWindowBudgetReconciles: new Set<string>() });
    const sending = directSend('queued-picker');
    finishPicker();
    await picker;
    const lease = await sending;
    try {
      expect(status).toBe('active');
      expect(selected).toHaveBeenCalledOnce();
      expect(pending.get('queued-picker')).toBeUndefined();
      let subsequentStarted = false;
      const subsequent = withSendToSessionLock('queued-picker', async () => { subsequentStarted = true; });
      await Promise.resolve();
      expect(subsequentStarted).toBe(false);
      lease.release();
      await subsequent;
    } finally { lease.release(); }
  });

  it.each([false, true])('retains new axes through the recovery tail (persistence fails: %s)', async fails => {
      const pending = createPendingAgentSwitchRegistry();
      const row = { status: 'archived', model: 'target', effort: 'low', fastMode: false };
      const intent: PendingAgentSwitchIntent = { targetAgentKind: 'codex', model: 'target', providerId: null,
        effort: 'low', fastMode: false, resumeFallbackRecovery: {
          boundaryClientId: 'boundary', boundaryContent: { fromAgentKind: 'cc', toAgentKind: 'codex',
            fromModel: 'old', toModel: 'target', fromSdkSessionId: null, handoff: 'handoff', resumed: false },
          handoff: 'handoff', handoffClearEpoch: 0,
        } };
      pending.set('s1', intent);
      const persistSessionFields = vi.fn(async (_id: string, patch: object) => {
        if (fails) throw new Error('sqlite rejected');
        Object.assign(row, patch);
      });
      const deps = { pendingSwitches: pending, getLiveSession: () => null, getSessionRow: async () => row,
        applyResumeFallbackAtomically: vi.fn(), setPendingHandoff: vi.fn(), onPendingSwitchChanged: vi.fn(),
        log: { warn: vi.fn() } } as unknown as MakerSessionAgentSwitchHandlerDeps;
      const stageAxis = compile(stageAxisAdapter, { ...axisCatalogBindings(row), agentSwitchPending: pending, agentSwitchDeps: deps,
        persistSessionFields, projectPendingAgentSwitchIntent: (value: unknown) => value,
        wakeSessionInputAfterCredentialSwitch: vi.fn() });
      if (fails) {
        await expect(stageAxis('s1', intent, { effort: 'high', fastMode: true }, vi.fn())).rejects.toThrow('sqlite rejected');
        expect(pending.get('s1')).toBe(intent);
        expect(row).toMatchObject({ effort: 'low', fastMode: false });
      } else {
        await stageAxis('s1', intent, { effort: 'high', fastMode: true }, vi.fn());
        await applyPendingAgentSwitchIfIdle(deps, 's1');
        expect(pending.get('s1')).toBeUndefined();
        expect(row).toMatchObject({ model: 'target', effort: 'high', fastMode: true });
      }
  });
});

describe('Orca model-only picker intent admission', () => {
  const directSendCases = ['archived', 'cross-engine', 'relocation', 'config', 'agent', 'restore-failed', 'cancelled'] as const;
  it.each(directSendCases)('handles archived direct-send selection: %s', async mode => {
    const row = { id: 's1', status: 'archived', agentKind: 'codex', model: 'old', providerId: 'provider', effort: 'low', fastMode: false,
      sdkSessionId: null, remoteHostId: null, agentDeviceId: null };
    const pending = createPendingAgentSwitchRegistry();
    const crossEngine = mode === 'cross-engine';
    const intent: PendingAgentSwitchIntent = { targetAgentKind: crossEngine ? 'pi' : 'codex', model: 'new', providerId: 'provider',
      ...(mode === 'relocation' ? { targetAgentDeviceId: 'executor-device' } : !crossEngine ? { sameAgentSelection: true } : {}),
      ...(mode === 'config' ? { configStaged: true } : mode === 'agent' ? { runtimeSource: 'agent' } : {}),
    };
    pending.set('s1', intent);
    const applied = vi.fn(() => ({ deferred: false }));
    const throwIpcError = (code: string, message: string) => { throw new Error(`[${code}] ${message}`); };
    const admission = compile(`(internalOptions) => {
      const canStageArchivedSelection = ${archivedAdmission};
      ${terminalGuard}
      return applied();
    }`, { runtimeStatus: row, applied, throwIpcError });
    const selectSameAgentModel = compile(applySelectionAdapter, { throwIpcError,
      applySessionRuntimeSelection: (_id: string, _model: string, _provider: unknown, _axes: unknown, opts: unknown) => admission(opts),
    });
    const release = vi.fn();
    const acquire = vi.fn(async () => release);
    const restore = vi.fn(async () => {
      if (mode === 'restore-failed') throw new Error('restore failed');
      row.status = 'active';
    });
    const switchToDb = vi.fn(async (_id: string, patch: object) => {
      expect(row.status).toBe('active');
      Object.assign(row, patch);
    });
    const automatic = mode === 'config' || mode === 'agent';
    const deps = { pendingSwitches: pending, getSessionRow: async () => row,
      getLiveSession: () => ({ isTurnRunning: () => automatic }), selectSameAgentModel,
      closeSession: vi.fn(), listMessagesForHandoff: async () => [], applyAgentSwitchToDb: switchToDb,
      setSessionProvider: vi.fn(), insertBoundaryMessage: async () => 'boundary', setPendingHandoff: vi.fn(),
      bootstrapSwitchedSession: vi.fn(), withCloseSuppressed: (_id: string, fn: () => Promise<unknown>) => fn(),
      log: { info: vi.fn(), warn: vi.fn() } } as unknown as MakerSessionAgentSwitchHandlerDeps;
    const directSend = compile(directSendAdapter, {
      takeOverLocalAgentVisibleSession,
      scheduledModelScope: { restoreBeforeSend: vi.fn(async () => {}) },
      agentSwitchPending: pending, restoreArchivedSessionForSend: restore,
      acquireSendToSessionLock: acquire, reconcileBotModelRoute: vi.fn(),
      applyPendingAgentSwitchIfIdle, isUserPendingAgentSwitchIntent, agentSwitchDeps: deps, prepareUnhealthySessionForSend: vi.fn(async () => false),
      recoverRenamedSessionModelOnSend: vi.fn(async () => {}),
      reconcileSessionContextWindowBudgetUnderLock: vi.fn(async () => {}),
      replayPendingSessionContextWindowBudgetUnderLock: vi.fn(async () => {}),
      appliedContextWindowBudgets: new Map<string, number | null>(),
      pendingSessionContextWindowBudgetReconciles: new Set<string>(),
    });
    if (mode === 'cross-engine' || mode === 'relocation') {
      const stageAxis = compile(stageAxisAdapter, { ...axisCatalogBindings(row), agentSwitchPending: pending, agentSwitchDeps: deps,
        projectPendingAgentSwitchIntent: (intent: unknown) => intent, wakeSessionInputAfterCredentialSwitch: vi.fn() });
      await stageAxis('s1', pending.get('s1'), { effort: 'high' }, vi.fn());
      await stageAxis('s1', pending.get('s1'), { fastMode: true }, vi.fn());
      expect(row).toMatchObject({ status: 'archived', model: 'old', effort: 'low', fastMode: false });
    }
    const controller = new AbortController();
    if (mode === 'cancelled') controller.abort();
    if (automatic) {
      const lease = await directSend('s1', controller.signal);
      expect(restore).not.toHaveBeenCalled();
      expect(row.status).toBe('archived');
      expect(pending.get('s1')).toBe(intent);
      expect(applied).not.toHaveBeenCalled();
      expect(switchToDb).not.toHaveBeenCalled();
      lease.release();
    } else if (mode !== 'restore-failed' && mode !== 'cancelled') {
      const sending = directSend('s1', controller.signal);
      const lease = await sending;
      expect(row.status).toBe('active');
      if (mode === 'archived') expect(applied).toHaveBeenCalledOnce();
      else {
        expect(switchToDb).toHaveBeenCalledOnce();
        expect(row.model).toBe('new');
        expect(row.agentKind).toBe(mode === 'relocation' ? 'codex' : 'pi');
        if (mode === 'relocation') expect(row.agentDeviceId).toBe('executor-device');
        if (mode === 'cross-engine' || mode === 'relocation') expect(row).toMatchObject({ effort: 'high', fastMode: true });
      }
      expect(pending.get('s1')).toBeUndefined();
      expect(acquire.mock.invocationCallOrder[0]).toBeLessThan(restore.mock.invocationCallOrder[0]);
      expect(restore).toHaveBeenCalledWith('s1', { routeLockHeld: true, signal: controller.signal });
      expect(release).not.toHaveBeenCalled();
      lease.release();
      expect(release).toHaveBeenCalledOnce();
    } else {
      await expect(directSend('s1', controller.signal)).rejects.toThrow(mode === 'restore-failed' ? 'restore failed' : /abort/i);
      expect(row.status).toBe('archived');
      expect(applied).not.toHaveBeenCalled();
      expect(switchToDb).not.toHaveBeenCalled();
      expect(pending.get('s1')).toBeDefined();
      if (mode === 'cancelled') expect(restore).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledOnce();
    }
  });

  it.each(['lead', 'worker'] as const)('stages %s model and axes on both execution locations until send', async orcaRole => {
    expect(branches).toHaveLength(2);
    expect(codexReselectionAdmission).not.toBe('');
    for (const branch of branches) {
      const onOtherDevice = !branch.includes('!runtimeStatus.remoteHostId');
      const pending = new Map();
      const applyLive = vi.fn(() => ({ deferred: false, superseded: false }));
      const changed = vi.fn();
      const runtimeStatus = { orcaRole, remoteHostId: null, agentDeviceId: onOtherDevice ? 'other' : null,
        agentKind: 'codex', model: 'old', providerId: 'old-provider', effort: 'low', fastMode: false };
      const internalOptions = { source: 'user', applyingUserSelectionOnSend: false };
      const bindings = {
        stageExplicitAgentSelection: false,
        internalOptions, runtimeStatus, sessionId: 's1', model: 'new', providerId: 'provider',
        targetProviderId: 'provider', effectiveProviderId: 'provider', currentProviderId: 'old-provider',
        agentKind: 'codex', dbToMakerAgentKind: (kind: string) => kind,
        targetEffort: 'high', targetFastMode: true, targetContextWindow: onOtherDevice ? 200000 : undefined as number | undefined,
        confirmedContextWindow: 200000 as number | undefined,
        atomicSelection: { effort: 'high', fastMode: true },
        credentialSelectionAxes: { effort: true, fastMode: true },
        assertRuntimeOwnerCurrent: vi.fn(), assertSharedTaskCurrent: { admit: vi.fn() },
        assertAgentDeviceRouteUsable: vi.fn(), supersededByOwnerBoundary: () => false,
        clearPendingCredentialSwitchForSession: vi.fn(), agentSwitchPending: pending,
        agentSwitchDeps: { onPendingSwitchChanged: changed },
        projectPendingAgentSwitchIntent: (intent: unknown) => intent, rememberExplicitAgentSelection,
        wakeSessionInputAfterCredentialSwitch: vi.fn(),
        isDeviceLinkInvoke: () => true, readDeviceLinkModelSelectionOrigin: () => undefined,
        parseScheduledModelBaseline,
        parsedScheduledBaseline: null,
        markRemoteSettingPersistedInsideHandler: vi.fn(), applyLive,
      };
      const compiled = ts.transpileModule(`return async () => {
        const reselectBuiltinCodexSource = ${codexReselectionAdmission};
        ${branch}; return applyLive();
      };`,
        { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
      const run = () => new Function(...Object.keys(bindings), compiled)(...Object.values(bindings))();
      expect(await run()).toMatchObject({ deferred: true, pendingUntilSend: true });
      expect(pending.get('s1')).toMatchObject({ sameAgentSelection: true, targetAgentKind: 'codex',
        model: 'new', providerId: 'provider', effort: 'high', fastMode: true });
      expect(pending.get('s1')).not.toHaveProperty('reselectBuiltinCodexSource');
      expect(changed).toHaveBeenCalledTimes(1);
      expect(bindings.markRemoteSettingPersistedInsideHandler).toHaveBeenCalledOnce();
      expect(applyLive).not.toHaveBeenCalled();
      expect(runtimeStatus.model).toBe('old');
      {
        expect(pending.get('s1').confirmedContextWindow).toBe(200000);
        bindings.confirmedContextWindow = undefined;
        bindings.targetContextWindow = undefined;
        await run();
        expect(pending.get('s1').confirmedContextWindow).toBe(200000);
        const confirmedIntent = pending.get('s1');
        for (const changedTarget of [
          { providerId: 'another-provider' }, { targetAgentKind: 'pi' },
          ...(onOtherDevice ? [{ targetAgentDeviceId: 'another-device' }] : []),
        ]) {
          pending.set('s1', { ...confirmedIntent, ...changedTarget });
          await run();
          expect(pending.get('s1')).not.toHaveProperty('confirmedContextWindow');
        }
        pending.set('s1', confirmedIntent);
        bindings.model = 'another-model';
        await run();
        expect(pending.get('s1')).not.toHaveProperty('confirmedContextWindow');
      }
      if (onOtherDevice) expect(bindings.assertAgentDeviceRouteUsable).toHaveBeenCalledWith('other', 'codex', 'new', 'provider');
      let running = true;
      const deps = {
        pendingSwitches: { get: (id: string) => pending.get(id), clear: (id: string) => pending.delete(id) },
        getLiveSession: () => ({ isTurnRunning: () => running }),
        selectSameAgentModel: async (_id: string, _intent: unknown, applyNow: boolean) => {
          internalOptions.applyingUserSelectionOnSend = applyNow;
          return run();
        },
        log: { info: vi.fn(), warn: vi.fn() },
      } as unknown as MakerSessionAgentSwitchHandlerDeps;
      await applyPendingAgentSwitchIfIdle(deps, 's1');
      expect(applyLive).not.toHaveBeenCalled();
      expect(pending.has('s1')).toBe(true);
      running = false;
      await applyPendingAgentSwitchIfIdle(deps, 's1');
      expect(pending.has('s1')).toBe(false);
      await applyPendingAgentSwitchIfIdle(deps, 's1');
      expect(applyLive).toHaveBeenCalledTimes(1);
      expect(changed).toHaveBeenCalledTimes(onOtherDevice ? 6 : 5);
    }
  });

  it.each([undefined, 400000, 200000])('authorizes Orca local/final Pi rebuild only with a checked window or owner intent: %s', confirmed => {
    expect(confirmationChecks).toHaveLength(2);
    for (const expression of confirmationChecks) {
      const check = new Function('internalOptions', 'isDeviceLinkInvoke',
        'confirmedContextWindow', 'targetContextWindow', 'finalPiWindow',
        'modelSelectionOrigin', 'ownerWindowRebuild', 'localWindowRebuild', 'unattendedWindowRebuild',
        'verifiedPiWindow', `return ${expression};`);
      const applying = { source: 'user', applyingUserSelectionOnSend: true };
      expect(check(applying, () => false, confirmed, 200000, 200000, undefined, false, false, false)).toBe(confirmed === 200000);
      expect(check(applying, () => true, confirmed, 200000, 200000, 'owner', true, false, false, 200000)).toBe(true);
      expect(check(applying, () => true, confirmed, 200000, 200000, 'owner', true, false, false, null))
        .toBe(!expression.includes('finalPiWindow'));
      expect(check(applying, () => false, confirmed, 200000, 200000, 'scoped', false, false, false)).toBe(false);
      expect(check(applying, () => false, confirmed, 200000, 200000, undefined, false, true, false)).toBe(true);
      expect(check({ source: 'agent' }, () => false, undefined, 200000, 200000, undefined, false, true, true)).toBe(true);
    }
  });

  it('keeps the verified Pi window for execution-device Workers instead of trusting an old confirmation', () => {
    expect(piWindowOverride).not.toBe('');
    const check = new Function('runtimeStatus', 'isDeviceLinkInvoke', 'runtimeAgentKind',
      'confirmedContextWindow', 'targetContextWindow', 'parseOrcaRemoteLead',
      `${piWindowOverride}; return targetContextWindow;`);
    for (const identity of orcaIdentities) {
      expect(check(identity, () => false, 'pi', 400000, 200000, parseOrcaRemoteLead)).toBe(200000);
      expect(check(identity, () => false, 'pi', 400000, undefined, parseOrcaRemoteLead)).toBeUndefined();
    }
    expect(check({ orcaRole: null }, () => false, 'pi', 400000, 200000, parseOrcaRemoteLead)).toBe(400000);
  });

  it('retains intent when the send-time window still needs confirmation and retries with the new receipt', async () => {
    const pending = createPendingAgentSwitchRegistry();
    const apply = vi.fn(async (_id: string, _model: string, _provider: unknown, selection: { confirmedContextWindow?: number }) =>
      selection.confirmedContextWindow === 200000 ? { deferred: false } :
        { deferred: false, contextWindowConfirmationRequired: 200000 });
    const bindings = { applySessionRuntimeSelection: apply,
      throwIpcError: (_code: string, message: string) => { throw new Error(message); } };
    const code = ts.transpileModule(`return ${applySelectionAdapter};`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    const selectSameAgentModel = new Function(...Object.keys(bindings), code)(...Object.values(bindings));
    pending.set('s1', { sameAgentSelection: true, targetAgentKind: 'codex', model: 'small', providerId: 'provider' });
    const deps = { pendingSwitches: pending, getLiveSession: () => undefined, selectSameAgentModel,
      log: { info: vi.fn(), warn: vi.fn() } } as unknown as MakerSessionAgentSwitchHandlerDeps;
    await expect(applyPendingAgentSwitchIfIdle(deps, 's1')).rejects.toThrow('select the model again');
    expect(pending.get('s1')).toBeDefined();
    pending.set('s1', { ...pending.get('s1')!, confirmedContextWindow: 200000 });
    await applyPendingAgentSwitchIfIdle(deps, 's1');
    expect(pending.get('s1')).toBeUndefined();
    expect(apply.mock.calls[1][3]).toMatchObject({ confirmedContextWindow: 200000 });
  });
});
