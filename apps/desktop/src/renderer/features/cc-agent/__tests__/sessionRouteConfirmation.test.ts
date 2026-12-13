import { afterEach, expect, it, vi } from 'vitest';
import { isSameAcpModelRoute } from '@cindy/maker-shared/model-route';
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
  coordinator.__resetAgentSwitchCoordinatorForTests();
});

function setup(device: string | null) {
  const binding = { selection, currentAccountId: 'first', routeName: 'Group', autoSwitch: true };
  const bind = vi.fn(async (): Promise<unknown> => undefined);
  const unbind = vi.fn(async () => ({ ok: true, unbound: true }));
  const read = vi.fn(async (): Promise<unknown> => binding);
  const commit = vi.fn(async () => {});
  const recheck = vi.fn(async (): Promise<unknown> => offer);
  const invoke = vi.fn(async (_: string, channel: string) => {
    if (channel === 'model-groups:bind-session') return bind();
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
    ...owner, ...coordinator, ...local, ...remote, isSameAcpModelRoute, sessionId: 'target', session,
    modelGroupsTaskDeviceId: device, modelGroupsConfig: null, sessionNavigationVersionRef: { current: 1 },
    resolveDeviceModelGroup: resolve, resolveModelGroup: resolve, setDetachedBindingKey: vi.fn(),
    noteSafetyRefusalModelSwitched: vi.fn(), toast: { success: vi.fn(), warning: vi.fn() }, t: (key: string) => key,
    isPluginEngineEffort: () => false, sessionManagedKey: 'original', clearStagedSafetyRefusalModelSwitch: vi.fn(),
    pluginEngineSwitchSelectRef: { current: vi.fn(async () => true) },
  };
  return {
    pick: callback('switchTaskByModelGroup', ctx), detach: callback('detachTaskModelGroup', ctx),
    ctx, binding, bind, read, unbind, commit, recheck,
  };
}

for (const device of [null, 'remote']) {
  it.each(['ok', 'rejected', 'deferred', 'stale', 'account', 'effort', 'absent', 'offline'])(
    'confirms a route before committing a decision on ' + (device ?? 'local') + ' (%s)',
    async (mode) => {
      const { ctx, pick, bind, binding, read, commit } = setup(device);
      if (mode === 'rejected') bind.mockRejectedValueOnce(new Error('disk'));
      if (mode === 'deferred') bind.mockResolvedValueOnce({ deferred: true });
      if (mode === 'stale') read.mockResolvedValueOnce({ ...binding, selection: { type: 'route', id: 'old' } });
      if (mode === 'account') read.mockResolvedValueOnce({ ...binding, currentAccountId: 'second' });
      if (mode === 'effort') read.mockResolvedValueOnce({ ...binding, taskEffort: true, taskEffortLevel: 'low' });
      if (mode === 'absent') read.mockResolvedValueOnce(null);
      if (mode === 'offline') read.mockRejectedValueOnce(new Error('offline'));
      const pending = pick(selection, mode === 'effort' ? { taskEffort: true, effort: 'high' } : undefined);
      expect(coordinator.tryBeginAgentSendDispatch('target')).toBeNull();
      expect(await pending).toBe(mode === 'ok');
      expect(bind).toHaveBeenCalledOnce();
      expect(read).toHaveBeenCalledTimes(Number(mode !== 'rejected' && mode !== 'deferred'));
      expect(commit).toHaveBeenCalledTimes(Number(mode === 'ok'));
      expect(ctx.toast.success).toHaveBeenCalledTimes(Number(mode === 'ok'));
      expect(ctx.toast.warning).toHaveBeenCalledTimes(Number(mode !== 'ok'));
      expect(coordinator.hasPendingAgentSwitchOperation('target')).toBe(false);
    },
  );

  it.each(['ok', 'rejected', 'unconfirmed'])(
    'keeps the route visible until detach succeeds on ' + (device ?? 'local') + ' (%s)',
    async (mode) => {
      const { ctx, unbind, detach } = setup(device);
      if (mode === 'rejected') unbind.mockRejectedValueOnce(new Error('disk'));
      if (mode === 'unconfirmed') unbind.mockResolvedValueOnce({ ok: true, unbound: false });
      expect(await detach()).toBe(mode === 'ok');
      expect(unbind).toHaveBeenCalledOnce();
      expect(ctx.setDetachedBindingKey).toHaveBeenCalledTimes(Number(mode === 'ok'));
      expect(ctx.clearStagedSafetyRefusalModelSwitch).toHaveBeenCalledTimes(Number(mode === 'ok'));
    },
  );
}

it.each(['ok', 'account', 'effort', 'fast', 'task', 'device', 'failed'])('rechecks remote retry identity (%s)', async (mode) => {
  const { ctx, bind, recheck } = setup('remote');
  const checked = Promise.withResolvers<unknown>();
  recheck.mockReturnValueOnce(checked.promise);
  if (mode === 'failed') bind.mockRejectedValueOnce(new Error('offline'));
  const original = vi.fn(async () => true);
  const other = vi.fn(async () => true);
  const sessionModelPickRef = { current: original };
  const getStickySessionDeviceId = vi.fn(() => 'remote');
  const choice = callback('modelGroupSwitch', {
    ...ctx, getStickySessionDeviceId, sessionModelPickRef, modelGroupSwitchOffer: offer, session: { agentKind: 'codex', providerId: 'openai', model: 'A' },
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
    ...offer, ...(mode === 'account' ? { accountId: 'second' } : {}),
    ...(mode === 'effort' ? { effort: 'high' } : {}), ...(mode === 'fast' ? { fastMode: true } : {}),
  });
  expect(await result).toBe(mode === 'ok');
  expect(original).toHaveBeenCalledTimes(Number(mode === 'ok' || mode === 'failed'));
  expect(other).not.toHaveBeenCalled();
  expect(coordinator.hasPendingAgentSwitchOperation('target')).toBe(false);
  if (mode === 'task' || mode === 'device') expect(ctx.toast.warning).not.toHaveBeenCalled();
  expect(bind).toHaveBeenCalledTimes(Number(mode === 'ok' || mode === 'failed'));
});
