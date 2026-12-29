import type { ProviderShareReceived, RemoteAgentCaps } from '@cindy/device-link';
import type { ProviderView } from '@cindy/model-providers';
import { describe, expect, it, vi } from 'vitest';

import type { DeviceLinkDeviceView } from '../../../shared/deviceLinkIpc';
import { normalizeProviderGroupConfig, type ProviderGroupConfig, type ProviderGroupMember } from '../../../shared/providerGroup';
import { createProviderGroupDirectory, type ProviderGroupDirectoryDeps } from '../directory';
import { providerGroupCodexUsageSnapshot } from '../usage';
import { readDeviceProviderViews } from '../../remote-agent/controller/deviceCatalog';
import { createProviderGroupRouter } from '../router';
import { createProviderGroupRemoteClient } from '../remoteClient';
import { handleProviderGroupRemote } from '../remoteHandler';
import { createProviderGroupExternalLoad } from '../externalLoad';
import { readSharedGroupStatus, SHARED_GROUP_STATUS_TIMEOUT_MS } from '../sharedStatus';

vi.mock('../../maker-host/model-disable-store.js', () => ({
  readModelDisableOverrides: () => ({ disabledProviders: {}, disabledModels: {} }),
}));

const view = (id: string, name: string, patch: Partial<ProviderView> = {}): ProviderView => ({
  id,
  name,
  agents: ['claude-code'],
  connected: true,
  models: { 'claude-code': [] },
  routing: { 'claude-code': {} },
  auth: { method: 'oauth', native: 'claude' },
  ...patch,
}) as unknown as ProviderView;

const device = (deviceId: string, patch: Partial<DeviceLinkDeviceView> = {}): DeviceLinkDeviceView => ({
  deviceId,
  name: `${deviceId}-name`,
  platform: 'darwin',
  appVersion: '1.0.0',
  lastSeenAt: null,
  online: true,
  busy: false,
  remoteControlEnabled: true,
  controlEnabled: true,
  isSelf: false,
  ...patch,
});

const share = (shareId: string, patch: Partial<ProviderShareReceived> = {}): ProviderShareReceived => ({
  shareId,
  memberId: `m-${shareId}`,
  providerId: 'anthropic',
  providerLabel: 'Anthropic',
  hostDeviceId: `host-${shareId}`,
  deviceName: `${shareId}-pc`,
  owner: { displayName: 'Magi', avatarUrl: null, region: 'cn' },
  status: 'active',
  hostOnline: true,
  hostCapable: true,
  ...patch,
});

function deps(overrides: Partial<ProviderGroupDirectoryDeps> = {}): ProviderGroupDirectoryDeps {
  const catalogs: Record<string, ProviderView[]> = {
    mini: [view('anthropic-1a2b3c4d', 'Claude'), view('deepseek', 'DeepSeek', { auth: { method: 'api-key' } } as unknown as Partial<ProviderView>)],
    'share:s1': [view('anthropic', 'Anthropic')],
  };
  return {
    listLocalProviders: async () => [view('anthropic', 'Anthropic')],
    localDeviceName: () => 'Home Mac Studio',
    listDevices: async () => [device('self', { isSelf: true }), device('mini'), device('phone', { platform: 'ios' }), device('off', { online: false })],
    readDeviceProviders: vi.fn(async (id: string) => {
      if (!catalogs[id]) throw new Error('unreachable');
      return catalogs[id];
    }),
    listReceivedShares: () => [share('s1'), share('s2', { status: 'paused' })],
    isMobilePlatform: (platform) => platform === 'ios' || platform === 'android',
    now: () => 0,
    ...overrides,
  };
}

