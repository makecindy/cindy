import { afterEach, expect, it, vi } from 'vitest';
import { isSameAcpModelRoute } from '@cindy/maker-shared/model-route';
import { createIpcError } from '../../../../shared/ipc-errors';
import { resolvePluginEngineFastMode, resolvePluginEngineSessionSwitchFastMode } from '@/lib/pluginEngineSelection';
import { mapIpcErrorToI18nKey } from '@/utils/ipcError';
import { modelSwitchErrorText } from '@/utils/modelSwitchError';
import { modelGroupCandidateKey, type ModelGroupBindSessionRequest } from '../../../../shared/modelGroups';
import { isPluginEngineSwitchSourceAllowed } from '../../../../shared/pluginEngines';
import * as owner from '@/contexts/dataOwnerGeneration';
import * as coordinator from '@/lib/agentSwitchCoordinator';
import * as local from '@/features/model-groups/modelGroupsClient';
import * as remote from '@/features/model-groups/remoteModelGroups';
import { callbacksFromSessionModule } from './loadSidebarCallback';

const callback = callbacksFromSessionModule('CCAgentSessionView.tsx');
const selection = { type: 'route', id: 'new' };
const session = { agentKind: 'acp', providerId: 'acp-plugin:test:engine', model: 'A' };
const offer = {
  selection, agentKind: 'codex', providerId: 'openai', model: 'B', accountId: 'first',
  groupName: 'Daily', modelName: 'B', sourceName: 'Team', crossEngine: false,
};

afterEach(() => {
  vi.unstubAllGlobals();
  owner.__testing.reset();
  coordinator.__resetAgentSwitchCoordinatorForTests();
});

function setup(
  device: string | null,
  accounts: { current?: string; target?: string } = { current: 'first', target: 'first' },
) {
  const { current: currentAccountId, target: targetAccountId } = accounts;
  const binding = { selection, currentAccountId, routeName: 'Group', autoSwitch: true };
  const bind = vi.fn(async (request: ModelGroupBindSessionRequest): Promise<unknown> => ({
    deferred: false, sessionId: request.sessionId, selection: request.selection, pickedKey: modelGroupCandidateKey(request.route!),
  }));
  const unbind = vi.fn(async () => ({ ok: true, unbound: true }));
  const read = vi.fn(async (): Promise<unknown> => binding);
  const commit = vi.fn(async () => {});
  const recheck = vi.fn(async (): Promise<unknown> => offer);
  const invoke = vi.fn(async (_: string, channel: string, args: [ModelGroupBindSessionRequest]) => {
    if (channel === 'model-groups:bind-session') return bind(args[0]);
    if (channel === 'model-groups:unbind-session') return unbind();
    if (channel === 'model-groups:get-session-binding') return read();
    if (channel === 'model-groups:commit') return commit();
    if (channel === 'model-groups:switch-offer') return recheck();
    throw new Error(channel);
  });
  vi.stubGlobal('window', { electronAPI: {
    modelGroups: { bindSession: bind, unbindSession: unbind, getSessionBinding: read, commit }, deviceLink: { invoke },
  } });
  const resolve = async () => ({
    outcome: 'routed', decisionId: 'choice', supportsDeferredSessionSelection: true, groupName: 'New',
    modelName: 'B', sourceName: 'Example', route: { ...session, model: 'B', ...(targetAccountId ? { accountId: targetAccountId } : {}) },
  });
  const ctx = {
    ...owner, ...coordinator, ...local, ...remote, isSameAcpModelRoute, sessionId: 'target',
    session: {
      ...session,
      modelGroupBinding: { currentAccountId },
      modelGroupCurrentBinding: { currentAccountId },
    },
    modelGroupsTaskDeviceId: device, modelGroupsConfig: null, sessionNavigationVersionRef: { current: 1 },
    resolveDeviceModelGroup: resolve, resolveModelGroup: resolve, setDetachedBindingKey: vi.fn(),
    recordToolRoute: vi.fn(),
    noteSafetyRefusalModelSwitched: vi.fn(), toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() }, t: (key: string) => key,
    stageSessionModelGroup: vi.fn(async () => ({ staged: true })),
    isPluginEngineEffort: () => false, sessionManagedKey: 'original', clearStagedSafetyRefusalModelSwitch: vi.fn(),
    pluginEngineSwitchSelectRef: { current: vi.fn(async () => true) },
  };
  return {
    pick: callback('switchTaskByModelGroup', ctx), detach: callback('detachTaskModelGroup', ctx),
    ctx, binding, bind, read, unbind, commit, recheck,
  };
}

