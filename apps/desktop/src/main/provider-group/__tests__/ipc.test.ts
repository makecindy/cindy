import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { ipcMain, type IpcMainInvokeEvent } from 'electron';

vi.mock('../../subscription-accounts/quotaWriterCore.js', () => ({
  withDesktopSubscriptionWriter: <T>(work: () => Promise<T>) => work(),
}));
vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock('../fastPolicyRuntime.js', () => ({ groupFastPolicyPending: vi.fn(() => false), syncGroupFastPolicy: vi.fn(async () => {}) }));
vi.mock('../../device-link/dispatch.desktop.js', () => ({ notifyProviderShareCatalogChanged: vi.fn() }));
vi.mock('../runtime.js', () => ({
  getProviderGroupDirectory: vi.fn(),
  getProviderGroupRouter: vi.fn(),
  getProviderGroupRemoteClient: vi.fn(),
  readProviderGroupOfSession: vi.fn(),
  readProviderGroupRebalanceSuggestion: vi.fn(),
  recordProviderGroupRebalanceDecision: vi.fn(),
  setProviderGroupRebalancePreference: vi.fn(),
}));
vi.mock('../store.js', () => ({ readProviderGroup: vi.fn(), writeProviderGroup: vi.fn(), listProviderGroups: vi.fn() }));
vi.mock('../bindings.desktop.js', () => ({ pruneProviderGroupBindings: vi.fn() }));
vi.mock('../../maker-host/createDesktopProviderService.js', () => ({ getDesktopProviderService: vi.fn() }));
vi.mock('../../subscription-accounts/runtime.js', () => ({ refreshSubscriptionPool: vi.fn() }));
vi.mock('../../subscription-accounts/apiKeyMembers.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../subscription-accounts/apiKeyMembers.js')>()),
  apiKeyPoolMembers: () => [], apiKeyMemberForConnection: () => undefined, migratedLocalAccountGroup: () => false,
}));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: vi.fn(() => 'owner-a'),
  isAppSessionBoundaryPending: vi.fn(() => false),
}));
vi.mock('../../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent: vi.fn() }));
vi.mock('../../device-link/index.js', () => ({ broadcast: vi.fn(), getSelfDeviceId: vi.fn(() => 'self'), remoteInvoke: vi.fn(), remoteBackgroundInvoke: vi.fn() }));
vi.mock('../managementClient.js', () => ({ invokeProviderManagement: vi.fn() }));
vi.mock('../../device-link/providerShareGuest.js', () => ({
  captureProviderShareGroupRecovery: vi.fn<() => (ids: readonly string[]) => Promise<void>>(() => async () => {}),
}));
vi.mock('../../device-link/providerShareRuntime.js', () => ({
  executeProviderShareManagementCommand: vi.fn(), parseProviderShareCommand: vi.fn(),
}));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));

import type { LocalProviderKeyChecks, ProviderGroupCandidate, ProviderGroupConfig } from '../../../shared/providerGroup';
import type { ProviderManagementRequest, ProviderShareManagementCommand } from '../../../shared/providerManagement';
import {
  executeProviderGroupCommand,
  markMembersUnreachableHere,
  parseProviderGroupCommand,
  registerProviderGroupIpc,
  createProviderGroupCommandDeps,
  PROVIDER_GROUP_REACHABILITY_CHECK_TIMEOUT_MS,
  type ProviderGroupCommandDeps,
} from '../ipc';
import { handleProviderManagementRequest, parseProviderManagementRequest } from '../management';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../appSessionState';
import { executeProviderShareManagementCommand, parseProviderShareCommand } from '../../device-link/providerShareRuntime';
import { getProviderGroupDirectory, getProviderGroupRouter } from '../runtime';
import { invokeProviderManagement } from '../managementClient';
import { captureProviderShareGroupRecovery } from '../../device-link/providerShareGuest';
import { pruneProviderGroupBindings } from '../bindings.desktop';
import { listProviderGroups, readProviderGroup, writeProviderGroup } from '../store';
import { broadcast } from '../../device-link/index';
import { setBroadcastTapListener } from '../../device-link/broadcast-tap';
import { createProviderGroupDirectory } from '../directory';
import { connectTestMaintenanceGate, disconnectTestMaintenanceGate } from '../../instance-runtime/__tests__/maintenanceGateFixture';
import type { ProviderView } from '@cindy/model-providers';
import type { OpenAiGroupProbeResult } from '../../../shared/openAiAccountGroup';
import { beginProviderRouteMutation } from '../../maker-host/provider-route.js';

const LOCAL = { key: 'local', kind: 'local' as const, agentDeviceId: null, providerId: 'anthropic', limit: 4, weight: 1, paused: false };
const MINI = {
  key: 'device:mini:anthropic-1a2b3c4d',
  kind: 'device' as const,
  agentDeviceId: 'mini',
  providerId: 'anthropic-1a2b3c4d',
  label: 'stale label',
  limit: 4,
  weight: 1,
  paused: false,
};
const SHARED = {
  ...MINI, key: 'share:s1:anthropic', kind: 'share' as const, agentDeviceId: 'share:s1', providerId: 'anthropic',
};

it('admits distinct OpenAI connections from either anchor and probes only API keys', async () => {
  const model = { id: 'gpt-4.1-mini', name: 'mini', contextWindow: 100_000, efforts: [], defaultEffort: null };
  const subscription = (id: string) => ({ id, name: id, source: 'builtin', auth: { method: 'oauth' },
    subscriptionPool: 'openai', connected: true, models: {}, routing: {} }) as ProviderView;
  const api = (id: string) => ({ id, name: id, source: 'user', auth: { method: 'apiKey' }, agents: ['codex'],
    connected: true, models: { codex: [model] }, routing: { codex: {
      upstream: 'https://api.openai.com/v1', authStrategy: 'api-key-header', wireProtocol: 'openai-responses',
    } } }) as ProviderView;
  const records = [subscription('openai'), subscription('other-subscription'), api('work-key'), api('lab-key'),
    { ...api('gateway'), routing: { codex: { upstream: 'https://proxy.example/v1', authStrategy: 'api-key-header' } } } as ProviderView];
  const d = deps([]);
  const groups: Record<string, ProviderGroupConfig> = {};
  d.listLocalAccounts = vi.fn(async () => records);
  d.listGroups = () => groups;
  d.readGroup = id => groups[id] ?? null;
  d.writeGroup.mockImplementation(async (id: string, group: ProviderGroupConfig) => (groups[id] = group));
  const probe = vi.fn<NonNullable<ProviderGroupCommandDeps['probeAccount']>>().mockResolvedValueOnce({
    ok: false, code: 'MODEL_NOT_FOUND',
  }).mockResolvedValue({ ok: true });
  d.probeAccount = probe;
  for (const anchor of ['openai', 'work-key']) {
    expect(await executeProviderGroupCommand(d, { action: 'account-list', providerId: anchor })).toEqual(
      records.slice(0, 4).map(record => expect.objectContaining({ id: record.id, included: record.id === anchor })),
    );
  }
  const merge = (providerId: string, targetProviderId: string) =>
    executeProviderGroupCommand(d, { action: 'account-merge', providerId, targetProviderId });
  await expect(merge('openai', 'other-subscription')).rejects.toThrow('PRECONDITION_FAILED');
  await expect(merge('openai', 'lab-key')).rejects.toThrow('PRECONDITION_FAILED');
  expect(probe).not.toHaveBeenCalled();
  await expect(merge('work-key', 'openai')).resolves.toEqual({ ok: false, code: 'MODEL_NOT_FOUND' });
  expect(groups).toEqual({});
  await expect(merge('work-key', 'openai')).resolves.toEqual({ ok: true });
  await expect(merge('other-subscription', 'lab-key')).resolves.toEqual({ ok: true });
  await expect(merge('work-key', 'openai')).rejects.toThrow('PRECONDITION_FAILED');
  await expect(merge('openai', 'work-key')).rejects.toThrow('PRECONDITION_FAILED');
  expect(groups.openai?.localAccountIds).toEqual(['work-key']);
  expect(groups['lab-key']?.localAccountIds).toEqual(['other-subscription']);
  for (const [providerId, targetId] of [['openai', 'openai'], ['work-key', 'openai'],
    ['lab-key', 'lab-key'], ['other-subscription', 'lab-key']]) {
    await expect(executeProviderGroupCommand(d, { action: 'account-detail', providerId })).resolves.toMatchObject({
      group: { providerId: targetId, config: groups[targetId], members: [expect.any(Object), expect.any(Object)] },
    });
  }
  expect(() => parseProviderManagementRequest({ action: 'manage-group', command: {
    action: 'account-detail', providerId: 'work-key',
  } })).toThrow();
  for (const [providerId, accountId] of [['openai', 'work-key'], ['lab-key', 'other-subscription']]) {
    const snapshot = groups[providerId]!;
    const allocate = (edit: unknown) => {
      const command = parseProviderGroupCommand({ action: 'account-allocation', providerId, expectedConfig: groups[providerId], edit });
      if (command.action !== 'account-allocation') throw new Error('Unexpected allocation command');
      return executeProviderGroupCommand(d, command);
    };
    await expect(allocate({ accountId, weight: 3 })).resolves.toMatchObject({ localAccountSettings: { weights: { [accountId]: 3 } } });
    await expect(allocate({ accountId: providerId, weight: 2 })).resolves.toMatchObject({
      localAccountSettings: { weights: { [accountId]: 3, [providerId]: 2 } },
    });
    await expect(allocate({ accountId, paused: true })).resolves.toMatchObject({ localAccountSettings: { paused: [accountId] } });
    await expect(allocate({ accountId: providerId, limit: 2 })).resolves.toMatchObject({
      localAccountSettings: { limits: { [providerId]: 2 }, paused: [accountId] },
    });
    await expect(allocate({ order: [accountId, providerId] })).resolves.toMatchObject({
      localAccountSettings: { order: [accountId, providerId] },
    });
    await expect(allocate({ strategy: 'weighted' })).resolves.toMatchObject({ strategy: 'weighted' });
    await expect(allocate({ accountId: 'unrelated', weight: 10 })).rejects.toThrow('PRECONDITION_FAILED');
    expect(d.writeGroup).toHaveBeenCalledWith(providerId, expect.anything(), snapshot);
    expect(() => parseProviderManagementRequest({ action: 'manage-group', command: {
      action: 'account-allocation', providerId, expectedConfig: snapshot, edit: { strategy: 'round' },
    } })).toThrow();
  }
  expect(probe.mock.calls).toEqual([['work-key'], ['work-key'], ['lab-key']]);
});

