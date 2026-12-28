import { describe, expect, it, vi } from 'vitest';
import type { RemoteAgentCaps } from '@cindy/device-link';
import type { DeviceLinkDeviceView } from '../../../shared/deviceLinkIpc.js';
import type { PluginEngineView } from '../../../shared/pluginEngines.js';
import { normalizeLocalProviderGroupConfig, normalizeProviderGroupConfig, type ProviderGroupMember } from '../../../shared/providerGroup.js';
import { applyPluginGroupAssignmentBeforeStart, createPluginGroupSessionRouting } from '../pluginGroupSessionRouting.js';
import { pluginGroupExcludedSession, type PluginGroupSessionRow } from '../pluginGroupSessionEligibility.js';
import type { ProviderGroupBinding } from '../bindings.js';
import { PluginGroupStartNotDispatchedError } from '../pluginGroupStartFailure.js';
import { createProviderGroupDirectory } from '../directory.js';
import { createProviderGroupRouter } from '../router.js';
import { pluginGroupUsageState, type PluginGroupQuotaFacts } from '../pluginGroupRoutingFacts.js';
import { desktopPluginGroupPorts } from '../pluginGroupRuntime.desktop.js';

vi.mock('../../maker-ipc/pluginEnginesIpc.js', () => ({ listPluginEngineViews: vi.fn(), listPluginEngineViewsForAdmission: vi.fn() }));
vi.mock('../../cindy-brain/pluginHarnesses.js', () => ({ readPluginHarnessUsage: vi.fn() }));
vi.mock('../../plugin-engine-accounts/runtime.js', () => ({
  readPluginEnginePoolView: async () => ({ accounts: [
    { id: 'inherited', status: 'ready' }, { id: 'explicit', status: 'limited', coolingScopes: { 'model:neon': 2000 } },
  ] }),
  listPluginEnginePoolSources: () => [
    { id: 'inherited', declaredModelIds: new Set(['hydrogen']) }, { id: 'explicit', supportedModelIds: new Set(['neon']) },
  ],
}));

const rootId = 'acp-plugin:example:ag';
const remoteId = 'acp-plugin:_root__example:ag';
const remoteKey = 'device:mini:' + remoteId;
const model = 'claude-test';
const engine = (ghostId: string, patch: Partial<PluginEngineView> = {}): PluginEngineView => ({
  ghostId, harnessId: 'ag', key: ghostId + ':ag', providerId: 'acp-plugin:' + ghostId + ':ag', name: 'Example',
  availability: { state: 'available' }, models: [{ id: model, displayName: 'Test' }, { id: 'other', displayName: 'Other' }],
  permissionModes: [], defaultPermissionMode: 'ask', remoteUse: { supported: true, enabled: true }, ...patch,
});
const device = (deviceId: string): DeviceLinkDeviceView => ({
  deviceId, name: deviceId, platform: 'darwin', appVersion: '1.0.0', lastSeenAt: null, online: true, busy: false,
  remoteControlEnabled: true, controlEnabled: true, isSelf: false,
});
const caps: RemoteAgentCaps = { version: 1, agents: [], maxRuns: 8, uploadChunkBytes: 1024, maxPayloadBytes: 1024,
  virtualWorkspace: true, pluginEngines: true, pluginEngineGroupAssigned: true };
const raw = { strategy: 'order', members: [{ kind: 'local', limit: 1, limitSet: true },
  { kind: 'device', agentDeviceId: 'mini', providerId: remoteId }] };
const config = normalizeLocalProviderGroupConfig(raw, rootId)!;

it('excludes spare inherited quota when only the limited account offers Neon', async () => {
  const facts = await desktopPluginGroupPorts().readQuota(engine('example', {
    accounts: { methods: [{ id: 'login', kind: 'browser', label: 'Login' }] },
  }));
  expect(pluginGroupUsageState(facts, 'neon', 1000)).toMatchObject({ limited: true, resetAtMs: 2000 });
  expect(pluginGroupUsageState(facts, 'hydrogen', 1000)).toMatchObject({ limited: false, available: true });
});