function setupPluginRoute(device: string | null, mode: string) {
  const { ctx, bind, commit } = setup(device);
  const model = mode === 'same' ? session.model : 'B';
  const resolve = vi.fn(async () => ({
    ...await ctx.resolveModelGroup(), modelName: model, route: { ...session, model },
  }));
  const api = {
    setModel: vi.fn(async () => ({ superseded: mode === 'superseded' })),
    switchSessionAgent: vi.fn(async () => ({ sameEngineSuperseded: mode === 'cancel' })),
  };
  const deps = {
    ...ctx, mapIpcErrorToI18nKey, modelSwitchErrorText, resolveModelGroup: resolve, resolveDeviceModelGroup: resolve,
    session: { ...session, status: mode === 'archived' ? 'archived' : 'active' },
    pluginEngineDeviceId: device, pluginEngineAgentDeviceId: null, pluginEngineTask: true,
    pluginEngineOnTaskComputer: true, pluginEngineSwitchEligible: mode !== 'readOnly',
    readOnly: mode === 'readOnly', remoteWritesBlocked: mode === 'offline',
    makerApiFor: () => api, makerApiForDevice: () => api, refreshServerSession: vi.fn(),
    makerChatStore: { getAgentSwitchIntent: () => mode === 'cancel' },
    switchablePluginEngines: [], resolvePluginEngineSessionSwitchEffort: () => undefined,
    pluginEngine: null, resolvePluginEngineFastMode, resolvePluginEngineSessionSwitchFastMode,
    runningSessionPluginEngineChoice: null, activeSessionPluginEngineChoice: null,
    log: { warn: vi.fn() },
    t: (key: string, params?: { reason?: string }) => params?.reason ?? key,
  };
  ctx.pluginEngineSwitchSelectRef.current = callback('handlePluginEngineSwitchSelect', {
    ...deps, handlePluginEngineModelSelect: callback('handlePluginEngineModelSelect', deps),
  });
  return { pick: callback('switchTaskByModelGroup', deps), ctx, bind, commit, api, resolve, model };
}

it.each([
  ['same', null], ['change', 'remote'], ['archived', null], ['readOnly', 'remote'], ['offline', 'remote'],
  ['sending', null], ['busy', 'remote'], ['superseded', 'remote'], ['cancel', null], ['error', null],
] as const)('applies a plugin route once or explains the failure (%s, %s)', async (mode, device) => {
  const { pick, ctx, bind, commit, api, resolve, model } = setupPluginRoute(device, mode);
  if (mode === 'error') api.setModel.mockRejectedValueOnce(new Error('offline'));
  const release = mode === 'sending' ? coordinator.beginAgentSendDispatch('target')
    : mode === 'busy' ? coordinator.beginAgentSwitchOperation('target') : undefined;
  const applied = mode === 'same' || mode === 'change' || mode === 'archived';
  expect(await pick(selection)).toBe(applied);
  release?.();
  expect(resolve).toHaveBeenCalledTimes(Number(!release));
  expect(api.switchSessionAgent).toHaveBeenCalledTimes(Number(mode === 'cancel'));
  expect(api.setModel).toHaveBeenCalledTimes(Number(applied || mode === 'superseded' || mode === 'error'));
  expect(bind).toHaveBeenCalledTimes(Number(applied));
  expect(commit).toHaveBeenCalledTimes(Number(applied));
  expect(ctx.toast.success).toHaveBeenCalledTimes(Number(applied));
  expect(ctx.toast.warning).toHaveBeenCalledTimes(Number(!applied));
  expect(ctx.toast.error).not.toHaveBeenCalled();
  if (applied) {
    expect(bind).toHaveBeenCalledWith(expect.objectContaining({ confirmBinding: true, route: expect.objectContaining({ model }) }));
  }
  if (mode === 'offline') expect(ctx.toast.warning).toHaveBeenCalledWith('ccAgent.remoteSession.actionsUnavailable');
  if (mode === 'error') expect(ctx.toast.warning).toHaveBeenCalledWith('newChat.pluginEngines.modelChangeFailed');
  expect(coordinator.hasPendingAgentSwitchOperation('target')).toBe(false);
});