function billingMergeFixture(canonical: boolean, keyIsSource: boolean) {
  const model = { id: 'gpt-4.1-mini', name: 'mini', contextWindow: 100_000, efforts: [], defaultEffort: null };
  const key = { id: 'billing-key', name: 'Key', source: 'user', auth: { method: 'apiKey' }, agents: ['codex'],
    connected: true, models: { codex: [model] }, routing: { codex: {
      upstream: 'https://api.openai.com/v1', authStrategy: 'api-key-header', wireProtocol: 'openai-responses',
    } } } as ProviderView;
  const subscription = { id: 'other-subscription', name: 'Subscription', source: 'builtin', auth: { method: 'oauth' },
    subscriptionPool: 'openai', connected: true, models: {}, routing: {} } as ProviderView;
  let records = [key, subscription];
  const d = deps([]);
  d.listLocalAccounts = vi.fn(async () => records);
  d.listGroups = () => ({});
  const write = vi.fn(async (_source: string, _target: string, assertCurrent: () => void) => { assertCurrent(); });
  if (canonical) d.mergeLocalAccounts = write;
  const probe = vi.fn<NonNullable<ProviderGroupCommandDeps['probeAccount']>>();
  d.probeAccount = probe;
  const source = keyIsSource ? key.id : subscription.id;
  const target = keyIsSource ? subscription.id : key.id;
  return { d, probe, write, key, subscription, source, target, setRecords: (next: ProviderView[]) => { records = next; },
    merge: () => executeProviderGroupCommand(d, { action: 'account-merge', providerId: source, targetProviderId: target }) };
}
const decline: OpenAiGroupProbeResult = { ok: false, code: 'QUOTA_EXCEEDED', billingCode: 'credit_balance_exhausted' };

it.each([
  [false, false], [false, true], [true, false], [true, true],
] as const)('merges a billing-held key with real failed probe retained (canonical=%s, keyIsSource=%s)', async (canonical, keyIsSource) => {
  const f = billingMergeFixture(canonical, keyIsSource);
  f.probe.mockResolvedValue(decline);
  await expect(f.merge()).resolves.toEqual({ ok: true, probe: decline });
  expect(f.probe).toHaveBeenCalledExactlyOnceWith(f.key.id);
  if (canonical) expect(f.write).toHaveBeenCalledExactlyOnceWith(f.source, f.target, expect.any(Function));
  else expect(f.d.writeGroup).toHaveBeenCalledExactlyOnceWith(f.target, expect.objectContaining({ localAccountIds: [f.source] }), null);
  expect(f.d.changed).toHaveBeenCalledExactlyOnceWith(f.target);
  expect(decline.ok).toBe(false);
});

it.each(['AUTH_INVALID', 'RATE_LIMITED', 'MODEL_NOT_FOUND', 'QUOTA_EXCEEDED', 'UNKNOWN'] as const)('does not merge on a nonbilling %s probe failure', async code => {
  const f = billingMergeFixture(true, true);
  const result = { ok: false, code };
  f.probe.mockResolvedValue(result);
  await expect(f.merge()).resolves.toEqual(result);
  expect(f.write).not.toHaveBeenCalled();
  expect(f.d.changed).not.toHaveBeenCalled();
});

it('rejects a billing probe when its credential revision changes before commit', async () => {
  const f = billingMergeFixture(true, true);
  f.probe.mockImplementation(async () => {
    const finish = beginProviderRouteMutation(f.key.id);
    finish.commit(); finish();
    return decline;
  });
  await expect(f.merge()).rejects.toThrow('PRECONDITION_FAILED');
  expect(f.write).not.toHaveBeenCalled();
  expect(f.d.changed).not.toHaveBeenCalled();
});

it('rejects a billing probe when the target became an alias while testing', async () => {
  const f = billingMergeFixture(true, false);
  f.probe.mockImplementation(async () => {
    f.setRecords([f.subscription, { ...f.key, subscriptionPoolAlias: true, subscriptionPoolTarget: 'another-provider' }]);
    return decline;
  });
  await expect(f.merge()).rejects.toThrow('PRECONDITION_FAILED');
  expect(f.write).not.toHaveBeenCalled();
  expect(f.d.changed).not.toHaveBeenCalled();
});

it('does not report a successful billing merge when the legacy writer did not save', async () => {
  const f = billingMergeFixture(false, true);
  f.probe.mockResolvedValue(decline);
  f.d.writeGroup.mockResolvedValue(null);
  await expect(f.merge()).rejects.toThrow('PROVIDER_GROUP_CHANGED');
  expect(f.d.changed).not.toHaveBeenCalled();
});

afterEach(() => vi.mocked(isAppSessionBoundaryPending).mockReturnValue(false));

function deps(candidates: ProviderGroupCandidate[], existing: ProviderGroupConfig | null = null) {
  let stored = existing;
  let owner = 'owner-a';
  return {
    switchOwner: (next: string) => { owner = next; },
    ownerKey: vi.fn(() => owner),
    localDeviceId: vi.fn(() => 'self'),
    pruneBindings: vi.fn(async () => {}),
    router: { view: vi.fn(async (providerId: string) => ({ providerId, config: stored, members: [] })) },
    directory: { listCandidates: vi.fn(async () => candidates), resolveMembers: vi.fn(), invalidate: vi.fn() },
    readGroup: vi.fn(() => stored),
    writeGroup: vi.fn(async (_id: string, config: unknown) => {
      stored = config as ProviderGroupConfig | null;
      return stored;
    }),
    changed: vi.fn(),
  } as unknown as ProviderGroupCommandDeps & {
    writeGroup: ReturnType<typeof vi.fn>;
    changed: ReturnType<typeof vi.fn>;
    pruneBindings: ReturnType<typeof vi.fn>;
    switchOwner(next: string): void;
  };
}