function setup() {
  let scope = 0, link = 0, now = 1_800_000_000_000;
  const local = vi.fn(async () => [engine('example')]);
  const remote = vi.fn(async (_device: string) => [engine('_root__example')]);
  const readCaps = vi.fn(async (_device: string): Promise<RemoteAgentCaps> => caps);
  const readQuota = vi.fn(async (_member: ProviderGroupMember, _engine: PluginEngineView): Promise<PluginGroupQuotaFacts> => null);
  const readBuiltinPool = vi.fn(async () => null);
  const directory = createProviderGroupDirectory({
    listLocalProviders: async () => [], localDeviceName: () => 'Local', listDevices: async () => [device('mini')],
    readDeviceProviders: async () => [], listReceivedShares: () => [], isMobilePlatform: () => false, now: () => now,
    pluginGroups: {
      listLocalEngines: local, readRemoteEngines: remote, readCaps, readQuota,
      captureScope: () => { const captured = scope; return () => captured === scope; },
      captureLink: () => { const captured = link; return () => captured === link; },
    },
  });
  let running = false;
  const router = createProviderGroupRouter({
    directory, readGroup: () => config, listBindings: () => ({ task: { providerId: rootId, memberKey: 'local', at: now } }),
    isTurnRunning: () => running, externalRunning: () => 100, now: () => now,
    readPoolScheduling: readBuiltinPool, readPoolModelAvailability: readBuiltinPool,
  });
  const pick = (selected = model) => router.pick({ providerId: rootId, agentKind: 'acp', model: selected, localTask: true });
  return { local, remote, readCaps, readQuota, readBuiltinPool, directory, router, pick, now: () => now,
    close: () => { link++; }, swapOwner: () => { scope++; }, advance: (ms: number) => { now += ms; },
    setRunning: () => { running = true; },
  };
}

