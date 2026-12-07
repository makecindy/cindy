/**
 * 组内电脑的运行数(provider-groups.md §5、§10)：分享来的电脑报来本账号在那台实际跑着几个(含不经组直接用的)，
 * 设置页与分配用同一个数，取它与经组计数中较大的。
 */
import type { ProviderView } from '@cindy/model-providers';
import type { RemoteAgentCaps } from '@cindy/device-link';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { normalizeProviderGroupConfig, type ProviderGroupConfig, type ProviderGroupMember } from '../../../shared/providerGroup';
import { parseSubscriptionPoolScheduling } from '../../../shared/subscriptionAccounts';
import type { ProviderGroupBinding } from '../bindings.desktop';
import type { DeviceLinkDeviceView } from '../../../shared/deviceLinkIpc';
import { createProviderGroupDirectory, type ProviderGroupDirectory, type ResolvedProviderGroupMember } from '../directory';
import { createProviderGroupExternalLoad } from '../externalLoad';
import { createProviderGroupRouter, PROVIDER_GROUP_PICK_QUICK_MS, type ProviderGroupRouterDeps } from '../router';
import { SHARED_GROUP_STATUS_CAPS_CACHE_MS, SHARED_GROUP_STATUS_TIMEOUT_MS } from '../sharedStatus';
// The full @cindy/device-link barrel is not under test here. The reachable
// router/directory modules use only these three real helpers; re-export the
// real submodules so behavior stays real while the unexecuted client/relay
// surface is not assembled for this file.
vi.mock('@cindy/device-link', async () => {
  const [providerGroup, providerShareCatalog, metadataContinuity] = await Promise.all([
    import('../../../../../../packages/device-link/src/providerGroup.js'),
    import('../../../../../../packages/device-link/src/providerShareCatalog.js'),
    import('../../../../../../packages/device-link/src/metadataContinuity.js'),
  ]);
  return {
    readProviderRunningTurns: providerGroup.readProviderRunningTurns,
    readProviderShareGuestRunning: providerShareCatalog.readProviderShareGuestRunning,
    readProviderMetadataContinuity: metadataContinuity.readProviderMetadataContinuity,
  };
});

const MODEL = 'claude-opus-5-5';

function view(id: string): ProviderView {
  return {
    id,
    name: id,
    agents: ['claude-code'],
    connected: true,
    models: { 'claude-code': [{ id: MODEL, name: MODEL, efforts: [], defaultEffort: null }] },
    routing: { 'claude-code': {} },
  } as unknown as ProviderView;
}

function member(key: string, kind: ProviderGroupMember['kind'], agentDeviceId: string | null, limit = 4): ProviderGroupMember {
  return { key, kind, agentDeviceId, providerId: 'anthropic', limit, weight: 1, paused: false };
}

const LOCAL = member('local', 'local', null);
const SHARE_A = member('share:a:anthropic', 'share', 'share:a', 2);
const SHARE_B = member('share:b:anthropic', 'share', 'share:b');