describe('parseProviderGroupCommand', () => {
  it('validates and saves an explicit per-task balancing preference', async () => {
    const d = deps([]);
    d.rebalancePreference = vi.fn(async () => true);
    const request = { action: 'rebalance-preference', sessionId: 's1', enabled: false };
    const command = parseProviderGroupCommand(request);
    if (command.action !== 'rebalance-preference') throw new Error('Expected the rebalance preference command');
    expect(await executeProviderGroupCommand(d, command)).toEqual({ ok: true });
    expect(d.rebalancePreference).toHaveBeenCalledWith('s1', false);
    expect(() => parseProviderGroupCommand({ ...request, enabled: 'false' })).toThrow('enabled must be boolean');
    expect(() => parseProviderGroupCommand({ ...request, sessionId: '../s1' })).toThrow();
  });
  it('passes a confirmed message id through parsing and execution', async () => {
    const d = deps([]);
    d.rebalanceDecision = vi.fn(async () => true);
    const request = { action: 'rebalance-decision', sessionId: 's1', memberKey: MINI.key, remember: false, clientId: 'message-a' };
    const command = parseProviderGroupCommand(request);
    if (command.action !== 'rebalance-decision') throw new Error('Expected the rebalance decision command');
    expect(await executeProviderGroupCommand(d, command)).toEqual({ ok: true });
    expect(d.rebalanceDecision).toHaveBeenCalledWith('s1', MINI.key, false, 'message-a');
    expect(() => parseProviderGroupCommand({ ...request, clientId: 'bad id' })).toThrow();
  });

  it('rejects malformed commands', () => {
    expect(() => parseProviderGroupCommand(null)).toThrow();
    expect(() => parseProviderGroupCommand({ action: 'get', providerId: 'bad id' })).toThrow();
    expect(() => parseProviderGroupCommand({ action: 'nope', providerId: 'anthropic' })).toThrow();
    expect(() => parseProviderGroupCommand({ action: 'save', providerId: 'anthropic' })).toThrow();
    expect(parseProviderGroupCommand({ action: 'get', providerId: 'anthropic' })).toEqual({ action: 'get', providerId: 'anthropic' });
  });

  it('accepts listing this computer’s groups and reading a group on another computer', () => {
    expect(parseProviderGroupCommand({ action: 'list' })).toEqual({ action: 'list' });
    expect(parseProviderGroupCommand({ action: 'remote-view', providerId: 'anthropic', deviceId: 'mini' }))
      .toEqual({ action: 'remote-view', providerId: 'anthropic', deviceId: 'mini' });
    expect(() => parseProviderGroupCommand({ action: 'remote-view', providerId: 'anthropic' })).toThrow();
    expect(() => parseProviderGroupCommand({ action: 'remote-view', providerId: 'anthropic', deviceId: 'bad id' })).toThrow();
  });

  it('accepts asking which group a task is in, without a provider id', () => {
    expect(parseProviderGroupCommand({ action: 'session-group', sessionId: 'db5a0a2c-3084-408c-9f78-234fe3c6745c' }))
      .toEqual({ action: 'session-group', sessionId: 'db5a0a2c-3084-408c-9f78-234fe3c6745c' });
    expect(() => parseProviderGroupCommand({ action: 'session-group' })).toThrow();
    expect(() => parseProviderGroupCommand({ action: 'session-group', sessionId: '../x' })).toThrow();
  });

  it('requires an explicit editing snapshot for conditional writes and rejects legacy remote writes', () => {
    const config: ProviderGroupConfig = { strategy: 'expiring', autoSwitch: true, members: [LOCAL] };
    for (const action of ['save-if-current', 'delete-if-current'] as const) {
      for (const expectedConfig of [null, config]) {
        const parsed = parseProviderGroupCommand({ action, providerId: 'anthropic', config, expectedConfig });
        expect(parsed).toMatchObject({ action, expectedConfig });
        expect(parseProviderManagementRequest({ action: 'manage-group', command: parsed })).toEqual({
          action: 'manage-group', command: parsed,
        });
      }
      for (const expectedConfig of [undefined, false, [], {}, { members: [] }]) {
        expect(() => parseProviderGroupCommand({ action, providerId: 'anthropic', config, expectedConfig }))
          .toThrow(/INVALID_PARAMS/);
      }
    }
    for (const action of ['save', 'delete']) {
      expect(() => parseProviderManagementRequest({ action: 'manage-group', command: { action, providerId: 'anthropic', config } }))
        .toThrow(/UNSUPPORTED_CAPABILITY/);
    }
  });
});

describe('executeProviderGroupCommand reads', () => {
  it('includes local connection holds only on the opted-in Settings list', async () => {
    const health = await import('../localOpenAiAccounts');
    const checks: LocalProviderKeyChecks[] = [{ providerId: 'fixture-key', checks: [{ agent: 'codex', hold: 'AUTH_INVALID' }] }];
    const read = vi.spyOn(health, 'localOpenAiKeyChecks').mockReturnValue(checks);
    onTestFinished(() => read.mockRestore());
    vi.mocked(listProviderGroups).mockReturnValue({});
    registerProviderGroupIpc();
    const listener = vi.mocked(ipcMain.handle).mock.calls.at(-1)![1];
    const event = {} as IpcMainInvokeEvent;
    expect(await listener(event, { action: 'list' })).toEqual({});
    expect(read).not.toHaveBeenCalled();
    expect(await listener(event, { action: 'list', includeKeyChecks: true })).toEqual({ groups: {}, keyChecks: checks });
    expect(read).toHaveBeenCalledOnce();
  });

  it('lists local groups without touching the network and forwards remote views', async () => {
    const d = deps([]);
    const listGroups = vi.fn(() => ({ anthropic: { strategy: 'expiring', autoSwitch: true, members: [] } }));
    const remoteView = vi.fn(async () => ({ providerId: 'anthropic', config: null, members: [] }));
    Object.assign(d, { listGroups, remoteView });
    expect(await executeProviderGroupCommand(d, { action: 'list' })).toEqual({ anthropic: expect.any(Object) });
    expect(d.router.view).not.toHaveBeenCalled();
    await executeProviderGroupCommand(d, { action: 'remote-view', providerId: 'anthropic', deviceId: 'mini' });
    expect(remoteView).toHaveBeenCalledWith('mini', 'anthropic', undefined);
  });

  it('marks a computer in another computer’s group that this computer cannot reach', async () => {
    const config: ProviderGroupConfig = {
      strategy: 'expiring',
      autoSwitch: true,
      members: [
        LOCAL,
        MINI,
        { ...MINI, key: 'device:self:anthropic', agentDeviceId: 'self', providerId: 'anthropic' },
        { ...MINI, key: 'device:vm:anthropic', agentDeviceId: 'vm', providerId: 'anthropic' },
      ],
    };
    const status = (key: string, state: 'available' | 'cooling') => ({
      key, kind: 'device' as const, label: key, state, running: 2, limit: 4, weight: 1, paused: false,
    });
    const view = {
      providerId: 'anthropic',
      config,
      members: [
        { ...status('local', 'available'), kind: 'local' as const },
        status(MINI.key, 'available'),
        status('device:self:anthropic', 'available'),
        status('device:vm:anthropic', 'cooling'),
      ],
    };
    const readDeviceCatalog = vi.fn(async (agentDeviceId: string): Promise<never[]> => {
      throw new Error('[DEVICE_LINK_DEVICE_UNRESPONSIVE] target device ' + agentDeviceId + ' is unresponsive (circuit open)');
    });
    const marked = await markMembersUnreachableHere(view, { readDeviceCatalog }, 'self');
    expect(readDeviceCatalog.mock.calls.map(([id]) => id)).toEqual(['mini']);
    expect(marked.members.map((m) => [m.key, m.unreachableHere === true])).toEqual([
      ['local', false],
      [MINI.key, true],
      ['device:self:anthropic', false],
      ['device:vm:anthropic', false],
    ]);
    expect(marked.members[1]).toMatchObject({ state: 'available', running: 2 });
  });

  it.each([MINI, SHARED])('leaves a reachable $kind member unchanged, and skips probing before login', async (member) => {
    const config: ProviderGroupConfig = { strategy: 'expiring', autoSwitch: true, members: [LOCAL, member] };
    const view = {
      providerId: 'anthropic',
      config,
      members: [{ key: member.key, kind: member.kind, label: 'member', state: 'available' as const, running: 0, limit: 4, weight: 1, paused: false }],
    };
    const reachable = vi.fn(async () => []);
    expect(await markMembersUnreachableHere(view, { readDeviceCatalog: reachable }, 'self')).toBe(view);
    const unused = vi.fn(async () => []);
    expect(await markMembersUnreachableHere(view, { readDeviceCatalog: unused }, null)).toBe(view);
    expect(unused).not.toHaveBeenCalled();
  });

  it.each(['available', 'full'] as const)('marks a shared member reported as %s when it is unavailable on this computer', async (state) => {
    const config: ProviderGroupConfig = { strategy: 'expiring', autoSwitch: true, members: [LOCAL, SHARED] };
    const view = {
      providerId: 'anthropic', config,
      members: [{ key: SHARED.key, kind: SHARED.kind, label: 'Kai', state, running: 4, limit: 4, weight: 1, paused: false }],
    };
    const readDeviceCatalog = vi.fn(async () => { throw new Error('[REMOTE_AGENT_SHARE_REMOVED] share not found'); });
    const result = await markMembersUnreachableHere(view, { readDeviceCatalog }, 'self');
    expect(readDeviceCatalog).toHaveBeenCalledExactlyOnceWith('share:s1');
    expect(result.members[0]).toEqual({ ...view.members[0], unreachableHere: true });
    expect(view.members[0]).not.toHaveProperty('unreachableHere');
  });

  it.each([MINI, SHARED])('does not hold the group view on a slow $kind member, and does not mark it', async (member) => {
    vi.useFakeTimers();
    try {
      const config: ProviderGroupConfig = { strategy: 'expiring', autoSwitch: true, members: [LOCAL, member] };
      const view = {
        providerId: 'anthropic',
        config,
        members: [{ key: member.key, kind: member.kind, label: 'member', state: 'available' as const, running: 0, limit: 4, weight: 1, paused: false }],
      };
      const slow = vi.fn(() => new Promise<never[]>(() => undefined));
      const pending = markMembersUnreachableHere(view, { readDeviceCatalog: slow }, 'self');
      await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_REACHABILITY_CHECK_TIMEOUT_MS);
      expect(await pending).toBe(view);
    } finally {
      vi.useRealTimers();
    }
  });

  it('answers which group a task is in from the service', async () => {
    const d = deps([]);
    const sessionGroup = vi.fn(async () => ({ groupDeviceId: 'mini', providerId: 'anthropic' }));
    Object.assign(d, { sessionGroup });
    expect(await executeProviderGroupCommand(d, { action: 'session-group', sessionId: 's1' }))
      .toEqual({ groupDeviceId: 'mini', providerId: 'anthropic' });
    expect(sessionGroup).toHaveBeenCalledWith('s1');
  });
});

