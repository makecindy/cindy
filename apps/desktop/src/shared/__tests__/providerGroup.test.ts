import { describe, expect, it } from 'vitest';

import {
  PROVIDER_GROUP_DEFAULT_LIMIT,
  PROVIDER_GROUP_MAX_LIMIT,
  normalizeLocalProviderGroupConfig,
  normalizeProviderGroupConfig,
  providerGroupBindingMatchesLocation,
  providerGroupDeviceCount,
  providerGroupMemberKey,
  providerGroupSummaryForWire,
  parseProviderGroupRebalanceSuggestion,
  parseProviderGroupRemoteRequest,
  parseProviderGroupRemoteView,
  parseProviderGroupRemotePick,
} from '../providerGroup';

it.each([undefined, {}, { resetAtMs: '5000' }, { resetAtMs: -1 }, { resetAtMs: Infinity }])(
  'ignores unavailable replies without a valid quota hint: %j', (usageLimit) => {
    expect(parseProviderGroupRemotePick({ kind: 'unavailable', usageLimit }, 'anthropic')).toEqual({ kind: 'unavailable' });
  },
);

it('retains a valid cooling diagnostic hint on unavailable picks and drops malformed ones', () => {
  expect(
    parseProviderGroupRemotePick(
      { kind: 'unavailable', cooling: { model: 'claude-fable-5-2', resetAtMs: 1_900_000_000_000 } },
      'anthropic',
    ),
  ).toEqual({ kind: 'unavailable', cooling: { model: 'claude-fable-5-2', resetAtMs: 1_900_000_000_000 } });
  expect(
    parseProviderGroupRemotePick(
      {
        kind: 'unavailable',
        usageLimit: { resetAtMs: 1_900_000_000_000 },
        cooling: { model: 'claude-fable-5-2', resetAtMs: 1_900_000_000_000 },
      },
      'anthropic',
    ),
  ).toEqual({ kind: 'unavailable', usageLimit: { resetAtMs: 1_900_000_000_000 } });
  for (const cooling of [
    undefined,
    {},
    { model: '', resetAtMs: 5_000 },
    { model: 'claude-fable-5-2\ninjected=true', resetAtMs: 5_000 },
    { model: 'claude-fable-5-2', resetAtMs: -1 },
    { model: 'claude-fable-5-2', resetAtMs: 1.5 },
    { model: 'claude-fable-5-2', resetAtMs: '5000' },
  ]) {
    expect(parseProviderGroupRemotePick({ kind: 'unavailable', cooling }, 'anthropic')).toEqual({ kind: 'unavailable' });
  }
});