it.each([
  ['active', 'desktop', false, true], ['archived', 'desktop', false, true],
  ['archived', 'desktop', true, false], ['archived', 'review', false, false],
])('offers plugin engines regardless of archiving (%s, %s, readOnly %s)', (status, source, readOnly, eligible) => {
  expect(callback('pluginEngineSwitchEligible', {
    pluginEngineOnTaskComputer: true, sessionId: 'target', readOnly, session: { status, source }, isPluginEngineSwitchSourceAllowed,
  })).toBe(eligible);
});

it('allows a retry after losing the send race during route resolution', async () => {
  const { ctx, pick, api, bind, commit } = setupPluginRoute(null, 'change');
  const first = pick(selection);
  const release = coordinator.beginAgentSendDispatch('target');
  expect(await first).toBe(false);
  expect(ctx.toast.warning).toHaveBeenCalledOnce();
  expect(api.setModel).not.toHaveBeenCalled();
  expect(bind).not.toHaveBeenCalled();
  release();
  expect(await pick(selection)).toBe(true);
  expect(api.setModel).toHaveBeenCalledOnce();
  expect(bind).toHaveBeenCalledOnce();
  expect(commit).toHaveBeenCalledOnce();
});

it('reports a rejected plugin switch once without exposing the transport error', async () => {
  const { ctx, pick, bind, commit } = setupPluginRoute('remote', 'change');
  ctx.pluginEngineSwitchSelectRef.current = vi.fn().mockRejectedValue(createIpcError('HARNESS_SWITCH_NOT_READY', 'internal'));
  expect(await pick(selection)).toBe(false);
  expect(ctx.toast.warning).toHaveBeenCalledExactlyOnceWith('ipcError.HARNESS_SWITCH_NOT_READY');
  expect(ctx.toast.error).not.toHaveBeenCalled();
  expect(bind).not.toHaveBeenCalled();
  expect(commit).not.toHaveBeenCalled();
  expect(coordinator.hasPendingAgentSwitchOperation('target')).toBe(false);
});

it('stages a built-in route without switching the running plugin', async () => {
  const { ctx, bind } = setup(null);
  const stageSessionModelGroup = vi.fn(async () => ({ staged: true }));
  const pick = callback('switchTaskByModelGroup', {
    ...ctx, stageSessionModelGroup,
    resolveModelGroup: async () => ({ ...await ctx.resolveModelGroup(), route: offer }),
  });
  expect(await pick(selection)).toBe(true);
  expect(stageSessionModelGroup).toHaveBeenCalledExactlyOnceWith('target', selection, {});
  expect(ctx.recordToolRoute).toHaveBeenCalledExactlyOnceWith(selection, offer.model);
  expect(ctx.pluginEngineSwitchSelectRef.current).not.toHaveBeenCalled();
  expect(ctx.toast.warning).not.toHaveBeenCalled();
  expect(bind).not.toHaveBeenCalled();
});

it.each(['task', 'owner'])('ignores late plugin failures after changing %s', async (mode) => {
  const { ctx, pick, api, bind, commit } = setupPluginRoute(null, 'change');
  api.setModel.mockImplementationOnce(async () => {
    if (mode === 'task') ctx.sessionNavigationVersionRef.current++;
    else owner.setDataOwnerGeneration('other-owner');
    return { superseded: true };
  });
  expect(await pick(selection)).toBe(false);
  expect(api.setModel).toHaveBeenCalledOnce();
  expect(bind).not.toHaveBeenCalled();
  expect(commit).not.toHaveBeenCalled();
  expect(ctx.toast.warning).not.toHaveBeenCalled();
  expect(ctx.toast.success).not.toHaveBeenCalled();
});