describe('provider group IPC remote management', () => {
  const config: ProviderGroupConfig = { strategy: 'expiring', autoSwitch: true, members: [LOCAL, MINI] };
  const view = {
    providerId: 'anthropic', config,
    members: [{ key: MINI.key, kind: 'device' as const, label: 'mini', state: 'available' as const, running: 2, limit: 4, weight: 1, paused: false }],
  };
  const groupRequests: ProviderManagementRequest[] = [
    { action: 'manage-group', command: { action: 'get', providerId: 'anthropic' } },
    { action: 'manage-group', command: { action: 'save-if-current', providerId: 'anthropic', config, expectedConfig: config } },
  ];
  function invokeRemoteCommand(
    d: ProviderGroupCommandDeps,
    remoteManage: (deviceId: string, request: ProviderManagementRequest) => Promise<unknown>,
    request: ProviderManagementRequest,
  ) {
    vi.mocked(activeOwnerScopeKey).mockImplementation(d.ownerKey);
    vi.mocked(getProviderGroupDirectory).mockReturnValue(d.directory);
    vi.mocked(getProviderGroupRouter).mockReturnValue(d.router);
    vi.mocked(invokeProviderManagement).mockImplementation((_invoke, deviceId, command) => remoteManage(deviceId, command));
    registerProviderGroupIpc();
    const listener = vi.mocked(ipcMain.handle).mock.calls.at(-1)![1];
    return listener({} as IpcMainInvokeEvent, { action: 'remote-manage', deviceId: 'group-host', request });
  }

  afterEach(() => vi.mocked(activeOwnerScopeKey).mockReturnValue('owner-a'));

  it.each(['entry', 'remote reply', 'reachability read'])('rejects management when teardown starts at %s without changing the owner key', async (stage) => {
    const d = deps([]);
    const remoteManage = vi.fn(async () => {
      if (stage === 'remote reply') vi.mocked(isAppSessionBoundaryPending).mockReturnValue(true);
      return view;
    });
    const readDeviceCatalog = vi.fn(async () => {
      vi.mocked(isAppSessionBoundaryPending).mockReturnValue(true);
      return [];
    });
    Object.assign(d, { directory: { ...d.directory, readDeviceCatalog } });
    if (stage === 'entry') vi.mocked(isAppSessionBoundaryPending).mockReturnValue(true);
    await expect(invokeRemoteCommand(d, remoteManage, groupRequests[0])).rejects.toThrow(/PRECONDITION_FAILED/);
    expect(remoteManage).toHaveBeenCalledTimes(stage === 'entry' ? 0 : 1);
    expect(readDeviceCatalog).toHaveBeenCalledTimes(stage === 'reachability read' ? 1 : 0);
  });

  it.each(groupRequests)('marks unreachable members in a remote $command.action result without changing the group state', async (request) => {
    const d = deps([]);
    const remoteManage = vi.fn(async () => view);
    const readDeviceCatalog = vi.fn(async () => { throw new Error('unreachable from this computer'); });
    Object.assign(d, { directory: { ...d.directory, readDeviceCatalog } });
    const result = await invokeRemoteCommand(d, remoteManage, request);
    expect(remoteManage).toHaveBeenCalledExactlyOnceWith('group-host', request);
    expect(readDeviceCatalog).toHaveBeenCalledExactlyOnceWith('mini');
    expect(result).toMatchObject({ members: [{ key: MINI.key, state: 'available', running: 2, unreachableHere: true }] });
    expect(view.members[0]).not.toHaveProperty('unreachableHere');
  });

  it.each(groupRequests)('probes shared members from this computer after remote $command.action', async (request) => {
    const d = deps([]);
    const sharedView = {
      ...view, config: { ...config, members: [LOCAL, SHARED] },
      members: [{ ...view.members[0], key: SHARED.key, kind: SHARED.kind, state: 'full' as const }],
    };
    const remoteManage = vi.fn(async () => sharedView);
    const readDeviceCatalog = vi.fn(async () => { throw new Error('share is unavailable from this computer'); });
    Object.assign(d, { directory: { ...d.directory, readDeviceCatalog } });
    const result = await invokeRemoteCommand(d, remoteManage, request);
    expect(readDeviceCatalog).toHaveBeenCalledExactlyOnceWith('share:s1');
    expect(result).toMatchObject({ members: [{ key: SHARED.key, state: 'full', running: 2, unreachableHere: true }] });
    expect(sharedView.members[0]).not.toHaveProperty('unreachableHere');
  });

  it.each(groupRequests)('restores a missing shared member before probing the remote $command.action view', async (request) => {
    const d = deps([]);
    const sharedView = {
      ...view, config: { ...config, members: [LOCAL, SHARED] },
      members: [{ ...view.members[0], key: SHARED.key, kind: SHARED.kind }],
    };
    const restored = new Set<string>();
    let recovery: Promise<void> | undefined;
    vi.mocked(captureProviderShareGroupRecovery).mockReturnValueOnce((ids) => {
      recovery = Promise.resolve().then(() => { ids.forEach((id) => restored.add(id)); });
      return recovery;
    });
    const readDeviceCatalog = vi.fn(async (id: string) => {
      await recovery;
      if (!restored.has(id)) throw new Error('[REMOTE_AGENT_SHARE_REMOVED] share not found');
      return [];
    });
    Object.assign(d, { directory: { ...d.directory, readDeviceCatalog } });
    const result = await invokeRemoteCommand(d, async () => sharedView, request);
    expect(result).toEqual(sharedView);
    expect(readDeviceCatalog).toHaveBeenCalledExactlyOnceWith(SHARED.agentDeviceId);
  });

  it('keeps candidates and share management results unchanged, and accepts a deleted group without probing members', async () => {
    const d = deps([]);
    const readDeviceCatalog = vi.fn();
    const remoteManage = vi.fn();
    Object.assign(d, { directory: { ...d.directory, readDeviceCatalog } });
    const cases: { request: ProviderManagementRequest; result: unknown }[] = [
      { request: { action: 'manage-group', command: { action: 'candidates', providerId: 'anthropic' } }, result: [] },
      { request: { action: 'manage-share', command: { action: 'owned', range: '7d' } }, result: { ready: true, shares: [] } },
      { request: { action: 'manage-group', command: { action: 'delete-if-current', providerId: 'anthropic', expectedConfig: config } }, result: { providerId: 'anthropic', config: null, members: [] } },
    ];
    for (const { request, result } of cases) {
      remoteManage.mockResolvedValueOnce(result);
      expect(await invokeRemoteCommand(d, remoteManage, request)).toEqual(result);
    }
    expect(remoteManage).toHaveBeenCalledTimes(3);
    expect(readDeviceCatalog).not.toHaveBeenCalled();
  });

  it.each(['remote reply', 'reachability read'])('drops a remote group view when the account changes during %s', async (stage) => {
    const d = deps([]);
    const remoteManage = vi.fn(async () => {
      if (stage === 'remote reply') d.switchOwner('owner-b');
      return view;
    });
    const readDeviceCatalog = vi.fn(async () => {
      d.switchOwner('owner-b');
      return [];
    });
    Object.assign(d, { directory: { ...d.directory, readDeviceCatalog } });
    await expect(invokeRemoteCommand(d, remoteManage, groupRequests[0]))
      .rejects.toThrow(/PRECONDITION_FAILED/);
    expect(readDeviceCatalog).toHaveBeenCalledTimes(stage === 'remote reply' ? 0 : 1);
  });
});