describe('group detail diagnostics compatibility', () => {
  it('round-trips a Fast prohibition and retains only a strict pending flag', () => {
    const config = normalizeProviderGroupConfig({ allowFast: false, members: [{ kind: 'local' }] }, 'openai')!;
    expect(providerGroupSummaryForWire(config).allowFast).toBe(false);
    expect(parseProviderGroupRemoteView({ config, members: [], fastPolicyPending: true }, 'openai')).toMatchObject({ config: { allowFast: false }, fastPolicyPending: true });
    expect(parseProviderGroupRemoteView({ config, members: [], fastPolicyPending: 'true' }, 'openai')).not.toHaveProperty('fastPolicyPending');
    expect(normalizeProviderGroupConfig({ members: [{ kind: 'local' }] }, 'openai')).not.toHaveProperty('allowFast');
  });

  it('round-trips the stale quota action and drops missing or invalid values to the allow default', () => {
    const skipped = normalizeProviderGroupConfig({ staleQuotaAction: 'skip', members: [{ kind: 'local' }] }, 'anthropic')!;
    expect(skipped.staleQuotaAction).toBe('skip');
    expect(providerGroupSummaryForWire(skipped).staleQuotaAction).toBe('skip');
    expect(normalizeProviderGroupConfig({ staleQuotaAction: 'allow', members: [{ kind: 'local' }] }, 'anthropic')?.staleQuotaAction).toBe('allow');
    expect(normalizeProviderGroupConfig({ members: [{ kind: 'local' }] }, 'anthropic')).not.toHaveProperty('staleQuotaAction');
    expect(normalizeProviderGroupConfig({ staleQuotaAction: 'block', members: [{ kind: 'local' }] }, 'anthropic')).not.toHaveProperty('staleQuotaAction');
    expect(normalizeLocalProviderGroupConfig({ staleQuotaAction: 'skip', members: [{ kind: 'local' }] }, 'acp-plugin:example:ag'))
      .not.toHaveProperty('staleQuotaAction');
  });
  const config = { members: [{ kind: 'local' }] };
  const payload = (extra: Record<string, unknown>) => ({ config, members: [{ key: 'local', state: 'available', ...extra }] });

  it('preserves explicit diagnostic requests and ignores malformed options', () => {
    expect(parseProviderGroupRemoteRequest({ action: 'view', providerId: 'anthropic', includeGuestSupport: true }))
      .toEqual({ action: 'view', providerId: 'anthropic', includeGuestSupport: true });
    expect(parseProviderGroupRemoteRequest({ action: 'view', providerId: 'anthropic', includeGuestSupport: 'true' }))
      .toEqual({ action: 'view', providerId: 'anthropic' });
  });

  it('retains valid optional versions and support without changing the ordinary state', () => {
    expect(parseProviderGroupRemoteView(payload({ appVersion: '0.1.104-beta', guestSupport: 'needs-update' }), 'anthropic').members[0])
      .toMatchObject({ appVersion: '0.1.104-beta', guestSupport: 'needs-update', state: 'available' });
  });

  it('keeps a strict quotaSnapshotStale flag through the remote view round-trip', () => {
    const sent = JSON.parse(JSON.stringify(payload({ quotaSnapshotStale: true })));
    expect(parseProviderGroupRemoteView(sent, 'anthropic').members[0]).toMatchObject({ state: 'available', quotaSnapshotStale: true });
    expect(parseProviderGroupRemoteView(payload({ quotaSnapshotStale: 'true' }), 'anthropic').members[0])
      .not.toHaveProperty('quotaSnapshotStale');
    expect(parseProviderGroupRemoteView(payload({}), 'anthropic').members[0]).not.toHaveProperty('quotaSnapshotStale');
  });

  it.each([{}, { appVersion: 1, guestSupport: true }, { appVersion: 'secret hostname', guestSupport: 'all-good' }, { appVersion: '1.2.3-' + 'a'.repeat(65) }])(
    'accepts old replies and drops malformed diagnostics: %j', (extra) => {
      const member = parseProviderGroupRemoteView(payload(extra), 'anthropic').members[0];
      expect(member.state).toBe('available');
      expect(member.appVersion).toBeUndefined();
      expect(member.guestSupport).toBeUndefined();
    },
  );

  it('keeps a valid quota window and clamps its percentage', () => {
    const week = 7 * 86_400_000;
    expect(parseProviderGroupRemoteView(payload({ quota: { usedPercent: 140, resetAtMs: 5_000, windowMs: week } }), 'anthropic')
      .members[0].quota).toEqual({ usedPercent: 100, resetAtMs: 5_000, windowMs: week });
    expect(parseProviderGroupRemoteView(payload({ quota: { usedPercent: 0, resetAtMs: null, windowMs: week } }), 'anthropic')
      .members[0].quota).toEqual({ usedPercent: 0, resetAtMs: null, windowMs: week });
  });

  it('preserves confirmed quota exhaustion only for a cooling own-account member', () => {
    expect(parseProviderGroupRemoteView(payload({ state: 'cooling', usageLimit: { resetAtMs: 5_000 } }), 'anthropic')
      .members[0]).toMatchObject({ state: 'cooling', usageLimit: { resetAtMs: 5_000 } });
    expect(parseProviderGroupRemoteView(payload({ state: 'cooling', usageLimit: { resetAtMs: null } }), 'anthropic')
      .members[0].usageLimit).toEqual({ resetAtMs: null });
    for (const extra of [
      { state: 'cooling' }, { state: 'cooling', usageLimit: { resetAtMs: '5000' } },
      { state: 'cooling', usageLimit: { resetAtMs: -1 } }, { state: 'cooling', usageLimit: { resetAtMs: Infinity } },
      { usageLimit: { resetAtMs: 5_000 } },
    ]) {
      expect(parseProviderGroupRemoteView(payload(extra), 'anthropic').members[0]).not.toHaveProperty('usageLimit');
    }
    const shared = {
      config: { members: [{ kind: 'share', agentDeviceId: 'share:s1', providerId: 'anthropic' }] },
      members: [{ key: 'share:s1:anthropic', state: 'cooling', usageLimit: { resetAtMs: 5_000 } }],
    };
    expect(parseProviderGroupRemoteView(shared, 'anthropic').members[0]).not.toHaveProperty('usageLimit');
  });

  it.each([
    'full', { usedPercent: '40', resetAtMs: 5_000, windowMs: 1 }, { usedPercent: 40, windowMs: 1 },
    { usedPercent: 40, resetAtMs: -1, windowMs: 1 }, { usedPercent: 40, resetAtMs: 5_000, windowMs: 0 },
    { usedPercent: 40, resetAtMs: 5_000, windowMs: 32 * 86_400_000 },
  ])('drops a malformed quota window: %j', (quota) => {
    expect(parseProviderGroupRemoteView(payload({ quota }), 'anthropic').members[0]).not.toHaveProperty('quota');
  });

  it('never takes a quota window for a shared-in computer', () => {
    const raw = {
      config: { members: [{ kind: 'share', agentDeviceId: 'share:s1', providerId: 'anthropic' }] },
      members: [{ key: 'share:s1:anthropic', state: 'available', quota: { usedPercent: 40, resetAtMs: 5_000, windowMs: 1_000 } }],
    };
    expect(parseProviderGroupRemoteView(raw, 'anthropic').members[0]).not.toHaveProperty('quota');
  });
});