// Unit regression, 2026-11-16: a pool's total load hid a healthy idle account.
// Existing group cases model one account per machine, so neither least nor round
// could distinguish two accounts on A from one on B under equal hardware budgets.
describe('subscription pools within a group', () => {
  const remote = member('b:anthropic', 'device', 'b');
  const config: ProviderGroupConfig = { strategy: 'expiring', autoSwitch: true, members: [LOCAL, remote] };
  const summary = (accounts: number, running: number, totalRunning = running) => ({
    version: 1 as const, accounts, running, totalRunning, full: false, urgency: null, fiveHourTight: false,
  });

  it('compares the next assignable account while keeping the physical member cap', async () => {
    const router = harness({ local: 4, [remote.key]: 3 }, {}, [], config, {
      readPoolScheduling: async m => m.kind === 'local' ? summary(2, 0, 4) : summary(1, 3),
    });
    expect(await router.pick({ providerId: 'anthropic', agentKind: 'claude-code', model: MODEL, localTask: true }))
      .toMatchObject({ kind: 'member', member: { key: 'local' } });
    const capped = harness({ local: 4, [remote.key]: 3 }, {}, [], {
      ...config, members: [{ ...LOCAL, limit: 4, limitSet: true }, remote],
    }, { readPoolScheduling: async m => m.kind === 'local' ? summary(2, 0, 4) : summary(1, 3) });
    expect(await capped.pick({ providerId: 'anthropic', agentKind: 'claude-code', model: MODEL, localTask: true }))
      .toMatchObject({ kind: 'member', member: { key: remote.key } });
  });

  // 2026-11-26 audit: a computer with several accounts sent no remaining-quota share, so "headroom" fell back to plain
  // list order whenever every computer had a pool. Minimal input: the second computer's next account has more left.
  // An older computer that omits the field is still read as unknown.
  it('picks by the remaining quota of each computer\'s next account, and treats an old summary as unknown', async () => {
    const withHeadroom = (headroom: number | undefined) => ({ ...summary(1, 0), ...(headroom === undefined ? {} : { headroom }) });
    const pick = (local: number | undefined, other: number | undefined) => harness({}, {}, [], { ...config, strategy: 'headroom' }, {
      readPoolScheduling: async m => withHeadroom(m.kind === 'local' ? local : other),
    }).pick({ providerId: 'anthropic', agentKind: 'claude-code', model: MODEL, localTask: true });
    expect(await pick(20, 70)).toMatchObject({ kind: 'member', member: { key: remote.key } });
    expect(await pick(undefined, 70)).toMatchObject({ kind: 'member', member: { key: remote.key } });
    expect(await pick(undefined, undefined)).toMatchObject({ kind: 'member', member: { key: 'local' } });
  });

  it('reads the optional remaining-quota share from a computer\'s summary and nothing more', () => {
    const wire = { version: 1, accounts: 1, running: 0, totalRunning: 0, full: false, urgency: null, fiveHourTight: false };
    expect(parseSubscriptionPoolScheduling(wire)).toMatchObject({ headroom: null });
    expect(parseSubscriptionPoolScheduling({ ...wire, headroom: 64 })).toMatchObject({ headroom: 64 });
    expect(parseSubscriptionPoolScheduling({ ...wire, headroom: 140 })).toMatchObject({ headroom: 100 });
    expect(parseSubscriptionPoolScheduling({ ...wire, headroom: 'lots' })).toMatchObject({ headroom: null });
  });

  it('gives two ready accounts two round-robin turns without changing machine weights', async () => {
    const router = harness({}, {}, [], { ...config, strategy: 'rotate' }, {
      readPoolScheduling: async m => summary(m.kind === 'local' ? 2 : 1, 0),
    });
    const counts = { local: 0, remote: 0 };
    for (let i = 0; i < 60; i++) {
      const pick = await router.pick({ providerId: 'anthropic', agentKind: 'claude-code', model: MODEL, localTask: true });
      if (pick.kind === 'member') counts[pick.member.kind === 'local' ? 'local' : 'remote']++;
    }
    expect(counts).toEqual({ local: 40, remote: 20 });
  });

  // 2026-11-26 review(Greptile、MagicLizi P1)：外层智能路由预判电脑组下一台时与正式派发同一次选路(只预判)：
  // A 有两个账号、B 一个，轮流时 A 刚接了一单，正式派发还会给 A；按展示数据推算会报 B。预判也不能推进轮流，
  // 一分钟内也不为每次预判再问一次各台的账号池摘要(先后两次派发之间的预判不增加读取)。
  it('previews the member the next real dispatch takes, without advancing the rotation or re-reading pool summaries', async () => {
    const readPoolScheduling = vi.fn(async (m: ProviderGroupMember) => summary(m.kind === 'local' ? 2 : 1, 0));
    const router = harness({}, {}, [], { ...config, strategy: 'rotate' }, { readPoolScheduling });
    const pick = (preview?: true) => router.pick({ providerId: 'anthropic', agentKind: 'claude-code', model: MODEL, localTask: true, ...(preview ? { preview } : {}) });
    const keyOf = (result: Awaited<ReturnType<typeof pick>>) => (result.kind === 'member' ? result.member.key : null);
    expect(keyOf(await pick())).toBe('local');
    const preview = await pick(true);
    expect(keyOf(preview)).toBe('local');
    expect(preview.kind === 'member' && preview.facts).toMatchObject({ key: 'local', roundSlots: 2 });
    // 再预判一次也一样：预判不占 A 的第二个槽位。
    expect(keyOf(await pick(true))).toBe('local');
    expect(router.pickProgress?.('anthropic')).toMatchObject({ lastPicked: 'local', roundPicks: 1 });
    // 第一次派发读了两台；之后的预判沿用这份摘要。
    expect(readPoolScheduling).toHaveBeenCalledTimes(2);
    expect(keyOf(await pick())).toBe('local');
    expect(readPoolScheduling).toHaveBeenCalledTimes(4);
    expect(keyOf(await pick(true))).toBe(remote.key);
    expect(readPoolScheduling).toHaveBeenCalledTimes(4);
    expect(keyOf(await pick())).toBe(remote.key);
  });

  // PR #15216: a preview for a locally recovered pool must not reuse a zero-account result.
  // Prior preview coverage only verified reusing healthy facts; no clock advance or dispatch. Tier: unit.
  it('sees a recovered local subscription pool on the next preview', async () => {
    let accounts = 0;
    const router = harness({}, {}, [], { ...config, members: [LOCAL] }, {
      readPoolScheduling: async () => summary(accounts, 0),
    });
    const input = { providerId: 'anthropic', agentKind: 'claude-code', model: MODEL, localTask: true, preview: true } as const;
    expect((await router.pick(input)).kind).toBe('unavailable');
    accounts = 1;
    expect(await router.pick(input)).toMatchObject({ kind: 'member', member: { key: 'local' } });
  });

  // PR #15216: remote account-change invalidation releases a negative preview for that
  // computer only. A repeat preview before the change must still reuse the remote read. Tier: unit.
  it('refreshes only the remote pool whose account facts were invalidated', async () => {
    const other = member('another-remote', 'device', 'mac-second');
    let accounts = 0;
    const readPoolScheduling = vi.fn(async (m: ProviderGroupMember) => summary(m.key === remote.key ? accounts : 0, 0));
    const router = harness({}, {}, [], { ...config, members: [remote, other] }, { readPoolScheduling });
    const input = { providerId: 'anthropic', agentKind: 'claude-code', model: MODEL, localTask: true, preview: true } as const;
    expect((await router.pick(input)).kind).toBe('unavailable');
    accounts = 1;
    expect((await router.pick(input)).kind).toBe('unavailable');
    expect(readPoolScheduling).toHaveBeenCalledTimes(2);
    router.invalidatePreviewSchedules({ agentDeviceId: remote.agentDeviceId!, providerIds: [remote.providerId] });
    expect(await router.pick(input)).toMatchObject({ kind: 'member', member: { key: remote.key } });
    expect(readPoolScheduling).toHaveBeenCalledTimes(3);
  });

  it('counts concurrent provisional picks even when a busy sibling hides them in the pool total', async () => {
    const router = harness({ local: 4, [remote.key]: 3 }, {}, [], config, {
      readPoolScheduling: async m => m.kind === 'local' ? summary(2, 0, 4) : summary(1, 3),
    });
    const picks = await Promise.all(Array.from({ length: 5 }, (_, i) => router.pick({ providerId: 'anthropic',
      agentKind: 'claude-code', model: MODEL, localTask: true, reserveFor: `pending-${i}` })));
    // 第 4 次选择时 local 与 remote 的 selectionRunning 同为 3，平局轮转到 remote，第 5 次再回到 local。
    expect(picks.map(pick => pick.kind === 'member' ? pick.member.key : null))
      .toEqual(['local', 'local', 'local', remote.key, 'local']);
  });

  // PR #10910 review: localTask selects a remote executor with owner privileges,
  // while a shared guest must retain stricter account grants. Prior local pool
  // cases never depended on own-computer-only legacy account authorization.
  it.each(['local', 'own-computer', 'guest'] as const)('matches remote account admission for a %s caller', async caller => {
    const router = harness({}, {}, [], { ...config, members: [remote] }, {
      readPoolScheduling: async (_member, _model, options) => ({ ...summary(options.ownComputer ? 1 : 0, 0) }),
    });
    const pick = await router.pick({ providerId: 'anthropic', agentKind: 'claude-code', model: MODEL,
      ...(caller === 'local' ? { localTask: true } : caller === 'own-computer' ? { ownComputer: true } : {}) });
    expect(pick.kind).toBe(caller === 'guest' ? 'unavailable' : 'member');
  });
});