describe('executeProviderGroupCommand save', () => {
  it('accepts independently adding both subscription connections from the same computer', async () => {
    const accounts = ['openai-sub-12345678', 'openai-sub-abcdef01'].map((id, index): ProviderView => ({
      id, name: `Codex ${index}`, source: 'builtin', connected: true, subscriptionAccountPool: 'openai', auth: { method: 'oauth' },
      agents: ['codex'], models: { codex: [] }, routing: {},
    }));
    const d = deps([]);
    d.directory = createProviderGroupDirectory({
      listLocalProviders: async () => [{ ...accounts[0], id: 'openai' }],
      localDeviceName: () => 'Group host', listDevices: async () => [{ deviceId: 'mini', name: 'Mini',
        online: true, remoteControlEnabled: true, controlEnabled: true, platform: 'darwin', appVersion: '1.0.0',
        isSelf: false, busy: false, lastSeenAt: null }],
      readDeviceProviders: async () => accounts, listReceivedShares: () => [],
      isMobilePlatform: () => false, now: () => 0,
    });
    const candidates = await executeProviderGroupCommand(d, { action: 'candidates', providerId: 'openai' });
    expect(candidates).toHaveLength(2);
    for (const count of [1, 2]) {
      const expectedConfig = d.readGroup('openai');
      const config: ProviderGroupConfig = { strategy: 'rotate', autoSwitch: true,
        members: accounts.slice(0, count).map((account) => ({ key: `device:mini:${account.id}`, kind: 'device',
          agentDeviceId: 'mini', providerId: account.id, limit: 4, weight: 1, paused: false })) };
      await executeProviderGroupCommand(d, { action: 'save-if-current', providerId: 'openai', config, expectedConfig });
      expect(d.readGroup('openai')?.members.map((m) => [m.key, m.providerId, m.providerName]))
        .toEqual(accounts.slice(0, count).map((account) => [`device:mini:${account.id}`, account.id, account.name]));
    }
  });

  it.each(['save-if-current', 'delete-if-current'] as const)(
    'does not publish or prune %s under a new owner after Fast synchronization fails',
    async (action) => {
      const config: ProviderGroupConfig = { strategy: 'expiring', autoSwitch: true, members: [LOCAL] };
      const d = deps([], config);
      d.syncFastPolicy = vi.fn(async () => { d.switchOwner('owner-b'); throw Error('native busy'); });
      await expect(executeProviderGroupCommand(d, {
        action, providerId: 'anthropic', expectedConfig: config, config: { ...config, allowFast: false },
      })).rejects.toThrow('PRECONDITION_FAILED');
      expect(d.pruneBindings).not.toHaveBeenCalled();
      expect(d.changed).not.toHaveBeenCalled();
    },
  );

  it.each(['save-if-current', 'delete-if-current'] as const)(
    'publishes the committed %s and prunes bindings even if native Fast synchronization fails',
    async (action) => {
      const config: ProviderGroupConfig = { strategy: 'expiring', autoSwitch: true, members: [LOCAL] };
      const d = deps([], config);
      d.syncFastPolicy = vi.fn(async () => { throw Error('native busy'); });
      await expect(executeProviderGroupCommand(d, {
        action, providerId: 'anthropic', expectedConfig: config,
        config: { ...config, allowFast: false },
      })).rejects.toThrow('native busy');
      expect(d.pruneBindings).toHaveBeenCalledWith('anthropic', action === 'delete-if-current' ? null : new Set(['local']));
      expect(d.changed).toHaveBeenCalledWith('anthropic');
      expect(d.readGroup('anthropic')).toEqual(action === 'delete-if-current' ? null : { ...config, allowFast: false });
    },
  );

  it.each(['save-if-current', 'delete-if-current'] as const)('refuses %s before any work while the old owner is being torn down', async (action) => {
    const d = deps([]);
    vi.mocked(isAppSessionBoundaryPending).mockReturnValue(true);
    await expect(executeProviderGroupCommand(d, {
      action, providerId: 'anthropic', expectedConfig: null,
      config: { strategy: 'expiring', autoSwitch: true, members: [LOCAL] },
    })).rejects.toThrow(/PRECONDITION_FAILED/);
    expect(d.directory.listCandidates).not.toHaveBeenCalled();
    expect(d.writeGroup).not.toHaveBeenCalled();
    expect(d.pruneBindings).not.toHaveBeenCalled();
  });

  it('does not save when teardown starts during candidate lookup with the owner key unchanged', async () => {
    const candidate = { key: MINI.key, kind: 'device' as const, agentDeviceId: 'mini', providerId: MINI.providerId, label: 'Mac mini', providerName: 'Claude' };
    const d = deps([candidate]);
    vi.mocked(d.directory.listCandidates).mockImplementationOnce(async () => {
      vi.mocked(isAppSessionBoundaryPending).mockReturnValue(true);
      return [candidate];
    });
    await expect(executeProviderGroupCommand(d, {
      action: 'save-if-current', providerId: 'anthropic', expectedConfig: null,
      config: { strategy: 'expiring', autoSwitch: true, members: [LOCAL, MINI] },
    })).rejects.toThrow(/PRECONDITION_FAILED/);
    expect(d.writeGroup).not.toHaveBeenCalled();
    expect(d.pruneBindings).not.toHaveBeenCalled();
  });

  it.each([
    ['save-if-current', 'write'], ['save-if-current', 'prune'], ['save-if-current', 'view'],
    ['delete-if-current', 'write'], ['delete-if-current', 'prune'], ['delete-if-current', 'view'],
  ] as const)('stops %s after teardown begins during %s', async (action, stage) => {
    const config: ProviderGroupConfig = { strategy: 'expiring', autoSwitch: true, members: [LOCAL] };
    const d = deps([], config);
    const beginBoundary = () => vi.mocked(isAppSessionBoundaryPending).mockReturnValue(true);
    if (stage === 'write') d.writeGroup.mockImplementationOnce(async () => { beginBoundary(); return config; });
    if (stage === 'prune') d.pruneBindings.mockImplementationOnce(async () => { beginBoundary(); });
    if (stage === 'view') vi.mocked(d.router.view).mockImplementationOnce(async () => { beginBoundary(); return { providerId: 'anthropic', config, members: [] }; });
    await expect(executeProviderGroupCommand(d, { action, providerId: 'anthropic', config, expectedConfig: config }))
      .rejects.toThrow(/PRECONDITION_FAILED/);
    expect(d.pruneBindings).toHaveBeenCalledTimes(stage === 'write' ? 0 : 1);
    expect(d.changed).toHaveBeenCalledTimes(stage === 'view' ? 1 : 0);
    expect(d.router.view).toHaveBeenCalledTimes(stage === 'view' ? 1 : 0);
  });

  it('passes the editing snapshot through candidate validation to the atomic writer', async () => {
    const initial: ProviderGroupConfig = { strategy: 'expiring', autoSwitch: true, members: [LOCAL] };
    const d = deps([{ key: MINI.key, kind: 'device', agentDeviceId: 'mini', providerId: MINI.providerId, label: 'Mac mini', providerName: 'Claude' }], initial);
    d.writeGroup.mockRejectedValueOnce(new Error('[PROVIDER_GROUP_CHANGED] changed while reading candidates'));
    await expect(executeProviderGroupCommand(d, {
      action: 'save-if-current', providerId: 'anthropic', expectedConfig: initial,
      config: { ...initial, members: [LOCAL, MINI] },
    })).rejects.toThrow(/PROVIDER_GROUP_CHANGED/);
    expect(d.directory.listCandidates).toHaveBeenCalled();
    expect(d.writeGroup).toHaveBeenCalledWith('anthropic', expect.objectContaining({
      members: [LOCAL, { ...MINI, label: 'Mac mini', providerName: 'Claude' }],
    }), initial);
    expect(d.pruneBindings).not.toHaveBeenCalled();
    expect(d.changed).not.toHaveBeenCalled();
  });

  it('does not release task bindings when a stale delete is rejected', async () => {
    const initial: ProviderGroupConfig = { strategy: 'expiring', autoSwitch: true, members: [LOCAL] };
    const d = deps([], initial);
    d.writeGroup.mockRejectedValueOnce(new Error('[PROVIDER_GROUP_CHANGED] changed before delete'));
    await expect(executeProviderGroupCommand(d, {
      action: 'delete-if-current', providerId: 'anthropic', expectedConfig: initial,
    })).rejects.toThrow(/PROVIDER_GROUP_CHANGED/);
    expect(d.writeGroup).toHaveBeenCalledWith('anthropic', null, initial);
    expect(d.pruneBindings).not.toHaveBeenCalled();
    expect(d.changed).not.toHaveBeenCalled();
  });

  it('accepts computers this computer can already use and takes their names from the directory', async () => {
    const d = deps([{ key: MINI.key, kind: 'device', agentDeviceId: 'mini', providerId: MINI.providerId, label: 'Mac mini', providerName: 'Claude' }]);
    await executeProviderGroupCommand(d, {
      action: 'save',
      providerId: 'anthropic',
      config: { strategy: 'expiring', autoSwitch: true, members: [LOCAL, { ...MINI, providerName: 'Stale name' }] },
    });
    const written = d.writeGroup.mock.calls[0][1] as ProviderGroupConfig;
    expect(written.members.map((m) => m.key)).toEqual(['local', MINI.key]);
    expect(written.members[1].label).toBe('Mac mini');
    expect(written.members[1].providerName).toBe('Claude');
    expect(d.changed).toHaveBeenCalledWith('anthropic');
  });

  it('records the sharer’s computer of a shared-in member from the directory and keeps it on later saves', async () => {
    const SHARED = { key: 'share:s1:anthropic', kind: 'share' as const, agentDeviceId: 'share:s1', providerId: 'anthropic', limit: 4, weight: 1, paused: false };
    const d = deps([{ key: SHARED.key, kind: 'share', agentDeviceId: 'share:s1', providerId: 'anthropic', label: 'Kai', providerName: 'Claude', ownerName: 'Kai', hostDeviceId: 'kai-pc' }]);
    await executeProviderGroupCommand(d, {
      action: 'save',
      providerId: 'anthropic',
      config: { strategy: 'expiring', autoSwitch: true, members: [LOCAL, { ...SHARED, hostDeviceId: 'forged' }] },
    });
    expect((d.writeGroup.mock.calls[0][1] as ProviderGroupConfig).members[1].hostDeviceId).toBe('kai-pc');
    await executeProviderGroupCommand(d, {
      action: 'save',
      providerId: 'anthropic',
      config: { strategy: 'expiring', autoSwitch: true, members: [LOCAL, { ...SHARED, paused: true, hostDeviceId: 'forged-again' }] },
    });
    expect((d.writeGroup.mock.calls[1][1] as ProviderGroupConfig).members[1]).toMatchObject({ paused: true, hostDeviceId: 'kai-pc' });
  });

  it('does not trust a shared host id when the renderer has a stale member snapshot', async () => {
    const SHARED = { key: 'share:s1:anthropic', kind: 'share' as const, agentDeviceId: 'share:s1', providerId: 'anthropic', limit: 4, weight: 1, paused: false };
    const existing: ProviderGroupConfig = {
      strategy: 'expiring',
      autoSwitch: true,
      members: [LOCAL, { ...SHARED, hostDeviceId: 'kai-pc' }],
    };
    const d = deps([{ key: SHARED.key, kind: 'share', agentDeviceId: 'share:s1', providerId: 'anthropic', label: 'Kai', providerName: 'Claude', ownerName: 'Kai', hostDeviceId: 'kai-pc' }], existing);

    await executeProviderGroupCommand(d, {
      action: 'save',
      providerId: 'anthropic',
      config: { ...existing, members: [LOCAL, { ...SHARED, hostDeviceId: 'forged' }] },
    });

    expect((d.writeGroup.mock.calls[0][1] as ProviderGroupConfig).members[1].hostDeviceId).toBe('kai-pc');
  });

  it('refuses a computer that is not offered as a candidate', async () => {
    const d = deps([]);
    await expect(executeProviderGroupCommand(d, {
      action: 'save',
      providerId: 'anthropic',
      config: { strategy: 'expiring', autoSwitch: true, members: [LOCAL, MINI] },
    })).rejects.toThrow(/PRECONDITION_FAILED/);
    expect(d.writeGroup).not.toHaveBeenCalled();
  });

  it('does not re-check members that were already in the group (they may be offline)', async () => {
    const existing: ProviderGroupConfig = { strategy: 'expiring', autoSwitch: true, members: [LOCAL, MINI] };
    const d = deps([], existing);
    await executeProviderGroupCommand(d, {
      action: 'save',
      providerId: 'anthropic',
      config: { ...existing, strategy: 'rotate' },
    });
    expect(d.directory.listCandidates).not.toHaveBeenCalled();
    expect((d.writeGroup.mock.calls[0][1] as ProviderGroupConfig).strategy).toBe('rotate');
  });

  it('deletes the group when the last member is removed', async () => {
    const d = deps([], { strategy: 'expiring', autoSwitch: true, members: [LOCAL] });
    await executeProviderGroupCommand(d, {
      action: 'save',
      providerId: 'anthropic',
      config: { strategy: 'expiring', autoSwitch: true, members: [] },
    });
    expect(d.writeGroup).toHaveBeenCalledWith('anthropic', null);
    expect(d.pruneBindings).toHaveBeenCalledWith('anthropic', null);
  });

  it('releases tasks bound to computers that were removed from the group', async () => {
    const d = deps([], { strategy: 'expiring', autoSwitch: true, members: [LOCAL, MINI] });
    await executeProviderGroupCommand(d, {
      action: 'save',
      providerId: 'anthropic',
      config: { strategy: 'expiring', autoSwitch: true, members: [LOCAL] },
    });
    expect(d.pruneBindings).toHaveBeenCalledWith('anthropic', new Set(['local']));

    const removed = deps([], { strategy: 'expiring', autoSwitch: true, members: [LOCAL] });
    await executeProviderGroupCommand(removed, { action: 'delete', providerId: 'anthropic' });
    expect(removed.pruneBindings).toHaveBeenCalledWith('anthropic', null);
  });

  it('does not write when the account changed while reading the candidates', async () => {
    const d = deps([{ key: MINI.key, kind: 'device', agentDeviceId: 'mini', providerId: MINI.providerId, label: 'Mac mini', providerName: 'Claude' }]);
    (d.directory.listCandidates as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      d.switchOwner('owner-b');
      return [{ key: MINI.key, kind: 'device', agentDeviceId: 'mini', providerId: MINI.providerId, label: 'Mac mini', providerName: 'Claude' }];
    });
    await expect(executeProviderGroupCommand(d, {
      action: 'save',
      providerId: 'anthropic',
      config: { strategy: 'expiring', autoSwitch: true, members: [LOCAL, MINI] },
    })).rejects.toThrow(/PRECONDITION_FAILED/);
    expect(d.writeGroup).not.toHaveBeenCalled();
    expect(d.pruneBindings).not.toHaveBeenCalled();
  });
});