it.each([
  { name: 'different accounts', current: 'account-A', target: 'account-B', staged: true },
  { name: 'same account', current: 'account-A', target: 'account-A', staged: false },
  { name: 'unknown current account', current: undefined, target: 'account-B', staged: true },
  { name: 'both accounts unset', current: undefined, target: undefined, staged: false },
])('routes same-engine ACP selection correctly for $name', async ({ current, target, staged }) => {
  const { ctx, pick, bind } = setup(null, { current, target });
  expect(await pick(selection)).toBe(true);
  expect(ctx.stageSessionModelGroup).toHaveBeenCalledTimes(Number(staged));
  expect(ctx.recordToolRoute).toHaveBeenCalledTimes(Number(staged));
  expect(ctx.pluginEngineSwitchSelectRef.current).toHaveBeenCalledTimes(Number(!staged));
  expect(bind).toHaveBeenCalledTimes(Number(!staged));
});

for (const device of [null, 'remote']) {
  it.each(['ok', 'rejected', 'deferred', 'stale', 'account', 'effort', 'absent', 'offline',
    'candidate', 'oldPeer', 'oldPeerPending', 'task', 'missingState'])(
    'confirms a route before committing a decision on ' + (device ?? 'local') + ' (%s)',
    async (mode) => {
      const { ctx, pick, bind, binding, read, commit } = setup(device);
      if (mode === 'rejected') bind.mockRejectedValueOnce(new Error('disk'));
      if (mode === 'deferred') bind.mockResolvedValueOnce({ deferred: true });
      const route = { ...session, agentKind: 'acp' as const, model: 'B', accountId: 'first' };
      const receipt = { sessionId: 'target', selection, pickedKey: modelGroupCandidateKey(route), deferred: false };
      if (mode === 'stale') bind.mockResolvedValueOnce({ ...receipt, selection: { type: 'route', id: 'old' } });
      if (mode === 'task') bind.mockResolvedValueOnce({ ...receipt, sessionId: 'other' });
      if (mode === 'account') bind.mockResolvedValueOnce({ ...receipt, pickedKey: modelGroupCandidateKey({ ...route, accountId: 'second' }) });
      if (mode === 'candidate') bind.mockResolvedValueOnce({ ...receipt, pickedKey: modelGroupCandidateKey({ ...route, model: 'A' }) });
      if (mode === 'effort') bind.mockResolvedValueOnce({ ...receipt, taskEffort: true, taskEffortLevel: 'low' });
      if (mode === 'absent') bind.mockResolvedValueOnce(null);
      if (mode === 'missingState') bind.mockResolvedValueOnce({ ...receipt, deferred: undefined });
      if (mode === 'offline') bind.mockRejectedValueOnce(new Error('offline'));
      if (mode === 'oldPeer' || mode === 'oldPeerPending') {
        bind.mockResolvedValueOnce(undefined);
        read.mockResolvedValueOnce({ ...binding, currentAccountId: undefined, pendingSwitch: mode === 'oldPeerPending' });
      }
      const pending = pick(selection, mode === 'effort' ? { taskEffort: true, effort: 'high' } : undefined);
      expect(coordinator.tryBeginAgentSendDispatch('target')).toBeNull();
      expect(await pending).toBe(mode === 'ok');
      expect(bind).toHaveBeenCalledOnce();
      expect(bind).toHaveBeenCalledWith(expect.objectContaining({ confirmBinding: true }));
      expect(read).not.toHaveBeenCalled();
      expect(commit).toHaveBeenCalledTimes(Number(mode === 'ok'));
      expect(ctx.toast.success).toHaveBeenCalledTimes(Number(mode === 'ok'));
      expect(ctx.toast.warning).toHaveBeenCalledTimes(Number(mode !== 'ok'));
      expect(coordinator.hasPendingAgentSwitchOperation('target')).toBe(false);
    },
  );

  it.each(['ok', 'rejected', 'unconfirmed', 'changed task', 'changed owner'])(
    'keeps the route visible until detach succeeds on ' + (device ?? 'local') + ' (%s)',
    async (mode) => {
      const { ctx, unbind, detach } = setup(device);
      if (mode === 'rejected') unbind.mockRejectedValueOnce(new Error('disk'));
      if (mode === 'unconfirmed') unbind.mockResolvedValueOnce({ ok: true, unbound: false });
      const pending = detach();
      if (mode === 'changed task') ctx.sessionNavigationVersionRef.current++;
      if (mode === 'changed owner') owner.setDataOwnerGeneration('other-owner');
      expect(await pending).toBe(mode === 'ok');
      expect(unbind).toHaveBeenCalledOnce();
      expect(ctx.toast.success).toHaveBeenCalledTimes(Number(mode === 'ok'));
      expect(ctx.toast.warning).toHaveBeenCalledTimes(Number(mode === 'rejected' || mode === 'unconfirmed'));
      expect(coordinator.hasPendingAgentSwitchOperation('target')).toBe(false);
      expect(ctx.setDetachedBindingKey).toHaveBeenCalledTimes(Number(mode === 'ok'));
      expect(ctx.clearStagedSafetyRefusalModelSwitch).toHaveBeenCalledTimes(Number(mode === 'ok'));
    },
  );
}