function harness(
  reported: Record<string, number>,
  bindings: Record<string, ProviderGroupBinding> = {},
  running: string[] = [],
  config: ProviderGroupConfig = { strategy: 'expiring', autoSwitch: true, members: [SHARE_A, SHARE_B, LOCAL] },
  overrides: Partial<ProviderGroupRouterDeps> = {},
) {
  const directory: ProviderGroupDirectory = {
    async resolveMembers(_providerId, current) {
      return current.members.map((m): ResolvedProviderGroupMember => ({
        member: m,
        label: m.key,
        state: 'ok',
        view: view(m.providerId),
        ...(reported[m.key] !== undefined ? { reportedRunning: reported[m.key] } : {}),
      }));
    },
    async listCandidates() {
      return [];
    },
    async readDeviceCatalog() {
      return [];
    },
    async probe() {
      return 'ok' as const;
    },
    memberLabel: (m) => m.key,
    invalidate: () => undefined,
  };
  return createProviderGroupRouter({
    directory,
    readGroup: (id) => (id === 'anthropic' ? config : null),
    listBindings: () => bindings,
    isTurnRunning: (sessionId) => running.includes(sessionId),
    now: () => 1_000,
    ...overrides,
  });
}

// Unit through router.pick: before migration neither caller may dispatch the
// former private list. A migrated physical group is picked normally again.
it('waits for migration before routing the same group for local and remote callers', async () => {
  const providerId = 'anthropic';
  let config = normalizeProviderGroupConfig({ members: [{ kind: 'local' }], localAccountIds: ['work-key'] }, providerId)!;
  const prepareGroup = vi.fn(async () => {});
  const resolveMembers = vi.fn(async (_id: string, current: ProviderGroupConfig) => current.members.map(member => ({
    member, label: member.providerId, state: 'ok' as const, view: view(member.providerId),
  })));
  const router = harness({}, {}, [], config, {
    prepareGroup, readGroup: () => config,
    directory: {
      resolveMembers, listCandidates: async () => [], readDeviceCatalog: async () => [],
      probe: async () => 'ok', memberLabel: member => member.providerId, invalidate() {},
    },
  });
  const input = { providerId, agentKind: 'claude-code' as const, model: MODEL };
  await expect(router.pick({ ...input, localTask: true })).resolves.toMatchObject({ kind: 'unavailable' });
  await expect(router.pick(input)).resolves.toMatchObject({ kind: 'unavailable' });
  expect(resolveMembers).not.toHaveBeenCalled();
  prepareGroup.mockImplementation(async () => {
    config = normalizeProviderGroupConfig({ members: [{ kind: 'local' }] }, providerId)!;
  });
  await expect(router.pick(input)).resolves.toMatchObject({ kind: 'member', member: { key: 'local' } });
  expect(prepareGroup).toHaveBeenCalledTimes(3);
});

it('routes a shared image model only to a group member that offers it', async () => {
  const model = 'openai/gpt-image-2';
  const remote = { ...member('remote', 'device', 'remote'), providerId: 'openai-independent' };
  const localOnly = { ...member('pool', 'device', 'pool'), providerId: 'openai-sub-12345678' };
  const local = { ...LOCAL, providerId: 'openai' };
  const directory: ProviderGroupDirectory = {
    async resolveMembers(_providerId, config) {
      return config.members.map((member) => ({
        member,
        label: member.key,
        state: 'ok',
        view: {
          ...view(member.providerId),
          ...(member.key === localOnly.key ? { subscriptionPool: 'openai' as const } : {}),
          imageModels: [{ id: `${member.providerId}/gpt-image-2`, name: model, disabled: member.kind === 'local' }],
        },
      }));
    },
    async listCandidates() { return []; },
    async readDeviceCatalog() { return []; },
    async probe() { return 'ok'; },
    memberLabel: (member) => member.key,
    invalidate: () => undefined,
  };
  const router = harness({}, {}, [], undefined, {
    directory,
    readPoolScheduling: async (_member, modelId) => ({
      version: 1, accounts: modelId === model ? 0 : 1,
      running: 0, totalRunning: 0, full: false, urgency: null, fiveHourTight: false,
    }),
    readGroup: () => ({ strategy: 'expiring', autoSwitch: true, members: [local, localOnly, remote] }),
  });
  expect(await router.pick({
    providerId: 'openai', agentKind: 'codex', model, capability: 'image.generate',
  })).toMatchObject({ kind: 'member', member: remote });
  expect(await router.pick({
    providerId: 'openai', agentKind: 'codex', model, capability: 'image.generate', exclude: new Set([remote.key]),
  })).not.toMatchObject({ kind: 'member', member: localOnly });
});