describe('provider management receiver account boundary', () => {
  it('invalidates the local model catalog when a subscription group changes', () => {
    const tap = vi.fn();
    setBroadcastTapListener(tap);
    onTestFinished(() => setBroadcastTapListener(null));
    vi.mocked(broadcast).mockClear();
    createProviderGroupCommandDeps().changed('openai');
    expect(broadcast).toHaveBeenCalledWith('maker:provider:changed', {});
    expect(tap.mock.calls.map(([channel, payload]) => [channel, payload])).toEqual([
      ['provider-group:changed', { refreshProviders: true }],
    ]);
    vi.mocked(broadcast).mockClear();
    createProviderGroupCommandDeps().changed('xai');
    expect(broadcast).not.toHaveBeenCalledWith('maker:provider:changed', {});
  });
  it('refreshes reshare coordination after a remote group edit without adding local-only consent details to the reply', async () => {
    const config: ProviderGroupConfig = { strategy: 'expiring', autoSwitch: true, members: [LOCAL] };
    const d = deps([], config);
    vi.mocked(getProviderGroupDirectory).mockReturnValue(d.directory);
    vi.mocked(getProviderGroupRouter).mockReturnValue(d.router);
    vi.mocked(readProviderGroup).mockReturnValue(config);
    vi.mocked(writeProviderGroup).mockResolvedValue(config);
    vi.mocked(pruneProviderGroupBindings).mockResolvedValue();
    const onGroupChanged = vi.fn();
    const reply = await handleProviderManagementRequest({
      action: 'manage-group', command: { action: 'save-if-current', providerId: 'anthropic', config, expectedConfig: config },
    }, { onGroupChanged });
    expect(onGroupChanged).toHaveBeenCalledExactlyOnceWith('anthropic');
    expect(reply.result).toEqual({ providerId: 'anthropic', config, members: [] });
  });

  it.each([
    { action: 'shared-provider-ids' },
    { action: 'reshare-decide', id: 'rs-pending', decision: 'approve' },
    { action: 'set-member-note', memberId: 'm1', note: 'Alice' },
  ] as const)('accepts $action as an owner operation and keeps forwarding operations outside the management scope', async (command) => {
    vi.mocked(parseProviderShareCommand).mockReturnValue(command);
    expect(parseProviderManagementRequest({ action: 'manage-share', command })).toEqual({ action: 'manage-share', command });
    vi.mocked(executeProviderShareManagementCommand).mockResolvedValueOnce({ ok: true });
    expect(await handleProviderManagementRequest({ action: 'manage-share', command })).toMatchObject({ result: { ok: true } });
    expect(executeProviderShareManagementCommand).toHaveBeenLastCalledWith(command, expect.any(Function));
    vi.mocked(parseProviderShareCommand).mockReturnValueOnce({ action: 'received' });
    expect(() => parseProviderManagementRequest({ action: 'manage-share', command: { action: 'received' } }))
      .toThrow(/PERMISSION_DENIED/);
  });

  it.each([
    { action: 'set-fast-policy', providerId: 'anthropic', allowFast: true },
    { action: 'set-visibility', providerId: 'anthropic', visibility: { quota: false } },
  ] satisfies ProviderShareManagementCommand[])('passes the caller guard to the $action write boundary', async (command) => {
    vi.mocked(parseProviderShareCommand).mockReturnValueOnce(command);
    const persist = vi.fn();
    let authorized = true;
    vi.mocked(executeProviderShareManagementCommand).mockImplementationOnce(async (_command, assertCurrent) => {
      await Promise.resolve();
      authorized = false;
      assertCurrent?.();
      persist();
      return { ok: true };
    });
    await expect(handleProviderManagementRequest({ action: 'manage-share', command }, {
      assertCaller: () => { if (!authorized) throw new Error('caller revoked'); },
    })).rejects.toThrow('caller revoked');
    expect(persist).not.toHaveBeenCalled();
  });

  it('accepts the daily usage query as an owner operation', () => {
    const command = { action: 'usage-history', providerId: 'anthropic' } as const;
    vi.mocked(parseProviderShareCommand).mockReturnValueOnce(command);
    expect(parseProviderManagementRequest({ action: 'manage-share', command })).toEqual({ action: 'manage-share', command });
  });

  it.each([
    { action: 'manage-group', command: { action: 'get', providerId: 'anthropic' } },
    { action: 'manage-share', command: { action: 'owned', range: '7d' } },
    { action: 'manage-share', command: { action: 'reshare-decide', id: 'rs-pending', decision: 'approve' } },
  ] satisfies ProviderManagementRequest[])('refuses $action before dispatch when teardown is pending', async (request) => {
    vi.mocked(getProviderGroupRouter).mockClear();
    vi.mocked(executeProviderShareManagementCommand).mockClear();
    vi.mocked(isAppSessionBoundaryPending).mockReturnValue(true);
    await expect(handleProviderManagementRequest(request)).rejects.toThrow(/PRECONDITION_FAILED/);
    expect(getProviderGroupRouter).not.toHaveBeenCalled();
    expect(executeProviderShareManagementCommand).not.toHaveBeenCalled();
  });

  it('does not return a successful share response after teardown begins with the same owner key', async () => {
    const command = { action: 'owned', range: '7d' } as const;
    vi.mocked(parseProviderShareCommand).mockReturnValueOnce(command);
    vi.mocked(executeProviderShareManagementCommand).mockImplementationOnce(async () => {
      vi.mocked(isAppSessionBoundaryPending).mockReturnValue(true);
      return { ready: true, shares: [] };
    });
    await expect(handleProviderManagementRequest({ action: 'manage-share', command }))
      .rejects.toThrow(/PRECONDITION_FAILED/);
  });
});