it.each(['ok', 'account', 'effort', 'fast', 'task', 'device', 'failed', 'remoteTarget'])('rechecks remote retry identity (%s)', async (mode) => {
  const { ctx, bind, recheck, read } = setup('remote');
  if (mode === 'remoteTarget') read.mockResolvedValueOnce(null);
  const target = mode === 'remoteTarget' ? { ...offer, agentDeviceId: 'worker', accountId: undefined } : offer;
  const checked = Promise.withResolvers<unknown>();
  recheck.mockReturnValueOnce(checked.promise);
  if (mode === 'failed') bind.mockRejectedValueOnce(new Error('offline'));
  const original = vi.fn(async () => true);
  const other = vi.fn(async () => true);
  const sessionModelPickRef = { current: original };
  const getStickySessionDeviceId = vi.fn(() => 'remote');
  const choice = callback('modelGroupSwitch', {
    ...ctx, getStickySessionDeviceId, sessionModelPickRef, modelGroupSwitchOffer: target, session: { agentKind: 'codex', providerId: 'openai', model: 'A' },
    isSafetyRefusalOffer: false, providerGroupExhausted: false, modelGroupSwitchLocationName: vi.fn(),
    modelGroupSwitchOfferModelLabel: () => 'offer', disarmSafetyRefusalAutoRetry: vi.fn(), updateSafetyRefusalEpisode: vi.fn(),
    dbToMakerAgentKind: (key: string) => key,
  })();
  const result = choice.onSwitch();
  expect(coordinator.tryBeginAgentSendDispatch('target')).toBeNull();
  expect(await choice.onSwitch()).toBe(false);
  expect(recheck).toHaveBeenCalledOnce();
  if (mode === 'device') getStickySessionDeviceId.mockReturnValue('elsewhere');
  if (mode === 'task') {
    ctx.sessionNavigationVersionRef.current++;
    sessionModelPickRef.current = other;
  }
  checked.resolve({
    ...target, ...(mode === 'account' ? { accountId: 'second' } : {}),
    ...(mode === 'effort' ? { effort: 'high' } : {}), ...(mode === 'fast' ? { fastMode: true } : {}),
  });
  const accepted = mode === 'ok' || mode === 'remoteTarget';
  expect(await result).toBe(accepted);
  expect(original).toHaveBeenCalledTimes(Number(accepted || mode === 'failed'));
  expect(other).not.toHaveBeenCalled();
  expect(coordinator.hasPendingAgentSwitchOperation('target')).toBe(false);
  if (mode === 'task' || mode === 'device') expect(ctx.toast.warning).not.toHaveBeenCalled();
  expect(bind).toHaveBeenCalledTimes(Number(accepted || mode === 'failed'));
});