// 2026-11-11 用户裁决：达到并发上限就不再分；没设置过上限的电脑不限制。
describe('provider group hard concurrency limits', () => {
  const capped = (entry: ProviderGroupMember, limit: number): ProviderGroupMember => ({ ...entry, limit, limitSet: true });

  it('reports a full group instead of overfilling the least busy computer', async () => {
    const config: ProviderGroupConfig = { strategy: 'expiring', autoSwitch: true,
      members: [capped(SHARE_A, 2), capped(LOCAL, 1)] };
    const router = harness({ [SHARE_A.key]: 2, [LOCAL.key]: 1 }, {}, [], config);
    await expect(router.pick({ providerId: 'anthropic', agentKind: 'claude-code', model: MODEL, localTask: true }))
      .resolves.toMatchObject({ kind: 'unavailable', full: true });
    await expect(router.view('anthropic')).resolves.toMatchObject({
      members: [{ key: SHARE_A.key, state: 'full', limitSet: true }, { key: LOCAL.key, state: 'full', limitSet: true }],
    });
  });

  it('keeps assigning a computer whose limit was never set, including legacy default limits', async () => {
    const config: ProviderGroupConfig = { strategy: 'order', autoSwitch: true, members: [LOCAL, capped(SHARE_A, 1)] };
    const router = harness({ [LOCAL.key]: 40, [SHARE_A.key]: 0 }, {}, [], config);
    await expect(router.pick({ providerId: 'anthropic', agentKind: 'claude-code', model: MODEL, localTask: true }))
      .resolves.toMatchObject({ kind: 'member', member: { key: LOCAL.key } });
    const view = await router.view('anthropic');
    expect(view.members.find((entry) => entry.key === LOCAL.key)).toMatchObject({ state: 'available', limit: 4 });
  });
});

describe('group view source continuity', () => {
  it('keeps source budgets isolated per provider', async () => {
    const configFor = (providerId: string): ProviderGroupConfig => ({ strategy: 'expiring', autoSwitch: true,
      members: [{ key: 'device:m:' + providerId, kind: 'device', agentDeviceId: 'm', providerId,
        limit: 4, weight: 1, paused: false }] });
    const directory: ProviderGroupDirectory = {
      async resolveMembers(providerId, current) {
        return current.members.map((member): ResolvedProviderGroupMember => ({ member, label: member.key,
          state: 'ok', view: view(providerId),
          providerContinuity: providerId === 'openai'
            ? { stale: true, remainingMs: 60_000 } : { stale: false, remainingMs: 120_000 } }));
      },
      async listCandidates() { return []; },
      async readDeviceCatalog() { return []; },
      async probe() { return 'ok' as const; },
      memberLabel: (member) => member.key,
      invalidate: () => undefined,
    };
    const router = createProviderGroupRouter({ directory,
      readGroup: (providerId) => providerId === 'openai' || providerId === 'anthropic' ? configFor(providerId) : null,
      listBindings: () => ({}), isTurnRunning: () => false, now: () => 1_000 });
    await expect(router.view('openai')).resolves.toMatchObject({
      providerContinuity: { stale: true, remainingMs: 60_000 },
    });
    await expect(router.view('anthropic')).resolves.toMatchObject({
      providerContinuity: { stale: false, remainingMs: 120_000 },
    });
  });
});
describe('provider group details capability reader lifetime', () => {
  const devices = Array.from({ length: 5 }, (_, index) => member(`device:${index}:anthropic`, 'device', `device-${index}`, 1));
  const supportedCaps = { virtualWorkspace: true, guestRelay: true } as RemoteAgentCaps;
  const olderCaps = { virtualWorkspace: true } as RemoteAgentCaps;
  const detailsOptions = { includeGuestSupport: true };

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function detailsRouter(readCaps: NonNullable<ProviderGroupRouterDeps['readCaps']>) {
    return harness({}, {}, [], undefined, {
      readGroup: () => ({ strategy: 'expiring', autoSwitch: true, members: devices }), readCaps,
    });
  }

  it('keeps four physical probes across overlapping details and the next refresh', async () => {
    const readCaps = vi.fn<NonNullable<ProviderGroupRouterDeps['readCaps']>>(() => new Promise(() => undefined));
    const router = detailsRouter(readCaps);
    const first = router.view('anthropic', detailsOptions);
    const overlapping = router.view('anthropic', detailsOptions);
    await vi.advanceTimersByTimeAsync(0);
    expect(readCaps).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(SHARED_GROUP_STATUS_TIMEOUT_MS);
    for (const details of await Promise.all([first, overlapping])) {
      expect(details.members.map((entry) => entry.guestSupport)).toEqual(Array(5).fill('unknown'));
    }

    await vi.advanceTimersByTimeAsync(SHARED_GROUP_STATUS_CAPS_CACHE_MS - SHARED_GROUP_STATUS_TIMEOUT_MS);
    const refreshed = router.view('anthropic', detailsOptions);
    await vi.advanceTimersByTimeAsync(SHARED_GROUP_STATUS_TIMEOUT_MS);
    expect((await refreshed).members.map((entry) => entry.guestSupport)).toEqual(Array(5).fill('unknown'));
    expect(readCaps).toHaveBeenCalledTimes(4);
  });

  it('uses late results on the next refresh so a fifth computer can be probed', async () => {
    const readCaps = vi.fn<NonNullable<ProviderGroupRouterDeps['readCaps']>>((current) => current.agentDeviceId === devices[4].agentDeviceId
      ? Promise.resolve(supportedCaps)
      : new Promise((resolve) => setTimeout(() => resolve(supportedCaps), SHARED_GROUP_STATUS_TIMEOUT_MS + 1_000)));
    const router = detailsRouter(readCaps);
    const first = router.view('anthropic', detailsOptions);
    await vi.advanceTimersByTimeAsync(SHARED_GROUP_STATUS_TIMEOUT_MS);
    expect((await first).members.map((entry) => entry.guestSupport)).toEqual(Array(5).fill('unknown'));
    expect(readCaps).toHaveBeenCalledTimes(4);

    await vi.advanceTimersByTimeAsync(SHARED_GROUP_STATUS_CAPS_CACHE_MS - SHARED_GROUP_STATUS_TIMEOUT_MS);
    const refreshed = router.view('anthropic', detailsOptions);
    await vi.advanceTimersByTimeAsync(SHARED_GROUP_STATUS_TIMEOUT_MS);
    expect((await refreshed).members.map((entry) => entry.guestSupport)).toEqual(Array(5).fill('supported'));
    expect(readCaps).toHaveBeenCalledTimes(5);
    expect(readCaps).toHaveBeenLastCalledWith(devices[4]);
  });

  it('caches capabilities for 15 seconds but still reads the current running state', async () => {
    const device = devices[0];
    const reported = { [device.key]: 0 };
    const readCaps = vi.fn<NonNullable<ProviderGroupRouterDeps['readCaps']>>().mockResolvedValue(supportedCaps);
    const router = harness(reported, {}, [], undefined, {
      readGroup: () => ({ strategy: 'expiring', autoSwitch: true, members: [device] }), readCaps,
    });
    expect((await router.view('anthropic', detailsOptions)).members[0]).toMatchObject({
      guestSupport: 'supported', state: 'available', running: 0,
    });
    reported[device.key] = 1;
    readCaps.mockResolvedValue(olderCaps);
    await vi.advanceTimersByTimeAsync(SHARED_GROUP_STATUS_CAPS_CACHE_MS - 1);
    expect((await router.view('anthropic', detailsOptions)).members[0]).toMatchObject({
      guestSupport: 'supported', state: 'full', running: 1,
    });
    expect(readCaps).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    expect((await router.view('anthropic', detailsOptions)).members[0]).toMatchObject({
      guestSupport: 'needs-update', state: 'full', running: 1,
    });
    expect(readCaps).toHaveBeenCalledTimes(2);
  });

  it('shares an in-flight device probe across different groups in the same router', async () => {
    const device = devices[0];
    const otherProvider = { ...device, key: 'device:0:openai', providerId: 'openai' };
    const readCaps = vi.fn<NonNullable<ProviderGroupRouterDeps['readCaps']>>(() =>
      new Promise((resolve) => setTimeout(() => resolve(supportedCaps), 1)));
    const router = harness({}, {}, [], undefined, {
      readGroup: (providerId) => ({
        strategy: 'expiring', autoSwitch: true, members: [providerId === 'anthropic' ? device : otherProvider],
      }),
      readCaps,
    });
    const first = router.view('anthropic', detailsOptions);
    const other = router.view('openai', detailsOptions);
    await vi.advanceTimersByTimeAsync(0);
    expect(readCaps).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    for (const details of await Promise.all([first, other])) {
      expect(details.members[0].guestSupport).toBe('supported');
    }
    await router.view('openai', detailsOptions);
    expect(readCaps).toHaveBeenCalledTimes(1);
  });

  it('isolates in-flight probes and caches between router account runtimes', async () => {
    let finishOldProbe!: (caps: RemoteAgentCaps) => void;
    const readCaps = vi.fn<NonNullable<ProviderGroupRouterDeps['readCaps']>>()
      .mockImplementationOnce(() => new Promise((resolve) => { finishOldProbe = resolve; }))
      .mockResolvedValue(olderCaps);
    const overrides = {
      readGroup: (): ProviderGroupConfig => ({ strategy: 'expiring', autoSwitch: true, members: [devices[0]] }), readCaps,
    };
    const oldRouter = harness({}, {}, [], undefined, overrides);
    const first = oldRouter.view('anthropic', detailsOptions);
    await vi.advanceTimersByTimeAsync(0);
    const nextRouter = harness({}, {}, [], undefined, overrides);
    expect((await nextRouter.view('anthropic', detailsOptions)).members[0].guestSupport).toBe('needs-update');
    finishOldProbe(supportedCaps);
    expect((await first).members[0].guestSupport).toBe('supported');
    expect((await oldRouter.view('anthropic', detailsOptions)).members[0].guestSupport).toBe('supported');
    expect(readCaps).toHaveBeenCalledTimes(2);
  });
});

