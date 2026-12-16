import { afterEach, expect, it, vi } from 'vitest';
import { isSameAcpModelRoute } from '@cindy/maker-shared/model-route';
import { modelGroupCandidateKey, type ModelGroupBindSessionRequest } from '../../../../shared/modelGroups';
import { createIpcError } from '../../../../shared/ipc-errors';
import { modelGroupSwitchFailedText } from '@/features/model-groups/modelGroupSwitchFailure';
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

function setup(device: string | null) {
  const binding = { selection, currentAccountId: 'first', routeName: 'Group', autoSwitch: true };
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
    modelName: 'B', sourceName: 'Example', route: { ...session, model: 'B', accountId: 'first' },
  });
  const ctx = {
    ...owner, ...coordinator, ...local, ...remote, isSameAcpModelRoute, modelGroupSwitchFailedText, sessionId: 'target', session,
    modelGroupsTaskDeviceId: device, modelGroupsConfig: null, sessionNavigationVersionRef: { current: 1 },
    resolveDeviceModelGroup: resolve, resolveModelGroup: resolve, setDetachedBindingKey: vi.fn(),
    noteSafetyRefusalModelSwitched: vi.fn(), toast: { success: vi.fn(), warning: vi.fn() },
    t: (key: string, values?: Record<string, unknown>) => values ? key + JSON.stringify(values) : key,
    isPluginEngineEffort: () => false, sessionManagedKey: 'original', clearStagedSafetyRefusalModelSwitch: vi.fn(),
    pluginEngineSwitchSelectRef: { current: vi.fn(async () => true) },
  };
  return {
    pick: callback('switchTaskByModelGroup', ctx), detach: callback('detachTaskModelGroup', ctx),
    ctx, binding, bind, read, unbind, commit, recheck,
  };
}

for (const device of [null, 'remote']) {
  it.each(['declined', 'rejected', 'changed task', 'changed owner'])(
    'reports a failed plugin route only in the original task on ' + (device ?? 'local') + ' (%s)',
    async (mode) => {
      const { ctx, pick, bind, commit } = setup(device);
      const switchPlugin = ctx.pluginEngineSwitchSelectRef.current;
      switchPlugin.mockImplementationOnce(async () => {
        if (mode === 'declined') return false;
        if (mode === 'changed task') ctx.sessionNavigationVersionRef.current++;
        if (mode === 'changed owner') owner.setDataOwnerGeneration('other-owner');
        throw createIpcError('HARNESS_SWITCH_NOT_READY', 'private diagnostic');
      });
      expect(await pick(selection)).toBe(false);
      expect(switchPlugin).toHaveBeenCalledOnce();
      expect(switchPlugin).toHaveBeenCalledWith(
        { providerId: session.providerId, modelId: 'B' },
        { alreadyLocked: true, throwOnError: true },
      );
      expect(bind).not.toHaveBeenCalled();
      expect(commit).not.toHaveBeenCalled();
      expect(ctx.toast.success).not.toHaveBeenCalled();
      expect(coordinator.hasPendingAgentSwitchOperation('target')).toBe(false);
      if (mode === 'declined') {
        expect(ctx.toast.warning.mock.calls).toEqual([['modelGroups.picker.bindingUnconfirmed']]);
      } else if (mode === 'rejected') {
        expect(ctx.toast.warning.mock.calls).toEqual([
          [ctx.t('modelGroups.picker.switchFailedWhy', { name: 'New', reason: 'ipcError.HARNESS_SWITCH_NOT_READY' })],
        ]);
      } else {
        expect(ctx.toast.warning).not.toHaveBeenCalled();
      }
    },
  );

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