describe('listCandidates', () => {
  it('offers a pooled provider once on an own computer and preserves explicit shares of merged connections', async () => {
    const pool = view('openai', 'OpenAI', { auth: { method: 'oauth', native: 'codex' }, remoteInvocationEnabled: true });
    const aliases = ['old-1', 'old-2'].map(id => ({
      ...pool, id, subscriptionPoolAlias: true as const, subscriptionPoolTarget: pool.id,
    }));
    const independent = { ...pool, id: 'independent' };
    const received = share('s1', { providerId: aliases[0].id });
    const directory = createProviderGroupDirectory(deps({
      listLocalProviders: async () => [pool],
      listDevices: async () => [device('mini')],
      listReceivedShares: () => [received],
      readDeviceProviders: id => readDeviceProviderViews(async () => ({ ok: true, result: {
        providers: id === 'mini' ? [pool, ...aliases, independent] : [aliases[0]],
      } }), id, { groupMember: true }),
    }));
    const config: ProviderGroupConfig = {
      strategy: 'expiring', autoSwitch: true,
      members: [{ key: 'device:mini:openai', kind: 'device', agentDeviceId: 'mini', providerId: pool.id, limit: 4, weight: 1, paused: false }],
    };
    expect((await directory.listCandidates(pool.id, config)).map(c => [c.key, c.blocked])).toEqual([
      ['device:mini:openai', 'member'],
      ['device:mini:independent', undefined],
      ['share:s1:old-1', undefined],
    ]);
  });

  it.each(['device', 'share'] as const)('adds and routes two independent subscriptions from one %s host', async (kind) => {
    const subscription = (id: string, name: string): ProviderView => view(id, name, {
      auth: { method: 'oauth' }, subscriptionAccountPool: 'openai', remoteInvocationEnabled: true,
      agents: ['codex'], models: { codex: [{ id: 'gpt-5.4', name: 'GPT', contextWindow: 128_000, efforts: [], defaultEffort: null }] },
      routing: { codex: { upstream: 'https://example.com/codex', authStrategy: 'oauth-passthrough' } },
    });
    const accounts = [subscription('openai-sub-12345678', 'Codex A'), subscription('openai-sub-abcdef01', 'Codex B')];
    const received = accounts.map((account, i) => share(`s${i}`, {
      providerId: account.id, providerLabel: account.name, hostDeviceId: 'one-host',
    }));
    const readDeviceProviders = (id: string) => readDeviceProviderViews(async () => ({ ok: true, result: {
      providers: kind === 'device' ? [...accounts,
        { ...subscription('private', 'Private'), remoteInvocationEnabled: false },
        { ...subscription('disabled', 'Disabled'), suspended: true },
        { ...subscription('disconnected', 'Disconnected'), connected: false },
        view('anthropic', 'OpenAI'),
      ] : accounts.filter((account) => received.some((s) => `share:${s.shareId}` === id && s.providerId === account.id)),
    } }), id);
    expect((await readDeviceProviders(kind === 'device' ? 'one-host' : 'share:s0')).map((provider) => provider.id))
      .toEqual(kind === 'device' ? [...accounts.map((account) => account.id), 'disabled', 'disconnected'] : [accounts[0].id]);
    const directory = createProviderGroupDirectory(deps({
      listLocalProviders: async () => [subscription('openai', 'OpenAI')],
      listDevices: async () => kind === 'device' ? [device('one-host')] : [],
      listReceivedShares: () => kind === 'share' ? received : [],
      readDeviceProviders,
    }));
    const candidates = await directory.listCandidates('openai', null);
    expect(candidates.map((c) => [c.agentDeviceId, c.providerId, c.providerName])).toEqual(accounts.map((account, i) => [
      kind === 'device' ? 'one-host' : `share:s${i}`, account.id, account.name,
    ]));
    const config = normalizeProviderGroupConfig(JSON.parse(JSON.stringify({ strategy: 'rotate',
      members: candidates.map((candidate) => ({ ...candidate, limit: 4, weight: 1, paused: false })),
    })), 'openai')!;
    expect(config.members.map((m) => m.key)).toEqual(candidates.map((c) => c.key));
    expect(new Set(config.members.map((m) => m.key)).size).toBe(2);
    expect((await directory.listCandidates('openai', { ...config, members: config.members.slice(0, 1) }))
      .map((c) => c.blocked ?? null)).toEqual(['member', null]);
    const router = createProviderGroupRouter({ directory, readGroup: () => config,
      listBindings: () => ({}), isTurnRunning: () => false, now: () => 0 });
    const input = { providerId: 'openai', agentKind: 'codex' as const, model: 'gpt-5.4', localTask: true as const };
    const first = await router.pick(input);
    const second = await router.pick(input);
    expect(first).toMatchObject({ kind: 'member', member: { key: candidates[0].key, providerId: accounts[0].id } });
    expect(second).toMatchObject({ kind: 'member', member: { key: candidates[1].key, providerId: accounts[1].id } });
    router.markCooling('openai', candidates[0].key, 60_000);
    expect(await router.pick(input)).toMatchObject({ kind: 'member', member: { providerId: accounts[1].id } });
    expect(router.coolingUntil('openai', candidates[1].key)).toBeNull();
    accounts[1].name = 'Renamed Codex B';
    directory.invalidate();
    expect(await router.pick(input)).toMatchObject({ kind: 'member', member: { providerId: accounts[1].id } });
    if (kind === 'share') received[1].status = 'paused';
    else accounts[1].remoteInvocationEnabled = false;
    directory.invalidate();
    expect(await router.pick(input)).toMatchObject({ kind: 'unavailable' });
    expect((await directory.listCandidates('openai', null)).map((c) => c.providerId)).toEqual([accounts[0].id]);
  });

  it.each([
    ['asks an interrupted read again live', new Error('Metadata scope changed'), true, ['mini'], [false, true]],
    ['treats a refusal as final', new Error('[REMOTE_AGENT_PROVIDER_NOT_ALLOWED] not offered'), true, [], [false]],
    ['does not reopen a link closed meanwhile', new Error('Metadata scope changed'), false, [], [false]],
  ] as const)('%s before leaving a computer out of the add-computer list', async (_name, quickError, linkStaysOpen, listed, expectedReads) => {
    const reads: boolean[] = [];
    let closeEpoch = 0;
    const failed = vi.fn();
    const directory = createProviderGroupDirectory(deps({
      listDevices: async () => [device('mini')],
      listReceivedShares: () => [],
      readDeviceProviders: async (_id, options) => {
        reads.push(options?.live === true);
        if (options?.live) return [view('anthropic-1a2b3c4d', 'Claude')];
        if (!linkStaysOpen) closeEpoch += 1;
        throw quickError;
      },
      captureLinkCloseEpoch: () => { const seen = closeEpoch; return () => closeEpoch === seen; },
      onCandidateReadFailed: failed,
    }));
    expect((await directory.listCandidates('anthropic', null)).map((c) => c.agentDeviceId)).toEqual(listed);
    expect(reads).toEqual(expectedReads);
    expect(failed).toHaveBeenCalledTimes(listed.length ? 0 : 1);
  });

  it('lists same-account computers and received shares offering the same provider', async () => {
    const directory = createProviderGroupDirectory(deps());
    const candidates = await directory.listCandidates('anthropic', null);
    expect(candidates.map((c) => [c.kind, c.agentDeviceId, c.providerId, c.blocked ?? null])).toEqual([
      ['device', 'mini', 'anthropic-1a2b3c4d', null],
      ['share', 'share:s1', 'anthropic', null],
    ]);
    expect(candidates[1]).toMatchObject({ label: 'Magi', ownerName: 'Magi' });
    expect(JSON.stringify(candidates)).not.toContain('s1-pc');
    expect(candidates[1].hostDeviceId).toBe('host-s1');
    expect(candidates[0].hostDeviceId).toBeUndefined();
  });

  it('marks computers already in the group', async () => {
    const directory = createProviderGroupDirectory(deps());
    const config: ProviderGroupConfig = {
      strategy: 'expiring',
      autoSwitch: true,
      members: [{ key: 'device:mini:anthropic-1a2b3c4d', kind: 'device', agentDeviceId: 'mini', providerId: 'anthropic-1a2b3c4d', limit: 4, weight: 1, paused: false }],
    };
    const candidates = await directory.listCandidates('anthropic', config);
    expect(candidates.find((c) => c.agentDeviceId === 'mini')?.blocked).toBe('member');
  });

  it('returns nothing when this computer does not have the provider', async () => {
    const directory = createProviderGroupDirectory(deps());
    expect(await directory.listCandidates('missing', null)).toEqual([]);
  });
});