describe('own tasks and incoming tasks', () => {
  it.each(['expiring', 'order', 'rotate', 'weighted'] as const)('assigns own tasks by %s like incoming tasks, letting them use a paused local computer', async (strategy) => {
    const input = { providerId: 'anthropic', agentKind: 'claude-code' as const, model: MODEL };
    // 本机满载：本机任务也按并发上限分到别的电脑，不再固定留在本机。
    const full: ProviderGroupConfig = { strategy, autoSwitch: true, members: [SHARE_A, { ...LOCAL, paused: true }] };
    const fullRouter = harness({ [LOCAL.key]: 8 }, {}, [], full);
    expect(await fullRouter.pick({ ...input, localTask: true })).toMatchObject({ kind: 'member', member: { key: SHARE_A.key } });
    // 本机暂停对外分配：外部任务不分过来，本机任务照常可以选它。
    const paused: ProviderGroupConfig = { strategy, autoSwitch: true, members: [{ ...LOCAL, paused: true }, SHARE_A] };
    const pausedRouter = harness({}, {}, [], paused);
    expect(await pausedRouter.pick({ ...input, localTask: true })).toMatchObject({ kind: 'member', member: { key: LOCAL.key } });
    expect(await pausedRouter.pick(input)).toMatchObject({ kind: 'member', member: { key: SHARE_A.key } });
    expect(paused.members[0].paused).toBe(true);
  });

  it('lets own tasks take their turn in round-robin allocation', async () => {
    const config: ProviderGroupConfig = { strategy: 'rotate', autoSwitch: true, members: [SHARE_A, SHARE_B, LOCAL] };
    const router = harness({}, {}, [], config);
    const input = { providerId: 'anthropic', agentKind: 'claude-code' as const, model: MODEL };
    expect(await router.pick(input)).toMatchObject({ kind: 'member', member: { key: SHARE_A.key } });
    expect(await router.pick({ ...input, localTask: true })).toMatchObject({ kind: 'member', member: { key: SHARE_B.key } });
    expect(await router.pick(input)).toMatchObject({ kind: 'member', member: { key: LOCAL.key } });
  });

  it.each(['cooling', 'excluded'] as const)('falls back to the group when this computer is %s', async (reason) => {
    const router = harness({ [LOCAL.key]: 0, [SHARE_A.key]: 1 });
    if (reason === 'cooling') router.markCooling('anthropic', LOCAL.key, 100_000);
    expect(await router.pick({
      providerId: 'anthropic', agentKind: 'claude-code', model: MODEL, localTask: true,
      ...(reason === 'excluded' ? { exclude: new Set([LOCAL.key]) } : {}),
    })).toMatchObject({ kind: 'member', member: { key: SHARE_B.key } });
  });
});