describe('provider management on a cloud instance under maintenance', () => {
  const config: ProviderGroupConfig = { strategy: 'expiring', autoSwitch: true, members: [LOCAL] };
  const save = {
    action: 'manage-group', command: { action: 'save-if-current', providerId: 'anthropic', config, expectedConfig: config },
  } satisfies ProviderManagementRequest;
  const share = (action: ProviderShareManagementCommand['action']) =>
    ({ action: 'manage-share', command: { action, providerId: 'anthropic' } }) as ProviderManagementRequest;
  function underMaintenance() {
    const gate = connectTestMaintenanceGate();
    onTestFinished(disconnectTestMaintenanceGate);
    const d = deps([], config);
    vi.mocked(getProviderGroupDirectory).mockReturnValue(d.directory);
    vi.mocked(getProviderGroupRouter).mockReturnValue(d.router);
    vi.mocked(readProviderGroup).mockReturnValue(config);
    vi.mocked(writeProviderGroup).mockReset().mockResolvedValue(config);
    vi.mocked(pruneProviderGroupBindings).mockResolvedValue();
    vi.mocked(executeProviderShareManagementCommand).mockReset().mockResolvedValue({ ok: true });
    vi.mocked(parseProviderShareCommand).mockImplementation((command) => command as ReturnType<typeof parseProviderShareCommand>);
    onTestFinished(() => { vi.mocked(parseProviderShareCommand).mockReset(); });
    return gate;
  }

  it('holds maintenance until a group save that began first is written', async () => {
    const gate = underMaintenance();
    let write!: (value: ProviderGroupConfig) => void;
    const writing = new Promise<void>((started) => {
      vi.mocked(writeProviderGroup).mockImplementationOnce(() => {
        started();
        return new Promise((resolve) => { write = resolve; });
      });
    });
    const reply = handleProviderManagementRequest(save);
    await writing;
    gate.preparing = true;
    expect(gate.inFlight).toBe(1);
    write(config);
    await expect(reply).resolves.toMatchObject({ result: { providerId: 'anthropic', config } });
    expect(gate.inFlight).toBe(0);
  });

  it.each([
    save,
    { action: 'manage-group', command: { action: 'delete-if-current', providerId: 'anthropic', expectedConfig: config } },
    ...(['create-link', 'approve', 'reject', 'set-member', 'set-member-note', 'reshare-decide', 'set-run-limits',
      'reset-run-limits', 'set-visibility', 'set-model-access', 'set-member-token-limit', 'set-fast-policy'] as const).map(share),
  ] satisfies ProviderManagementRequest[])('refuses $command.action once maintenance has begun, without running it', async (request) => {
    const gate = underMaintenance();
    gate.preparing = true;
    await expect(handleProviderManagementRequest(request)).rejects.toThrow(/^\[CLOUD_MAINTENANCE_RETRY\]/);
    expect(writeProviderGroup).not.toHaveBeenCalled();
    expect(executeProviderShareManagementCommand).not.toHaveBeenCalled();
  });

  it.each([
    { action: 'manage-group', command: { action: 'get', providerId: 'anthropic' } },
    { action: 'manage-group', command: { action: 'candidates', providerId: 'anthropic' } },
    ...(['owned', 'shared-provider-ids', 'own-usage', 'usage-history', 'get-run-limits', 'get-visibility',
      'quota-account', 'get-model-access', 'get-member-token-limit', 'get-fast-policy'] as const).map(share),
  ] satisfies ProviderManagementRequest[])('still answers $command.action during maintenance', async (request) => {
    const gate = underMaintenance();
    gate.preparing = true;
    await expect(handleProviderManagementRequest(request)).resolves.toMatchObject({ result: expect.anything() });
    expect(gate.inFlight).toBe(0);
  });
});