describe('resolveMembers', () => {
  it('returns the roster and individual base status before slow directory and quota reads', async () => {
    let releaseDirectory!: () => void;
    let releaseQuota!: () => void;
    const catalog = new Promise<void>(resolve => { releaseDirectory = resolve; });
    const quota = new Promise<void>(resolve => { releaseQuota = resolve; });
    const config = normalizeProviderGroupConfig({ members: [
      { kind: 'local' }, { kind: 'device', agentDeviceId: 'mini', providerId: 'anthropic' },
    ] }, 'anthropic')!;
    const directory = createProviderGroupDirectory(deps({
      readDeviceProviders: async () => { await catalog; return [view('anthropic', 'Claude', { remoteInvocationEnabled: true })]; },
      readClaudeUsage: async () => { await quota; return { updatedAt: 1_000, fiveHour: { utilization: 100 } }; },
    }));
    const router = createProviderGroupRouter({ directory, readGroup: () => config,
      listBindings: () => ({}), isTurnRunning: () => false, now: () => 1_000 });
    const externalLoad = createProviderGroupExternalLoad({ now: () => 1_000 });
    const client = createProviderGroupRemoteClient(async (_device, _channel, args) => ({
      ok: true,
      result: await handleProviderGroupRemote({ readLocalReservePercent: () => 0, 
        scope: () => ({ router, externalLoad, isCurrent: () => true }), readGroup: () => config,
        isRemoteAllowed: () => true, now: () => 1_000, replaceReportedUsage: vi.fn(), sessionGroup: async () => null,
      }, 'viewer', args[0]),
    }));
    expect(await client.view('owner', 'anthropic', { display: 'roster' }))
      .toMatchObject({ config, rosterOnly: true, members: [] });
    const [fast, slow] = config.members;
    const slowRead = client.view('owner', 'anthropic', { display: { memberKey: slow.key } });
    const enriched = client.view('owner', 'anthropic', { display: { memberKey: fast.key, details: true } });
    expect((await client.view('owner', 'anthropic', { display: { memberKey: fast.key } })).members)
      .toMatchObject([{ key: fast.key, state: 'available' }]);
    releaseDirectory();
    expect((await slowRead).members).toMatchObject([{ key: slow.key, state: 'available' }]);
    releaseQuota();
    expect((await enriched).members).toMatchObject([{ key: fast.key, state: 'cooling', usageLimit: { resetAtMs: null } }]);
  });

  it('uses actual local and advertised device versions, including offline devices; never invents a share version', async () => {
    const directory = createProviderGroupDirectory(deps({ localAppVersion: () => '0.1.104-beta' }));
    const members: ProviderGroupConfig['members'] = [
      { key: 'local', kind: 'local', agentDeviceId: null, providerId: 'anthropic', limit: 4, weight: 1, paused: false },
      { key: 'mini', kind: 'device', agentDeviceId: 'mini', providerId: 'anthropic-1a2b3c4d', limit: 4, weight: 1, paused: false },
      { key: 'off', kind: 'device', agentDeviceId: 'off', providerId: 'anthropic', limit: 4, weight: 1, paused: false },
      { key: 'share', kind: 'share', agentDeviceId: 'share:s1', providerId: 'anthropic', limit: 4, weight: 1, paused: false },
    ];
    const resolved = await directory.resolveMembers('anthropic', { strategy: 'expiring', autoSwitch: true, members });
    expect(resolved.map((m) => m.appVersion)).toEqual(['0.1.104-beta', '1.0.0', '1.0.0', undefined]);
    expect(resolved[2].state).toBe('offline');
  });

  it('reads quota only for available Claude subscriptions on this account’s computers', async () => {
    const readClaudeUsage = vi.fn<(member: ProviderGroupMember) => Promise<{ updatedAt: number; fiveHour: { utilization: number } }>>(
      async () => ({ updatedAt: 1_000, fiveHour: { utilization: 25 } }),
    );
    const directory = createProviderGroupDirectory(deps({ readClaudeUsage }));
    const member = (kind: 'local' | 'device' | 'share', agentDeviceId: string | null, providerId: string) => ({
      key: `${kind}:${agentDeviceId}:${providerId}`, kind, agentDeviceId, providerId, limit: 4, weight: 1, paused: false,
    });
    const members = [member('local', null, 'anthropic'), member('device', 'mini', 'anthropic-1a2b3c4d'),
      member('device', 'mini', 'deepseek'), member('device', 'off', 'anthropic'), member('share', 'share:s1', 'anthropic')];
    const result = await directory.resolveMembers('anthropic', { strategy: 'expiring', autoSwitch: true, members });
    expect(readClaudeUsage).toHaveBeenCalledTimes(2);
    expect(readClaudeUsage).toHaveBeenCalledWith(members[0]);
    expect(readClaudeUsage).toHaveBeenCalledWith(members[1]);
    expect(result[0].claudeUsage?.fiveHour?.utilization).toBe(25);
    expect(result[4]).not.toHaveProperty('claudeUsage');
  });

  it('does not read per-provider usage for providers created for subscription accounts', async () => {
    const readClaudeUsage = vi.fn<NonNullable<ProviderGroupDirectoryDeps['readClaudeUsage']>>(async () => null);
    const readCodexUsage = vi.fn<NonNullable<ProviderGroupDirectoryDeps['readCodexUsage']>>(async () => null);
    const created = (id: string, family: 'anthropic' | 'openai') =>
      view(id, id, { auth: { method: 'oauth' }, subscriptionPool: family } as unknown as Partial<ProviderView>);
    const directory = createProviderGroupDirectory(deps({
      readClaudeUsage, readCodexUsage,
      readDeviceProviders: vi.fn(async () => [created('anthropic-sub-0000abcd', 'anthropic'), created('openai-sub-0000abcd', 'openai')]),
    }));
    const member = (providerId: string) => ({
      key: `mini:${providerId}`, kind: 'device' as const, agentDeviceId: 'mini', providerId, limit: 4, weight: 1, paused: false,
    });
    const result = await directory.resolveMembers('anthropic', { strategy: 'expiring', autoSwitch: true,
      members: [member('anthropic-sub-0000abcd'), member('openai-sub-0000abcd')] });
    expect(result.map(entry => entry.state)).toEqual(['ok', 'ok']);
    expect(readClaudeUsage).not.toHaveBeenCalled();
    expect(readCodexUsage).not.toHaveBeenCalled();
  });

  it('reads OpenAI quota only for usable local/same-account subscriptions, never shares or API connections', async () => {
    const readCodexUsage = vi.fn<NonNullable<ProviderGroupDirectoryDeps['readCodexUsage']>>(async () => providerGroupCodexUsageSnapshot({ updatedAt: 1_000, primary: { usedPercent: 25 } }));
    const providers = [view('openai', 'OpenAI', { auth: { method: 'oauth', native: 'codex' } }),
      view('openai-api', 'OpenAI API', { auth: { method: 'apiKey' } }),
      view('openai-disabled', 'OpenAI', { suspended: true, auth: { method: 'oauth', native: 'codex' } })];
    const directory = createProviderGroupDirectory(deps({ readCodexUsage,
      listLocalProviders: async () => providers, readDeviceProviders: async () => providers,
      listReceivedShares: () => [share('s1', { providerId: 'openai' })],
    }));
    const member = (kind: 'local' | 'device' | 'share', agentDeviceId: string | null, providerId: string) => ({
      key: `${kind}:${agentDeviceId}:${providerId}`, kind, agentDeviceId, providerId, limit: 4, weight: 1, paused: false,
    });
    const members = [member('local', null, 'openai'), member('device', 'mini', 'openai'),
      member('device', 'mini', 'openai-api'), member('device', 'off', 'openai'),
      member('share', 'share:s1', 'openai'), member('local', null, 'openai-disabled')];
    await directory.resolveMembers('openai', { strategy: 'expiring', autoSwitch: true, members });
    expect(readCodexUsage.mock.calls.map(([entry]) => entry.key)).toEqual(members.slice(0, 2).map((m) => m.key));
  });

  it('reports each member with a state and reason', async () => {
    const directory = createProviderGroupDirectory(deps({
      listReceivedShares: () => [share('s1'), share('s2', { status: 'paused' })],
      receivedShareRemoved: (shareId) => shareId === 's9',
    }));
    const config: ProviderGroupConfig = {
      strategy: 'expiring',
      autoSwitch: true,
      members: [
        { key: 'local', kind: 'local', agentDeviceId: null, providerId: 'anthropic', limit: 4, weight: 1, paused: false },
        { key: 'device:mini:anthropic-1a2b3c4d', kind: 'device', agentDeviceId: 'mini', providerId: 'anthropic-1a2b3c4d', limit: 4, weight: 1, paused: false },
        { key: 'device:mini:gone', kind: 'device', agentDeviceId: 'mini', providerId: 'gone', limit: 4, weight: 1, paused: false },
        { key: 'device:off:anthropic', kind: 'device', agentDeviceId: 'off', providerId: 'anthropic', label: 'Old PC', limit: 4, weight: 1, paused: false },
        { key: 'share:s2:anthropic', kind: 'share', agentDeviceId: 'share:s2', providerId: 'anthropic', limit: 4, weight: 1, paused: false },
        { key: 'share:s9:anthropic', kind: 'share', agentDeviceId: 'share:s9', providerId: 'anthropic', label: 'Kai PC', limit: 4, weight: 1, paused: false },
      ],
    };
    const resolved = await directory.resolveMembers('anthropic', config);
    expect(resolved.map((r) => [r.member.key, r.label, r.state, r.reason ?? null])).toEqual([
      ['local', 'Home Mac Studio', 'ok', null],
      ['device:mini:anthropic-1a2b3c4d', 'mini-name', 'ok', null],
      ['device:mini:gone', 'mini-name', 'unavailable', 'provider-off'],
      ['device:off:anthropic', 'off-name', 'offline', null],
      ['share:s2:anthropic', 'Magi', 'unavailable', 'share-paused'],
      ['share:s9:anthropic', 'Kai PC', 'unavailable', 'share-removed'],
    ]);
  });

  describe('a shared computer missing from the confirmed list', () => {
    const member = (shareId: string, label?: string) => ({
      key: `share:${shareId}:anthropic`, kind: 'share' as const, agentDeviceId: `share:${shareId}`, providerId: 'anthropic',
      ...(label ? { label } : {}), limit: 4, weight: 1, paused: false,
    });
    const resolveOne = async (overrides: Partial<ProviderGroupDirectoryDeps>, target = member('s7', 'Kai PC')) => {
      const directory = createProviderGroupDirectory(deps(overrides));
      const [resolved] = await directory.resolveMembers('anthropic', { strategy: 'expiring', autoSwitch: true, members: [target] });
      return [resolved!.label, resolved!.state, resolved!.reason ?? null];
    };
    const retainedOnly = (rows: ProviderShareReceived[]) =>
      (options?: { retainUnavailable?: true }) => (options?.retainUnavailable ? rows : []);

    it('shows an unconfirmed or unreadable share as offline under its owner, not as removed', async () => {
      expect(await resolveOne({ listReceivedShares: retainedOnly([share('s7')]), receivedShareRemoved: () => false }))
        .toEqual(['Magi', 'offline', null]);
    });

    it('shows a share as offline under its saved name after an offline start with nothing retained', async () => {
      expect(await resolveOne({ listReceivedShares: () => [], receivedShareRemoved: () => false }))
        .toEqual(['Kai PC', 'offline', null]);
      expect(await resolveOne({ listReceivedShares: () => [] }, member('s7')))
        .toEqual(['', 'offline', null]);
    });

    it('shows a share as removed once there is authoritative evidence, even while an old active row is retained', async () => {
      expect(await resolveOne({ listReceivedShares: retainedOnly([share('s7')]), receivedShareRemoved: (id) => id === 's7' }))
        .toEqual(['Magi', 'unavailable', 'share-removed']);
      expect(await resolveOne({ listReceivedShares: () => [], receivedShareRemoved: (id) => id === 's7' }))
        .toEqual(['Kai PC', 'unavailable', 'share-removed']);
    });

    it('keeps a retained paused share paused', async () => {
      expect(await resolveOne({ listReceivedShares: retainedOnly([share('s7', { status: 'paused' })]) }))
        .toEqual(['Magi', 'unavailable', 'share-paused']);
    });

    it('keeps the live probe used before waiting or switching unchanged', async () => {
      const removedNoEvidence = createProviderGroupDirectory(deps({ listReceivedShares: () => [], receivedShareRemoved: () => false }));
      expect(await removedNoEvidence.probe('share:s7', 'anthropic')).toBe('unavailable');
      const retained = createProviderGroupDirectory(deps({
        listReceivedShares: retainedOnly([share('s7')]), receivedShareRemoved: () => true,
        readDeviceProviders: async () => { throw new Error('unreachable'); },
      }));
      expect(await retained.probe('share:s7', 'anthropic')).toBe('offline');
    });
  });

  it('takes the running count a shared computer reports for this account', async () => {
    const catalogs: Record<string, ProviderView[]> = {
      mini: [view('anthropic-1a2b3c4d', 'Claude', { guestRunning: 5 } as unknown as Partial<ProviderView>)],
      'share:s1': [view('anthropic', 'Anthropic', { guestRunning: 3 } as unknown as Partial<ProviderView>)],
      'share:s3': [view('anthropic', 'Anthropic', { guestRunning: -1 } as unknown as Partial<ProviderView>)],
      'share:s4': [view('anthropic', 'Anthropic')],
    };
    const directory = createProviderGroupDirectory(deps({
      readDeviceProviders: async (id: string) => catalogs[id] ?? [],
      listReceivedShares: () => [share('s1'), share('s3'), share('s4')],
    }));
    const member = (key: string, kind: 'device' | 'share', agentDeviceId: string, providerId: string) => ({
      key, kind, agentDeviceId, providerId, limit: 4, weight: 1, paused: false,
    });
    const resolved = await directory.resolveMembers('anthropic', {
      strategy: 'expiring',
      autoSwitch: true,
      members: [
        member('device:mini:anthropic-1a2b3c4d', 'device', 'mini', 'anthropic-1a2b3c4d'),
        member('share:s1:anthropic', 'share', 'share:s1', 'anthropic'),
        member('share:s3:anthropic', 'share', 'share:s3', 'anthropic'),
        member('share:s4:anthropic', 'share', 'share:s4', 'anthropic'),
      ],
    });
    expect(resolved.map((r) => r.reportedRunning ?? null)).toEqual([null, 3, null, null]);
  });

  it('takes the running count of this computer and of same-account computers', async () => {
    const catalogs: Record<string, ProviderView[]> = {
      mini: [view('anthropic-1a2b3c4d', 'Claude', { runningTurns: 2 } as unknown as Partial<ProviderView>)],
      studio: [view('anthropic', 'Anthropic', { runningTurns: 2.5 } as unknown as Partial<ProviderView>)],
      old: [view('anthropic', 'Anthropic')],
      'share:s1': [view('anthropic', 'Anthropic', { runningTurns: 7 } as unknown as Partial<ProviderView>)],
    };
    const localRunning = vi.fn(async (providerId: string) => (providerId === 'anthropic' ? 4 : null));
    const directory = createProviderGroupDirectory(deps({
      listDevices: async () => [device('mini'), device('studio'), device('old')],
      readDeviceProviders: async (id: string) => catalogs[id] ?? [],
      listReceivedShares: () => [share('s1')],
      localRunning,
    }));
    const member = (key: string, kind: 'local' | 'device' | 'share', agentDeviceId: string | null, providerId: string) => ({
      key, kind, agentDeviceId, providerId, limit: 4, weight: 1, paused: false,
    });
    const resolved = await directory.resolveMembers('anthropic', {
      strategy: 'expiring',
      autoSwitch: true,
      members: [
        member('local', 'local', null, 'anthropic'),
        member('device:mini:anthropic-1a2b3c4d', 'device', 'mini', 'anthropic-1a2b3c4d'),
        member('device:studio:anthropic', 'device', 'studio', 'anthropic'),
        member('device:old:anthropic', 'device', 'old', 'anthropic'),
        member('share:s1:anthropic', 'share', 'share:s1', 'anthropic'),
      ],
    });
    expect(resolved.map((r) => r.reportedRunning ?? null)).toEqual([4, 2, null, null, null]);
    expect(localRunning).toHaveBeenCalledWith('anthropic');
  });

  it('leaves the local count out when it cannot be read', async () => {
    const directory = createProviderGroupDirectory(deps({ localRunning: async () => { throw new Error('db busy'); } }));
    const [resolved] = await directory.resolveMembers('anthropic', {
      strategy: 'expiring',
      autoSwitch: true,
      members: [{ key: 'local', kind: 'local', agentDeviceId: null, providerId: 'anthropic', limit: 4, weight: 1, paused: false }],
    });
    expect(resolved).toMatchObject({ state: 'ok' });
    expect(resolved.reportedRunning).toBeUndefined();
  });

  it.each(['resolve', 'reject'] as const)('bounds local load reads and ignores a late %s', async (outcome) => {
    vi.useFakeTimers();
    try {
      const directory = createProviderGroupDirectory(deps({
        localRunning: async () => {
          await new Promise<void>((resolve) => setTimeout(resolve, 4_000));
          if (outcome === 'reject') throw new Error('db busy');
          return 6;
        },
      }));
      const done = vi.fn();
      void directory.resolveMembers('anthropic', {
        strategy: 'expiring',
        autoSwitch: true,
        members: [{ key: 'local', kind: 'local', agentDeviceId: null, providerId: 'anthropic', limit: 4, weight: 1, paused: false }],
      }).then(done);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(done).toHaveBeenCalledTimes(1);
      const [resolved] = done.mock.calls[0][0];
      expect(resolved).toMatchObject({ state: 'ok', member: { key: 'local' } });
      expect(resolved.reportedRunning).toBeUndefined();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(done).toHaveBeenCalledTimes(1);
      expect(resolved.reportedRunning).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('names members for activity records without the sharer’s computer name', () => {
    const directory = createProviderGroupDirectory(deps());
    const member = (patch: Partial<ProviderGroupConfig['members'][number]>) => ({
      key: 'k', kind: 'device' as const, agentDeviceId: 'mini', providerId: 'anthropic', limit: 4, weight: 1, paused: false, ...patch,
    });
    expect(directory.memberLabel(member({ label: 'Mini' }))).toBe('Mini');
    expect(directory.memberLabel(member({ key: 'local', kind: 'local', agentDeviceId: null }))).toBe('local');
    expect(directory.memberLabel(member({ kind: 'share', agentDeviceId: 'share:s1', label: 's1-pc' }))).toBe('Magi');
    expect(directory.memberLabel(member({ kind: 'share', agentDeviceId: 'share:gone', label: 'Kai PC' }))).toBe('');
  });

  it('caches catalogs briefly and forgets them on invalidate', async () => {
    const d = deps();
    const directory = createProviderGroupDirectory(d);
    const config: ProviderGroupConfig = {
      strategy: 'expiring',
      autoSwitch: true,
      members: [{ key: 'device:mini:anthropic-1a2b3c4d', kind: 'device', agentDeviceId: 'mini', providerId: 'anthropic-1a2b3c4d', limit: 4, weight: 1, paused: false }],
    };
    await directory.resolveMembers('anthropic', config);
    await directory.resolveMembers('anthropic', config);
    expect(d.readDeviceProviders).toHaveBeenCalledTimes(1);
    directory.invalidate('mini');
    await directory.resolveMembers('anthropic', config);
    expect(d.readDeviceProviders).toHaveBeenCalledTimes(2);
  });

  it('retains catalog reads only for their captured generation', async () => {
    let generation = 0;
    const readDeviceProviderCatalog = vi.fn(async () => ({ views: [view('anthropic', String(generation))], stale: false }));
    const directory = createProviderGroupDirectory(deps({
      readDeviceProviderCatalog,
      captureCatalogAccess: () => {
        const captured = generation;
        return () => {
          if (captured !== generation) throw new Error('catalog generation changed');
        };
      },
    }));
    expect(await directory.readDeviceCatalogState!('mini')).toMatchObject({ views: [view('anthropic', '0')], freshRead: true });
    expect(await directory.readDeviceCatalogState!('mini')).toMatchObject({ views: [view('anthropic', '0')], freshRead: false });
    generation++;
    expect(await directory.readDeviceCatalogState!('mini')).toMatchObject({ views: [view('anthropic', '1')], freshRead: true });
    expect(readDeviceProviderCatalog).toHaveBeenCalledTimes(2);
  });

  it('rejects both waiters on a stale in-flight catalog without evicting its replacement', async () => {
    let generation = 0;
    const oldCatalog = Promise.withResolvers<{ views: ProviderView[]; stale: boolean }>();
    const replacement = { views: [view('anthropic', 'new generation')], stale: false };
    const readDeviceProviderCatalog = vi.fn(async () => replacement).mockImplementationOnce(() => oldCatalog.promise);
    const directory = createProviderGroupDirectory(deps({
      readDeviceProviderCatalog,
      captureCatalogAccess: () => {
        const captured = generation;
        return () => {
          if (captured !== generation) throw new Error('catalog generation changed');
        };
      },
    }));
    const pending = Promise.allSettled([directory.readDeviceCatalog('mini'), directory.readDeviceCatalog('mini')]);
    expect(readDeviceProviderCatalog).toHaveBeenCalledTimes(1);
    generation++;
    expect(await directory.readDeviceCatalogState!('mini')).toMatchObject({ ...replacement, freshRead: true });
    oldCatalog.resolve({ views: [view('anthropic', 'old generation')], stale: false });
    expect(await pending).toEqual([
      { status: 'rejected', reason: new Error('catalog generation changed') },
      { status: 'rejected', reason: new Error('catalog generation changed') },
    ]);
    expect(await directory.readDeviceCatalogState!('mini')).toMatchObject({ ...replacement, freshRead: false });
    expect(readDeviceProviderCatalog).toHaveBeenCalledTimes(2);
  });

  it('reports fresh vs cached reads and a stale reply separately', async () => {
    const readDeviceProviderCatalog = vi.fn(async () => ({ views: [view('anthropic-1a2b3c4d', 'Claude')], stale: true }));
    const directory = createProviderGroupDirectory(deps({ readDeviceProviderCatalog }));
    await expect(directory.readDeviceCatalogState!('mini')).resolves.toMatchObject({ freshRead: true, stale: true });
    await expect(directory.readDeviceCatalogState!('mini')).resolves.toMatchObject({ freshRead: false, stale: true });
    expect(readDeviceProviderCatalog).toHaveBeenCalledTimes(1);
    directory.invalidate('mini');
    await expect(directory.readDeviceCatalogState!('mini')).resolves.toMatchObject({ freshRead: true, stale: true });
    expect(readDeviceProviderCatalog).toHaveBeenCalledTimes(2);
  });

  it('deducts elapsed time from a cached source budget and expires on either clock', async () => {
    let wall = 1_000, mono = 5_000, reads = 0;
    const readDeviceProviderCatalog = vi.fn(async () => {
      reads += 1;
      return { views: [view('anthropic-1a2b3c4d', 'Claude')], stale: true, remainingMs: 60_000 };
    });
    const directory = createProviderGroupDirectory(deps({ readDeviceProviderCatalog, now: () => wall, mono: () => mono }));
    await expect(directory.readDeviceCatalogState!('mini')).resolves.toMatchObject({
      freshRead: true, stale: true, remainingMs: 60_000,
    });
    wall += 10_000; mono += 10_000;
    await expect(directory.readDeviceCatalogState!('mini')).resolves.toMatchObject({
      freshRead: false, stale: true, remainingMs: 50_000,
    });
    expect(reads).toBe(1);
    mono += 50_001;
    await expect(directory.readDeviceCatalogState!('mini')).resolves.toMatchObject({
      freshRead: false, stale: true, remainingMs: 0,
    });
    expect(reads).toBe(1);
  });

  it('shares one in-flight read without resetting the budget for the joining caller', async () => {
    let wall = 0, mono = 0, reads = 0, release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const readDeviceProviderCatalog = async () => {
      reads += 1;
      await gate;
      return { views: [view('anthropic-1a2b3c4d', 'Claude')], stale: false, remainingMs: 30_000 };
    };
    const directory = createProviderGroupDirectory(deps({ readDeviceProviderCatalog, now: () => wall, mono: () => mono }));
    const first = directory.readDeviceCatalogState!('mini');
    const second = directory.readDeviceCatalogState!('mini');
    wall = 5_000; mono = 5_000;
    release();
    await expect(first).resolves.toMatchObject({ freshRead: true, stale: false, remainingMs: 25_000 });
    await expect(second).resolves.toMatchObject({ freshRead: false, stale: false, remainingMs: 25_000 });
    expect(reads).toBe(1);
  });

  it('latches an observed expiry so a wall-clock rollback cannot revive the cached source', async () => {
    let wall = 0, reads = 0;
    const mono = 0;
    const readDeviceProviderCatalog = vi.fn(async (id: string) => {
      reads += 1;
      return { views: [view(id === 'mini' ? 'anthropic-1a2b3c4d' : 'deepseek', 'Provider')],
        stale: false, remainingMs: 1_000 };
    });
    const directory = createProviderGroupDirectory(deps({ readDeviceProviderCatalog, now: () => wall, mono: () => mono }));
    await expect(directory.readDeviceCatalogState!('mini')).resolves.toMatchObject({
      freshRead: true, stale: false, remainingMs: 1_000,
    });
    wall = 1_001;
    await expect(directory.readDeviceCatalogState!('mini')).resolves.toMatchObject({
      freshRead: false, stale: true, remainingMs: 0,
    });
    wall = 0;
    await expect(directory.readDeviceCatalogState!('mini')).resolves.toMatchObject({
      freshRead: false, stale: true, remainingMs: 0,
    });
    expect(reads).toBe(1);
    await expect(directory.readDeviceCatalogState!('other')).resolves.toMatchObject({
      freshRead: true, stale: false, remainingMs: 1_000,
    });
    directory.invalidate('mini');
    await expect(directory.readDeviceCatalogState!('mini')).resolves.toMatchObject({
      freshRead: true, stale: false, remainingMs: 1_000,
    });
    expect(reads).toBe(3);
  });
});

describe('anonymous status with partial member reads', () => {
  it('keeps configuration reads constant for a 512-member refresh', async () => {
    const config: ProviderGroupConfig = { strategy: 'expiring', autoSwitch: true,
      members: Array.from({ length: 512 }, (_, index) => ({
        key: `local-${index}`, kind: 'local', agentDeviceId: null, providerId: 'anthropic',
        limit: 4, weight: 1, paused: false,
      })),
    };
    const readGroup = vi.fn(() => config);
    const directory = createProviderGroupDirectory(deps({ localRunning: async () => 0 }));
    const router = createProviderGroupRouter({ directory, readGroup,
      listBindings: () => ({}), isTurnRunning: () => false, now: () => Date.now() });
    const externalLoad = createProviderGroupExternalLoad({ now: () => Date.now() });
    const statusDeps = {
      scope: () => ({ router, externalLoad, isCurrent: () => true }),
      readGroup, readCaps: vi.fn(), isIncapable: () => false,
    };
    expect(await readSharedGroupStatus(statusDeps, 'anthropic')).toEqual(['available']);
    expect(readGroup).toHaveBeenCalledTimes(3);
    expect(await readSharedGroupStatus(statusDeps, 'anthropic')).toEqual(['available']);
    expect(readGroup).toHaveBeenCalledTimes(6);
    expect(statusDeps.readCaps).not.toHaveBeenCalled();
  });

  it.each(['stale', 'expired', 'catalog-timeout', 'quota-timeout'] as const)(
    'keeps other computers confirmed when one has %s', async (failure) => {
      vi.useFakeTimers();
      try {
        let recover!: () => void;
        const delayed = new Promise<void>((resolve) => { recover = resolve; });
        const config: ProviderGroupConfig = { strategy: 'expiring', autoSwitch: true, members: [
          { key: 'local', kind: 'local', agentDeviceId: null, providerId: 'anthropic', limit: 4, weight: 1, paused: false },
          ...['mini', 'other'].map((id): ProviderGroupMember => ({
            key: `device:${id}:anthropic`, kind: 'device', agentDeviceId: id, providerId: 'anthropic', limit: 4, weight: 1, paused: false,
          })),
        ] };
        const listDevices = vi.fn(async () => [device('mini'), device('other')]);
        const readDeviceProviderCatalog = vi.fn(async (id: string) => {
          if (id === 'other' && failure === 'catalog-timeout') await delayed;
          return { views: [view('anthropic', 'Claude')], stale: id === 'other' && failure === 'stale',
            remainingMs: id === 'other' && failure === 'expired' ? 0 : 60_000 };
        });
        const directory = createProviderGroupDirectory(deps({ listDevices, readDeviceProviderCatalog,
          now: () => Date.now(), localRunning: async () => 0,
          readClaudeUsage: async (member) => {
            if (member.agentDeviceId === 'other' && failure === 'quota-timeout') await delayed;
            return null;
          },
        }));
        const router = createProviderGroupRouter({ directory, readGroup: () => config,
          listBindings: () => ({}), isTurnRunning: () => false, now: () => Date.now() });
        const readCaps = vi.fn(async () => ({
          version: 1, agents: [{ kind: 'claude-code', available: true }], maxRuns: 4, uploadChunkBytes: 1024, maxPayloadBytes: 4096,
          virtualWorkspace: true, guestRelay: true,
        } satisfies RemoteAgentCaps));
        const externalLoad = createProviderGroupExternalLoad({ now: () => Date.now() });
        const statusDeps = {
          scope: () => ({ router, externalLoad, isCurrent: () => true }),
          readGroup: () => config, readCaps, isIncapable: () => false,
        };
        const first = readSharedGroupStatus(statusDeps, 'anthropic');
        await vi.advanceTimersByTimeAsync(SHARED_GROUP_STATUS_TIMEOUT_MS);
        expect(await first).toEqual(['available', 'available', 'unknown']);
        expect(listDevices).toHaveBeenCalledTimes(1);
        expect(readDeviceProviderCatalog).toHaveBeenCalledTimes(2);
        expect(readCaps).toHaveBeenCalledTimes(1);
        if (failure === 'catalog-timeout' || failure === 'quota-timeout') {
          recover();
          await vi.advanceTimersByTimeAsync(0);
          expect(await readSharedGroupStatus(statusDeps, 'anthropic')).toEqual(['available', 'available', 'available']);
          expect(readDeviceProviderCatalog).toHaveBeenCalledTimes(2);
          expect(readCaps).toHaveBeenCalledTimes(2);
        }
      } finally {
        vi.useRealTimers();
      }
    },
  );
});

describe('probe (waiting for a computer to come back, §6.1)', () => {
  it('tells apart a computer that cannot be reached from one whose provider cannot be used', async () => {
    const directory = createProviderGroupDirectory(deps());
    expect(await directory.probe('mini', 'anthropic-1a2b3c4d')).toBe('ok');
    expect(await directory.probe('off', 'anthropic')).toBe('offline');
    expect(await directory.probe('mini', 'gone')).toBe('unavailable');
    expect(await directory.probe('share:s1', 'anthropic')).toBe('ok');
    expect(await directory.probe('share:s2', 'anthropic')).toBe('unavailable');
  });

  it('does not wait for a computer that is online but turned off remote control', async () => {
    const directory = createProviderGroupDirectory(deps({
      listDevices: async () => [device('mini', { remoteControlEnabled: false })],
    }));
    expect(await directory.probe('mini', 'anthropic-1a2b3c4d')).toBe('unavailable');
  });

  it('reads a shared computer directly instead of trusting the periodically refreshed online flag', async () => {
    const directory = createProviderGroupDirectory(deps({
      listReceivedShares: () => [share('s1', { hostOnline: false })],
    }));
    expect(await directory.probe('share:s1', 'anthropic')).toBe('ok');
    const unreachable = createProviderGroupDirectory(deps({
      listReceivedShares: () => [share('s1', { hostOnline: false })],
      readDeviceProviders: async () => {
        throw new Error('unreachable');
      },
    }));
    expect(await unreachable.probe('share:s1', 'anthropic')).toBe('offline');
  });

  it('reads the current state instead of the cached one', async () => {
    let miniOnline = true;
    const d = deps({ listDevices: async () => [device('self', { isSelf: true }), device('mini', { online: miniOnline })] });
    const directory = createProviderGroupDirectory(d);
    const config: ProviderGroupConfig = {
      strategy: 'expiring',
      autoSwitch: true,
      members: [{ key: 'device:mini:anthropic-1a2b3c4d', kind: 'device', agentDeviceId: 'mini', providerId: 'anthropic-1a2b3c4d', limit: 4, weight: 1, paused: false }],
    };
    await directory.resolveMembers('anthropic', config);
    miniOnline = false;
    expect(await directory.probe('mini', 'anthropic-1a2b3c4d')).toBe('offline');
    miniOnline = true;
    expect(await directory.probe('mini', 'anthropic-1a2b3c4d')).toBe('ok');
    expect(d.readDeviceProviders).toHaveBeenCalledTimes(2);
  });
});

describe('resolving members quickly when choosing a computer (2026-10-11)', () => {
  const MINI = { key: 'device:mini:anthropic-1a2b3c4d', kind: 'device' as const, agentDeviceId: 'mini', providerId: 'anthropic-1a2b3c4d', limit: 4, weight: 1, paused: false };
  const OTHER = { key: 'device:other:anthropic-1a2b3c4d', kind: 'device' as const, agentDeviceId: 'other', providerId: 'anthropic-1a2b3c4d', limit: 4, weight: 1, paused: false };
  const SLOW = { key: 'device:slow:anthropic', kind: 'device' as const, agentDeviceId: 'slow', providerId: 'anthropic', label: 'Slow PC', limit: 4, weight: 1, paused: false };
  const config: ProviderGroupConfig = { strategy: 'order', autoSwitch: true, members: [SLOW, MINI] };

  function slowDeps(): ProviderGroupDirectoryDeps {
    return deps({
      listDevices: async () => [device('mini'), device('slow')],
      readDeviceProviders: vi.fn((id: string) => id === 'slow'
        ? new Promise<ProviderView[]>(() => undefined)
        : Promise.resolve([view('anthropic-1a2b3c4d', 'Claude')])),
    });
  }

  it('stops waiting for a slow computer once one that can take the task is known', async () => {
    vi.useFakeTimers();
    try {
      const directory = createProviderGroupDirectory(slowDeps());
      const done = vi.fn();
      void directory.resolveMembers('anthropic', config, { quickMs: 3_000, enough: (r) => r.state === 'ok' }).then(done);
      await vi.advanceTimersByTimeAsync(2_999);
      expect(done).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(done).toHaveBeenCalledTimes(1);
      const resolved = done.mock.calls[0][0] as Array<{ member: { key: string }; state: string; pending?: boolean; label: string }>;
      expect(resolved.map((r) => [r.member.key, r.state, r.pending ?? false])).toEqual([
        [SLOW.key, 'offline', true],
        [MINI.key, 'ok', false],
      ]);
      expect(resolved[0].label).toBe('Slow PC');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps an available computer when its quota read outlives the quick selection window', async () => {
    vi.useFakeTimers();
    try {
      const usage = new Promise<null>(() => undefined);
      const directory = createProviderGroupDirectory(deps({
        listDevices: async () => [device('mini'), device('other')],
        readDeviceProviders: vi.fn(async () => [view('anthropic-1a2b3c4d', 'Claude')]),
        readClaudeUsage: vi.fn(async (member: ProviderGroupMember) => member.key === MINI.key ? usage : null),
      }));
      const done = vi.fn();
      void directory.resolveMembers('anthropic', { strategy: 'expiring', autoSwitch: true, members: [MINI, OTHER] }, {
        quickMs: 3_000,
        enough: (r) => r.state === 'ok',
      }).then(done);
      await vi.advanceTimersByTimeAsync(2_999);
      expect(done).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(done).toHaveBeenCalledTimes(1);
      const resolved = done.mock.calls[0][0] as Array<{ state: string; pending?: boolean; claudeUsage?: unknown }>;
      expect(resolved).toMatchObject([
        { member: { key: MINI.key }, state: 'ok' },
        { member: { key: OTHER.key }, state: 'ok' },
      ]);
      expect(resolved[0].pending).toBeUndefined();
      expect(resolved[0].claudeUsage).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the local computer when its catalog is slow and its load read stalls', async () => {
    vi.useFakeTimers();
    try {
      const local: ProviderGroupMember = {
        key: 'local', kind: 'local', agentDeviceId: null, providerId: 'anthropic', limit: 4, weight: 1, paused: false,
      };
      const directory = createProviderGroupDirectory({
        ...slowDeps(),
        listLocalProviders: async () => {
          await new Promise<void>((resolve) => setTimeout(resolve, 2_500));
          return [view('anthropic', 'Anthropic')];
        },
        localRunning: () => new Promise<number | null>(() => undefined),
      });
      const done = vi.fn();
      void directory.resolveMembers('anthropic', { ...config, members: [local, SLOW] }, {
        quickMs: 3_000,
        enough: (resolved) => resolved.state === 'ok',
      }).then(done);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(done).toHaveBeenCalledTimes(1);
      expect(done.mock.calls[0][0]).toMatchObject([
        { member: { key: local.key }, state: 'ok' },
        { member: { key: SLOW.key }, state: 'offline', pending: true },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps waiting when the completed quota makes the known computer unavailable', async () => {
    vi.useFakeTimers();
    try {
      const directory = createProviderGroupDirectory(deps({
        listDevices: async () => [device('mini'), device('slow')],
        readDeviceProviders: vi.fn((id: string) => id === 'slow'
          ? new Promise<ProviderView[]>((resolve) => {
              setTimeout(() => resolve([view('anthropic', 'Claude')]), 4_000);
            })
          : Promise.resolve([view('anthropic-1a2b3c4d', 'Claude')])),
        readClaudeUsage: async (member) => member.key === MINI.key
          ? { updatedAt: 0, fiveHour: { utilization: 100, resetsAt: 80_000 }, sevenDay: { utilization: 20, resetsAt: 80_000 } }
          : null,
      }));
      const done = vi.fn();
      void directory.resolveMembers('anthropic', config, {
        quickMs: 3_000,
        enough: (resolved) => resolved.state === 'ok' && resolved.claudeUsage?.fiveHour?.utilization !== 100,
      }).then(done);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(done).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(done).toHaveBeenCalledTimes(1);
      expect(done.mock.calls[0][0]).toMatchObject([
        { member: { key: SLOW.key }, state: 'ok' },
        { member: { key: MINI.key }, state: 'ok', claudeUsage: { fiveHour: { utilization: 100 } } },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps waiting when none of the computers read so far can take the task', async () => {
    vi.useFakeTimers();
    try {
      const directory = createProviderGroupDirectory(slowDeps());
      const done = vi.fn();
      void directory.resolveMembers('anthropic', config, { quickMs: 3_000, enough: () => false }).then(done);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(done).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('设备列表本身很慢时，也受三秒快速选择窗口管——本机成员先给出结论就不等它(chatgpt-codex-connector P2, PR #5792 review)', async () => {
    vi.useFakeTimers();
    try {
      const LOCAL = { key: 'local', kind: 'local' as const, agentDeviceId: null, providerId: 'anthropic', limit: 4, weight: 1, paused: false };
      const cfg: ProviderGroupConfig = { strategy: 'order', autoSwitch: true, members: [LOCAL, MINI] };
      const directory = createProviderGroupDirectory(deps({ listDevices: () => new Promise<DeviceLinkDeviceView[]>(() => undefined) }));
      const done = vi.fn();
      void directory.resolveMembers('anthropic', cfg, { quickMs: 3_000, enough: (r) => r.state === 'ok' }).then(done);
      await vi.advanceTimersByTimeAsync(2_999);
      expect(done).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(done).toHaveBeenCalledTimes(1);
      const resolved = done.mock.calls[0][0] as Array<{ member: { key: string }; state: string; pending?: boolean }>;
      expect(resolved.map((r) => [r.member.key, r.state, r.pending ?? false])).toEqual([
        [LOCAL.key, 'ok', false],
        [MINI.key, 'offline', true],
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads the latest state instead of the short-lived cache when asked', async () => {
    const readDeviceProviders = vi.fn(async () => [view('anthropic-1a2b3c4d', 'Claude')]);
    const directory = createProviderGroupDirectory(deps({ listDevices: async () => [device('mini')], readDeviceProviders }));
    const cfg: ProviderGroupConfig = { strategy: 'order', autoSwitch: true, members: [MINI] };
    await directory.resolveMembers('anthropic', cfg);
    await directory.resolveMembers('anthropic', cfg);
    expect(readDeviceProviders).toHaveBeenCalledTimes(1);
    await directory.resolveMembers('anthropic', cfg, { fresh: true });
    expect(readDeviceProviders).toHaveBeenCalledTimes(2);
  });

  it('tells how long a same-account computer has been offline', async () => {
    const directory = createProviderGroupDirectory(deps({
      listDevices: async () => [
        device('mini'),
        device('off', { online: false, lastSeenAt: new Date(10_000).toISOString() }),
        device('never', { online: false, lastSeenAt: null }),
      ],
      now: () => 250_000,
    }));
    expect(await directory.offlineForMs?.('off')).toBe(240_000);
    expect(await directory.offlineForMs?.('mini')).toBeNull();
    expect(await directory.offlineForMs?.('never')).toBeNull();
    expect(await directory.offlineForMs?.('share:s1')).toBeNull();
  });
});

describe('shared computers that refuse or stay offline', () => {
  it('treats a sharer refusing this account as unavailable, not offline (no waiting for it to come back)', async () => {
    const directory = createProviderGroupDirectory(deps({
      listReceivedShares: () => [share('s5')],
      readDeviceProviders: vi.fn(async () => {
        throw new Error('[REMOTE_AGENT_SHARE_UNAVAILABLE] the shared provider is not available right now');
      }),
    }));
    expect(await directory.probe('share:s5', 'anthropic')).toBe('unavailable');
  });

  it('tells how long a shared computer has been seen offline, so a long-gone one is not waited for', async () => {
    let now = 1_000;
    let online = false;
    const directory = createProviderGroupDirectory(deps({
      now: () => now,
      listReceivedShares: () => [share('s6', { hostOnline: online })],
    }));
    expect(await directory.offlineForMs!('share:s6')).toBe(0);
    now += 150_000;
    expect(await directory.offlineForMs!('share:s6')).toBe(150_000);
    online = true;
    expect(await directory.offlineForMs!('share:s6')).toBeNull();
  });

  it('probes remote plugin engines (acp) across ok, offline, and terminal refusal states', async () => {
    const readDevicePluginEngines = vi.fn()
      .mockResolvedValueOnce([{
        key: 'cindy-antigravity:agy',
        providerId: 'acp-plugin:cindy-antigravity:agy',
        ghostId: 'cindy-antigravity',
        harnessId: 'agy',
        name: 'Antigravity',
        availability: { state: 'available' },
        models: [],
        permissionModes: [],
        defaultPermissionMode: 'ask',
      }])
      .mockRejectedValueOnce(Object.assign(new Error('peer offline'), { code: 'DEVICE_OFFLINE' }))
      .mockRejectedValueOnce(new Error('[REMOTE_AGENT_SHARE_PAUSED] paused'))
      .mockResolvedValueOnce([]);
    const directory = createProviderGroupDirectory(deps({
      listReceivedShares: () => [share('s7')],
      readDevicePluginEngines,
    }));

    expect(await directory.probe('share:s7', 'acp-plugin:cindy-antigravity:agy', { agentKind: 'acp' })).toBe('ok');
    expect(await directory.probe('share:s7', 'acp-plugin:cindy-antigravity:agy', { agentKind: 'acp' })).toBe('offline');
    expect(await directory.probe('share:s7', 'acp-plugin:cindy-antigravity:agy', { agentKind: 'acp' })).toBe('unavailable');
    expect(await directory.probe('share:s7', 'acp-plugin:cindy-antigravity:agy', { agentKind: 'acp' })).toBe('unavailable');
  });

  it('probes default source for same-account remote built-in tasks when providerId is empty', async () => {
    let online = false;
    let remoteControlEnabled = true;
    const codexView = view('openai', 'OpenAI', {
      agents: ['codex'],
      models: { codex: [{ id: 'gpt-5.4', name: 'GPT-5.4' }] as ProviderView['models']['codex'] },
      routing: { codex: {} } as ProviderView['routing'],
    });
    const readDeviceProviders = vi.fn()
      .mockResolvedValueOnce([codexView as unknown as ProviderView])
      .mockResolvedValueOnce([view('anthropic', 'Claude')]);
    const directory = createProviderGroupDirectory(deps({
      listDevices: async () => [device('mini', { online, remoteControlEnabled })],
      readDeviceProviders,
    }));

    expect(await directory.probe('mini', '', { agentKind: 'codex', model: 'gpt-5.4' })).toBe('offline');
    online = true;
    expect(await directory.probe('mini', '', { agentKind: 'codex', model: 'gpt-5.4' })).toBe('ok');
    expect(await directory.probe('mini', '', { agentKind: 'codex', model: 'gpt-5.4' })).toBe('unavailable');
    remoteControlEnabled = false;
    expect(await directory.probe('mini', '', { agentKind: 'codex', model: 'gpt-5.4' })).toBe('unavailable');
  });

  it('treats transiently unavailable retained active shares as offline during live probes', async () => {
    const retainedActive = share('s-transient', { status: 'active' });
    const retainedPaused = share('s-paused', { status: 'paused' });
    const directory = createProviderGroupDirectory(deps({
      listReceivedShares: (opts) => (opts?.retainUnavailable ? [retainedActive, retainedPaused] : []),
      readDevicePluginEngines: vi.fn(async () => []),
    }));

    expect(await directory.probe('share:s-transient', 'openai')).toBe('offline');
    expect(await directory.probe('share:s-transient', 'acp-plugin:cindy-antigravity:agy', { agentKind: 'acp' })).toBe('offline');
    expect(await directory.probe('share:s-paused', 'openai')).toBe('unavailable');
    expect(await directory.probe('share:s-paused', 'acp-plugin:cindy-antigravity:agy', { agentKind: 'acp' })).toBe('unavailable');
    expect(await directory.probe('share:s-removed', 'openai')).toBe('unavailable');
  });
});