describe('provider group running count', () => {
  it('only probes sharing support for details and keeps an older computer usable by its owner', async () => {
    const device = member('device:old:anthropic', 'device', 'old');
    const readCaps = vi.fn(async () => ({ virtualWorkspace: true }) as RemoteAgentCaps);
    const router = harness({}, {}, [], undefined, {
      readGroup: () => ({ strategy: 'expiring', autoSwitch: true, members: [device] }), readCaps,
    });
    expect(await router.pick({ providerId: 'anthropic', agentKind: 'claude-code', model: MODEL })).toMatchObject({ kind: 'member' });
    await router.view('anthropic');
    expect(readCaps).not.toHaveBeenCalled();
    const details = await router.view('anthropic', { includeGuestSupport: true });
    expect(details.members[0]).toMatchObject({ state: 'available', guestSupport: 'needs-update' });
    expect(readCaps).toHaveBeenCalledTimes(1);
    expect(await router.pick({ providerId: 'anthropic', agentKind: 'claude-code', model: MODEL })).toMatchObject({ kind: 'member' });
    expect(router.coolingUntil('anthropic', device.key)).toBeNull();
  });

  it('reports failed capability checks as unknown without changing ordinary availability', async () => {
    const router = harness({}, {}, [], undefined, { readCaps: async () => { throw new Error('offline'); } });
    const details = await router.view('anthropic', { includeGuestSupport: true });
    expect(details.members.map((m) => [m.state, m.guestSupport])).toEqual([
      ['available', 'unknown'], ['available', 'unknown'], ['available', 'supported'],
    ]);
  });

  it('shows what a shared computer reports for this account, including tasks that did not go through the group', async () => {
    const router = harness({ [SHARE_A.key]: 2, [SHARE_B.key]: 1 });
    const members = (await router.view('anthropic')).members;
    expect(members.map((m) => [m.key, m.running, m.state])).toEqual([
      [SHARE_A.key, 2, 'full'],
      [SHARE_B.key, 1, 'available'],
      [LOCAL.key, 0, 'available'],
    ]);
  });

  it('keeps counting tasks the group assigned that the report does not include yet', async () => {
    const router = harness(
      { [SHARE_B.key]: 0 },
      { t1: { providerId: 'anthropic', memberKey: SHARE_B.key, at: 1 } },
      ['t1'],
    );
    const shareB = (await router.view('anthropic')).members.find((m) => m.key === SHARE_B.key);
    expect(shareB?.running).toBe(1);
  });

  it('assigns new tasks by the same count the settings page shows', async () => {
    // 两台分享来的电脑经组都没分过任务，但 A 上本账号已经直接跑着 1 个：最少占用选本机或 B，不选 A。
    const router = harness({ [SHARE_A.key]: 1, [SHARE_B.key]: 0 }, {}, []);
    const pick = await router.pick({ providerId: 'anthropic', agentKind: 'claude-code', model: MODEL });
    expect(pick).toMatchObject({ kind: 'member', member: { key: SHARE_B.key } });
  });
});

describe('provider group picks for this computer’s own tasks', () => {
  // #11114 review, unit: excluding the last remote must retain its round cursor
  // position. Earlier exclusion coverage used order, not a prior round pick.
  // Minimal sequence: A, B, then exclude B; the next executor must be C, not A.
  it('continues round selection after an excluded remote without resetting to the first member', async () => {
    const router = harness({}, {}, [], { strategy: 'rotate', autoSwitch: true, members: [LOCAL, SHARE_A, SHARE_B] });
    const input = { providerId: 'anthropic', agentKind: 'claude-code' as const, model: MODEL, localTask: true as const };
    expect(await router.pick(input)).toMatchObject({ kind: 'member', member: { key: LOCAL.key } });
    expect(await router.pick(input)).toMatchObject({ kind: 'member', member: { key: SHARE_A.key } });
    expect(await router.pick({ ...input, fresh: true, exclude: new Set([SHARE_A.key]) }))
      .toMatchObject({ kind: 'member', member: { key: SHARE_B.key } });
  });

  it('reserves the chosen computer until the task starts, so tasks opened together spread out', async () => {
    const bindings: Record<string, ProviderGroupBinding> = {};
    const running: string[] = [];
    const router = harness({}, bindings, running);
    const first = await router.pick({ providerId: 'anthropic', agentKind: 'claude-code', model: MODEL, reserveFor: 's1' });
    const second = await router.pick({ providerId: 'anthropic', agentKind: 'claude-code', model: MODEL, reserveFor: 's2' });
    expect(first.kind === 'member' && second.kind === 'member' && first.member.key !== second.member.key).toBe(true);

    // 开始运行一轮之后按绑定计，不再重复计那份临时占用。
    if (first.kind !== 'member') throw new Error('expected a member');
    bindings.s1 = { providerId: 'anthropic', memberKey: first.member.key, at: 1 };
    running.push('s1');
    expect(router.running('anthropic', first.member.key)).toBe(1);
  });
});