describe('switching accounts between messages', () => {
  const quota = { usedPercent: 20, resetAtMs: 5_000, windowMs: 7 * 86_400_000 };

  it('reads both requests and rejects a malformed choice', () => {
    expect(parseProviderGroupRemoteRequest({ action: 'rebalance-suggestion', sessionId: 's1' }))
      .toEqual({ action: 'rebalance-suggestion', sessionId: 's1' });
    expect(parseProviderGroupRemoteRequest({ action: 'rebalance-decision', sessionId: 's1', memberKey: 'device:mini:anthropic', remember: true }))
      .toEqual({ action: 'rebalance-decision', sessionId: 's1', memberKey: 'device:mini:anthropic', remember: true });
    for (const bad of [{ remember: 'true' }, { memberKey: 'a b' }, { memberKey: '' }]) {
      expect(() => parseProviderGroupRemoteRequest({
        action: 'rebalance-decision', sessionId: 's1', memberKey: 'device:mini:anthropic', remember: false, ...bad,
      })).toThrow();
    }
  });

  it('only turns a well-formed reply into a suggestion', () => {
    const label = `${'D'.repeat(128)} · ${'A'.repeat(128)}`;
    expect(parseProviderGroupRebalanceSuggestion({ kind: 'ask', memberKey: 'local', label, quota })?.label).toBe(label);
    expect(parseProviderGroupRebalanceSuggestion({ kind: 'ask', memberKey: 'local', label: `${label}X`, quota })).toBeNull();
    expect(parseProviderGroupRebalanceSuggestion({ kind: 'auto', memberKey: 'device:mini:anthropic', label: 'Mini', quota }))
      .toEqual({ kind: 'auto', memberKey: 'device:mini:anthropic', label: 'Mini', quota });
    for (const raw of [null, { ok: false }, { kind: 'move', memberKey: 'local', label: 'Mini', quota },
      { kind: 'ask', memberKey: 'local', label: '', quota }, { kind: 'ask', memberKey: 'local', label: 'Mini', quota: { usedPercent: 20 } }]) {
      expect(parseProviderGroupRebalanceSuggestion(raw)).toBeNull();
    }
  });
});