describe('provider group account and rebalance actions (characterization)', () => {
  const model = { id: 'gpt-4.1-mini', name: 'mini', contextWindow: 100_000, efforts: [], defaultEffort: null };
  const subscription = (id: string) => ({ id, name: id, source: 'builtin', auth: { method: 'oauth' },
    subscriptionPool: 'openai', connected: true, models: {}, routing: {} }) as ProviderView;
  const api = (id: string) => ({ id, name: id, source: 'user', auth: { method: 'apiKey' }, agents: ['codex'],
    connected: true, models: { codex: [model] }, routing: { codex: {
      upstream: 'https://api.openai.com/v1', authStrategy: 'api-key-header', wireProtocol: 'openai-responses',
    } } }) as ProviderView;
  const pool = (): ProviderGroupConfig => ({ members: [], localAccountIds: ['work-key'] } as unknown as ProviderGroupConfig);
  function accounts(groups: Record<string, ProviderGroupConfig>) {
    const d = deps([], groups.openai ?? null);
    d.listLocalAccounts = vi.fn(async () => [subscription('openai'), subscription('spare'), api('work-key'), api('lab-key')]);
    d.listGroups = () => groups;
    return d;
  }

  it('refreshes the quota of an included subscription account and returns only id, identity and usage', async () => {
    const d = accounts({ openai: pool() });
    const refresh = vi.fn(async () => ({ accounts: [
      { id: 'openai', identity: { email: 'a@example.test' }, usage: { percent: 12 }, token: 'never-returned' },
    ] }));
    d.refreshAccountQuota = refresh as unknown as ProviderGroupCommandDeps['refreshAccountQuota'];
    await expect(executeProviderGroupCommand(d, { action: 'account-quota', providerId: 'openai', accountId: 'openai' }))
      .resolves.toEqual([{ id: 'openai', identity: { email: 'a@example.test' }, usage: { percent: 12 } }]);
    expect(refresh).toHaveBeenCalledWith('openai', true);
    for (const accountId of ['spare', 'work-key']) {
      await expect(executeProviderGroupCommand(d, { action: 'account-quota', providerId: 'openai', accountId }))
        .rejects.toThrow('PRECONDITION_FAILED');
    }
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('removes an account with the prior group as the guard, then prunes bindings and reports the change', async () => {
    const d = accounts({ openai: pool() });
    const prior = d.readGroup('openai');
    await expect(executeProviderGroupCommand(d, { action: 'account-remove', providerId: 'openai', accountId: 'work-key' }))
      .resolves.toEqual({ ok: true });
    expect(d.writeGroup).toHaveBeenCalledWith('openai', { ...prior, localAccountIds: [] }, prior);
    expect(d.pruneBindings).toHaveBeenCalledWith('openai', new Set());
    expect(d.changed).toHaveBeenCalledWith('openai');
    await expect(executeProviderGroupCommand(d, { action: 'account-remove', providerId: 'openai', accountId: 'lab-key' }))
      .rejects.toThrow('PRECONDITION_FAILED');
    expect(d.writeGroup).toHaveBeenCalledTimes(1);
  });

  it('tests only an included, connected API-key account of the group', async () => {
    const d = accounts({ openai: pool() });
    const probe = vi.fn<NonNullable<ProviderGroupCommandDeps['probeAccount']>>(async () => ({ ok: true }));
    d.probeAccount = probe;
    await expect(executeProviderGroupCommand(d, { action: 'account-test', providerId: 'openai', accountId: 'work-key', agent: 'codex' }))
      .resolves.toEqual({ ok: true });
    expect(probe).toHaveBeenCalledWith('work-key', 'codex');
    for (const accountId of ['lab-key', 'openai']) {
      await expect(executeProviderGroupCommand(d, { action: 'account-test', providerId: 'openai', accountId }))
        .rejects.toThrow('PRECONDITION_FAILED');
    }
    expect(probe).toHaveBeenCalledTimes(1);
    expect(d.writeGroup).not.toHaveBeenCalled();
  });

  it('hands the rebalance suggestion of a task to the runtime and returns it unchanged', async () => {
    const d = deps([]);
    const suggestion = { memberKey: MINI.key, reason: 'quota' };
    d.rebalanceSuggestion = vi.fn(async () => suggestion) as unknown as ProviderGroupCommandDeps['rebalanceSuggestion'];
    expect(parseProviderGroupCommand({ action: 'rebalance-suggestion', sessionId: 's1' })).toEqual({ action: 'rebalance-suggestion', sessionId: 's1' });
    expect(await executeProviderGroupCommand(d, { action: 'rebalance-suggestion', sessionId: 's1' })).toBe(suggestion);
    expect(d.rebalanceSuggestion).toHaveBeenCalledWith('s1');
    expect(() => parseProviderGroupCommand({ action: 'rebalance-suggestion', sessionId: '../s1' })).toThrow('INVALID_PARAMS');
  });
});

describe('read actions skip their repair writes when the caller does not allow them', () => {
  it('get still projects the reshare summary but only checks it again when repairs are allowed', async () => {
    const reshare = { summary: vi.fn(() => ({ approved: 1, pending: 0, rejected: 0 }) as never), refreshIfStale: vi.fn() };
    for (const [allowed, refreshes] of [[undefined, 1], [true, 1], [false, 0]] as const) {
      const d = deps([], { members: [SHARED] } as unknown as ProviderGroupConfig);
      d.reshare = reshare;
      reshare.refreshIfStale.mockClear();
      if (allowed !== undefined) d.allowsRepairWrites = () => allowed;
      d.router.view = vi.fn(async (providerId: string) => ({ providerId, config: { members: [SHARED] }, members: [{ key: SHARED.key }] })) as never;
      const view = await executeProviderGroupCommand(d, { action: 'get', providerId: 'anthropic' });
      expect(view).toMatchObject({ members: [{ key: SHARED.key, reshare: { approved: 1 } }] });
      expect(reshare.refreshIfStale, `allowed=${allowed}`).toHaveBeenCalledTimes(refreshes);
    }
  });

  it('account-detail migrates a legacy account group only when repairs are allowed', async () => {
    const api = (id: string) => ({ id, name: id, source: 'user', auth: { method: 'apiKey' }, agents: ['codex'], connected: true,
      models: { codex: [{ id: 'm', name: 'm', contextWindow: 1, efforts: [], defaultEffort: null }] },
      routing: { codex: { upstream: 'https://api.openai.com/v1', authStrategy: 'api-key-header', wireProtocol: 'openai-responses' } } }) as ProviderView;
    const legacy = { members: [], localAccountIds: ['lab-key'] } as unknown as ProviderGroupConfig;
    for (const [allowed, migrations] of [[undefined, 1], [false, 0]] as const) {
      const d = deps([], legacy);
      d.listLocalAccounts = vi.fn(async () => [api('work-key'), api('lab-key')]);
      d.listGroups = () => ({ 'work-key': legacy });
      const migrate = vi.fn(async () => {});
      d.migrateLocalAccounts = migrate as unknown as ProviderGroupCommandDeps['migrateLocalAccounts'];
      if (allowed !== undefined) d.allowsRepairWrites = () => allowed;
      await expect(executeProviderGroupCommand(d, { action: 'account-detail', providerId: 'work-key' })).resolves.toMatchObject({
        group: { providerId: 'work-key', config: legacy },
      });
      expect(migrate, `allowed=${allowed}`).toHaveBeenCalledTimes(migrations);
      if (migrations) expect(migrate).toHaveBeenCalledWith('work-key', legacy);
      expect(d.writeGroup).not.toHaveBeenCalled();
    }
  });
});

it('admits only local plugin group management and checks new remote members before saving', async () => {
  const providerId = 'acp-plugin:example:engine';
  const key = 'device:mini:acp-plugin:_root__example:engine';
  const candidate: ProviderGroupCandidate = { key, kind: 'device', agentDeviceId: 'mini', providerId: 'acp-plugin:_root__example:engine',
    label: 'Mini', providerName: 'Example' };
  const config = { strategy: 'order', autoSwitch: true, members: [{ kind: 'local' },
    { kind: 'device', agentDeviceId: 'mini', providerId: candidate.providerId }] };
  const command = parseProviderGroupCommand({ action: 'save-if-current', providerId, config, expectedConfig: null });
  if (command.action !== 'save-if-current') throw new Error('expected a save command');
  const f = deps([candidate]);
  await expect(executeProviderGroupCommand(f, command)).resolves.toMatchObject({ providerId, config: { members: [
    { key: 'local', providerId }, { key, providerId: candidate.providerId },
  ] } });
  expect(f.directory.listCandidates).toHaveBeenCalledWith(providerId, null, { fresh: true });
  const old = deps([{ ...candidate, blocked: 'mismatch' }]);
  await expect(executeProviderGroupCommand(old, command)).rejects.toThrow('PRECONDITION_FAILED');
  expect(old.writeGroup).not.toHaveBeenCalled();
  for (const action of ['account-list', 'remote-view']) {
    expect(() => parseProviderGroupCommand({ action, providerId, deviceId: 'mini' })).toThrow('UNSUPPORTED_CAPABILITY');
  }
  expect(() => parseProviderManagementRequest({ action: 'manage-group', command: { action: 'get', providerId } })).toThrow('UNSUPPORTED_CAPABILITY');
  await expect(executeProviderGroupCommand(f, { ...command, config: { ...command.config, allowFast: true } })).rejects.toThrow('INVALID_PARAMS');
});

it('deletes a plugin group with the same compare-and-delete guard as ordinary groups', async () => {
  const providerId = 'acp-plugin:example:engine';
  const expectedConfig = { strategy: 'order', autoSwitch: true, members: [{ kind: 'local' }] };
  const command = parseProviderGroupCommand({ action: 'delete-if-current', providerId, expectedConfig });
  if (command.action !== 'delete-if-current') throw new Error('expected a delete command');
  const f = deps([]);
  f.syncFastPolicy = vi.fn(async () => {});
  await executeProviderGroupCommand(f, command);
  expect(f.writeGroup).toHaveBeenCalledWith(providerId, null, expect.objectContaining({ members: [expect.objectContaining({ kind: 'local' })] }));
  expect(f.syncFastPolicy).not.toHaveBeenCalled();
  expect(f.pruneBindings).toHaveBeenCalledWith(providerId, null);
});