describe('provider group quick picks with busy usable computers', () => {
  const FAST = member('device:fast:anthropic', 'device', 'fast');
  const SLOW = member('device:slow:anthropic', 'device', 'slow');

  function quickRouter(localLoad: number | Promise<number | null>, fastLoad: number | null, localView = view('anthropic'), localGroupLoad = 0) {
    // Explicit limits: an unset limit is unlimited, so nothing here could ever be full.
    const config: ProviderGroupConfig = { strategy: 'order', autoSwitch: true,
      members: [LOCAL, FAST, SLOW].map((entry) => ({ ...entry, limitSet: true as const })) };
    const devices = ['fast', 'slow'].map((deviceId): DeviceLinkDeviceView => ({
      deviceId, name: deviceId, platform: 'win32', appVersion: '1.0.0', lastSeenAt: null,
      online: true, busy: false, remoteControlEnabled: true, controlEnabled: true, isSelf: false,
    }));
    const localRunning = vi.fn(async () => localLoad);
    const readDeviceProviders = vi.fn((deviceId: string) => deviceId === 'fast' && fastLoad !== null
      ? Promise.resolve([view('anthropic')])
      : new Promise<ProviderView[]>(() => undefined));
    const directory = createProviderGroupDirectory({
      listLocalProviders: async () => [localView],
      localDeviceName: () => 'local',
      localRunning,
      listDevices: async () => devices,
      readDeviceProviders,
      listReceivedShares: () => [],
      isMobilePlatform: () => false,
      now: () => 1_000,
    });
    const router = createProviderGroupRouter({
      directory, readGroup: () => config, listBindings: () => ({}), isTurnRunning: () => false,
      externalRunning: (_providerId, key) => key === FAST.key ? fastLoad ?? 0 : key === LOCAL.key ? localGroupLoad : 0,
      now: () => 1_000,
    });
    return { router, config, localRunning, readDeviceProviders };
  }

  // #11114 review, unit: pick must not refresh a failed/excluded executor.
  // Earlier quick-pick cases had no exclusions and allowed slow reads to start.
  // One excluded stalled remote plus a ready backup must settle without the quick timer.
  it('selects a ready backup without reading excluded remote members again', async () => {
    const { router, localRunning, readDeviceProviders } = quickRouter(0, 0);
    const pick = await router.pick({ providerId: 'anthropic', agentKind: 'claude-code', model: MODEL,
      localTask: true, fresh: true, exclude: new Set([LOCAL.key, SLOW.key]) });
    expect(pick).toMatchObject({ kind: 'member', member: { key: FAST.key } });
    expect(readDeviceProviders).toHaveBeenCalledExactlyOnceWith('fast', undefined);
    expect(localRunning).toHaveBeenCalledOnce();
  });

  it.each([
    { fastLoad: null, expected: LOCAL.key },
    { fastLoad: 1, expected: FAST.key },
  ].flatMap((scenario) => [false, true].map((own) => ({ ...scenario, own }))))(
    'keeps local availability and group counts when its load read stalls (fast load=$fastLoad, own task=$own)',
    async ({ fastLoad, expected, own }) => {
      vi.useFakeTimers();
      try {
        const localLoad = new Promise<number | null>(() => undefined);
        const { router, config } = quickRouter(localLoad, fastLoad, view('anthropic'), 2);
        config.strategy = 'expiring';
        const done = vi.fn();
        void router.pick({
          providerId: 'anthropic', agentKind: 'claude-code', model: MODEL, ...(own ? { localTask: true as const } : {}),
        }).then(done);
        await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_PICK_QUICK_MS - 1);
        expect(done).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(done).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          kind: 'member', member: expect.objectContaining({ key: expected }),
        }));
        const resolved = done.mock.calls[0][0].resolved as ResolvedProviderGroupMember[];
        const local = resolved.find((member) => member.member.key === LOCAL.key);
        expect(local).toMatchObject({ state: 'ok' });
        expect(local?.reportedRunning).toBeUndefined();
        expect(router.running('anthropic', LOCAL.key)).toBe(2);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(['disconnected', 'wrong-model'] as const)('falls back within the quick window for an own task when local is %s', async (reason) => {
    vi.useFakeTimers();
    try {
      const localView = view('anthropic');
      if (reason === 'disconnected') localView.connected = false;
      else localView.models = { 'claude-code': [] };
      const { router } = quickRouter(new Promise(() => undefined), 0, localView);
      const done = vi.fn();
      void router.pick({ providerId: 'anthropic', agentKind: 'claude-code', model: MODEL, localTask: true }).then(done);
      await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_PICK_QUICK_MS);
      expect(done).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        kind: 'member', member: expect.objectContaining({ key: FAST.key }),
      }));
    } finally {
      vi.useRealTimers();
    }
  });

  // 本机任务与外部任务走同一条快速选择(本机任务只是不受本机的对外暂停限制)。
  it.each([
    { label: 'a free computer before a full one, despite order strategy', localLoad: 4, fastLoad: 1, expected: FAST.key },
  ].flatMap((c) => [false, true].map((own) => ({ ...c, own }))))('finishes within the quick window with $label (own task=$own)', async ({ localLoad, fastLoad, expected, own }) => {
    vi.useFakeTimers();
    try {
      const { router, config } = quickRouter(localLoad, fastLoad);
      if (own) config.members[0] = { ...config.members[0], paused: true };
      const done = vi.fn();
      void router.pick({
        providerId: 'anthropic', agentKind: 'claude-code', model: MODEL, ...(own ? { localTask: true as const } : {}),
      }).then(done);
      await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_PICK_QUICK_MS - 1);
      expect(done).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(done).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        kind: 'member', member: expect.objectContaining({ key: expected }),
      }));
      expect(done.mock.calls[0][0].resolved.find((resolved: ResolvedProviderGroupMember) => resolved.member.key === SLOW.key))
        .toMatchObject({ state: 'offline', pending: true });
    } finally {
      vi.useRealTimers();
    }
  });

  // 2026-11-11：满载的电脑不再接新任务，也不算「已经有一台可以分」：继续等还没读到的那几台。
  it.each([
    { label: 'the only resolved computer is full', localLoad: 4, fastLoad: null },
    { label: 'every resolved computer is full', localLoad: 6, fastLoad: 4 },
  ].flatMap((c) => [false, true].map((own) => ({ ...c, own }))))('keeps waiting when $label (own task=$own)', async ({ localLoad, fastLoad, own }) => {
    vi.useFakeTimers();
    try {
      const { router } = quickRouter(localLoad, fastLoad);
      const done = vi.fn();
      void router.pick({
        providerId: 'anthropic', agentKind: 'claude-code', model: MODEL, ...(own ? { localTask: true as const } : {}),
      }).then(done);
      await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_PICK_QUICK_MS * 2);
      expect(done).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['paused', 'excluded', 'cooling', 'wrong-model'] as const)(
    'keeps waiting when the full resolved computer is %s', async (reason) => {
      vi.useFakeTimers();
      try {
        const { router, config } = quickRouter(4, null);
        if (reason === 'paused') config.members[0] = { ...config.members[0], paused: true };
        if (reason === 'cooling') router.markCooling('anthropic', LOCAL.key, 100_000);
        const done = vi.fn();
        void router.pick({
          providerId: 'anthropic', agentKind: 'claude-code', model: reason === 'wrong-model' ? 'missing-model' : MODEL,
          ...(reason === 'excluded' ? { exclude: new Set([LOCAL.key]) } : {}),
        }).then(done);
        await vi.advanceTimersByTimeAsync(PROVIDER_GROUP_PICK_QUICK_MS * 2);
        expect(done).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    },
  );
});