describe('accounts on the same computer', () => {
  const raw = {
    members: [
      { kind: 'local' },
      { kind: 'device', agentDeviceId: 'vm', providerId: 'openai-a', providerName: ' GPT work ' },
      { kind: 'device', agentDeviceId: 'vm', providerId: 'openai-b', providerName: 'bad\u0007name' },
      { kind: 'share', agentDeviceId: 'share:s1', providerId: 'openai' },
    ],
  };

  it('counts each computer once however many of its accounts are in the group', () => {
    const config = normalizeProviderGroupConfig(raw, 'openai')!;
    expect(config.members).toHaveLength(4);
    expect(providerGroupDeviceCount(config.members)).toBe(3);
  });

  it('counts shares from the same computer of the sharer as one computer once that computer is known', () => {
    const shares = normalizeProviderGroupConfig({
      members: [
        { kind: 'local' },
        { kind: 'share', agentDeviceId: 'share:s1', providerId: 'openai', hostDeviceId: 'kai-pc' },
        { kind: 'share', agentDeviceId: 'share:s2', providerId: 'openai-b', hostDeviceId: 'kai-pc' },
        { kind: 'share', agentDeviceId: 'share:s3', providerId: 'openai' },
        { kind: 'device', agentDeviceId: 'vm', providerId: 'openai', hostDeviceId: 'kai-pc' },
        { kind: 'share', agentDeviceId: 'share:s4', providerId: 'openai', hostDeviceId: 'phone:1' },
        { kind: 'share', agentDeviceId: 'share:s5', providerId: 'openai', hostDeviceId: ' ' },
      ],
    }, 'openai')!;
    expect(shares.members.map((m) => m.hostDeviceId)).toEqual([undefined, 'kai-pc', 'kai-pc', undefined, undefined, 'phone:1', ' ']);
    expect(providerGroupDeviceCount(shares.members)).toBe(6);
    expect(providerGroupSummaryForWire(shares).members.map((m) => m.hostDeviceId))
      .toEqual([undefined, 'kai-pc', 'kai-pc', undefined, undefined, 'phone:1', ' ']);
  });

  it('accepts the full shared-task host device id domain and rejects only empty or oversized values', () => {
    const config = normalizeProviderGroupConfig({
      members: [
        { kind: 'share', agentDeviceId: 'share:s1', providerId: 'openai', hostDeviceId: 'phone~1' },
        { kind: 'share', agentDeviceId: 'share:s2', providerId: 'openai', hostDeviceId: '设备/手机' },
        { kind: 'share', agentDeviceId: 'share:s3', providerId: 'openai', hostDeviceId: '' },
        { kind: 'share', agentDeviceId: 'share:s4', providerId: 'openai', hostDeviceId: 'x'.repeat(129) },
      ],
    }, 'openai')!;
    expect(config.members.map((member) => member.hostDeviceId)).toEqual(['phone~1', '设备/手机', undefined, undefined]);
  });

  it('keeps a valid account name snapshot and carries it to same-account computers', () => {
    const config = normalizeProviderGroupConfig(raw, 'openai')!;
    expect(config.members[1].providerName).toBe('GPT work');
    expect(config.members[2].providerName).toBeUndefined();
    expect(providerGroupSummaryForWire(config).members.map((m) => m.providerName)).toEqual([undefined, 'GPT work', undefined, undefined]);
  });

  it('reads the account name from a group host reply and falls back to the snapshot for an old host', () => {
    const config = normalizeProviderGroupConfig(raw, 'openai');
    const view = parseProviderGroupRemoteView({
      config,
      members: [
        { key: 'device:vm:openai-a', state: 'available' },
        { key: 'device:vm:openai-b', state: 'available', providerName: 'GPT home' },
      ],
    }, 'openai');
    expect(view.members.map((m) => m.providerName)).toEqual(['GPT work', 'GPT home']);
  });
});

describe('providerGroupMemberKey', () => {
  it('keys the local member, same-account devices and received shares separately', () => {
    expect(providerGroupMemberKey(null, 'anthropic')).toBe('local');
    expect(providerGroupMemberKey('dev-1', 'anthropic-1a2b3c4d')).toBe('device:dev-1:anthropic-1a2b3c4d');
    expect(providerGroupMemberKey('share:abc', 'anthropic')).toBe('share:abc:anthropic');
  });
});

describe('providerGroupBindingMatchesLocation', () => {
  it('matches owner, delegated remote member, local extra account, and self-as-remote member', () => {
    expect(providerGroupBindingMatchesLocation(
      { providerId: 'anthropic', memberKey: 'local', groupDeviceId: 'mini' },
      { agentDeviceId: 'mini', providerId: 'anthropic' },
    )).toBe(true);
    expect(providerGroupBindingMatchesLocation(
      { providerId: 'anthropic', memberKey: 'device:studio:anthropic', groupDeviceId: 'mini' },
      { agentDeviceId: 'studio', providerId: 'anthropic' },
    )).toBe(true);
    expect(providerGroupBindingMatchesLocation(
      { providerId: 'anthropic', memberKey: 'local', groupDeviceId: 'mini' },
      { agentDeviceId: 'studio', providerId: 'anthropic' },
    )).toBe(false);
    expect(providerGroupBindingMatchesLocation(
      { providerId: 'anthropic', memberKey: 'local:anthropic-sub' },
      { agentDeviceId: null, providerId: 'anthropic-sub' },
    )).toBe(true);
    expect(providerGroupBindingMatchesLocation(
      { providerId: 'anthropic', memberKey: 'device:laptop:anthropic', groupDeviceId: 'mini' },
      { agentDeviceId: null, providerId: 'anthropic' },
      'laptop',
    )).toBe(true);
    expect(providerGroupBindingMatchesLocation(
      { providerId: 'anthropic', memberKey: 'device:laptop:anthropic', groupDeviceId: 'mini' },
      { agentDeviceId: null, providerId: 'anthropic' },
      null,
    )).toBe(false);
  });
});