describe('local plugin engine computer groups', () => {
  it('checks the requested local model before routing or reporting group availability', async () => {
    const f = setup();
    f.local.mockImplementation(async (providerId?: string, requested?: string) => [
      engine('example', providerId === rootId && requested === model ? {} : { models: [] }),
    ]);
    expect(await f.pick()).toMatchObject({ kind: 'member', member: { key: 'local' } });
    f.local.mockClear();
    await f.router.view(rootId, { model, agentKind: 'acp' });
    expect(f.local).toHaveBeenCalledWith(rootId, model);
  });

  it('pairs legacy and rooted public installations but excludes other namespaces, variants and ambiguous devices', async () => {
    const f = setup();
    expect(await f.directory.listCandidates(rootId, null)).toMatchObject([{ key: remoteKey }]);
    const reject = async (views: PluginEngineView[]) => {
      f.remote.mockResolvedValue(views);
      f.directory.invalidate('mini');
      expect(await f.directory.listCandidates(rootId, null)).toEqual([]);
    };
    await reject([engine('_ns__local__example')]);
    await reject([engine('_ns__org__example')]);
    await reject([engine('arch_01234567890123456789012345678901')]);
    await reject([engine('example', { providerId: rootId + '~abc12345', key: 'example:ag~abc12345' })]);
    await reject([engine('example', { providerId: rootId + '@openai' })]);
    await reject([engine('example', { accountProviderOf: 'example:ag' })]);
    await reject([engine('example', { hostModelRouting: { protocols: ['openai-chat'] }, models: [] })]);
    await reject([engine('example'), engine('_root__example')]);
    expect(await f.directory.listCandidates(rootId, config)).toMatchObject([{
      key: remoteKey, blocked: 'mismatch', pluginGroupReason: 'ambiguous-engine',
    }]);
    f.local.mockResolvedValue([engine('_ns__org__example')]);
    f.remote.mockResolvedValue([engine('_ns__org__example')]);
    f.directory.invalidate();
    expect(await f.directory.listCandidates('acp-plugin:_ns__org__example:ag', null)).toHaveLength(1);
  });

  it('keeps ordinary wire normalization unchanged and allows only one matching base engine per computer', () => {
    expect(normalizeProviderGroupConfig(raw, rootId)).toBeNull();
    expect(config.members.map(member => member.key)).toEqual(['local', remoteKey]);
    expect(normalizeLocalProviderGroupConfig({ ...raw, members: [...raw.members,
      { kind: 'device', agentDeviceId: 'mini', providerId: rootId }] }, rootId)).toBeNull();
    expect(normalizeLocalProviderGroupConfig({ ...raw, allowFast: true, localAccountIds: ['foo'],
      members: [...raw.members, { kind: 'share', agentDeviceId: 'share:s', providerId: remoteId }] }, rootId))
      .toEqual(config);
  });

  it('reuses live capabilities for candidates and picking, but rejects missing capability after expiry or link/owner change', async () => {
    const f = setup();
    f.setRunning();
    expect(await f.directory.listCandidates(rootId, null)).toHaveLength(1);
    expect(await f.pick()).toMatchObject({ kind: 'member', member: { key: remoteKey } });
    expect(f.readCaps).toHaveBeenCalledTimes(1);
    f.readCaps.mockResolvedValue({ ...caps, pluginEngineGroupAssigned: undefined });
    f.advance(15_001);
    expect(await f.pick()).toMatchObject({ kind: 'unavailable' });
    expect(await f.directory.listCandidates(rootId, config)).toMatchObject([{ key: remoteKey, blocked: 'mismatch', pluginGroupReason: 'peer-too-old' }]);
    f.readCaps.mockResolvedValue(caps);
    f.close();
    expect(await f.pick()).toMatchObject({ kind: 'member', member: { key: remoteKey } });
    f.readCaps.mockRejectedValue(new Error('offline'));
    f.swapOwner();
    expect(await f.pick()).toMatchObject({ kind: 'unavailable' });
    expect(f.readBuiltinPool).not.toHaveBeenCalled();
  });

  it('rejects a timed-out capability read rather than selecting an old machine', async () => {
    vi.useFakeTimers();
    try {
      const f = setup();
      f.setRunning();
      f.readCaps.mockImplementation(() => new Promise(() => {}));
      const pending = f.pick();
      await vi.advanceTimersByTimeAsync(3001);
      expect(await pending).toMatchObject({ kind: 'unavailable' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not infer arbitrary models from an empty catalog or an explicitly disabled default', async () => {
    const f = setup();
    f.local.mockResolvedValue([engine('example', { models: [], defaultModelAllowed: false })]);
    f.remote.mockResolvedValue([engine('_root__example', { models: [], defaultModelAllowed: false })]);
    expect(await f.pick()).toMatchObject({ kind: 'unavailable' });
    expect(await f.pick('default')).toMatchObject({ kind: 'unavailable' });
    f.local.mockResolvedValue([engine('example', { disabledModels: [{ id: model, displayName: 'Test' }] })]);
    f.remote.mockResolvedValue([engine('_root__example', { models: [] })]);
    f.directory.invalidate();
    expect(await f.pick()).toMatchObject({ kind: 'unavailable' });
    expect(await f.pick('default')).toMatchObject({ kind: 'member', member: { key: remoteKey } });
  });

  it('schedules each device as one member, with one usable pool account, exact model quota, cooling and local binding load', async () => {
    const f = setup();
    const account = (remainingPercent: number) => ({ eligible: true, usage: { updatedAt: f.now(),
      windows: [{ label: 'quota', remainingPercent, models: [model], resetsAt: f.now() + 10_000, windowMinutes: 60 }] } });
    f.readQuota.mockImplementation(async member => member.kind === 'local' ? [account(0), account(60)] : null);
    expect(await f.pick()).toMatchObject({ kind: 'member', member: { key: 'local' } });
    expect(await f.router.view(rootId, { model, agentKind: 'acp' })).toMatchObject({ members: [
      { key: 'local', state: 'available', quota: { usedPercent: 40 } }, { key: remoteKey },
    ] });
    f.readQuota.mockImplementation(async member => member.kind === 'local' ? [account(0), account(0)] : null);
    expect(await f.pick()).toMatchObject({ kind: 'member', member: { key: remoteKey } });
    expect(await f.pick('other')).toMatchObject({ kind: 'member', member: { key: 'local' } });
    f.router.markCooling(rootId, remoteKey, f.now() + 1000, model);
    expect(await f.pick()).toMatchObject({ kind: 'unavailable' });
    f.advance(1001);
    expect(await f.pick()).toMatchObject({ kind: 'member', member: { key: remoteKey } });
    f.readQuota.mockResolvedValue(null);
    f.setRunning();
    expect(await f.pick()).toMatchObject({ kind: 'member', member: { key: remoteKey } });
  });
});

describe('plugin engine group start preflight', () => {
  it('keeps a plugin start eligible to proceed without a group when clearing a stale ordinary binding fails', async () => {
    const readProviderGroupBinding = vi.fn(() => ({ providerId: 'anthropic', memberKey: 'local', at: 1 }));
    const writeProviderGroupBinding = vi.fn(async () => { throw new Error('disk unavailable'); });
    const log = { warn: vi.fn() };
    const assignPluginGroup = vi.fn(async () => { throw new Error('must not attempt another group write'); });
    const result = await applyPluginGroupAssignmentBeforeStart(
      { id: 'task-without-model' }, { readProviderGroupBinding, writeProviderGroupBinding, log }, assignPluginGroup,
    );
    expect(result).toBeNull();
    expect(writeProviderGroupBinding).toHaveBeenCalledExactlyOnceWith('task-without-model', null);
    expect(log.warn).toHaveBeenCalledExactlyOnceWith('provider group: failed to clear stale binding before plugin engine start', {
      sessionId: 'task-without-model', error: 'disk unavailable',
    });
    expect(assignPluginGroup).not.toHaveBeenCalled();
  });

  it('retains SSH bindings and sends only plugin group bindings through new assignment', async () => {
    const readProviderGroupBinding = vi.fn(() => ({ providerId: 'anthropic', memberKey: 'local', at: 1 }));
    const writeProviderGroupBinding = vi.fn(async () => {});
    const log = { warn: vi.fn() };
    const assignPluginGroup = vi.fn(async () => 'assigned');
    const deps = { readProviderGroupBinding, writeProviderGroupBinding, log };
    expect(await applyPluginGroupAssignmentBeforeStart({ id: 'ssh-task', remoteHostId: 'ssh' }, deps, assignPluginGroup)).toBeNull();
    expect(readProviderGroupBinding).not.toHaveBeenCalled();
    expect(writeProviderGroupBinding).not.toHaveBeenCalled();
    expect(await applyPluginGroupAssignmentBeforeStart({ id: 'stale-task' }, deps, assignPluginGroup)).toBeNull();
    expect(writeProviderGroupBinding).toHaveBeenCalledExactlyOnceWith('stale-task', null);
    expect(assignPluginGroup).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
    readProviderGroupBinding.mockReturnValue({ providerId: rootId, memberKey: 'local', at: 1 });
    expect(await applyPluginGroupAssignmentBeforeStart({ id: 'plugin-task' }, deps, assignPluginGroup)).toBe('assigned');
    expect(writeProviderGroupBinding).toHaveBeenCalledTimes(1);
    expect(assignPluginGroup).toHaveBeenCalledOnce();
  });
});

describe('plugin engine group task routes', () => {
  function sessionFixture(signals: { reason?: string; usageLimit?: boolean } = { reason: 'acp-auth-required' }) {
    const f = setup();
    let row: PluginGroupSessionRow = {
      agentKind: 'acp', providerId: rootId, agentDeviceId: null, sdkSessionId: null, remoteHostId: null, model,
    };
    let binding: ProviderGroupBinding | null = null;
    let history = false, owner = 'owner', accountAvailable = false, error = true;
    const writeBinding = vi.fn(async (_id: string, next: { providerId: string; memberKey: string } | null) => {
      binding = next ? { ...next, at: f.now() } : null;
    });
    const persistRoute = vi.fn(async (_id: string, route: { agentDeviceId: string | null; providerId: string }) => {
      row = { ...row, ...route };
    });
    const switchRoute = vi.fn(async (id: string, route: { agentDeviceId: string | null; providerId: string }, _model: string, assertCurrent: () => void) => {
      assertCurrent();
      await persistRoute(id, route);
      row.sdkSessionId = null;
      error = false;
    });
    const hasHistory = vi.fn(async (_id: string) => history);
    const routing = createPluginGroupSessionRouting({
      ...f, readGroup: () => config, readBinding: () => binding, writeBinding, readRow: async () => ({ ...row }),
      persistRoute, hasHistory, isReleased: () => false,
      canSwitchAccount: async () => accountAvailable, hasExplicitRemoteAccountExhaustion: async () => false,
      readStopError: async () => error ? { id: 'error-1', providerId: row.providerId, signals } : null,
      isRunning: () => false, switchRoute, ownerScope: () => owner,
    });
    const input = { sessionId: 'new-task', providerId: rootId, model, excluded: false };
    return { ...f, routing, input, writeBinding, persistRoute, switchRoute, hasHistory,
      row: () => row, binding: () => binding,
      setRow: (patch: Partial<PluginGroupSessionRow>) => { row = { ...row, ...patch }; },
      setHistory: () => { history = true; }, swapSessionOwner: () => { owner = 'next'; },
      setAccountAvailable: () => { accountAvailable = true; },
      assignExisting: (key: string) => writeBinding('new-task', { providerId: rootId, memberKey: key }),
    };
  }

  it('routes explicitly selected new tasks to the local or remote base engine and persists the group separately', async () => {
    const local = sessionFixture();
    expect(await local.routing.beforeStart(local.input)).toMatchObject({ agentKind: 'acp', route: { agentDeviceId: null, providerId: rootId } });
    expect(local.binding()).toMatchObject({ providerId: rootId, memberKey: 'local' });
    const remote = sessionFixture();
    remote.setRunning();
    expect(await remote.routing.beforeStart(remote.input)).toMatchObject({ agentKind: 'acp', route: { agentDeviceId: 'mini', providerId: remoteId } });
    expect(remote.row()).toMatchObject({ agentDeviceId: 'mini', providerId: remoteId });
    expect(remote.binding()).toMatchObject({ providerId: rootId, memberKey: remoteKey });
  });

  it('does not move a task with native history and reconciles a conflicting binding to the persisted route', async () => {
    const f = sessionFixture();
    f.setRow({ sdkSessionId: 'native' });
    expect(await f.routing.beforeStart(f.input)).toBeNull();
    expect(f.persistRoute).not.toHaveBeenCalled();
    await f.assignExisting(remoteKey);
    expect(await f.routing.beforeStart(f.input)).toMatchObject({ member: { key: 'local' }, retryable: false });
    expect(f.binding()?.memberKey).toBe('local');
    expect(f.persistRoute).not.toHaveBeenCalled();
    f.setRow({ providerId: 'acp-plugin:other:ag' });
    expect(await f.routing.beforeStart({ ...f.input, providerId: 'acp-plugin:other:ag' })).toBeNull();
    expect(f.binding()).toBeNull();
  });

  it('only changes members for an explicitly undelivered first start failure and does not retry ambiguous opens', async () => {
    const f = sessionFixture();
    const ctx = (await f.routing.beforeStart(f.input))!;
    expect(await f.routing.nextAfterStartFailure(ctx, new Error('[REMOTE_AGENT_TIMEOUT] unknown delivery'))).toBeNull();
    expect(f.binding()?.memberKey).toBe('local');
    const next = await f.routing.nextAfterStartFailure(ctx, new PluginGroupStartNotDispatchedError(new Error('[REMOTE_AGENT_PEER_TOO_OLD] update')));
    expect(next).toMatchObject({ route: { agentDeviceId: 'mini', providerId: remoteId } });
    expect(f.binding()?.memberKey).toBe(remoteKey);
    f.setRow({ sdkSessionId: 'native' });
    expect(await f.routing.nextAfterStartFailure(next!, new PluginGroupStartNotDispatchedError(new Error('[REMOTE_AGENT_PEER_TOO_OLD] update')))).toBeNull();
    expect(f.binding()?.memberKey).toBe(remoteKey);
  });

  it('does not assign a task with local history even when its native session ID is missing', async () => {
    const f = sessionFixture();
    f.setHistory();
    expect(await f.routing.beforeStart(f.input)).toBeNull();
    expect(f.writeBinding).not.toHaveBeenCalled();
    expect(f.persistRoute).not.toHaveBeenCalled();
  });

  it('does not save a group binding into the next account when it switches during the last history check', async () => {
    const f = sessionFixture();
    f.hasHistory.mockImplementation(async () => {
      if (f.hasHistory.mock.calls.length === 3) f.swapSessionOwner();
      return false;
    });
    await expect(f.routing.beforeStart(f.input)).rejects.toThrow('superseded');
    expect(f.writeBinding).not.toHaveBeenCalled();
    expect(f.persistRoute).not.toHaveBeenCalled();
  });

  it('does not silently fall back to another computer when saving a route fails', async () => {
    const f = sessionFixture();
    f.setRunning();
    f.persistRoute.mockRejectedValueOnce(new Error('write failed'));
    await expect(f.routing.beforeStart(f.input)).rejects.toThrow('write failed');
    expect(f.binding()).toBeNull();
    expect(f.row()).toMatchObject({ agentDeviceId: null, providerId: rootId });
  });

  it.each([
    { providerId: undefined }, { providerId: rootId + '~account' }, { providerId: rootId + '@openai' },
    { agentDeviceId: 'mini' }, { resumeSessionId: 'native' }, { excluded: true },
  ])('declines an ineligible new task %j', async patch => {
    const f = sessionFixture();
    expect(await f.routing.beforeStart({ ...f.input, ...patch })).toBeNull();
    expect(f.writeBinding).not.toHaveBeenCalled();
  });

  it.each([{ reason: 'acp-auth-required' }, { usageLimit: true }])('requires a current account error, preserves same-computer account recovery, and changes route only after explicit selection (%j)', async signals => {
    const f = sessionFixture(signals);
    await f.routing.beforeStart(f.input);
    f.setRow({ sdkSessionId: 'native' });
    const account = (remainingPercent: number) => ({ eligible: true, usage: { updatedAt: f.now(),
      windows: [{ label: 'quota', remainingPercent, models: [model], resetsAt: f.now() + 60_000, windowMinutes: 60 }] } });
    f.readQuota.mockImplementation(async member => [account(member.kind === 'local' ? 0 : 60)]);
    f.directory.invalidate();
    const offer = await f.routing.suggestSwitch(f.input.sessionId);
    expect(offer).toMatchObject({ kind: 'plugin-switch', memberKey: remoteKey });
    expect(f.switchRoute).not.toHaveBeenCalled();
    expect(f.binding()?.memberKey).toBe('local');
    expect(await f.routing.switchTo(f.input.sessionId, remoteKey)).toBe(true);
    expect(f.switchRoute).toHaveBeenCalledTimes(1);
    expect(f.row()).toMatchObject({ providerId: remoteId, agentDeviceId: 'mini', sdkSessionId: null });
    expect(f.binding()?.memberKey).toBe(remoteKey);
    const blocked = sessionFixture(signals);
    await blocked.routing.beforeStart(blocked.input);
    blocked.setAccountAvailable();
    expect(await blocked.routing.suggestSwitch(blocked.input.sessionId)).toBeNull();
    expect(await blocked.routing.switchTo(blocked.input.sessionId, remoteKey)).toBe(false);
    expect(blocked.switchRoute).not.toHaveBeenCalled();
  });

  it('rejects old peers at the router instead of assigning a first task to them', async () => {
    const f = sessionFixture();
    f.setRunning();
    f.readCaps.mockResolvedValue({ ...caps, pluginEngineGroupAssigned: undefined });
    await expect(f.routing.beforeStart(f.input)).rejects.toThrow('REMOTE_AGENT_GROUP_FULL');
    expect(f.binding()).toBeNull();
  });

  it.each(['ssh', 'externalApplication', 'deviceHosted', 'controlledShare', 'modelGroup', 'bot', 'review', 'historyRecovery'] as const)('excludes %s at the start boundary', field => {
    const input = { row: { status: 'active', source: 'desktop' }, ssh: false, externalApplication: false, deviceHosted: false,
      controlledShare: false, modelGroup: false, bot: false, review: false, historyRecovery: false };
    expect(pluginGroupExcludedSession(input)).toBe(false);
    expect(pluginGroupExcludedSession({ ...input, [field]: true })).toBe(true);
    expect(pluginGroupExcludedSession({ ...input, row: { ...input.row, orcaRole: 'worker' } })).toBe(true);
    expect(pluginGroupExcludedSession({ ...input, row: { ...input.row, orcaRemoteLead: 'remote-worker' } })).toBe(true);
  });

  it('does not limit a plugin group member on a shortened usage report', () => {
    const now = 1_800_000_000_000;
    const windows = [{ label: 'Claude and GPT models · weekly', remainingPercent: 0, resetsAt: now + 3_600_000, windowMinutes: 10_080 }];
    const facts = (windowsTruncated?: true): PluginGroupQuotaFacts => [{ eligible: true, usage: { updatedAt: now, windows, windowsTruncated } }];
    expect(pluginGroupUsageState(facts(), 'gemini-4-neon', now)).toMatchObject({ limited: true });
    expect(pluginGroupUsageState(facts(true), 'gemini-4-neon', now)).toMatchObject({ limited: false, available: true, resetAtMs: null });
  });

  it('matches group-labeled plugin windows in pluginGroupUsageState when all window model lists are empty', () => {
    const now = 1_800_000_000_000;
    const resetsAt = now + 3_600_000;
    const unresolved: PluginGroupQuotaFacts = [{
      eligible: true,
      usage: {
        updatedAt: now,
        windows: [
          { label: 'Gemini models · 5h', remainingPercent: 0, resetsAt, windowMinutes: 300, models: [] },
          { label: 'Claude and GPT models · weekly', remainingPercent: 75, resetsAt, windowMinutes: 10_080, models: [] },
          { label: 'Unused', remainingPercent: 0, resetsAt, windowMinutes: 300, models: [] },
        ],
      },
    }];
    expect(pluginGroupUsageState(unresolved, 'gemini-4-neon', now)).toMatchObject({ limited: true, resetAtMs: resetsAt });
    expect(pluginGroupUsageState(unresolved, 'claude-opus-4-7', now)).toMatchObject({ limited: false, resetAtMs: null });

    const resolved: PluginGroupQuotaFacts = [{
      eligible: true,
      usage: {
        updatedAt: now,
        windows: [
          { label: 'Gemini models · 5h', remainingPercent: 80, resetsAt, windowMinutes: 300, models: ['gemini-4-neon'] },
          { label: 'Claude and GPT models · weekly', remainingPercent: 0, resetsAt, windowMinutes: 10_080, models: [] },
        ],
      },
    }];
    expect(pluginGroupUsageState(resolved, 'claude-opus-4-7', now)).toMatchObject({ limited: false, resetAtMs: null });
  });

  it('matches legacy Antigravity group labels when window model lists are omitted', () => {
    const now = 1_800_000_000_000;
    const claudeResetsAt = now + 2 * 86_400_000;
    const providerId = 'acp-plugin:_ns__local__cindy-antigravity-acp:agy';
    const legacy: PluginGroupQuotaFacts = [{
      eligible: true,
      providerId,
      usage: {
        updatedAt: now,
        windows: [
          { label: 'Gemini Models · 5h', remainingPercent: 93, resetsAt: now + 3_600_000, windowMinutes: 300 },
          { label: 'Gemini Models · weekly', remainingPercent: 85, resetsAt: now + 86_400_000, windowMinutes: 10_080 },
          { label: 'Claude and GPT models · weekly', remainingPercent: 0, resetsAt: claudeResetsAt, windowMinutes: 10_080 },
        ],
      },
    }];
    expect(pluginGroupUsageState(legacy, 'gemini-4-hydrogen', now)).toMatchObject({ limited: false, resetAtMs: null });
    expect(pluginGroupUsageState(legacy, 'gemini-4-neon', now)).toMatchObject({ limited: false, resetAtMs: null });
    expect(pluginGroupUsageState(legacy, 'claude-sonnet-4-6', now)).toMatchObject({ limited: true, resetAtMs: claudeResetsAt });
    expect(pluginGroupUsageState(legacy, undefined, now)).toMatchObject({ limited: true, resetAtMs: claudeResetsAt });
  });
});