describe('group pick source budget', () => {
  function continuityRouter(remainingMs: number) {
    const config: ProviderGroupConfig = { strategy: 'expiring', autoSwitch: true,
      members: [member('device:m:anthropic', 'device', 'm')] };
    const directory: ProviderGroupDirectory = {
      async resolveMembers(_providerId, current) {
        return current.members.map((entry): ResolvedProviderGroupMember => ({ member: entry, label: entry.key,
          state: 'ok', view: view('anthropic'),
          providerContinuity: { stale: true, remainingMs } }));
      },
      async listCandidates() { return []; },
      async readDeviceCatalog() { return []; },
      async probe() { return 'ok' as const; },
      memberLabel: (entry) => entry.key,
      invalidate: () => undefined,
    };
    return createProviderGroupRouter({ directory, readGroup: () => config,
      listBindings: () => ({}), isTurnRunning: () => false, now: () => 1_000 });
  }

  it('keeps a stale source usable while its 30-minute budget remains', async () => {
    await expect(continuityRouter(60_000).pick({ providerId: 'anthropic', agentKind: 'claude-code', model: MODEL }))
      .resolves.toMatchObject({ kind: 'member' });
  });

  it('does not assign a new task to a member whose source budget has expired', async () => {
    await expect(continuityRouter(0).pick({ providerId: 'anthropic', agentKind: 'claude-code', model: MODEL }))
      .resolves.toMatchObject({ kind: 'unavailable' });
  });
});

describe('balanced tie-breaking across equivalent computers under expiring', () => {
  const input = { providerId: 'anthropic', agentKind: 'claude-code' as const, model: MODEL, localTask: true as const };

  it('distributes sequential running=0 picks across equivalent computers without pinning local, while keeping preview pure and order strict', async () => {
    const config: ProviderGroupConfig = { strategy: 'expiring', autoSwitch: true, members: [LOCAL, SHARE_A, SHARE_B] };
    const router = harness({}, {}, [], config);
    const keyOf = async (preview?: true) => {
      const picked = await router.pick(preview ? { ...input, preview } : input);
      return picked.kind === 'member' ? picked.member.key : null;
    };
    const sequence: Array<string | null> = [];
    for (let i = 0; i < 6; i += 1) {
      const predicted = await keyOf(true);
      const actual = await keyOf();
      expect(actual).toBe(predicted);
      sequence.push(actual);
    }
    expect(sequence).toEqual([LOCAL.key, SHARE_A.key, SHARE_B.key, LOCAL.key, SHARE_A.key, SHARE_B.key]);
    // 显式 order 策略仍严格固定在首位成员。
    const orderRouter = harness({}, {}, [], { ...config, strategy: 'order' });
    const orderPicks = [await orderRouter.pick(input), await orderRouter.pick(input), await orderRouter.pick(input)]
      .map(p => p.kind === 'member' ? p.member.key : null);
    expect(orderPicks).toEqual([LOCAL.key, LOCAL.key, LOCAL.key]);
  });

  it('prefers computers with fewer idle relayed sessions on equal running without rejecting when only high-resident local is free', async () => {
    const config: ProviderGroupConfig = { strategy: 'expiring', autoSwitch: true, members: [LOCAL, SHARE_A, SHARE_B] };
    const externalLoad = createProviderGroupExternalLoad({ now: () => 1_000 });
    const reported: Record<string, number> = { [LOCAL.key]: 0, [SHARE_A.key]: 0, [SHARE_B.key]: 0 };
    const router = harness(reported, {}, [], config, {
      externalRunning: (p, m) => externalLoad.running(p, m),
      externalPending: (p, m) => externalLoad.pending(p, m),
      externalResident: (p, m) => externalLoad.idleRelays(p, m),
    });
    // local 上已有 2 个空闲驻留中转句柄（running=0 但未 release）。
    const idle1 = externalLoad.trackRelay('anthropic', LOCAL.key);
    const idle2 = externalLoad.trackRelay('anthropic', LOCAL.key);
    idle1.setRunning(false);
    idle2.setRunning(false);
    expect(externalLoad.running('anthropic', LOCAL.key)).toBe(0);
    expect(externalLoad.idleRelays('anthropic', LOCAL.key)).toBe(2);

    const pickKey = async () => {
      const picked = await router.pick(input);
      return picked.kind === 'member' ? picked.member.key : null;
    };
    // 同为 running=0 时优先避开驻留负载更高的 local，在空闲机器间轮转。
    expect([await pickKey(), await pickKey(), await pickKey()]).toEqual([SHARE_A.key, SHARE_B.key, SHARE_A.key]);

    // 其余机器忙碌(running=1)时，高驻留但 running=0 的 local 立即接单，绝不因驻留数拒接。
    reported[SHARE_A.key] = 1;
    reported[SHARE_B.key] = 1;
    expect(await pickKey()).toBe(LOCAL.key);

    // 驻留句柄释放后，local 恢复与其余机器平等轮转。
    reported[SHARE_A.key] = 0;
    reported[SHARE_B.key] = 0;
    idle1.release();
    idle2.release();
    expect(externalLoad.idleRelays('anthropic', LOCAL.key)).toBe(0);
    expect([await pickKey(), await pickKey(), await pickKey()]).toEqual([SHARE_A.key, SHARE_B.key, LOCAL.key]);
  });
});