describe('normalizeProviderGroupConfig', () => {
  it('reads former group strategies as route strategies and prefers the real strategy sent by a new computer', () => {
    const read = (raw: Record<string, unknown>) => normalizeProviderGroupConfig({ ...raw, members: [{ kind: 'local' }] }, 'anthropic')?.strategy;
    expect(['usage', 'least', 'round', 'order', 'weight'].map((strategy) => read({ strategy })))
      .toEqual(['expiring', 'expiring', 'rotate', 'order', 'weighted']);
    expect(read({})).toBe('expiring');
    expect(read({ strategy: 'order', pick: 'drain' })).toBe('drain');
  });

  it('keeps valid members, fills defaults and pins the local member to the group provider', () => {
    const config = normalizeProviderGroupConfig({
      strategy: 'rotate',
      members: [
        { kind: 'local', providerId: 'something-else', limit: 2 },
        { kind: 'device', agentDeviceId: 'dev-1', providerId: 'anthropic-1a2b3c4d', label: ' Studio ' },
        { kind: 'share', agentDeviceId: 'share:s1', providerId: 'anthropic', paused: true, weight: 3 },
      ],
    }, 'anthropic');
    expect(config).toEqual({
      strategy: 'rotate',
      autoSwitch: true,
      members: [
        { key: 'local', kind: 'local', agentDeviceId: null, providerId: 'anthropic', limit: 2, weight: 1, paused: false },
        {
          key: 'device:dev-1:anthropic-1a2b3c4d',
          kind: 'device',
          agentDeviceId: 'dev-1',
          providerId: 'anthropic-1a2b3c4d',
          label: 'Studio',
          limit: PROVIDER_GROUP_DEFAULT_LIMIT,
          weight: 1,
          paused: false,
        },
        {
          key: 'share:s1:anthropic',
          kind: 'share',
          agentDeviceId: 'share:s1',
          providerId: 'anthropic',
          limit: PROVIDER_GROUP_DEFAULT_LIMIT,
          weight: 3,
          paused: true,
        },
      ],
    });
  });

  it('drops malformed members, mismatched device kinds and duplicates; clamps limits', () => {
    const config = normalizeProviderGroupConfig({
      strategy: 'bogus',
      autoSwitch: false,
      members: [
        { kind: 'device', agentDeviceId: 'share:s1', providerId: 'x' },
        { kind: 'share', agentDeviceId: 'dev-1', providerId: 'x' },
        { kind: 'device', agentDeviceId: 'dev-1', providerId: 'bad id' },
        { kind: 'device', agentDeviceId: 'dev-1', providerId: 'x', limit: 999 },
        { kind: 'device', agentDeviceId: 'dev-1', providerId: 'x', limit: 1 },
        'junk',
      ],
    }, 'x');
    expect(config?.strategy).toBe('expiring');
    expect(config?.autoSwitch).toBe(false);
    expect(config?.members).toHaveLength(1);
    expect(config?.members[0].limit).toBe(PROVIDER_GROUP_MAX_LIMIT);
  });

  it('returns null when nothing is left: removing the last member deletes the group', () => {
    expect(normalizeProviderGroupConfig({ strategy: 'expiring', members: [] }, 'anthropic')).toBeNull();
    expect(normalizeProviderGroupConfig(null, 'anthropic')).toBeNull();
    expect(normalizeProviderGroupConfig({ members: [{ kind: 'local' }] }, 'bad id')).toBeNull();
  });
});

it('drops credentials and unrenderable data from remote model cooling hints', () => {
  const cooling = { model: 'team/model-x:preview', resetAtMs: 1_900_000_000_000 };
  const kind = 'unavailable';
  expect(parseProviderGroupRemotePick({ kind, cooling }, 'anthropic')).toEqual({ kind, cooling });
  for (const hint of [
    { ...cooling, resetAtMs: Number.MAX_SAFE_INTEGER },
    ...['api_key=fixture-value', 'Bearer sample', 'demo\u2028alias', 'demo\u202ealias', 'x{{resetAt}}']
      .map(model => ({ ...cooling, model })),
  ]) {
    expect(parseProviderGroupRemotePick({ kind, cooling: hint }, 'anthropic')).toEqual({ kind });
  }
});
