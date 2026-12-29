// @vitest-environment jsdom
import type { ProviderView } from '@cindy/model-providers';
import { MixedBalanceProvider, useMixedBalanceLookup } from '@/components/new-chat/MixedBalance';
import { render, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockState = vi.hoisted(() => ({
  groups: {} as Record<string, unknown>,
  groupsLoading: false,
  providers: [] as Array<Record<string, unknown>>,
  engines: [] as Array<Record<string, unknown>>,
  pools: new Map<string, unknown>(),
  remotePools: new Map<string, unknown>(),
  catalogs: new Map<string, { providers: ProviderView[]; retained?: boolean }>(),
  devices: [] as { deviceId: string; name: string }[],
  selfDeviceId: null as string | null,
  remotePoolReads: vi.fn(),
}));

vi.mock('@/lib/authDeviceIdStore', () => ({ useCurrentAuthDeviceId: () => mockState.selfDeviceId }));
vi.mock('@/hooks/useModelRouteDevices', () => ({ useModelRouteDevices: () => ({ devices: mockState.devices }) }));
vi.mock('@/hooks/useDevicesProviders', () => ({
  useDevicesProviders: (ids: string[]) => new Map(ids.flatMap(id =>
    mockState.catalogs.has(id) ? [[id, mockState.catalogs.get(id)]] : [])),
}));
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ warn: vi.fn() }) }));
const i18nMock = { t: (key: string) => key, i18n: { language: 'en' } };
vi.mock('react-i18next', () => ({ useTranslation: () => i18nMock }));
vi.mock('@/features/model-groups/modelGroupsClient', () => ({
  useModelGroupCandidateNames: () => (candidate: { model: string; providerId: string; agentDeviceId?: string }) => ({
    remoteCatalog: mockState.catalogs.get(candidate.agentDeviceId ?? ''),
    modelName: candidate.model,
    sourceName: candidate.providerId === 'anthropic' ? 'Anthropic' : candidate.providerId === 'acp-plugin:antigravity:agy' ? 'Antigravity' : candidate.providerId,
    sourceLabel: candidate.providerId === 'anthropic' ? 'Anthropic' : candidate.providerId === 'acp-plugin:antigravity:agy' ? 'Antigravity' : candidate.providerId,
    known: true,
    connected: true,
  }),
}));
vi.mock('@/features/provider-group/useLocalProviderGroups', () => ({
  useLocalProviderGroups: () => mockState.groups,
  useLocalProviderGroupsState: () => ({
    groups: mockState.groups, ready: !mockState.groupsLoading, loading: mockState.groupsLoading, failed: false,
  }),
}));
vi.mock('@/hooks/usePluginEngines', () => ({ usePluginEngines: () => mockState.engines, usePluginEnginesSettled: () => true }));
vi.mock('@/hooks/useProviders', () => ({ useProviders: () => ({ providers: mockState.providers }) }));
vi.mock('@/hooks/useLiveQuotaForeground', () => ({ useLiveQuotaForeground: (live: boolean) => live }));
vi.mock('@/features/model-groups/providerAccountPools', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../providerAccountPools')>();
  return {
    ...actual,
    useProviderAccountPools: (ids: readonly string[]) =>
      new Map(ids.flatMap((id) => (mockState.pools.has(id) ? [[id, mockState.pools.get(id)]] : []))),
    useRemoteProviderAccountPools: (targets: Parameters<typeof actual.useRemoteProviderAccountPools>[0]) => {
      mockState.remotePoolReads(targets);
      return new Map(targets.flatMap((target) => {
        const key = actual.remoteAccountPoolKey(target);
        return mockState.remotePools.has(key) ? [[key, mockState.remotePools.get(key)]] : [];
      }));
    },
    useShareQuotaAccounts: () => new Map(),
  };
});

import type { TFunction } from 'i18next';
import { accountRemainingPercent } from '@cindy/maker-shared/mixed-balance';
import { computeWeightedQuotaPool } from '@cindy/maker-shared/quota-pool-math';
import { capacityGroupPoolKey } from '@cindy/maker-shared/subscription-capacity';

import type { SourceOption } from '@/components/settings/ModelGroupsAutoRoutes';
import { modelGroupCandidateKey, modelGroupSourceKey, type ModelGroupCandidate, type ModelGroupRoute, type ModelGroupsConfig, type ModelGroupSource, type ModelGroupSourceRoute } from '../../../../shared/modelGroups';
import type { SubscriptionAccountView, SubscriptionPoolView } from '../../../../shared/subscriptionAccounts';
import { accountResetSoon, remoteAccountPoolKey, shareAccountLeftPercent } from '../providerAccountPools';
import {
  buildRelationGraph,
  createRelationGraphTraversal,
  quotaProbes,
  reachableCredits,
  referenceBalanceKey,
  routeBalanceKey,
  routeBalanceSignature,
  useRelationGraphData,
  useSelectionBalance,
  type CandidateNames,
  type MapNode,
  type RelationGraphInput,
} from '../relationGraph';
import { candidateStatus, quotaResetText, wholeSourceStatus } from '../sourceAvailability';

beforeEach(() => {
  mockState.groups = {};
  mockState.groupsLoading = false;
  mockState.providers = [];
  mockState.engines = [];
  mockState.pools = new Map();
  mockState.remotePools = new Map();
  mockState.catalogs = new Map();
  mockState.devices = [];
  mockState.selfDeviceId = null;
  mockState.remotePoolReads.mockClear();
});

const HOUR = 3_600;
const nowSec = () => Math.floor(Date.now() / 1000);
it('reuses the visible graph for repeated hover and indexes a new graph after folding', () => {
  const route = 'route:main';
  const ref = 'source:ref';
  const owner = 'route:auto';
  const member = 'source:member';
  const first = 'account:first';
  const second = 'account:second';
  const nodes = new Map<string, MapNode>([
    [ref, { id: ref, name: 'Reference', kind: 'source', scopedLeft: { [first]: 24, [second]: 71 } }],
    [first, { id: first, name: 'First', kind: 'account' }],
    [second, { id: second, name: 'Second', kind: 'account' }],
  ]);
  const readUnrelatedFrom = vi.fn(() => 'route:unrelated');
  const readUnrelatedTo = vi.fn(() => 'source:unrelated');
  const edges = [
    { from: route, to: ref },
    { from: ref, to: owner, back: true, scopedMembers: [member], scopedMemberAccounts: { [member]: [first] } },
    { from: owner, to: member },
    { from: member, to: first },
    { from: member, to: second },
    { get from() { return readUnrelatedFrom(); }, get to() { return readUnrelatedTo(); } },
  ];
  const graph = createRelationGraphTraversal(edges, nodes);

  expect([...graph.related(route).nodes]).toEqual([route, ref, owner, member, first]);
  expect([...graph.accountLeft(route)]).toEqual([[first, 24]]);
  expect(graph.related(first).nodes.has(route)).toBe(true);
  expect(graph.related(second).nodes.has(route)).toBe(false);
  expect([...graph.accountLeft(ref)]).toEqual([[first, 24]]);
  expect(readUnrelatedFrom).toHaveBeenCalledTimes(1);
  expect(readUnrelatedTo).toHaveBeenCalledTimes(1);

  const folded = createRelationGraphTraversal(edges.slice(0, 2), nodes);
  expect([...folded.related(route).nodes]).toEqual([route, ref, owner]);
  expect([...folded.accountLeft(route)]).toEqual([]);
});

it('loads the single local subscription used by the overview', () => {
  const providerId = 'openai';
  mockState.providers = [{ id: providerId, connected: true }];
  const single = { providerId, accounts: [{ id: 'default', accountKey: 'verified' }] };
  mockState.pools.set(providerId, single);
  const config: ModelGroupsConfig = { routes: [{ id: 'r', name: 'OpenAI', strategy: 'order',
    candidates: [{ agentKind: 'codex', providerId, model: 'sol' }] }] };
  const { result } = renderHook(() => useRelationGraphData(config));
  expect(result.current.pools.get(providerId)).toBe(single);
});
const t = ((key: string, options?: Record<string, unknown>) => (options ? `${key} ${JSON.stringify(options)}` : key)) as unknown as TFunction;

const remoteComputerGroup = { agentKind: 'codex', providerId: 'demo-group', agentDeviceId: 'host-pc', model: 'gpt-5.3-codex-spark' } as const;
const groupRoute = { id: 'computer-route', name: 'Demo route', strategy: 'weighted', candidates: [remoteComputerGroup] } satisfies ModelGroupRoute;
const computer = (deviceId: string) => ({ deviceId, providerId: 'openai' });
const computerKey = (deviceId: string) => remoteAccountPoolKey(computer(deviceId));

it('only requests usable same-account members of a remote computer group and reads its self member locally', () => {
  const subscription = { id: 'openai', connected: true, auth: { method: 'oauth', native: 'codex' } } as ProviderView;
  const groupMember = (kind: string, agentDeviceId: string | null, paused = false) => ({
    kind, agentDeviceId, providerId: 'openai', paused, weight: 1, limit: 4,
  });
  const group = { ...subscription, group: {
    strategy: 'weighted', autoSwitch: true, members: [
      groupMember('local', null), groupMember('device', 'host-pc'), groupMember('device', 'other-pc'), groupMember('device', 'this-pc'),
      groupMember('device', 'offline-pc'), groupMember('device', 'retained-pc'), groupMember('device', 'paused-pc', true),
      groupMember('device', 'api-pc'), groupMember('device', 'disconnected-pc'), groupMember('share', 'share:example'),
    ],
  } } as unknown as ProviderView;
  const catalog = (providers: ProviderView[], retained = false) => ({ providers, retained });
  mockState.selfDeviceId = 'this-pc';
  mockState.providers = [subscription as unknown as Record<string, unknown>];
  mockState.pools.set('openai', { providerId: 'openai', accounts: [] });
  mockState.devices = ['host-pc', 'other-pc', 'retained-pc', 'paused-pc', 'api-pc', 'disconnected-pc', 'share:example']
    .map(deviceId => ({ deviceId, name: deviceId }));
  mockState.catalogs = new Map([
    ['host-pc', catalog([group])],
    ['other-pc', catalog([subscription])],
    ['offline-pc', catalog([subscription])],
    ['retained-pc', catalog([subscription], true)],
    ['paused-pc', catalog([subscription])],
    ['api-pc', catalog([{ ...subscription, auth: { method: 'apiKey' } }])],
    ['disconnected-pc', catalog([{ ...subscription, connected: false }])],
    ['share:example', catalog([subscription])],
  ]);
  const route = { ...groupRoute, candidates: [{ ...remoteComputerGroup, providerId: 'openai' }] };
  const config = { routes: [route, { ...route, id: 'sibling-route' }] };
  const { result } = renderHook(() => useRelationGraphData(config, [], { onlyProviders: ['unrelated'] }));
  expect(result.current.pools.get('openai')).toBe(mockState.pools.get('openai'));
  expect(result.current.remoteGroupQuotaMembers.get(computerKey('host-pc')))
    .toEqual([computer('host-pc'), computer('other-pc'), { deviceId: null, providerId: 'openai' }]);
  expect(mockState.remotePoolReads).toHaveBeenLastCalledWith([computer('host-pc'), computer('other-pc')]);
});

it('expands remote group accounts while preserving readable scoped quota and sibling deduplication', () => {
  const reset = nowSec() + HOUR;
  const reading = (id: string, accountKey: string, genericUsed: number, scopedUsed: number, plan: string): SubscriptionAccountView => ({
    ...account(id, 0, HOUR), accountKey, plan,
    usage: { codex: { credits: { hasCredits: true, unlimited: false, balance: '50' }, buckets: {
      codex: { limitId: 'codex', limitName: null, updatedAt: reset, primary: { usedPercent: genericUsed, windowMinutes: 300, resetsAt: reset }, secondary: null },
      spark: { limitId: 'spark', limitName: 'GPT-5.3-Codex-Spark', updatedAt: reset, primary: { usedPercent: scopedUsed, windowMinutes: 10_080, resetsAt: reset }, secondary: null },
    } } },
  });
  const pool = (...accounts: SubscriptionAccountView[]): SubscriptionPoolView => ({
    providerId: 'openai', configured: true, strategy: 'weighted', accounts,
  });
  const open = vi.fn();
  const providerOpener = vi.fn(() => open);
  const companion = { ...remoteComputerGroup, providerId: 'openai', agentDeviceId: 'other-pc' };
  const route = { ...groupRoute, candidates: [remoteComputerGroup, companion] };
  const remotePools = new Map([
    [computerKey('host-pc'), pool(
      reading('host', 'host-login', 60, 20, 'Team'),
      { ...reading('signed-out', 'old-login', 0, 0, 'Plus'), status: 'signed-out' },
      { ...reading('paused', 'paused-login', 0, 0, 'Plus'), paused: true },
    )],
    [computerKey('other-pc'), pool(reading('other', 'other-login', 80, 60, 'Plus'))],
  ]);
  const key = remoteAccountPoolKey({ deviceId: remoteComputerGroup.agentDeviceId, providerId: remoteComputerGroup.providerId });
  const input: RelationGraphInput = {
    userRoutes: [route], providerRoutes: [], standalone: [],
    pools: new Map(), remotePools, remoteGroupQuotaMembers: new Map([[key, [computer('host-pc'), computer('other-pc')]]]),
    shareQuota: new Map(), providerGroups: {}, providerName: () => 'OpenAI', providerIcon: () => null, payAsYouGo: () => false,
    decisions: [], liveQuota: new Map([[modelGroupCandidateKey(remoteComputerGroup), {
      usedPercent: 100, resetAtMs: reset * 1000, windowMs: 300 * 60_000,
    }]]), liveNames: new Map(), onOpenRoute: () => {}, providerOpener,
    namesOf: (candidate) => ({ provider: undefined, modelName: candidate.model, sourceName: candidate.providerId,
      sourceLabel: candidate.providerId, location: candidate.agentDeviceId, known: true, connected: true }), t, locale: 'en',
  };
  const graph = buildRelationGraph(input);
  const grouped = graph.groups[0]?.sources.find(node => node.candidate?.providerId === remoteComputerGroup.providerId);
  expect(grouped?.left).toBe(67);
  expect(grouped?.usageCard?.windows.map(row => row.title)).toEqual(['host@example.com', 'other@example.com']);
  expect(grouped?.poolSummary?.hasBackup).toBe(false);
  expect(grouped?.scopedResetSoon).toHaveLength(2);
  expect(grouped?.remoteCredits).toBeUndefined();
  const groupEdges = graph.edges.filter(edge => edge.from === grouped?.id);
  expect(groupEdges).toHaveLength(2);
  expect(groupEdges.every(edge => edge.displayOnly && !edge.creditsManagedByPool)).toBe(true);
  expect(graph.accounts.map(node => [node.name, node.detail, node.left]).sort()).toEqual([
    ['host@example.com', 'host-pc', 80], ['other@example.com', 'other-pc', 20],
  ]);
  expect(grouped?.scopedLeft).toEqual(Object.fromEntries(graph.accounts.map(node => [node.id, node.name.startsWith('host') ? 80 : 40])));
  expect(graph.groups[0]?.routes[0]?.poolSummary?.members).toHaveLength(2);
  expect(graph.groups[0]?.routes[0]?.left).toBe(67);
  expect(providerOpener).toHaveBeenCalledWith({ providerId: remoteComputerGroup.providerId, agentDeviceId: 'host-pc' });
  grouped?.open?.();
  expect(open).toHaveBeenCalledTimes(1);

  const withSelf = buildRelationGraph({
    ...input,
    pools: new Map([['openai', pool(reading('self', 'self-login', 100, 100, 'Plus'))]]),
    remoteGroupQuotaMembers: new Map([[key, [computer('host-pc'), computer('other-pc'), { deviceId: null, providerId: 'openai' }]]]),
  });
  expect(withSelf.groups[0]?.sources.find(node => node.id === grouped?.id)?.left).toBe(50);

  const unloaded = buildRelationGraph({ ...input, remotePools: new Map() });
  const loadingNode = unloaded.groups[0]?.sources.find(node => node.id === grouped?.id);
  expect(loadingNode?.left).toBeNull();
  expect(loadingNode?.usageCard?.windows).toEqual([]);
  expect(loadingNode?.remoteCredits).toBeUndefined();
  expect(unloaded.edges.some(edge => edge.from === loadingNode?.id)).toBe(false);

  const local = { ...remoteComputerGroup, providerId: 'openai', agentDeviceId: undefined, model: 'gpt-5.3-codex' };
  const localOpen = vi.fn();
  const remoteOpen = vi.fn();
  const sharedInput: RelationGraphInput = {
    ...input,
    providerOpener: source => source.agentDeviceId ? remoteOpen : localOpen,
    userRoutes: [groupRoute, { ...groupRoute, id: 'local-route', candidates: [local] }],
    pools: new Map([['openai', pool(reading('local', 'host-login', 10, 30, 'Team'))]]),
    remotePools: new Map([
      [computerKey('host-pc'), pool(reading('host', 'host-login', 60, 20, 'Team'))],
      [computerKey('other-pc'), pool(
        { ...reading('other', 'other-login', 80, 100, 'Plus'), status: 'limited' },
        { ...reading('unknown', 'unknown-login', 0, 0, 'Plus'), usage: undefined },
      )],
    ]),
  };
  const shared = buildRelationGraph(sharedInput);
  const sharedNodes = new Map([
    ...shared.groups.flatMap(group => [...group.routes, ...group.sources]), ...shared.accounts,
  ].map(node => [node.id, node]));
  const sharedAccount = shared.accounts.find(node => node.name === 'local@example.com')!;
  const localSource = shared.groups[0]!.sources.find(node => !node.candidate?.agentDeviceId)!;
  const remoteGroup = sharedNodes.get(grouped!.id)!;
  expect(shared.accounts).toHaveLength(3);
  expect(sharedAccount.detail).toBe('providerGroup.member.local · host-pc');
  expect(shared.edges.filter(edge => edge.to === sharedAccount.id).map(edge => edge.from).sort())
    .toEqual([localSource.id, remoteGroup.id].sort());
  expect(shared.edges.find(edge => edge.from === remoteGroup.id && edge.to.includes('other-pc') && edge.to.endsWith('other'))?.unavailable).toBeTruthy();
  expect(shared.accounts.find(node => node.name === 'unknown@example.com')?.left).toBeNull();
  expect(remoteGroup.poolSummary?.members).toHaveLength(2);
  expect(remoteGroup.poolSummary?.hasBackup).toBe(false);
  expect(reachableCredits(shared.edges, sharedNodes)(remoteGroup.id)).toBeNull();
  expect(sharedAccount.credits).toBeTruthy();
  for (const node of shared.accounts.filter(node => node !== sharedAccount)) {
    expect(node.credits).toBeUndefined();
    expect(node.remoteCredits).toBeUndefined();
    expect(node.subscriptionQuota?.credits).toBeUndefined();
  }
  const expanded = createRelationGraphTraversal(shared.edges, sharedNodes);
  expect(expanded.accountLeft(remoteGroup.id).get(sharedAccount.id)).toBe(70);
  expect(expanded.accountLeft(localSource.id).get(sharedAccount.id)).toBe(90);
  const folded = createRelationGraphTraversal(shared.edges.filter(edge => edge.from !== remoteGroup.id), sharedNodes);
  expect(folded.related(remoteGroup.id).nodes.has(sharedAccount.id)).toBe(false);
  expect(folded.related(localSource.id).nodes.has(sharedAccount.id)).toBe(true);
  sharedAccount.open?.();
  expect(localOpen).toHaveBeenCalledTimes(1);
  remoteGroup.open?.();
  expect(remoteOpen).toHaveBeenCalledTimes(1);

  const totalRoute = { id: 'total', name: 'Total route', strategy: 'weighted', sources: [remoteComputerGroup] } satisfies ModelGroupSourceRoute;
  const total = { ...input, userRoutes: [], providerRoutes: [{ route: totalRoute, children: [route] }] };
  const totalGraph = buildRelationGraph(total);
  expect(totalGraph.groups[0]?.routes[0]?.left).toBe(33);
  const scoped = buildRelationGraph({ ...total, scopedModel: { id: remoteComputerGroup.model } });
  expect(scoped.groups[0]?.routes[0]?.left).toBe(67);

  const scopedChild = { ...groupRoute, parent: { id: totalRoute.id, name: totalRoute.name, model: remoteComputerGroup.model } };
  const reference = { ...remoteComputerGroup, merged: { id: totalRoute.id, model: remoteComputerGroup.model } };
  const merged = buildRelationGraph({
    ...input,
    userRoutes: [{ ...route, candidates: [reference, companion] }],
    providerRoutes: [{ route: totalRoute, children: [scopedChild] }],
  });
  expect(merged.groups[0]?.routes[0]?.poolSummary?.members).toHaveLength(2);
  expect(merged.groups[0]?.routes[0]?.left).toBe(67);

  const mergedShared = buildRelationGraph({
    ...sharedInput,
    userRoutes: [{ ...route, candidates: [reference] }, { ...groupRoute, id: 'local-route', candidates: [local] }],
    providerRoutes: [{ route: totalRoute, children: [scopedChild] }],
  });
  const mergedNodes = new Map([
    ...mergedShared.groups.flatMap(group => [...group.routes, ...group.sources]), ...mergedShared.accounts,
  ].map(node => [node.id, node]));
  const referenceNode = mergedShared.groups[0]!.sources.find(node => node.merged?.id === totalRoute.id)!;
  const mergedTraversal = createRelationGraphTraversal(mergedShared.edges, mergedNodes);
  expect(mergedTraversal.accountLeft(referenceNode.id).get(sharedAccount.id)).toBe(70);
  expect(reachableCredits(mergedShared.edges, mergedNodes)(referenceNode.id)).toBeNull();
});

it.each([
  { label: 'local newer', remoteNewer: false, remoteKey: 'same', duration: 300, off: false, expected: 65 },
  { label: 'remote newer', remoteNewer: true, remoteKey: 'same', duration: 300, off: false, expected: 65 },
  { label: 'different login', remoteNewer: false, remoteKey: 'distinct', duration: 300, off: false, expected: 50 },
  { label: 'unknown login', remoteNewer: false, remoteKey: undefined, duration: 300, off: false, expected: 50 },
  { label: 'different window', remoteNewer: false, remoteKey: 'same', duration: 10080, off: false, expected: 50 },
  { label: 'disabled source', remoteNewer: false, remoteKey: 'same', duration: 300, off: true, expected: 90 },
])('aggregates OpenAI windows for $label', ({ remoteNewer, remoteKey, duration, off, expected }) => {
  const reset = nowSec() + HOUR;
  const slot = (id: string, accountKey: string | undefined, left: number, updatedAt: number, windowMinutes = 300): SubscriptionAccountView => ({
    ...account(id, 0, HOUR), accountKey,
    usage: { codex: { credits: null, buckets: { codex: {
      limitId: 'codex', limitName: null, updatedAt, primary: { usedPercent: 100 - left, windowMinutes, resetsAt: reset },
      secondary: id === 'one' ? { usedPercent: 10, windowMinutes: 10080, resetsAt: reset + 86400 } : null,
    } } } },
  });
  const pool = (...accounts: SubscriptionAccountView[]): SubscriptionPoolView => ({
    providerId: 'openai', configured: true, strategy: 'expiring', accounts,
  });
  const local = { agentKind: 'codex', providerId: 'openai', model: 'sol' } as const;
  const remote = { ...local, agentDeviceId: 'laptop', off };
  const graph = buildRelationGraph({
    userRoutes: [{ id: 'r', name: 'Route', strategy: 'order', candidates: [local, remote] }], providerRoutes: [], standalone: [],
    pools: new Map([['openai', pool(slot('one', 'same', remoteNewer ? 20 : 80, remoteNewer ? 1 : 2))]]),
    remotePools: new Map([['laptop\u0000openai', pool(slot('two', remoteKey, remoteNewer ? 80 : 20, remoteNewer ? 2 : 1, duration), slot('three', 'other', 40, 2))]]),
    shareQuota: new Map(), providerGroups: {}, providerName: () => 'OpenAI', providerIcon: () => null, payAsYouGo: () => false,
    decisions: [], liveQuota: new Map(), liveNames: new Map(), onOpenRoute: () => {}, providerOpener: null,
    namesOf: () => ({ provider: undefined, modelName: 'sol', sourceName: 'OpenAI', sourceLabel: 'OpenAI', known: true, connected: true }), t, locale: 'en',
  });
  expect(graph.groups.flatMap((group) => group.routes).find((node) => node.id === routeBalanceKey('r'))?.left).toBe(expected);
});
const account = (id: string, weekUsed: number, weekResetIn: number, extra: Partial<SubscriptionAccountView> = {}): SubscriptionAccountView => ({
  id, identity: `${id}@example.com`, paused: false, limit: 4, weight: 1, directory: id, status: 'ready', running: 0,
  usage: { claude: {
    fiveHour: { utilization: 10, resetsAt: nowSec() + HOUR },
    sevenDay: { utilization: weekUsed, resetsAt: nowSec() + weekResetIn },
  } },
  ...extra,
} as unknown as SubscriptionAccountView);

it.each(['group', 'pool', 'local group'])('clears a stale %s balance only after the picker has loaded the new data', (kind) => {
  const providerId = 'anthropic';
  const provider = { id: providerId, name: 'Anthropic', connected: true, subscriptionAccountKeys: ['a'] };
  const config = { routes: [] };
  const pool = (id: string) => ({ providerId, accounts: [account(id, 60, HOUR)] });
  if (kind === 'group') {
    mockState.providers = [provider];
    mockState.groups = { [providerId]: { strategy: 'weighted', autoSwitch: true, members: [
      { kind: 'local', providerId, weight: 1, limit: 4 },
      { kind: 'device', agentDeviceId: 'pc', providerId, weight: 1, limit: 4 },
    ] } };
    mockState.remotePools.set(remoteAccountPoolKey({ deviceId: 'pc', providerId }), pool('b'));
  } else {
    if (kind === 'local group') {
      mockState.groups = { [providerId]: { strategy: 'weighted', autoSwitch: true, members: [
        { kind: 'local', providerId, weight: 1, limit: 4 },
      ] } };
    }
    mockState.providers = [{ ...provider, subscriptionAccountKeys: ['a', 'b'] }];
    mockState.pools.set(providerId, { providerId, accounts: [account('a', 60, HOUR), account('b', 60, HOUR)] });
  }
  const seen: Array<number | null> = [];
  function Probe() {
    seen.push(useMixedBalanceLookup()(providerId)?.left ?? null);
    return null;
  }
  const picker = (enabled: boolean) => (
    <MixedBalanceProvider config={config} enabled={enabled}><Probe /></MixedBalanceProvider>
  );
  let view = render(picker(true));
  expect(seen.at(-1)).toBe(40);
  view.rerender(picker(false));
  seen.length = 0;
  view.rerender(picker(true));
  expect(seen.every(value => value === 40)).toBe(true);
  view.rerender(picker(false));

  if (kind === 'pool') {
    mockState.providers = [{ ...provider, connected: false, subscriptionReadUnavailable: true }];
    view.rerender(picker(true));
    expect(seen.at(-1)).toBe(40);
    view.unmount();
    view = render(picker(true));
    expect(seen.at(-1)).toBe(40);
  }
  if (kind === 'local group') {
    mockState.pools.delete(providerId);
    view.rerender(picker(true));
    expect(seen.at(-1)).toBe(40);
    mockState.pools.set(providerId, pool('a'));
  } else {
    mockState.providers = [provider];
    mockState.groups = {};
    mockState.groupsLoading = kind === 'group';
  }
  view.rerender(picker(true));
  if (mockState.groupsLoading) {
    expect(seen.at(-1)).toBe(40);
    mockState.groupsLoading = false;
    view.rerender(picker(true));
  }
  expect(seen.at(-1)).toBeNull();
  view.unmount();
  seen.length = 0;
  render(picker(true)).unmount();
  expect(seen.every(value => value === null)).toBe(true);
});

describe('local single-account graph display', () => {
  const local = { agentKind: 'codex', providerId: 'openai', model: 'gpt-5.3-codex' } as const;
  const api = { ...local, providerId: 'api' };
  const remote = { ...local, agentDeviceId: 'demo-mac' };
  const off = { ...local, agentDeviceId: 'demo-pc', off: true };
  const pool = (providerId: string, ...accounts: SubscriptionAccountView[]): SubscriptionPoolView => ({
    providerId, configured: true, strategy: 'weighted', accounts,
  });
  const localReading = (extra?: Partial<SubscriptionAccountView>) => {
    const reset = nowSec() + HOUR;
    return account('local', 10, HOUR, {
      usage: { codex: { credits: { hasCredits: true, unlimited: false, balance: '19000' }, buckets: {
        codex: { limitId: 'codex', limitName: null, updatedAt: reset, primary: { usedPercent: 11, windowMinutes: 300, resetsAt: reset }, secondary: null },
        spark: { limitId: 'spark', limitName: 'GPT-5.3-Codex-Spark', updatedAt: reset, primary: { usedPercent: 75, windowMinutes: 10_080, resetsAt: reset }, secondary: null },
      } } },
      ...extra,
    });
  };
  const route = { id: 'single-account', name: 'Demo', strategy: 'weighted', candidates: [local, api, remote, off] } satisfies ModelGroupRoute;
  const input = (only: SubscriptionAccountView): RelationGraphInput => ({
    userRoutes: [route], providerRoutes: [], standalone: [],
    pools: new Map([['openai', pool('openai', only)]]),
    remotePools: new Map([
      [computerKey('demo-mac'), pool('openai', account('mac-a', 10, HOUR), account('mac-b', 20, HOUR))],
      [computerKey('demo-pc'), pool('openai', account('pc-a', 10, HOUR), account('pc-b', 20, HOUR))],
    ]),
    shareQuota: new Map(), providerGroups: {}, providerName: (id) => id, providerIcon: () => null,
    payAsYouGo: (id) => id === api.providerId,
    decisions: [], liveQuota: new Map(), liveNames: new Map(), onOpenRoute: () => {}, providerOpener: null,
    namesOf: (candidate) => ({ provider: undefined, modelName: candidate.model, sourceName: candidate.providerId,
      sourceLabel: candidate.providerId, location: candidate.agentDeviceId, known: true, connected: true }), t, locale: 'en',
  });
  const graphNodes = (graph: ReturnType<typeof buildRelationGraph>) =>
    new Map([...graph.groups.flatMap(group => [...group.routes, ...group.sources]), ...graph.accounts].map(node => [node.id, node]));

  it('places the independent local account first without disturbing other accounts or counting its credits twice', () => {
    const openLocal = vi.fn();
    const graph = buildRelationGraph({
      ...input(localReading()), providerOpener: (source) => source.agentDeviceId ? null : openLocal,
    });
    const [source, apiSource, macSource, pcSource] = graph.groups[0]!.sources;
    const [first] = graph.accounts;
    expect(graph.accounts.map(node => node.name)).toEqual(
      ['local', 'mac-a', 'mac-b', 'pc-a', 'pc-b'].map(name => `${name}@example.com`));
    expect(first?.detail).toBe('providerGroup.member.local');
    const edge = graph.edges.find(edge => edge.from === source!.id && edge.to === first!.id);
    expect(edge?.displayOnly).toBe('localAccount');
    expect(source?.scopedLeft).toEqual({ [first!.id]: 89 });
    expect(graph.edges.some(edge => edge.from === apiSource!.id)).toBe(false);
    expect(graph.edges.find(edge => edge.to === pcSource!.id)?.off).toBe(true);
    expect(graph.edges.filter(edge => edge.from === macSource!.id)).toHaveLength(2);
    const nodes = graphNodes(graph);
    expect(reachableCredits(graph.edges, nodes)(source!.id)).toEqual({ unlimited: false, balance: 19000 });
    const expanded = createRelationGraphTraversal(graph.edges, nodes);
    expect(expanded.accountLeft(source!.id).get(first!.id)).toBe(89);
    const collapsed = createRelationGraphTraversal(graph.edges.filter(item => item !== edge), nodes);
    expect(collapsed.related(source!.id).nodes.has(first!.id)).toBe(false);
    first?.open?.();
    expect(openLocal).toHaveBeenCalledOnce();
  });

  it('keeps pure-local account cards free of device labels, including a group containing only its own account', () => {
    const base = input(localReading());
    const other = { ...local, providerId: 'second' };
    const graph = buildRelationGraph({
      ...base, userRoutes: [{ ...route, candidates: [local, other] }],
      pools: new Map([...base.pools, ['second', pool('second', account('a', 10, HOUR), account('b', 20, HOUR))]]),
      providerGroups: { openai: { strategy: 'weighted', autoSwitch: true, members: [{
        key: 'local', kind: 'local', providerId: 'openai', agentDeviceId: null, paused: true, weight: 1, limit: 4,
      }] } },
    });
    expect(graph.accounts.map(node => [node.name, node.detail])).toEqual([
      ['local@example.com', undefined], ['a@example.com', undefined], ['b@example.com', undefined],
    ]);
    const [edge] = graph.edges.filter(edge => edge.displayOnly === 'localAccount');
    expect(edge?.off).not.toBe(true);
    expect(edge?.unavailable).toBeUndefined();
  });

  it.each([
    { label: undefined, identity: 'local@example.com', providerLabel: 'OpenAI', detail: 'local@example.com' },
    { label: undefined, identity: 'local@example.com', providerLabel: 'OpenAI · LOCAL@Example.COM', detail: undefined },
    { label: '  Demo account  ', identity: 'local@example.com', providerLabel: 'OpenAI', detail: 'Demo account' },
    { label: ' ', identity: '', providerLabel: 'OpenAI', detail: undefined },
  ])('keeps a two-column map with identity $identity and source $providerLabel', ({ label, identity, providerLabel, detail }) => {
    const base = input(localReading({ label, identity }));
    const graph = buildRelationGraph({
      ...base, userRoutes: [{ ...route, candidates: [local, api] }],
      namesOf: candidate => ({ ...base.namesOf(candidate), sourceLabel: candidate.providerId === 'openai' ? providerLabel : 'API' }),
    });
    expect(graph.accounts).toEqual([]);
    expect(graph.groups[0]!.sources[0]?.detail).toBe(detail);
  });

  it('shares the existing remote account card and keeps the local name, credits and opener', () => {
    const base = input(localReading({ accountKey: 'shared' }));
    const openLocal = vi.fn();
    const graph = buildRelationGraph({
      ...base, userRoutes: [{ ...route, candidates: [local, remote, off] }],
      remotePools: new Map([
        [computerKey('demo-mac'), pool('openai', account('remote-user', 10, HOUR, { accountKey: 'shared' }))],
        [computerKey('demo-pc'), pool('openai', account('remote-other', 10, HOUR, { accountKey: 'shared' }))],
      ]),
      providerOpener: source => source.agentDeviceId ? vi.fn() : openLocal,
    });
    expect(graph.accounts).toHaveLength(1);
    expect(graph.accounts[0]).toMatchObject({
      name: 'local@example.com', detail: 'providerGroup.member.local · demo-mac · demo-pc',
      credits: { unlimited: false, balance: 19000 },
    });
    expect(graph.edges.filter(edge => edge.to === graph.accounts[0]!.id)).toHaveLength(3);
    graph.accounts[0]?.open?.();
    expect(openLocal).toHaveBeenCalledOnce();
  });

  it('uses the active remote group card when its matching local account is paused', () => {
    const base = input(localReading({ accountKey: 'shared', paused: true }));
    const group = { ...remote, providerId: 'demo-group' };
    const groupKey = remoteAccountPoolKey({ providerId: group.providerId, deviceId: group.agentDeviceId });
    const graph = buildRelationGraph({
      ...base, userRoutes: [{ ...route, candidates: [local, group] }],
      remotePools: new Map([[computerKey('demo-mac'), pool('openai',
        account('remote-user', 10, HOUR, { accountKey: 'shared' }))]]),
      remoteGroupQuotaMembers: new Map([[groupKey, [computer('demo-mac')]]]),
    });
    expect(graph.accounts.map(node => [node.name, node.detail])).toEqual([['remote-user@example.com', 'demo-mac']]);
    expect(graph.edges.find(edge => edge.displayOnly === 'remoteGroup')?.off).not.toBe(true);
    expect(graph.edges.find(edge => edge.displayOnly === 'localAccount')).toMatchObject({
      off: true, unavailable: 'settings.remoteControl.v2.providers.status.paused',
    });
  });

  it.each([
    { extra: { paused: true } satisfies Partial<SubscriptionAccountView>, shown: true, paused: true, unavailable: true },
    { extra: { status: 'limited', usage: account('limited', 100, HOUR).usage } satisfies Partial<SubscriptionAccountView>, shown: true, paused: false, unavailable: true },
    { extra: { apiKey: { connectionId: 'demo-api', checks: [] } } satisfies Partial<SubscriptionAccountView>, shown: false, paused: false, unavailable: false },
    { extra: { status: 'signed-out' } satisfies Partial<SubscriptionAccountView>, shown: false, paused: false, unavailable: false },
    { extra: { status: 'unavailable' } satisfies Partial<SubscriptionAccountView>, shown: false, paused: false, unavailable: false },
  ])('preserves account availability for $extra', ({ extra, shown, paused, unavailable }) => {
    const graph = buildRelationGraph(input(localReading(extra)));
    const edge = graph.edges.find(edge => edge.displayOnly === 'localAccount');
    expect(Boolean(edge)).toBe(shown);
    expect(Boolean(edge?.off)).toBe(paused);
    expect(Boolean(edge?.unavailable)).toBe(unavailable);
  });

  it('uses the shortest remaining window on account hover without changing route quota settlement', () => {
    const reading = localReading();
    const codex = reading.usage!.codex!;
    const bucket = codex.buckets.codex!;
    const reset = nowSec() + HOUR;
    const base = input(localReading({ usage: { codex: { ...codex, buckets: { ...codex.buckets, codex: {
      ...bucket, primary: { usedPercent: 90, windowMinutes: 300, resetsAt: reset },
      secondary: { usedPercent: 20, windowMinutes: 10_080, resetsAt: reset },
    } } } } }));
    const owner = { id: 'local-owner', name: 'Local owner', strategy: 'weighted', sources: [local] } satisfies ModelGroupSourceRoute;
    const child = { ...route, id: 'local-codex', candidates: [local], parent: { id: owner.id, name: owner.name, model: local.model } };
    const graph = buildRelationGraph({
      ...base, userRoutes: [route, { ...route, id: 'ref-route',
        candidates: [{ ...local, merged: { id: owner.id, model: local.model } }] }],
      providerRoutes: [{ route: owner, children: [child] }],
    });
    const ref = graph.groups[0]!.sources.find(node => node.merged?.id === owner.id)!;
    const source = graph.groups[0]!.sources.find(node => node.candidate?.providerId === 'openai' && !node.candidate.agentDeviceId && !node.merged)!;
    const leaf = graph.accounts.find(node => node.name === 'local@example.com')!;
    const traversal = createRelationGraphTraversal(graph.edges, graphNodes(graph));
    expect(source.left).toBe(80);
    expect(ref.left).toBe(80);
    expect(leaf.subscriptionQuota?.left).toBe(10);
    for (const id of [source.id, routeBalanceKey(route.id), ref.id, routeBalanceKey('ref-route')]) {
      expect(traversal.accountBalance(id).get(leaf.id)).toEqual({ left: 10, exhausted: false });
    }
  });

  it('prefers enabled model paths on route hover and still shows a disabled source when hovered directly', () => {
    const reading = localReading();
    const codex = reading.usage!.codex!;
    const primary = codex.buckets.codex!;
    const spark = codex.buckets.spark!;
    const base = input({ ...reading, usage: { codex: { ...codex, buckets: {
      codex: { ...primary, primary: { ...primary.primary!, usedPercent: 60 } },
      spark: { ...spark, primary: { ...spark.primary!, usedPercent: 100 } },
    } } } });
    const disabled = { ...local, model: 'gpt-5.3-codex-spark', off: true };
    const graph = buildRelationGraph({
      ...base, userRoutes: [{ ...route, candidates: [disabled, local, remote] }],
    });
    const routeId = routeBalanceKey(route.id);
    const source = graph.groups[0]!.sources.find(node => node.candidate?.model === disabled.model)!;
    const leaf = graph.accounts.find(node => node.name === 'local@example.com')!;
    const traversal = createRelationGraphTraversal(graph.edges, graphNodes(graph));
    expect(graph.edges.find(edge => edge.from === routeId && edge.to === source.id)?.off).toBe(true);
    expect(traversal.accountBalance(routeId).get(leaf.id)).toEqual({ left: 40, exhausted: false });
    expect(traversal.accountBalance(source.id).get(leaf.id)).toEqual({ left: 0, exhausted: true });
    expect(traversal.related(routeId).nodes.has(source.id)).toBe(true);
  });

  it.each([
    [0.25, 0, 0],
    [0, 0.25, 0],
    [0.375, 0.125, 0.125],
    [0.125, 0.375, 0.125],
    [0.75, 0.625, 0.625],
    [0.625, 0.75, 0.625],
    [0.125, 0.75, 0.125],
    [0.75, 0.125, 0.125],
  ])('keeps the minimum on a referenced route for one login with %s and %s left', (here, there, expected) => {
    const providerId = 'acp-plugin:antigravity:agy';
    const model = 'gemini-3-flash';
    const device = 'demo-mac';
    const first = { agentKind: 'acp', providerId, model } as const;
    const second = { ...first, agentDeviceId: device, model: 'google/' + model };
    const owner = { id: 'auto:antigravity', name: 'Google Gemini', strategy: 'expiring', auto: true,
      sources: [{ providerId }, { providerId, agentDeviceId: device }] } satisfies ModelGroupSourceRoute;
    const child = { ...route, id: 'flash', name: 'Gemini Flash', candidates: [first, second],
      parent: { id: owner.id, name: owner.name, model } };
    const now = Date.now();
    const reading = (id: string, modelId: string, left: number) => account(id, 0, HOUR, {
      accountKey: 'plugin:agy:shared', usage: { plugin: { updatedAt: now, windows: [
        { label: 'Gemini · weekly', models: [modelId], remainingPercent: left, windowMinutes: 10_080, resetsAt: now + HOUR * 1000 },
      ] } },
    });
    const localAccount = reading('here', model, here);
    const extra = { ...reading('extra', model, 50), accountKey: 'plugin:agy:extra' };
    for (const localAccounts of [[localAccount], [localAccount, extra]]) {
      const graph = buildRelationGraph({
        ...input(localReading()),
        userRoutes: [{ ...route, candidates: [{ ...first, merged: { id: owner.id, model } }] }],
        providerRoutes: [{ route: owner, children: [child] }],
        pools: new Map([[providerId, pool(providerId, ...localAccounts)]]),
        remotePools: new Map([[device + '\u0000' + providerId, pool(providerId, reading('there', second.model, there))]]),
      });
      const ref = graph.groups[0]!.sources.find(node => node.merged?.id === owner.id)!;
      const leaf = graph.accounts.find(node => node.verifiedAccountKey === 'plugin:agy:shared')!;
      const traversal = createRelationGraphTraversal(graph.edges, graphNodes(graph));
      expect(traversal.accountLeft(ref.id).get(leaf.id)).toBe(expected);
    }
  });

  it('passes model-scoped values through references whose subgraph has no accounts column', () => {
    const base = input(localReading());
    const owner = { id: 'local-owner', name: 'Local owner', strategy: 'weighted', sources: [local] } satisfies ModelGroupSourceRoute;
    const spark = { ...local, model: 'gpt-5.3-codex-spark' };
    const child = { ...route, id: 'local-spark', candidates: [spark], parent: { id: owner.id, name: owner.name, model: spark.model } };
    const graph = buildRelationGraph({
      ...base, userRoutes: [{ ...route, candidates: [{ ...spark, merged: { id: owner.id, model: spark.model } }, remote] }],
      providerRoutes: [{ route: owner, children: [child] }],
    });
    const ref = graph.groups[0]!.sources.find(node => node.merged?.id === owner.id)!;
    const leaf = graph.accounts.find(node => node.name === 'local@example.com')!;
    const traversal = createRelationGraphTraversal(graph.edges, graphNodes(graph));
    expect(traversal.accountLeft(ref.id).get(leaf.id)).toBe(25);
  });
});

it.each(['Ultra', 'Max'])('weights the canonical Max 20x tier instead of the %s display name', (planDisplayName) => {
  const providerId = 'anthropic';
  const graph = buildRelationGraph({
    userRoutes: [{ id: 'r', name: 'Route', strategy: 'order', candidates: [{ agentKind: 'cc', providerId, model: 'opus' }] }],
    providerRoutes: [], standalone: [],
    pools: new Map([[providerId, { providerId, configured: true, strategy: 'expiring', accounts: [
      account('max', 100, 48 * HOUR, { planTier: 'max_20x', planDisplayName }),
      account('pro', 0, 48 * HOUR, { plan: 'Pro' }),
    ] }]]),
    remotePools: new Map(), shareQuota: new Map(), providerGroups: {}, providerName: () => 'Anthropic',
    providerIcon: () => null, payAsYouGo: () => false, decisions: [], liveQuota: new Map(), liveNames: new Map(),
    onOpenRoute: () => {}, providerOpener: null,
    namesOf: () => ({ provider: undefined, modelName: 'Opus', sourceName: 'Anthropic', sourceLabel: 'Anthropic', known: true, connected: true }), t, locale: 'en',
  });
  expect(graph.groups.flatMap((group) => group.routes).find((node) => node.id === routeBalanceKey('r'))?.left).toBe(9);
});

it.each([false, true])('counts each independent quota group of a verified plugin login once (reversed: %s)', (reversed) => {
  const providerId = 'acp-plugin:antigravity:agy';
  const now = Date.now();
  const windows = [
    { label: 'Claude · weekly', models: ['claude-opus-5-5', 'claude-sonnet-5'], remainingPercent: 100 },
    { label: 'Gemini · weekly', models: ['gemini-4-neon'], remainingPercent: 0 },
  ];
  const candidates = windows.flatMap((window) => window.models.map((model) => ({ agentKind: 'acp' as const, providerId, model })));
  const subscription = account('agy', 0, 48 * HOUR, {
    accountKey: 'verified-plugin',
    usage: { plugin: { updatedAt: now, windows: windows.map((window) => ({
      ...window, windowMinutes: 10_080, resetsAt: now + 48 * HOUR * 1000,
    })) } },
    capacity: ([['Claude', 100], ['Gemini', 900]] as const).map(([group, usd]) => ({
      poolKey: capacityGroupPoolKey(group), windowMinutes: 10_080, status: 'ready',
      fullUsd: usd, fullTokens: null, remainingUsd: null, remainingTokens: null,
      remainingPercent: null, currentWindowUsd: 0, currentWindowTokens: 0,
      cacheReadRatio: null, sampleCount: 1, observedDeltaPercent: 20, requiredDeltaPercent: 10, updatedAtMs: now,
    })),
  });
  const graph = buildRelationGraph({
    userRoutes: [{ id: 'r', name: 'Route', strategy: 'order', candidates: reversed ? candidates.reverse() : candidates }],
    providerRoutes: [], standalone: [],
    pools: new Map([[providerId, { providerId, configured: true, strategy: 'expiring', accounts: [subscription] }]]),
    remotePools: new Map(), shareQuota: new Map(), providerGroups: {}, providerName: () => 'Antigravity',
    providerIcon: () => null, payAsYouGo: () => false, decisions: [], liveQuota: new Map(), liveNames: new Map(),
    onOpenRoute: () => {}, providerOpener: null,
    namesOf: (candidate) => ({ provider: undefined, modelName: candidate.model, sourceName: 'Antigravity', sourceLabel: 'Antigravity', known: true, connected: true }), t, locale: 'en',
  });
  const route = graph.groups.flatMap((group) => group.routes).find((node) => node.id === routeBalanceKey('r'));
  expect(route?.left).toBe(10);
  expect(route?.poolSummary?.measuredMemberCount).toBe(2);
});

it.each([
  { kind: 'remote', models: ['gpt-5.3-codex-spark'], sparkUsed: 25, accountCount: 1, exhausted: false },
  { kind: 'remote', models: ['gpt-5.3-codex-spark'], sparkUsed: 100, accountCount: 1, exhausted: true },
  { kind: 'remote', models: ['gpt-5.3-codex', 'gpt-5.3-codex-spark'], sparkUsed: 25, accountCount: 1, exhausted: false },
  { kind: 'local model route', models: ['gpt-5.3-codex-spark'], sparkUsed: 25, accountCount: 2, exhausted: false },
  { kind: 'local model route', models: ['gpt-5.3-codex-spark'], sparkUsed: 100, accountCount: 1, exhausted: true },
  { kind: 'local provider route', models: ['gpt-5.3-codex', 'gpt-5.3-codex-spark'], sparkUsed: 25, accountCount: 2, exhausted: false },
  { kind: 'local provider route', models: ['gpt-5.3-codex-spark'], sparkUsed: 25, accountCount: 1, exhausted: false },
  { kind: 'local provider route', models: ['gpt-5.3-codex-spark'], sparkUsed: 100, accountCount: 1, exhausted: true },
  { kind: 'merged model route', models: ['gpt-5.3-codex-spark', 'gpt-5.3-codex'], sparkUsed: 100, accountCount: 1, exhausted: false },
])('checks the buckets used by a Codex route ($kind, $models, Spark used $sparkUsed%, $accountCount accounts)', ({ kind, models, sparkUsed, accountCount, exhausted }) => {
  const remote = kind === 'remote';
  const modelRoute = kind === 'local model route';
  const mergedRoute = kind === 'merged model route';
  const source = { providerId: 'openai', ...(remote ? { agentDeviceId: 'laptop' } : {}) };
  const route: ModelGroupSourceRoute = { id: 'openai-route', name: 'OpenAI', strategy: 'order', sources: [source] };
  const children: ModelGroupRoute[] = models.map((model) => ({
    id: model, name: model, strategy: 'order', parent: { id: route.id, name: route.name, model },
    candidates: [{ ...source, model, agentKind: 'codex' }],
  }));
  const resetsAt = nowSec() + HOUR;
  const now = Date.now();
  const quotaAccount = account(remote ? 'laptop-account' : 'local-one', 0, HOUR, {
    status: 'limited',
    usage: { codex: { credits: null, buckets: {
      codex: { limitId: 'codex', limitName: null, updatedAt: now, primary: { usedPercent: mergedRoute ? 25 : 100, resetsAt, windowMinutes: 300 }, secondary: null },
      spark: { limitId: 'spark', limitName: 'GPT-5.3-Codex-Spark', updatedAt: now, primary: { usedPercent: sparkUsed, resetsAt, windowMinutes: 300 }, secondary: null },
    } } },
  });
  const accounts = accountCount === 1 ? [quotaAccount] : [quotaAccount, { ...quotaAccount, id: 'local-two' }];
  const pool: SubscriptionPoolView = { providerId: 'openai', configured: true, strategy: 'expiring', accounts };
  const options: SourceOption[] = [{ ...source, key: modelGroupSourceKey(source), label: route.name, usable: true, ...(remote ? { remotePool: pool } : { pool }) }];
  const graph = buildRelationGraph({
    userRoutes: modelRoute ? [{ ...children[0]!, id: route.id, parent: undefined }]
      : mergedRoute ? [{
        id: 'merged-model',
        name: 'Merged model',
        strategy: 'order',
        candidates: [{ ...children[0]!.candidates[0]!, merged: { id: route.id, model: models[0]! } }],
      }]
        : [],
    providerRoutes: modelRoute ? [] : [{ route, children }], standalone: [],
    pools: new Map(remote ? [] : [['openai', pool]]), remotePools: new Map(remote ? [['laptop\u0000openai', pool]] : []),
    shareQuota: new Map(), providerGroups: {},
    providerName: () => route.name, providerIcon: () => null, payAsYouGo: () => false,
    decisions: [], liveQuota: new Map(), liveNames: new Map(), onOpenRoute: () => {}, providerOpener: null,
    namesOf: (candidate) => ({ provider: undefined, modelName: candidate.model, sourceName: route.name, sourceLabel: route.name, known: true, connected: true }),
    availability: {
      candidate: (route, candidate, context) => candidateStatus(route, candidate, options, new Map(), t, true, context),
      source: (source, context) => wholeSourceStatus(options, source, t, true, undefined, context),
    },
    t, locale: 'en',
  });
  const member = graph.groups.find((group) => group.key === (modelRoute ? 'model' : 'provider'))!.sources[0]!;
  const routeEdge = graph.edges.find((edge) => edge.from === routeBalanceKey(route.id) && edge.to === member.id)!;
  const accountEdges = graph.edges.filter((edge) => edge.from === member.id && graph.accounts.some((node) => edge.to === node.id));
  expect(accountEdges).toHaveLength(remote || accountCount > 1 ? accountCount : 0);
  if (exhausted || mergedRoute) expect(graph.nextQuotaResetAtMs).toBe(resetsAt * 1000);
  for (const edge of [routeEdge, ...accountEdges]) {
    if (exhausted) expect(edge.unavailable).toMatch(/^modelGroups\.settings\.quotaReset/);
    else expect(edge.unavailable).toBeUndefined();
  }
});

it.each([
  { latestPercent: 75, remoteKey: 'verified-plugin', expected: 75 },
  { latestPercent: 0, remoteKey: 'verified-plugin', expected: 0 },
  { latestPercent: 75, remoteKey: 'different-plugin-account', expected: 0 },
])('uses the reconciled plugin account for the displayed balance and incoming edge ($remoteKey, $latestPercent%)', ({ latestPercent, remoteKey, expected }) => {
  const providerId = 'acp-plugin:antigravity:agy';
  const candidate = { agentKind: 'acp', providerId, model: 'gemini-4-neon' } as const;
  const route: ModelGroupRoute = { id: 'plugin-quota', name: 'Plugin', strategy: 'order', candidates: [candidate] };
  const now = Date.now();
  const pluginPool = (id: string, accountKey: string, remainingPercent: number, updatedAt: number): SubscriptionPoolView => ({
    providerId, configured: true, strategy: 'expiring', accounts: [account(id, 0, HOUR, {
      accountKey,
      usage: { plugin: { updatedAt, windows: [{
        label: 'Gemini · weekly', models: [candidate.model], remainingPercent,
        windowMinutes: 10_080, resetsAt: now + HOUR * 1000,
      }] } },
    })],
  });
  const local = pluginPool('local', 'verified-plugin', 0, now - 1_000);
  const remote = pluginPool('remote', remoteKey, latestPercent, now);
  const options: SourceOption[] = [{ providerId, key: modelGroupSourceKey(candidate), label: 'Antigravity', usable: true, pool: local }];
  const graph = buildRelationGraph({
    userRoutes: [route], providerRoutes: [], standalone: [],
    pools: new Map([[providerId, local]]), remotePools: new Map([[`laptop\u0000${providerId}`, remote]]),
    shareQuota: new Map(), providerGroups: {}, providerName: () => 'Antigravity', providerIcon: () => null, payAsYouGo: () => false,
    decisions: [], liveQuota: new Map(), liveNames: new Map(), onOpenRoute: () => {}, providerOpener: null,
    namesOf: () => ({ provider: undefined, modelName: candidate.model, sourceName: 'Antigravity', sourceLabel: 'Antigravity', known: true, connected: true }),
    availability: {
      candidate: (route, candidate, context) => candidateStatus(route, candidate, options, new Map(), t, true, context),
      source: () => undefined,
    },
    t, locale: 'en',
  });
  const source = graph.groups.flatMap((group) => group.sources)[0]!;
  const edge = graph.edges.find((item) => item.to === source.id)!;
  expect(source.left).toBe(expected);
  if (expected > 0) expect(edge.unavailable).toBeUndefined();
  else expect(edge.unavailable).toMatch(/^modelGroups\.settings\.quotaReset/);
});

it('flags only quota that is about to reset unused: long windows within a day, never the 5-hour window', () => {
  const now = Date.now();
  expect(accountResetSoon(account('a', 50, 5 * HOUR), now)).toMatchObject({ level: 'crit', remaining: 50 });
  expect(accountResetSoon(account('a', 50, 20 * HOUR), now)).toMatchObject({ level: 'warn', remaining: 50 });
  expect(accountResetSoon(account('a', 50, 72 * HOUR), now)).toBeNull();
  expect(accountResetSoon(account('a', 99, 5 * HOUR), now)).toBeNull();
  expect(accountResetSoon(account('a', 92, 5 * HOUR), now)).toBeNull();
  expect(accountResetSoon(account('a', 85, 5 * HOUR), now)).toMatchObject({ level: 'crit', remaining: 15 });
  expect(accountResetSoon({ usage: { claude: { fiveHour: { utilization: 5, resetsAt: nowSec() + 600 } } } } as unknown as SubscriptionAccountView, now)).toBeNull();
});

it('gives a route the average of the accounts it uses and lists the ones about to reset unused, skipping paused accounts and switched-off sources', () => {
  const route: ModelGroupRoute = { id: 'main', name: 'Main', strategy: 'order',
    candidates: [{ agentKind: 'cc', providerId: 'anthropic', model: 'opus' }] };
  const pool = { providerId: 'anthropic', configured: true, strategy: 'expiring', accounts: [
    account('soon', 50, 5 * HOUR),
    account('fine', 20, 100 * HOUR),
    account('held', 50, 5 * HOUR, { paused: true }),
  ] } as unknown as SubscriptionPoolView;
  const namesOf = (() => ({ modelName: 'Opus', sourceName: 'Anthropic', sourceLabel: 'Anthropic', known: true, connected: true })) as unknown as CandidateNames;
  const input = (routes: ModelGroupRoute[]): RelationGraphInput => ({
    userRoutes: routes, providerRoutes: [], standalone: [], pools: new Map([['anthropic', pool]]), remotePools: new Map(), shareQuota: new Map(),
    providerGroups: {}, providerName: () => 'Anthropic', providerIcon: () => null, payAsYouGo: () => false, decisions: [],
    liveQuota: new Map(), liveNames: new Map(), onOpenRoute: () => {}, providerOpener: null, namesOf, t, locale: 'en',
  });
  const routeNode = (routes: ModelGroupRoute[]) => buildRelationGraph(input(routes)).groups
    .flatMap((group) => group.routes).find((node) => node.id === routeBalanceKey('main'))!;
  const merged = { ...input([]), providerRoutes: [{ route: { id: 'auto:anthropic', name: 'Anthropic', strategy: 'order' as const,
    sources: [{ providerId: 'anthropic' }] }, children: [route] }] };
  const source = buildRelationGraph({ ...merged, availability: { candidate: () => null, source: () => null } })
    .groups.flatMap(group => group.sources).find(node => node.candidate?.providerId === 'anthropic')!;
  const billingCell = (agents: Array<'pi' | 'cc'>) => buildRelationGraph({
    ...merged, pools: new Map(), payAsYouGo: (_id, agent) => agent === 'pi',
    providerRoutes: merged.providerRoutes.map(item => ({
      ...item, children: [{ ...route, candidates: agents.map(agentKind => ({ ...route.candidates[0]!, agentKind })) }],
    })),
  }).groups.flatMap(group => group.sources).find(node => node.candidate?.providerId === 'anthropic');
  expect(billingCell(['pi'])?.payg).toBe(true);
  expect(billingCell(['pi', 'cc'])?.payg).toBe(false);
  expect(billingCell(['cc', 'pi'])?.payg).toBe(false);

  expect(source.left).toBe(65);
  expect(source.usageCard?.details).toContainEqual(expect.stringContaining('modelGroups.overview.balance.off'));

  const node = routeNode([route]);
  expect(node.left).toBe(65);
  expect(node.resetSoon).toEqual([expect.objectContaining({ name: 'soon@example.com', level: 'crit', remaining: 50 })]);
  expect(node.usageCard?.expiring).toEqual(node.resetSoon);
  expect(node.usageCard?.notices ?? []).toEqual([]);
  expect(node.usageCard?.identity ?? '').not.toContain('average');

  const own = buildRelationGraph(input([route])).accounts.filter((cell) => cell.poolMembers?.length === 1);
  expect(own.length).toBeGreaterThan(0);
  for (const cell of own) expect(cell.poolMembers![0]!.id).toBe(cell.id);
  const weighted = computeWeightedQuotaPool(own.map((cell) => cell.poolMembers![0]!), Date.now())!;
  const balance = { name: 'Main', left: node.left ?? null, usageCard: node.usageCard ?? null, resetSoon: node.resetSoon ?? [], pool: weighted };
  const moved = { ...weighted, members: weighted.members.map((member, index) => (index === 0 ? { ...member, sharePercent: member.sharePercent + 1 } : member)) };
  expect(routeBalanceSignature({ ...balance, pool: moved })).not.toBe(routeBalanceSignature(balance));

  const off = routeNode([{ ...route, candidates: [{ ...route.candidates[0]!, off: true }] }]);
  expect(off.resetSoon ?? []).toEqual([]);
  expect(off.usageCard?.expiring ?? []).toEqual([]);
});

it('scopes account remaining, reset-soon, and share left percentages strictly to the selected model windows', () => {
  const now = Date.now();
  const fableAccount = account('a', 20, 72 * HOUR, {
    usage: {
      claude: {
        fiveHour: { utilization: 10, resetsAt: nowSec() + HOUR },
        sevenDay: { utilization: 20, resetsAt: nowSec() + 72 * HOUR },
        scoped: [
          { modelId: null, modelDisplayName: 'Fable', utilization: 100, resetsAt: nowSec() + 48 * HOUR },
        ],
      },
    },
  });
  expect(accountRemainingPercent(fableAccount.usage, now)).toBe(0);
  expect(accountRemainingPercent(fableAccount.usage, now, { id: 'claude-fable-5-2', displayName: 'Fable 5.2' })).toBe(0);
  expect(accountRemainingPercent(fableAccount.usage, now, { id: 'claude-opus-4-7', displayName: 'Opus 4.7' })).toBe(80);

  const reset = Math.floor(now / 1000);
  const fableExpiring = account('b', 20, 72 * HOUR, {
    usage: {
      claude: {
        fiveHour: { utilization: 10, resetsAt: reset + HOUR },
        sevenDay: { utilization: 20, resetsAt: reset + 72 * HOUR },
        scoped: [
          { modelId: null, modelDisplayName: 'Haiku', utilization: 20, resetsAt: reset },
          { modelId: null, modelDisplayName: 'Sonnet', utilization: 10, resetsAt: reset + 5 * HOUR },
          { modelId: null, modelDisplayName: 'Fable', utilization: 50, resetsAt: reset + 2 * HOUR },
        ],
      },
    },
  });
  const fableReminder = { level: 'crit', remaining: 50, resetsAt: reset + 2 * HOUR };
  expect(accountResetSoon(fableExpiring, now)).toEqual(fableReminder);
  expect(accountResetSoon(fableExpiring, now, { id: 'claude-fable-5-2', displayName: 'Fable 5.2' })).toEqual(fableReminder);
  expect(accountResetSoon(fableExpiring, now, { id: 'claude-opus-4-7', displayName: 'Opus 4.7' })).toBeNull();
  expect(accountResetSoon(fableExpiring, (reset + 2 * HOUR) * 1000)).toEqual({
    level: 'crit', remaining: 90, resetsAt: reset + 5 * HOUR,
  });

  const codexUsage = {
    codex: {
      buckets: {
        codex: { primary: { usedPercent: 30, resetsAt: nowSec() + HOUR }, secondary: { usedPercent: 20, resetsAt: nowSec() + 72 * HOUR } },
        spark: { limitName: 'GPT-5.3-Codex-Spark', primary: { usedPercent: 85, resetsAt: nowSec() + HOUR } },
      },
    },
  };
  expect(accountRemainingPercent(codexUsage, now, { id: 'chatgpt/gpt-5.3-codex-spark' })).toBe(15);
  expect(accountRemainingPercent(codexUsage, now, { id: 'gpt-5.4' })).toBe(70);

  const claudeHealthyTight = { claude: {
    fiveHour: { utilization: 95, resetsAt: nowSec() + HOUR },
    sevenDay: { utilization: 2, resetsAt: nowSec() + 6 * 24 * HOUR },
  } };
  const claudeBlocked = { claude: {
    fiveHour: { utilization: 100, resetsAt: nowSec() + HOUR },
    sevenDay: { utilization: 2, resetsAt: nowSec() + 6 * 24 * HOUR },
  } };
  expect(accountRemainingPercent(claudeHealthyTight, now)).toBe(98);
  expect(accountRemainingPercent(claudeBlocked, now)).toBe(0);
  const pluginHealthyAndBlocked = (shortRemaining: number) => ({
    plugin: {
      windows: [
        { label: 'Gemini Models · weekly', models: ['gemini-4-neon'], windowMinutes: 10080, remainingPercent: 98, resetsAt: now + 6 * 24 * 3600_000 },
        { label: '5h', windowMinutes: 300, remainingPercent: shortRemaining, resetsAt: now + 3 * 3600_000 },
      ],
    },
  });
  expect(accountRemainingPercent(pluginHealthyAndBlocked(93), now)).toBe(98);
  expect(accountRemainingPercent(pluginHealthyAndBlocked(0.4), now)).toBe(98);
  expect(accountRemainingPercent(pluginHealthyAndBlocked(0), now)).toBe(0);

  expect(shareAccountLeftPercent({
    state: 'ready',
    updatedAt: now,
    balance: null,
    windows: [
      { kind: 'session', label: '5h', remainingPercent: 40, resetsAt: now + HOUR * 1000, windowMinutes: 300 },
      { kind: 'week', label: '7d', remainingPercent: 95, resetsAt: now + 72 * HOUR * 1000, windowMinutes: 10080 },
    ],
  }, now)).toBe(95);
  expect(shareAccountLeftPercent({
    state: 'ready',
    updatedAt: now,
    balance: null,
    windows: [
      { kind: 'session', label: '5h', remainingPercent: 0.4, resetsAt: now + HOUR * 1000, windowMinutes: 300 },
      { kind: 'week', label: '7d', remainingPercent: 95, resetsAt: now + 72 * HOUR * 1000, windowMinutes: 10080 },
    ],
  }, now)).toBe(95);
  expect(shareAccountLeftPercent({
    state: 'ready',
    updatedAt: now,
    balance: null,
    windows: [
      { kind: 'session', label: '5h', remainingPercent: 0, resetsAt: now + HOUR * 1000, windowMinutes: 300 },
      { kind: 'week', label: '7d', remainingPercent: 95, resetsAt: now + 72 * HOUR * 1000, windowMinutes: 10080 },
    ],
  }, now)).toBe(0);

  const sharedAccount = {
    state: 'ready' as const,
    updatedAt: now,
    balance: null,
    windows: [
      { kind: 'session' as const, label: '5h', remainingPercent: 90, resetsAt: now + HOUR * 1000, windowMinutes: 300 },
      { kind: 'week' as const, label: '7d', remainingPercent: 80, resetsAt: now + 72 * HOUR * 1000, windowMinutes: 10080 },
      { kind: 'scoped' as const, label: 'Fable', remainingPercent: 0, resetsAt: now + 48 * HOUR * 1000, windowMinutes: 10080 },
    ],
  };
  expect(shareAccountLeftPercent(sharedAccount, now, { id: 'claude-fable-5-2', displayName: 'Fable 5.2' })).toBe(0);
  expect(shareAccountLeftPercent(sharedAccount, now, { id: 'claude-opus-4-7', displayName: 'Opus 4.7' })).toBe(80);
  expect(shareAccountLeftPercent(sharedAccount, now)).toBe(80);
  expect(shareAccountLeftPercent({ ...sharedAccount, windows: sharedAccount.windows.slice(2) }, now)).toBe(0);
});

it.each([['max-20x', 'max-20x', 50], ['max-20x', 'team', 17], [undefined, undefined, 50]])('weighs shared Claude accounts by the sent tiers %s and %s', (spent, fresh, left) => {
  const now = Date.now();
  const account = (remainingPercent: number, capacityTier?: string) => ({
    state: 'ready' as const, updatedAt: now, balance: null, ...(capacityTier ? { capacityTier } : {}),
    windows: [{ kind: 'week' as const, label: null, remainingPercent, resetsAt: now + 72 * HOUR * 1000, windowMinutes: 10_080 }],
  });
  const graph = buildRelationGraph({
    userRoutes: [], providerRoutes: [], standalone: [{ providerId: 'anthropic', agentDeviceId: 'share:seats', name: 'Shared Claude' }],
    pools: new Map(), remotePools: new Map(), providerGroups: {},
    shareQuota: new Map([['seats', { group: true, partial: false, accounts: [account(0, spent), account(100, fresh)] }]]),
    providerName: () => 'Claude', providerIcon: () => null, payAsYouGo: () => false,
    decisions: [], liveQuota: new Map(), liveNames: new Map(), onOpenRoute: () => {}, providerOpener: null,
    namesOf: (candidate) => ({ provider: undefined, modelName: candidate.model, sourceName: 'Claude', sourceLabel: 'Claude', known: true, connected: true }),
    t, locale: 'en',
  });
  expect(graph.groups.flatMap((group) => group.routes)[0]!.left).toBe(left);
});

it.each([false, true])('keeps short-only shared plugin quota separate from other cycles (reversed: %s)', (reversed) => {
  const now = Date.now();
  const windows = [
    { kind: 'week' as const, label: 'Gemini Models · weekly', remainingPercent: 80, resetsAt: now + 72 * HOUR * 1000, windowMinutes: 10_080 },
    { kind: 'session' as const, label: 'Gemini Models · 5h', remainingPercent: 2, resetsAt: now + HOUR * 1000, windowMinutes: 300 },
    { kind: 'session' as const, label: 'Claude Models · 1h', remainingPercent: 10, resetsAt: now + HOUR * 1000, windowMinutes: 60 },
  ];
  const account = { state: 'ready' as const, updatedAt: now, balance: null, windows: reversed ? [...windows].reverse() : windows };
  expect(shareAccountLeftPercent(account, now)).toBe(80);
  expect(shareAccountLeftPercent(account, now, { id: 'gemini-4-neon' })).toBe(80);
  expect(shareAccountLeftPercent(account, now, { id: 'claude-opus-4-6' })).toBe(10);
  const claudeShortSpent = {
    ...account,
    windows: windows.map((window) => (window.label === 'Claude Models · 1h' ? { ...window, remainingPercent: 0 } : window)),
  };
  expect(shareAccountLeftPercent(claudeShortSpent, now)).toBe(80);
  expect(shareAccountLeftPercent(claudeShortSpent, now, { id: 'gemini-4-neon' })).toBe(80);
  expect(shareAccountLeftPercent(claudeShortSpent, now, { id: 'claude-opus-4-6' })).toBe(0);
});

it('shareAccountLeftPercent matches explicit window.models before label heuristics', () => {
  const now = Date.now();
  const account = {
    state: 'ready' as const,
    updatedAt: now,
    balance: null,
    windows: [
      { kind: 'week' as const, label: 'Weekly', remainingPercent: 92, resetsAt: now + 72 * HOUR * 1000, windowMinutes: 10_080, models: ['MODEL_PLACEHOLDER_M37'] },
      { kind: 'week' as const, label: 'Weekly', remainingPercent: 0, resetsAt: now + 24 * HOUR * 1000, windowMinutes: 10_080, models: ['claude-sonnet-4-6'] },
    ],
  };
  expect(shareAccountLeftPercent(account, now, { id: 'MODEL_PLACEHOLDER_M37', displayName: 'Gemini 3.1 Pro' })).toBe(92);
  expect(shareAccountLeftPercent(account, now, { id: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6' })).toBe(0);

  const subsetShortShare = {
    state: 'ready' as const,
    updatedAt: now,
    balance: null,
    windows: [
      { kind: 'session' as const, label: 'Gemini Models · 5 小时', remainingPercent: 0, resetsAt: now + 2 * HOUR * 1000, windowMinutes: 300, models: ['gemini-3.1-pro-high'] },
      { kind: 'session' as const, label: 'Gemini Models · 5 小时', remainingPercent: 100, resetsAt: now + 3 * HOUR * 1000, windowMinutes: 300, models: ['gemini-3-flash'] },
      { kind: 'week' as const, label: 'Gemini Models · 周限', remainingPercent: 8, resetsAt: now + 41 * HOUR * 1000, windowMinutes: 10_080, models: ['gemini-3.1-pro-high', 'gemini-3-flash'] },
      { kind: 'week' as const, label: 'Claude and GPT models · 周限', remainingPercent: 0, resetsAt: now + 154 * HOUR * 1000, windowMinutes: 10_080, models: ['claude-opus-4-6-thinking'] },
    ],
  };
  expect(shareAccountLeftPercent(subsetShortShare, now)).toBe(8);
  expect(shareAccountLeftPercent(subsetShortShare, now, { id: 'gemini-3.1-pro-high' })).toBe(0);
  expect(shareAccountLeftPercent(subsetShortShare, now, { id: 'gemini-3-flash' })).toBe(8);
  expect(shareAccountLeftPercent(subsetShortShare, now, { id: 'claude-opus-4-6-thinking' })).toBe(0);

  const multiModelShareId = 'share-pro-blocked';
  const multiModelShareDevice = `share:${multiModelShareId}`;
  const agyProviderId = 'acp-plugin:_root__cindy-antigravity-acp:agy';
  const multiModelGraph = buildRelationGraph({
    userRoutes: [],
    providerRoutes: [{
      route: {
        id: 'auto:antigravity',
        name: 'Google Gemini',
        strategy: 'expiring',
        auto: true,
        sources: [{ providerId: agyProviderId, agentDeviceId: multiModelShareDevice }],
      },
      children: [
        {
          id: 'auto:antigravity:pro-high',
          name: 'Gemini 3.1 Pro High',
          strategy: 'expiring',
          parent: { id: 'auto:antigravity', name: 'Google Gemini', model: 'gemini-3.1-pro-high' },
          candidates: [{ agentKind: 'acp', providerId: agyProviderId, agentDeviceId: multiModelShareDevice, model: 'gemini-3.1-pro-high' }],
        },
        {
          id: 'auto:antigravity:pro-low',
          name: 'Gemini 3.1 Pro Low',
          strategy: 'expiring',
          parent: { id: 'auto:antigravity', name: 'Google Gemini', model: 'gemini-3.1-pro-low' },
          candidates: [{ agentKind: 'acp', providerId: agyProviderId, agentDeviceId: multiModelShareDevice, model: 'gemini-3.1-pro-low' }],
        },
      ],
    }],
    standalone: [],
    pools: new Map(),
    remotePools: new Map(),
    shareQuota: new Map([[multiModelShareId, {
      group: false,
      accounts: [{
        state: 'ready',
        updatedAt: now,
        balance: null,
        windows: [
          { kind: 'session', label: 'Gemini Models · 5h', remainingPercent: 0, resetsAt: now + 2 * HOUR * 1000, windowMinutes: 300, models: ['gemini-3.1-pro-high'] },
          { kind: 'session', label: 'Gemini Models · 5h', remainingPercent: 0, resetsAt: now + 2 * HOUR * 1000, windowMinutes: 300, models: ['gemini-3.1-pro-low'] },
          { kind: 'session', label: 'Gemini Models · 5h', remainingPercent: 100, resetsAt: now + 3 * HOUR * 1000, windowMinutes: 300, models: ['gemini-3-flash'] },
          { kind: 'week', label: 'Gemini Models · weekly', remainingPercent: 8, resetsAt: now + 41 * HOUR * 1000, windowMinutes: 10_080, models: ['gemini-3.1-pro-high', 'gemini-3.1-pro-low', 'gemini-3-flash'] },
        ],
      }],
    }]]),
    providerGroups: {},
    providerName: () => 'Google Gemini',
    providerIcon: () => null,
    payAsYouGo: () => false,
    decisions: [],
    liveQuota: new Map(),
    liveNames: new Map(),
    onOpenRoute: () => {},
    providerOpener: null,
    namesOf: ((candidate: { model: string; providerId: string }) => ({
      provider: undefined,
      pluginEngine: { providerId: candidate.providerId, name: 'Google Gemini', harnessBrand: 'antigravity' },
      modelName: candidate.model,
      sourceName: 'Google Gemini',
      sourceLabel: 'Google Gemini · Shared',
      location: 'Shared',
      known: true,
      connected: true,
    })) as unknown as CandidateNames,
    t,
    locale: 'en',
  });
  expect(multiModelGraph.groups.find((group) => group.key === 'provider')?.routes[0]?.left).toBe(0);
});

it('useSelectionBalance scopes expanded merged routes strictly to that model and its serving members', () => {
  const anthropicA = account('acc-a', 20, 72 * HOUR, {
    identity: 'a@anthropic.test',
    usage: {
      claude: {
        fiveHour: { utilization: 10, resetsAt: nowSec() + HOUR },
        sevenDay: { utilization: 20, resetsAt: nowSec() + 72 * HOUR },
        scoped: [{ modelId: null, modelDisplayName: 'Fable', utilization: 100, resetsAt: nowSec() + 48 * HOUR }],
      },
    },
  });
  const anthropicB = account('acc-b', 30, 72 * HOUR, {
    identity: 'b@anthropic.test',
    usage: {
      claude: {
        fiveHour: { utilization: 15, resetsAt: nowSec() + HOUR },
        sevenDay: { utilization: 30, resetsAt: nowSec() + 72 * HOUR },
        scoped: [{ modelId: null, modelDisplayName: 'Fable', utilization: 80, resetsAt: nowSec() + 48 * HOUR }],
      },
    },
  });
  const agyAccount = {
    id: 'agy-1', identity: 'agy@example.com', paused: false, limit: 4, weight: 1, directory: 'agy', status: 'ready', running: 0,
    usage: {
      plugin: {
        windows: [
          { label: 'Claude', remainingPercent: 42, resetsAt: Date.now() + 4 * HOUR * 1000, models: ['claude-opus-4-7-thinking'] },
          { label: 'Gemini', remainingPercent: 10, resetsAt: Date.now() + 4 * HOUR * 1000, models: ['gemini-3-pro'] },
        ],
      },
    },
  } as unknown as SubscriptionAccountView;

  const otherAgyAccount = (id: string): SubscriptionAccountView => ({
    ...agyAccount,
    id,
    identity: id + '@example.com',
    usage: { plugin: { updatedAt: Date.now(), windows: [
      { label: 'Claude', remainingPercent: 94, resetsAt: Date.now() + 4 * HOUR * 1000, windowMinutes: 10080, models: ['claude-opus-4-7-thinking'] },
    ] } },
  });

  mockState.providers = [
    { id: 'anthropic', name: 'Anthropic', connected: true, subscriptionAccountPool: 'anthropic' },
  ];
  mockState.engines = [
    { key: 'antigravity', providerId: 'acp-plugin:antigravity:agy', name: 'Antigravity', accounts: true },
  ];
  mockState.pools = new Map<string, SubscriptionPoolView>([
    ['anthropic', { providerId: 'anthropic', configured: true, strategy: 'expiring', accounts: [anthropicA, anthropicB] } as unknown as SubscriptionPoolView],
    ['acp-plugin:antigravity:agy', { providerId: 'acp-plugin:antigravity:agy', configured: true, strategy: 'expiring', accounts: [agyAccount, otherAgyAccount('agy-off'), otherAgyAccount('agy-not-in-model')] } as unknown as SubscriptionPoolView],
  ]);

  const sourceRoute: ModelGroupSourceRoute = {
    id: 'auto:anthropic',
    name: 'Anthropic',
    strategy: 'expiring',
    auto: true,
    sources: [
      { providerId: 'anthropic', accountId: 'acc-a' },
      { providerId: 'anthropic', accountId: 'acc-b' },
      { providerId: 'acp-plugin:antigravity:agy', accountId: 'agy-1' },
      { providerId: 'acp-plugin:antigravity:agy', accountId: 'agy-off', off: true },
      { providerId: 'acp-plugin:antigravity:agy', accountId: 'agy-not-in-model' },
    ],
  };
  const fableRoute: ModelGroupRoute = {
    id: 'src:fable',
    name: 'Fable 5.2',
    strategy: 'expiring',
    parent: { id: 'auto:anthropic', name: 'Anthropic', model: 'claude-fable-5-2' },
    candidates: [
      { agentKind: 'cc', providerId: 'anthropic', accountId: 'acc-a', model: 'claude-fable-5-2' },
      { agentKind: 'cc', providerId: 'anthropic', accountId: 'acc-b', model: 'claude-fable-5-2' },
    ],
  };
  const opusRoute: ModelGroupRoute = {
    id: 'src:opus',
    name: 'Opus 4.7',
    strategy: 'expiring',
    parent: { id: 'auto:anthropic', name: 'Anthropic', model: 'claude-opus-4-7' },
    candidates: [
      { agentKind: 'cc', providerId: 'anthropic', accountId: 'acc-a', model: 'claude-opus-4-7' },
      { agentKind: 'cc', providerId: 'anthropic', accountId: 'acc-b', model: 'claude-opus-4-7' },
      { agentKind: 'acp', providerId: 'acp-plugin:antigravity:agy', accountId: 'agy-1', model: 'claude-opus-4-7-thinking' },
      { agentKind: 'acp', providerId: 'acp-plugin:antigravity:agy', accountId: 'agy-off', model: 'claude-opus-4-7-thinking', off: true },
    ],
  };
  const customWithMerged: ModelGroupRoute = {
    id: 'custom:fable',
    name: '主写代码',
    strategy: 'order',
    candidates: [
      {
        agentKind: 'cc',
        providerId: 'anthropic',
        accountId: 'acc-a',
        model: 'claude-fable-5-2',
        merged: { id: 'auto:anthropic', model: 'claude-fable-5-2' },
      },
    ],
  };
  const config: ModelGroupsConfig = {
    routes: [fableRoute, opusRoute, customWithMerged],
    sourceRoutes: [sourceRoute],
  };

  const fable = renderHook(() => useSelectionBalance(config, {
    routeId: 'src:fable',
    providerId: 'anthropic',
    modelId: 'claude-fable-5-2',
    modelName: 'Fable 5.2',
  }));
  expect(fable.result.current?.name).toBe('Fable 5.2 · Anthropic');
  expect(fable.result.current?.left).toBe(10);
  expect(fable.result.current?.usageCard?.windows.map((w) => [w.title, Math.round(100 - w.window.utilization)])).toEqual([
    ['a@anthropic.test', 0],
    ['b@anthropic.test', 20],
  ]);

  const opus = renderHook(() => useSelectionBalance(config, {
    routeId: 'src:opus',
    providerId: 'anthropic',
    modelId: 'claude-opus-4-7',
    modelName: 'Opus 4.7',
  }));
  expect(opus.result.current?.name).toBe('Opus 4.7 · Anthropic');
  expect(opus.result.current?.left).toBe(64);
  expect(opus.result.current?.usageCard?.windows.map((w) => [w.title, Math.round(100 - w.window.utilization)])).toEqual([
    ['Anthropic', 75],
    ['Antigravity', 42],
  ]);
  expect(opus.result.current?.usageCard?.expiring ?? []).toEqual([]);

  const custom = renderHook(() => useSelectionBalance(config, { routeId: 'custom:fable', providerId: 'anthropic' }));
  expect(custom.result.current?.left).toBe(10);
  const customOpus: ModelGroupRoute = {
    ...customWithMerged,
    id: 'custom:opus',
    candidates: [{ ...opusRoute.candidates[0]!, merged: { id: sourceRoute.id, model: 'claude-opus-4-7' } }],
  };
  const customOpusBalance = renderHook(() => useSelectionBalance(
    { ...config, routes: [...config.routes, customOpus] }, { routeId: customOpus.id, providerId: 'anthropic' },
  ));
  expect(customOpusBalance.result.current?.left).toBe(64);
  expect(customOpusBalance.result.current?.usageCard?.expiring ?? []).toEqual([]);

  const standaloneOpus = renderHook(() => useSelectionBalance(config, {
    routeId: null,
    providerId: 'anthropic',
    modelId: 'claude-opus-4-7',
    modelName: 'Opus 4.7',
  }));
  expect(standaloneOpus.result.current?.name).toBe('Opus 4.7 · Anthropic');
  expect(standaloneOpus.result.current?.left).toBe(75);

  const standaloneFable = renderHook(() => useSelectionBalance(config, {
    routeId: null,
    providerId: 'anthropic',
    modelId: 'claude-fable-5-2',
    modelName: 'Fable 5.2',
  }));
  expect(standaloneFable.result.current?.name).toBe('Fable 5.2 · Anthropic');
  expect(standaloneFable.result.current?.left).toBe(10);

  const singleFableConfig: ModelGroupsConfig = {
    routes: [{
      ...fableRoute,
      candidates: [{ agentKind: 'cc', providerId: 'anthropic', accountId: 'acc-a', model: 'claude-fable-5-2' }],
    }],
    sourceRoutes: [{
      ...sourceRoute,
      sources: [
        { providerId: 'anthropic', accountId: 'acc-a' },
        { providerId: 'acp-plugin:antigravity:agy', sameModelsOnly: true },
      ],
    }],
  };
  const singleFable = renderHook(() => useSelectionBalance(singleFableConfig, {
    routeId: 'src:fable',
    providerId: 'anthropic',
    modelId: 'claude-fable-5-2',
    modelName: 'Fable 5.2',
  }));
  expect(singleFable.result.current).toBeNull();
});

it('draws shared plugin engine accounts, scoped quota, and standalone shared plugin engine nodes in buildRelationGraph', () => {
  const now = Date.now();
  const shareMultiBareId = 'friend-agy-multi';
  const shareSingleBareId = 'friend-agy-single';
  const shareMultiId = `share:${shareMultiBareId}`;
  const shareSingleId = `share:${shareSingleBareId}`;
  const pluginProviderId = 'acp-plugin:_root__cindy-antigravity-acp:agy';
  const sharedMultiQuota = {
    group: false,
    accounts: [
      {
        state: 'ready' as const,
        updatedAt: now,
        balance: null,
        windows: [
          { kind: 'week' as const, label: 'Claude and GPT models · weekly', remainingPercent: 80, resetsAt: now + 4 * HOUR * 1000, windowMinutes: 10_080 },
          { kind: 'session' as const, label: 'Gemini Models · 5h', remainingPercent: 10, resetsAt: now + 4 * HOUR * 1000, windowMinutes: 300 },
        ],
      },
      {
        state: 'ready' as const,
        updatedAt: now,
        balance: null,
        windows: [
          { kind: 'scoped' as const, label: 'Claude', remainingPercent: 40, resetsAt: now + 4 * HOUR * 1000, windowMinutes: 300 },
          { kind: 'scoped' as const, label: 'Gemini', remainingPercent: 30, resetsAt: now + 4 * HOUR * 1000, windowMinutes: 300 },
        ],
      },
    ],
  };
  const sharedSingleQuota = {
    group: false,
    accounts: [
      {
        state: 'ready' as const,
        updatedAt: now,
        balance: null,
        windows: [
          { kind: 'scoped' as const, label: 'Claude', remainingPercent: 64, resetsAt: now + 4 * HOUR * 1000, windowMinutes: 300 },
        ],
      },
    ],
  };
  const route: ModelGroupRoute = {
    id: 'custom:shared-acp',
    name: 'Shared Opus',
    strategy: 'order',
    candidates: [
      { agentKind: 'acp', providerId: pluginProviderId, agentDeviceId: shareMultiId, model: 'claude-opus-4-7-thinking' },
    ],
  };
  const opened: Array<{ providerId: string; agentDeviceId?: string }> = [];
  const namesOf = ((candidate: { providerId: string; agentDeviceId?: string; model: string }) => ({
    modelName: candidate.model,
    sourceName: 'Antigravity',
    sourceLabel: 'Antigravity · 来自朋友',
    location: '来自朋友',
    known: true,
    connected: true,
  })) as unknown as CandidateNames;

  const input: RelationGraphInput = {
    userRoutes: [route],
    providerRoutes: [],
    standalone: [
      {
        providerId: pluginProviderId,
        agentDeviceId: shareMultiId,
        name: 'Antigravity',
        location: '来自朋友（双账号）',
      },
      {
        providerId: pluginProviderId,
        agentDeviceId: shareSingleId,
        name: 'Antigravity',
        location: '来自朋友（单账号）',
      },
    ],
    pools: new Map(),
    remotePools: new Map(),
    shareQuota: new Map([
      [shareMultiBareId, sharedMultiQuota],
      [shareSingleBareId, sharedSingleQuota],
    ]),
    providerGroups: {},
    providerName: () => 'Antigravity',
    providerIcon: () => null,
    payAsYouGo: () => false,
    decisions: [],
    liveQuota: new Map(),
    liveNames: new Map(),
    onOpenRoute: () => {},
    providerOpener: (source) => () => opened.push({ providerId: source.providerId, agentDeviceId: source.agentDeviceId }),
    namesOf,
    t,
    locale: 'en',
  };
  const graph = buildRelationGraph(input);

  const allRoutes = graph.groups.flatMap((g) => g.routes);
  const routeNode = allRoutes.find((n) => n.id === routeBalanceKey('custom:shared-acp'))!;
  expect(routeNode.left).toBe(60);
  const shareAccountNodes = graph.accounts.filter((a) => a.id.startsWith(`account:${shareMultiId}\u0000${pluginProviderId}\u0000#`));
  expect(shareAccountNodes).toHaveLength(2);
  const standaloneMulti = allRoutes.find((n) => n.id === `route:standalone\u0000${shareMultiId}\u0000${pluginProviderId}`)!;
  expect(standaloneMulti).toBeTruthy();
  expect(standaloneMulti.left).toBe(20);
  const standaloneSingle = allRoutes.find((n) => n.id === `route:standalone\u0000${shareSingleId}\u0000${pluginProviderId}`)!;
  expect(standaloneSingle).toBeTruthy();
  expect(standaloneSingle.left).toBeNull();
  expect(standaloneSingle.usageCard?.windows).toEqual([]);
  const scoped = buildRelationGraph({ ...input, userRoutes: [], scopedModel: { id: 'claude-opus-4-7-thinking' } });
  const scopedMulti = scoped.groups.flatMap((group) => group.routes).find((node) => node.id === standaloneMulti.id);
  expect(scopedMulti?.left).toBe(60);
  expect(scoped.groups.flatMap((group) => group.routes).find((node) => node.id === standaloneSingle.id)?.left).toBe(64);
  const claudeOnly = buildRelationGraph({
    ...input,
    shareQuota: new Map([
      [shareMultiBareId, { ...sharedMultiQuota, accounts: [sharedSingleQuota.accounts[0]!, sharedSingleQuota.accounts[0]!] }],
      [shareSingleBareId, sharedSingleQuota],
    ]),
  });
  const emptyMulti = claudeOnly.groups.flatMap((group) => group.routes).find((node) => node.id === standaloneMulti.id)!;
  expect(emptyMulti.left).toBeNull();
  expect(emptyMulti.scopedLeft).toEqual({});
  expect(emptyMulti.usageCard?.windows).toEqual([]);
  expect(emptyMulti.resetSoon).toBeUndefined();
  const geminiRoute: ModelGroupSourceRoute = {
    id: 'auto:antigravity', name: 'Google Gemini', strategy: 'expiring',
    sources: [{ providerId: pluginProviderId, agentDeviceId: shareSingleId }],
  };
  const geminiChild: ModelGroupRoute = {
    id: 'auto:antigravity:gemini', name: 'Gemini', strategy: 'expiring',
    parent: { id: geminiRoute.id, name: geminiRoute.name, model: 'gemini-4-neon' },
    candidates: [{ agentKind: 'acp', providerId: pluginProviderId, agentDeviceId: shareSingleId, model: 'gemini-4-neon' }],
  };
  const claudeOnlyWindow = { kind: 'week' as const, label: 'Claude and GPT models · weekly', remainingPercent: 0, resetsAt: now + 3 * HOUR * 1000, windowMinutes: 10_080 };
  const opaqueGeminiWindow = { kind: 'week' as const, label: 'Gemini Models · weekly', models: ['MODEL_PLACEHOLDER_M37'], remainingPercent: 72, resetsAt: now + 48 * HOUR * 1000, windowMinutes: 10_080 };
  for (const geminiWindows of [[], [opaqueGeminiWindow], [{ ...opaqueGeminiWindow, resetsAt: now - 1 }]]) {
    const shareGraph = buildRelationGraph({
      ...input, userRoutes: [], standalone: [], providerRoutes: [{ route: geminiRoute, children: [geminiChild] }],
      shareQuota: new Map([[shareSingleBareId, { ...sharedSingleQuota, accounts: [{ ...sharedSingleQuota.accounts[0]!, windows: [claudeOnlyWindow, ...geminiWindows] }] }]]),
    });
    const source = shareGraph.groups.find((group) => group.key === 'provider')!.sources[0]!;
    const hasLiveGemini = geminiWindows.some((window) => window.resetsAt > now);
    expect(source.left).toBe(hasLiveGemini ? 72 : null);
    expect(source.usageCard?.windows).toEqual(hasLiveGemini ? [expect.objectContaining({ title: opaqueGeminiWindow.label, window: { utilization: 28, resetsAt: opaqueGeminiWindow.resetsAt / 1000 } })] : []);
    expect(source.poolMembers?.flatMap((member) => member.windows ?? []).map((window) => window.label)).toEqual(hasLiveGemini ? [opaqueGeminiWindow.label] : []);
    expect(source.resetSoon ?? []).toEqual([]);
    expect(source.poolSummary?.recovery.waves.map((wave) => wave.atMs) ?? []).not.toContain(claudeOnlyWindow.resetsAt);
  }
  const sharedWindow = { kind: 'week' as const, label: 'Claude and GPT models · weekly', remainingPercent: 80, resetsAt: now + 2 * HOUR * 1000, windowMinutes: 10_080 };
  const local = account('local', 20, 48 * HOUR, { usage: { plugin: { updatedAt: now, windows: [
    { label: sharedWindow.label, remainingPercent: 80, windowMinutes: 10_080, resetsAt: now + 48 * HOUR * 1000 },
    { label: 'Claude and GPT models · 5h', remainingPercent: 25, windowMinutes: 300, resetsAt: now + HOUR * 1000 },
  ] } } });
  const mixedRoute = buildRelationGraph({
    ...input, standalone: [], userRoutes: [{ ...route, candidates: [
      { ...route.candidates[0]!, agentDeviceId: shareSingleId },
      { ...route.candidates[0]!, agentDeviceId: undefined },
    ] }],
    pools: new Map([[pluginProviderId, { providerId: pluginProviderId, configured: true, strategy: 'expiring', accounts: [local] }]]),
    shareQuota: new Map([[shareSingleBareId, { ...sharedSingleQuota, accounts: [{ ...sharedSingleQuota.accounts[0]!, windows: [
      sharedWindow,
      { ...sharedWindow, kind: 'session', label: 'Claude and GPT models · 5h', remainingPercent: 25, windowMinutes: 300 },
      { ...sharedWindow, label: 'Gemini Models · weekly', remainingPercent: 0 },
    ] }] }]]),
  }).groups.flatMap((group) => group.routes).find((node) => node.id === routeBalanceKey(route.id));
  expect(mixedRoute?.left).toBe(80);
  expect(mixedRoute?.poolSummary?.recovery.nextWave).toMatchObject({ atMs: sharedWindow.resetsAt, projectedPercent: 90 });
  standaloneSingle.open?.();
  expect(opened).toEqual([{ providerId: pluginProviderId, agentDeviceId: shareSingleId }]);
});

it('scopes merged model reference edges, source counts, and hover highlights strictly to members supporting that model', () => {
  const agyProviderId = 'acp-plugin:antigravity:agy';
  const anthropicA = account('sub1', 20, 72 * HOUR, {
    identity: 'sub1@huang.co',
    usage: {
      claude: {
        fiveHour: { utilization: 10, resetsAt: nowSec() + HOUR },
        sevenDay: { utilization: 20, resetsAt: nowSec() + 72 * HOUR },
        scoped: [{ modelId: null, modelDisplayName: 'Fable', utilization: 100, resetsAt: nowSec() + 48 * HOUR }],
      },
    },
  });
  const anthropicB = account('sub3', 30, 72 * HOUR, {
    identity: 'sub3@huang.co',
    usage: {
      claude: {
        fiveHour: { utilization: 15, resetsAt: nowSec() + HOUR },
        sevenDay: { utilization: 30, resetsAt: nowSec() + 72 * HOUR },
        scoped: [{ modelId: null, modelDisplayName: 'Fable', utilization: 100, resetsAt: nowSec() + 48 * HOUR }],
      },
    },
  });
  const agyAccount = {
    id: 'agy-1', identity: 'sub1@huang.co', paused: false, limit: 4, weight: 1, directory: 'agy', status: 'ready', running: 0,
    usage: {
      plugin: {
        windows: [
          { label: 'Claude', remainingPercent: 62, resetsAt: Date.now() + 4 * HOUR * 1000, models: ['claude-opus-5-5'] },
          { label: 'Gemini', remainingPercent: 40, resetsAt: Date.now() + 4 * HOUR * 1000, models: ['gemini-3-pro'] },
        ],
      },
    },
  } as unknown as SubscriptionAccountView;
  const agyAccount2 = {
    ...agyAccount,
    id: 'agy-2',
    identity: 'sub2@huang.co',
  } as unknown as SubscriptionAccountView;

  const sourceRoute: ModelGroupSourceRoute = {
    id: 'auto:anthropic',
    name: 'Anthropic',
    strategy: 'expiring',
    auto: true,
    sources: [
      { providerId: 'anthropic', accountId: 'sub1' },
      { providerId: 'anthropic', accountId: 'sub3' },
      { providerId: 'anthropic', agentDeviceId: 'mini' },
      { providerId: agyProviderId, sameModelsOnly: true },
    ],
  };
  const fableChild: ModelGroupRoute = {
    id: 'src:fable',
    name: 'Fable 5.2',
    strategy: 'expiring',
    parent: { id: 'auto:anthropic', name: 'Anthropic', model: 'claude-fable-5-2' },
    candidates: [
      { agentKind: 'cc', providerId: 'anthropic', accountId: 'sub1', model: 'claude-fable-5-2' },
      { agentKind: 'cc', providerId: 'anthropic', accountId: 'sub3', model: 'claude-fable-5-2' },
      { agentKind: 'cc', providerId: 'anthropic', agentDeviceId: 'mini', model: 'claude-fable-5-2' },
    ],
  };
  const opusChild: ModelGroupRoute = {
    id: 'src:opus',
    name: 'Opus 5.5',
    strategy: 'expiring',
    parent: { id: 'auto:anthropic', name: 'Anthropic', model: 'claude-opus-5-5' },
    candidates: [
      { agentKind: 'cc', providerId: 'anthropic', accountId: 'sub1', model: 'claude-opus-5-5' },
      { agentKind: 'cc', providerId: 'anthropic', accountId: 'sub3', model: 'claude-opus-5-5' },
      { agentKind: 'cc', providerId: 'anthropic', agentDeviceId: 'mini', model: 'claude-opus-5-5' },
      { agentKind: 'acp', providerId: agyProviderId, model: 'claude-opus-5-5' },
    ],
  };
  const topAesthetic: ModelGroupRoute = {
    id: 'top',
    name: '顶级审美',
    strategy: 'order',
    candidates: [
      { agentKind: 'cc', providerId: 'anthropic', accountId: 'sub1', model: 'claude-fable-5-2', merged: { id: 'auto:anthropic', model: 'claude-fable-5-2' } },
    ],
  };
  const dailyWork: ModelGroupRoute = {
    id: 'work',
    name: '工作主力',
    strategy: 'order',
    candidates: [
      { agentKind: 'cc', providerId: 'anthropic', accountId: 'sub1', model: 'claude-opus-5-5', merged: { id: 'auto:anthropic', model: 'claude-opus-5-5' } },
    ],
  };
  const namesOf = ((candidate: { model: string; providerId: string; agentDeviceId?: string }) => ({
    modelName: candidate.model === 'claude-fable-5-2' ? 'Fable 5.2' : 'Opus 5.5',
    sourceName: candidate.providerId === agyProviderId ? 'Antigravity' : 'Anthropic',
    sourceLabel: candidate.providerId === agyProviderId ? 'Antigravity' : 'Anthropic',
    ...(candidate.agentDeviceId ? { location: 'Mac mini' } : {}),
    known: true,
    connected: true,
  })) as unknown as CandidateNames;

  const graph = buildRelationGraph({
    userRoutes: [topAesthetic, dailyWork],
    providerRoutes: [{ route: sourceRoute, children: [fableChild, opusChild] }],
    standalone: [],
    pools: new Map<string, SubscriptionPoolView>([
      ['anthropic', { providerId: 'anthropic', configured: true, strategy: 'expiring', accounts: [anthropicA, anthropicB] } as unknown as SubscriptionPoolView],
      [agyProviderId, { providerId: agyProviderId, configured: true, strategy: 'expiring', accounts: [agyAccount, agyAccount2] } as unknown as SubscriptionPoolView],
    ]),
    remotePools: new Map<string, SubscriptionPoolView>([
      ['mini\u0000anthropic', { providerId: 'anthropic', configured: true, strategy: 'expiring', accounts: [account('sub2', 20, 72 * HOUR, { identity: 'sub2@huang.co' })] } as unknown as SubscriptionPoolView],
    ]),
    shareQuota: new Map(),
    providerGroups: {},
    providerName: (id) => (id === agyProviderId ? 'Antigravity' : 'Anthropic'),
    providerIcon: () => null,
    payAsYouGo: () => false,
    decisions: [],
    liveQuota: new Map(),
    liveNames: new Map(),
    onOpenRoute: () => {},
    providerOpener: null,
    namesOf,
    t,
    locale: 'en',
  });

  const modelSources = graph.groups.find((group) => group.key === 'model')!.sources;
  const providerSources = graph.groups.find((group) => group.key === 'provider')!.sources;
  const fableRef = modelSources.find((node) => node.name === 'Fable 5.2 · Anthropic')!;
  const opusRef = modelSources.find((node) => node.name === 'Opus 5.5 · Anthropic')!;
  const agyMember = providerSources.find((node) => node.name === 'Antigravity')!;
  const localAnthropicMember = providerSources.find((node) => node.name === 'Anthropic' && !node.detail)!;
  const miniAnthropicMember = providerSources.find((node) => node.name === 'Anthropic' && node.detail === 'Mac mini')!;
  const agyAccountIds = graph.accounts.filter((acc) => acc.id.startsWith(`account:${agyProviderId}\u0000`)).map((acc) => acc.id);
  const anthropicAccountIds = graph.accounts.filter((acc) => acc.id.startsWith('account:anthropic\u0000') || acc.id.startsWith('account:mini\u0000anthropic\u0000')).map((acc) => acc.id);

  expect(fableRef.detail).toContain('{"count":3}');
  expect(opusRef.detail).toContain('{"count":4}');
  expect(opusRef.scopedLeft?.['account:anthropic\u0000sub1']).toBe(80);
  expect(opusRef.scopedLeft?.['account:anthropic\u0000sub3']).toBe(70);
  expect(opusRef.scopedLeft?.[`account:${agyProviderId}\u0000agy-1`]).toBe(62);
  expect(fableRef.scopedLeft?.['account:anthropic\u0000sub1']).toBe(0);
  expect(fableRef.scopedLeft?.[`account:${agyProviderId}\u0000agy-1`]).toBeUndefined();

  const traversal = createRelationGraphTraversal(graph.edges, new Map());
  for (const hoveredId of [routeBalanceKey('top'), fableRef.id]) {
    const rel = traversal.related(hoveredId);
    expect(rel.nodes.has('route:auto:anthropic')).toBe(true);
    expect(rel.nodes.has(localAnthropicMember.id)).toBe(true);
    expect(rel.nodes.has(miniAnthropicMember.id)).toBe(true);
    for (const accId of anthropicAccountIds) expect(rel.nodes.has(accId)).toBe(true);
    expect(rel.nodes.has(agyMember.id)).toBe(false);
    expect(rel.edges.has(`route:auto:anthropic>${agyMember.id}`)).toBe(false);
    for (const accId of agyAccountIds) expect(rel.nodes.has(accId)).toBe(false);
  }

  const opusRel = traversal.related(opusRef.id);
  expect(opusRel.nodes.has(agyMember.id)).toBe(true);
  expect(opusRel.edges.has(`route:auto:anthropic>${agyMember.id}`)).toBe(true);
  for (const accId of agyAccountIds) expect(opusRel.nodes.has(accId)).toBe(true);

  for (const hoveredId of [agyMember.id, agyAccountIds[0]!]) {
    const rel = traversal.related(hoveredId);
    expect(rel.nodes.has('route:auto:anthropic')).toBe(true);
    expect(rel.nodes.has(opusRef.id)).toBe(true);
    expect(rel.nodes.has(routeBalanceKey('work'))).toBe(true);
    expect(rel.nodes.has(fableRef.id)).toBe(false);
    expect(rel.nodes.has(routeBalanceKey('top'))).toBe(false);
    expect(rel.edges.has(`${fableRef.id}>route:auto:anthropic`)).toBe(false);
  }

  const ownerRel = traversal.related('route:auto:anthropic');
  expect(ownerRel.nodes.has(agyMember.id)).toBe(true);
  expect(ownerRel.nodes.has(fableRef.id)).toBe(true);
  expect(ownerRel.nodes.has(opusRef.id)).toBe(true);
});

it.each([
  { localReading: 'older', expectedLeft: 23, expectedClaude: 20, expectedGemini: 23 },
  { localReading: 'missing', expectedLeft: 20, expectedClaude: 20, expectedGemini: undefined },
  { localReading: 'newer', expectedLeft: 23, expectedClaude: 87, expectedGemini: 23 },
  { localReading: 'older with a distinct remote window', expectedLeft: 23, expectedClaude: 0, expectedGemini: 23 },
  { localReading: 'older but more complete', expectedLeft: 23, expectedClaude: 0, expectedGemini: 23 },
])('deduplicates remote plugin accounts and combines scoped readings when the local reading is $localReading', ({
  localReading, expectedLeft, expectedClaude, expectedGemini,
}) => {
  const agyProviderId = 'acp-plugin:antigravity:agy';
  const now = Date.now();
  const resetMs = now + 3 * HOUR * 1000;
  const agyAcc = (id: string, identity: string, accountKey: string, geminiLeft: number, claudeLeft: number): SubscriptionAccountView => ({
    id,
    identity,
    accountKey,
    paused: false,
    limit: 4,
    weight: 1,
    directory: id,
    status: 'ready',
    running: 0,
    usage: {
      plugin: {
        updatedAt: now - 1000,
        windows: [
          { label: 'Gemini', remainingPercent: geminiLeft, resetsAt: resetMs, models: ['gemini-4-neon'] },
          { label: 'Claude', remainingPercent: claudeLeft, resetsAt: resetMs, windowMinutes: 60, models: ['claude-opus-5-5', 'claude-sonnet-5'] },
        ],
      },
    },
  });

  const localShared = agyAcc('local-1', 'sub1@huang.co', 'plugin:antigravity:agy:fp-sub1', 23, 87);
  if (localReading === 'older but more complete') {
    localShared.usage!.plugin!.windows!.push({ label: 'Claude', remainingPercent: 0, resetsAt: resetMs, windowMinutes: 60, models: ['claude-opus-5-5', 'claude-sonnet-5'] });
  }
  const localOther = agyAcc('local-2', 'dash@gmail.com', 'plugin:antigravity:agy:fp-dash', 58, 91);
  const remoteShared = {
    ...agyAcc('mini-1', 'sub1@huang.co', 'plugin:antigravity:agy:fp-sub1', 23, 20),
    usage: { plugin: { updatedAt: now - 500, windows: [
      { label: 'Claude', remainingPercent: 20, resetsAt: resetMs, windowMinutes: 60, models: ['claude-opus-5-5', 'claude-sonnet-5'] },
      ...(localReading === 'older with a distinct remote window'
        ? [{ label: 'Claude', remainingPercent: 0, resetsAt: resetMs + HOUR * 1000, windowMinutes: 60, models: ['claude-opus-5-5', 'claude-sonnet-5'] }]
        : []),
    ] } },
  };
  const localPoolShared = localReading === 'missing' ? { ...localShared, usage: undefined }
    : localReading === 'newer' ? { ...localShared, usage: { plugin: { ...localShared.usage!.plugin!, updatedAt: now } } }
      : localShared;
  const remoteOnly = agyAcc('mini-2', 'cindy@huang.co', 'plugin:antigravity:agy:fp-cindy', 80, 100);
  remoteOnly.usage!.plugin!.windows!.push({ label: 'Gemini', remainingPercent: 40, resetsAt: resetMs, models: ['gemini-4-neon'] });

  const anthropicRoute: ModelGroupSourceRoute = {
    id: 'auto:anthropic',
    name: 'Anthropic',
    strategy: 'expiring',
    auto: true,
    sources: [
      { providerId: agyProviderId, sameModelsOnly: true },
      { providerId: agyProviderId, agentDeviceId: 'cindy-mini', sameModelsOnly: true },
    ],
  };
  const opusChild: ModelGroupRoute = {
    id: 'auto:anthropic:opus',
    name: 'Opus 5.5',
    strategy: 'expiring',
    parent: { id: 'auto:anthropic', name: 'Anthropic', model: 'claude-opus-5-5' },
    candidates: [
      { agentKind: 'acp', providerId: agyProviderId, model: 'claude-opus-5-5' },
      { agentKind: 'acp', providerId: agyProviderId, agentDeviceId: 'cindy-mini', model: 'claude-opus-5-5' },
    ],
  };
  const agyRoute: ModelGroupSourceRoute = {
    id: 'auto:antigravity',
    name: 'Antigravity',
    strategy: 'expiring',
    auto: true,
    sources: [
      { providerId: agyProviderId },
      { providerId: agyProviderId, agentDeviceId: 'cindy-mini' },
    ],
  };
  const geminiChild: ModelGroupRoute = {
    id: 'auto:antigravity:gemini',
    name: 'Gemini 4 Neon',
    strategy: 'expiring',
    parent: { id: 'auto:antigravity', name: 'Antigravity', model: 'gemini-4-neon' },
    candidates: [
      { agentKind: 'acp', providerId: agyProviderId, model: 'gemini-4-neon' },
      { agentKind: 'acp', providerId: agyProviderId, agentDeviceId: 'cindy-mini', model: 'gemini-4-neon' },
    ],
  };

  const iconsSeen: Array<[string, string | undefined]> = [];
  const namesOf = ((candidate: { model: string; providerId: string; agentDeviceId?: string }) => ({
    provider: undefined,
    pluginEngine: {
      providerId: candidate.providerId,
      name: 'Antigravity',
      iconDataUrl: candidate.agentDeviceId ? 'data:image/png;base64,REMOTE' : 'data:image/png;base64,LOCAL',
      accounts: { methods: [{ id: 'oauth', label: 'Sign in' }] },
    },
    modelName: candidate.model === 'claude-opus-5-5' ? 'Opus 5.5' : 'Gemini 4 Neon',
    sourceName: 'Antigravity',
    sourceLabel: candidate.agentDeviceId ? "Antigravity · Cindy's Mac mini" : 'Antigravity',
    ...(candidate.agentDeviceId ? { location: "Cindy's Mac mini" } : {}),
    known: true,
    connected: true,
  })) as unknown as CandidateNames;

  const graph = buildRelationGraph({
    userRoutes: [],
    providerRoutes: [
      { route: anthropicRoute, children: [opusChild, {
        ...opusChild, id: 'auto:anthropic:sonnet', name: 'Sonnet 5',
        parent: { ...opusChild.parent!, model: 'claude-sonnet-5' },
        candidates: opusChild.candidates.map((candidate) => ({ ...candidate, model: 'claude-sonnet-5' })),
      }] },
      { route: agyRoute, children: [geminiChild] },
    ],
    standalone: [],
    pools: new Map<string, SubscriptionPoolView>([
      [agyProviderId, { providerId: agyProviderId, configured: true, strategy: 'expiring', accounts: [localPoolShared, localOther] }],
    ]),
    remotePools: new Map<string, SubscriptionPoolView>([
      [`cindy-mini\u0000${agyProviderId}`, { providerId: agyProviderId, configured: true, strategy: 'expiring', accounts: [remoteShared, remoteOnly] } as unknown as SubscriptionPoolView],
    ]),
    shareQuota: new Map(),
    providerGroups: {},
    providerName: () => 'Antigravity',
    providerIcon: (id, iconDataUrl) => { iconsSeen.push([id, iconDataUrl]); return null; },
    payAsYouGo: () => false,
    decisions: [],
    liveQuota: new Map(),
    liveNames: new Map(),
    onOpenRoute: () => {},
    providerOpener: null,
    namesOf,
    t,
    locale: 'en',
  });

  expect(graph.accounts.map((acc) => acc.name)).toEqual(['sub1@huang.co', 'dash@gmail.com', 'cindy@huang.co']);
  const sharedAccount = graph.accounts.find((acc) => acc.name === 'sub1@huang.co')!;
  expect(sharedAccount.left).toBe(expectedLeft);
  if (localReading === 'older with a distinct remote window' || localReading === 'older but more complete') {
    const windows = sharedAccount.usageCard!.windows.filter((window) => window.title === 'Claude');
    expect(windows.map((window) => window.window.utilization))
      .toEqual(localReading === 'older but more complete' ? [13, 100] : [80, 100]);
    expect(new Set(windows.map((window) => window.key)).size).toBe(2);
  }
  expect(sharedAccount.usageCard?.windows.find((window) => window.title === 'Gemini')?.window.utilization)
    .toBe(expectedGemini === undefined ? undefined : 100 - expectedGemini);
  const cindyAccount = graph.accounts.find((acc) => acc.name === 'cindy@huang.co')!;
  expect(cindyAccount.detail).toBe("Cindy's Mac mini");
  expect(cindyAccount.left).toBe(40);
  expect(cindyAccount.usageCard?.windows.filter((window) => window.title === 'Gemini')
    .map((window) => window.window.utilization)).toEqual([20, 60]);
  expect(iconsSeen).toContainEqual([agyProviderId, 'data:image/png;base64,REMOTE']);

  const providerSources = graph.groups.find((group) => group.key === 'provider')!.sources;
  const remoteWhole = providerSources.find((node) => node.detail === "Cindy's Mac mini")!;
  const remoteSameOnly = providerSources.find((node) => node.detail?.startsWith("Cindy's Mac mini · "))!;

  expect(remoteWhole.left).toBe(expectedGemini === undefined ? 40 : Math.round((expectedGemini + 40) / 2));
  expect(remoteWhole.scopedLeft).toEqual({
    ...(expectedGemini === undefined ? {} : { [`account:${agyProviderId}\u0000local-1`]: expectedGemini }),
    [`account:cindy-mini\u0000${agyProviderId}\u0000mini-2`]: 40,
  });
  expect(remoteSameOnly.left).toBe(Math.round((expectedClaude + 100) / 2));
  expect(remoteSameOnly.scopedLeft).toEqual({
    [`account:${agyProviderId}\u0000local-1`]: expectedClaude,
    [`account:cindy-mini\u0000${agyProviderId}\u0000mini-2`]: 100,
  });
});

it('selects the lowest unrounded Gemini window regardless of model order', () => {
  const providerId = 'acp-plugin:antigravity:agy';
  const now = Date.now();
  const readings = (id: string, first: number, second: number) => account(id, 0, HOUR, {
    usage: { plugin: { updatedAt: now, windows: [first, second].map((remainingPercent, index) => ({
      label: 'Gemini · weekly', windowMinutes: 10_080, resetsAt: now + HOUR * 1000,
      models: [index === 0 ? 'gemini-4-neon' : 'gemini-3-flash'], remainingPercent,
    })) } },
  });
  const accounts = [readings('first', 0.25, 0), readings('last', 0, 0.25), readings('positive', 0.75, 0.625)];
  const graph = buildRelationGraph({
    userRoutes: [], providerRoutes: [], standalone: [{ providerId, name: 'Google Gemini' }],
    pools: new Map([[providerId, { providerId, configured: true, strategy: 'expiring', accounts }]]),
    remotePools: new Map(), shareQuota: new Map(), providerGroups: {}, providerName: () => 'Google Gemini',
    providerIcon: () => null, payAsYouGo: () => false, decisions: [], liveQuota: new Map(), liveNames: new Map(),
    onOpenRoute: () => {}, providerOpener: null,
    namesOf: () => ({ provider: undefined, modelName: 'Gemini', sourceName: 'Gemini', sourceLabel: 'Gemini', known: true, connected: true }),
    t, locale: 'en',
  });
  const route = graph.groups.find(group => group.key === 'provider')!.routes[0]!;
  expect(accounts.map(row => route.scopedLeft?.['account:' + providerId + '\u0000' + row.id])).toEqual([0, 0, 0.625]);
  expect(route.usageCard?.windows.map(row => row.window.utilization)).toEqual([100, 100, 99.375]);
});

it('scopes Google Gemini smart provider balances, recovery waves, probes, and hover account percentages to Gemini instead of exhausted Claude and GPT', () => {
  const agyProviderId = 'acp-plugin:_root__cindy-antigravity-acp:agy';
  const now = Date.now();
  const claudeResetA = now + (2 * 24 + 5) * HOUR * 1000;
  const claudeResetB = now + (2 * 24 + 11) * HOUR * 1000;
  const geminiResetA = now + 5 * 24 * HOUR * 1000;
  const geminiResetB = now + 6 * 24 * HOUR * 1000;
  const makeAgyAccount = (
    id: string,
    identity: string,
    accountKey: string,
    geminiWeekly: number | null,
    claudeWeekly: number,
    geminiReset: number,
    claudeReset: number,
    legacy = false,
  ): SubscriptionAccountView => ({
    id,
    identity,
    accountKey,
    paused: false,
    limit: 4,
    weight: 1,
    directory: id,
    status: 'ready',
    running: 0,
    usage: {
      plugin: {
        updatedAt: now - 1_000,
        windows: [
          ...(geminiWeekly === null
            ? []
            : [
                {
                  label: 'Gemini models · 5h',
                  remainingPercent: 100,
                  resetsAt: now + 4 * HOUR * 1000,
                  windowMinutes: 300,
                  ...(legacy ? {} : { models: ['gemini-4-neon', 'gemini-3.1-pro-high'] }),
                },
                {
                  label: 'Gemini models · weekly',
                  remainingPercent: geminiWeekly,
                  resetsAt: geminiReset,
                  windowMinutes: 10_080,
                  ...(legacy ? {} : { models: ['gemini-4-neon', 'gemini-3.1-pro-high'] }),
                },
              ]),
          {
            label: 'Claude and GPT models · 5h',
            remainingPercent: 0,
            resetsAt: now + 3 * HOUR * 1000,
            windowMinutes: 300,
            ...(legacy ? {} : { models: ['claude-opus-4-6-thinking', 'gpt-oss-120b-medium'] }),
          },
          {
            label: 'Claude and GPT models · weekly',
            remainingPercent: claudeWeekly,
            resetsAt: claudeReset,
            windowMinutes: 10_080,
            ...(legacy ? {} : { models: ['claude-opus-4-6-thinking', 'gpt-oss-120b-medium'] }),
          },
        ],
      },
    },
  });

  const sub1 = makeAgyAccount('sub1', 'sub1@huang.co', 'plugin:agy:fp-sub1', 80, 0, geminiResetA, claudeResetA);
  const dash = makeAgyAccount('dash', 'dashhuang@gmail.com', 'plugin:agy:fp-dash', 100, 0, geminiResetA, claudeResetA);
  const sub2 = makeAgyAccount('sub2', 'sub2@huang.co', 'plugin:agy:fp-sub2', 60, 0, geminiResetB, claudeResetB);
  const cherry = makeAgyAccount('cherry', 'cherry@huang.co', 'plugin:agy:fp-cherry', 92, 0, geminiResetB, claudeResetB);

  const anthropicRoute: ModelGroupSourceRoute = {
    id: 'auto:anthropic',
    name: 'Anthropic',
    strategy: 'expiring',
    auto: true,
    sources: [
      { providerId: agyProviderId, sameModelsOnly: true },
      { providerId: agyProviderId, agentDeviceId: 'mini', sameModelsOnly: true },
    ],
  };
  const anthropicOpusChild: ModelGroupRoute = {
    id: 'auto:anthropic:opus',
    name: 'Claude Opus 4.6',
    strategy: 'expiring',
    parent: { id: 'auto:anthropic', name: 'Anthropic', model: 'claude-opus-4-6-thinking' },
    candidates: [
      { agentKind: 'acp', providerId: agyProviderId, model: 'claude-opus-4-6-thinking' },
      { agentKind: 'acp', providerId: agyProviderId, agentDeviceId: 'mini', model: 'claude-opus-4-6-thinking' },
    ],
  };
  const geminiRoute: ModelGroupSourceRoute = {
    id: 'auto:antigravity',
    name: 'Google Gemini',
    strategy: 'expiring',
    auto: true,
    sources: [
      { providerId: agyProviderId },
      { providerId: agyProviderId, agentDeviceId: 'mini' },
    ],
  };
  const agyClaudeChild: ModelGroupRoute = {
    id: 'auto:antigravity:claude',
    name: 'Claude Opus 4.6',
    strategy: 'expiring',
    parent: { id: 'auto:antigravity', name: 'Google Gemini', model: 'claude-opus-4-6-thinking' },
    candidates: [
      { agentKind: 'acp', providerId: agyProviderId, model: 'claude-opus-4-6-thinking' },
      { agentKind: 'acp', providerId: agyProviderId, agentDeviceId: 'mini', model: 'claude-opus-4-6-thinking' },
    ],
  };
  const agyGeminiChild: ModelGroupRoute = {
    id: 'auto:antigravity:gemini',
    name: 'Gemini 4 Neon',
    strategy: 'expiring',
    parent: { id: 'auto:antigravity', name: 'Google Gemini', model: 'gemini-4-neon' },
    candidates: [
      { agentKind: 'acp', providerId: agyProviderId, model: 'gemini-4-neon' },
      { agentKind: 'acp', providerId: agyProviderId, agentDeviceId: 'mini', model: 'gemini-4-neon' },
    ],
  };

  expect(
    quotaProbes([], [{ route: geminiRoute, children: [agyClaudeChild, agyGeminiChild] }]).map((item) => item.id),
  ).toEqual(['auto:antigravity:gemini']);

  const namesOf = ((candidate: { model: string; providerId: string; agentDeviceId?: string }) => ({
    provider: undefined,
    pluginEngine: {
      providerId: candidate.providerId,
      name: 'Google Gemini',
      harnessBrand: 'antigravity',
      accounts: { methods: [{ id: 'oauth', label: 'Sign in' }] },
    },
    modelName: candidate.model === 'claude-opus-4-6-thinking' ? 'Claude Opus 4.6' : 'Gemini 4 Neon',
    sourceName: 'Google Gemini',
    sourceLabel: candidate.agentDeviceId ? 'Google Gemini · Mac mini' : 'Google Gemini',
    ...(candidate.agentDeviceId ? { location: 'Mac mini' } : {}),
    known: true,
    connected: true,
  })) as unknown as CandidateNames;

  const baseInput: RelationGraphInput = {
    userRoutes: [],
    providerRoutes: [
      { route: anthropicRoute, children: [anthropicOpusChild] },
      { route: geminiRoute, children: [agyClaudeChild, agyGeminiChild] },
    ],
    standalone: [],
    pools: new Map<string, SubscriptionPoolView>([
      [agyProviderId, { providerId: agyProviderId, configured: true, strategy: 'expiring', accounts: [sub1, dash, sub2] }],
    ]),
    remotePools: new Map<string, SubscriptionPoolView>([
      [`mini\u0000${agyProviderId}`, { providerId: agyProviderId, configured: true, strategy: 'expiring', accounts: [cherry] }],
    ]),
    shareQuota: new Map(),
    providerGroups: {},
    providerName: () => 'Google Gemini',
    providerIcon: () => null,
    payAsYouGo: () => false,
    decisions: [],
    liveQuota: new Map([
      [`acp\u0000\u0000${agyProviderId}\u0000\u0000claude-opus-4-6-thinking`, { usedPercent: 100, resetAtMs: claudeResetA, windowMs: 7 * 24 * HOUR * 1000 }],
      [`acp\u0000mini\u0000${agyProviderId}\u0000\u0000claude-opus-4-6-thinking`, { usedPercent: 100, resetAtMs: claudeResetB, windowMs: 7 * 24 * HOUR * 1000 }],
    ]),
    liveNames: new Map(),
    onOpenRoute: () => {},
    providerOpener: null,
    namesOf,
    t,
    locale: 'en',
  };

  const graph = buildRelationGraph(baseInput);
  const providerGroup = graph.groups.find((group) => group.key === 'provider')!;
  const geminiNode = providerGroup.routes.find((node) => node.id === routeBalanceKey('auto:antigravity'))!;
  const anthropicNode = providerGroup.routes.find((node) => node.id === routeBalanceKey('auto:anthropic'))!;
  const localGeminiSource = providerGroup.sources.find((node) => node.name === 'Google Gemini' && !node.detail)!;
  const remoteGeminiSource = providerGroup.sources.find((node) => node.name === 'Google Gemini' && node.detail === 'Mac mini')!;

  expect(geminiNode.left).toBe(83);
  expect(localGeminiSource.left).toBe(80);
  expect(remoteGeminiSource.left).toBe(92);
  expect(anthropicNode.left).toBe(0);

  const waveTimes = (geminiNode.poolSummary?.recovery.waves ?? []).map((wave) => wave.atMs);
  expect(waveTimes.every((atMs) => atMs >= geminiResetA - 60_000)).toBe(true);
  expect(waveTimes).not.toContain(claudeResetA);
  expect(waveTimes).not.toContain(claudeResetB);

  const allNodes = new Map<string, MapNode>();
  for (const node of [...graph.groups.flatMap((group) => [...group.routes, ...group.sources]), ...graph.accounts]) {
    allNodes.set(node.id, node);
  }
  expect(allNodes.get(`account:${agyProviderId}\u0000sub1`)?.left).toBe(80);
  expect(allNodes.get(`account:${agyProviderId}\u0000sub1`)?.poolSummary?.recovery.nextWave).toMatchObject({
    atMs: geminiResetA,
    deltaPercent: 20,
    projectedPercent: 100,
  });
  expect(allNodes.get(`account:mini\u0000${agyProviderId}\u0000cherry`)?.left).toBe(92);
  expect(allNodes.get(`account:mini\u0000${agyProviderId}\u0000cherry`)?.poolSummary?.recovery.nextWave).toMatchObject({
    atMs: geminiResetB,
    deltaPercent: 8,
    projectedPercent: 100,
  });
  const traversal = createRelationGraphTraversal(graph.edges, allNodes);
  const geminiHover = traversal.accountLeft(geminiNode.id);
  expect(geminiHover.get(`account:${agyProviderId}\u0000sub1`)).toBe(80);
  expect(geminiHover.get(`account:${agyProviderId}\u0000dash`)).toBe(100);
  expect(geminiHover.get(`account:${agyProviderId}\u0000sub2`)).toBe(60);
  expect(geminiHover.get(`account:mini\u0000${agyProviderId}\u0000cherry`)).toBe(92);

  const anthropicHover = traversal.accountLeft(anthropicNode.id);
  expect(anthropicHover.get(`account:${agyProviderId}\u0000sub1`)).toBe(0);
  expect(anthropicHover.get(`account:mini\u0000${agyProviderId}\u0000cherry`)).toBe(0);

  const claudeOnlyLegacy = makeAgyAccount('legacy', 'legacy@huang.co', 'plugin:agy:fp-legacy', null, 0, geminiResetA, claudeResetA, true);
  const legacyGraph = buildRelationGraph({
    ...baseInput,
    providerRoutes: [{ route: geminiRoute, children: [agyClaudeChild, agyGeminiChild] }],
    pools: new Map<string, SubscriptionPoolView>([
      [agyProviderId, { providerId: agyProviderId, configured: true, strategy: 'expiring', accounts: [sub1, claudeOnlyLegacy] }],
    ]),
    remotePools: new Map<string, SubscriptionPoolView>([
      [`mini\u0000${agyProviderId}`, { providerId: agyProviderId, configured: true, strategy: 'expiring', accounts: [claudeOnlyLegacy] }],
    ]),
  });
  const legacyGroup = legacyGraph.groups.find((group) => group.key === 'provider')!;
  const legacyGeminiRoute = legacyGroup.routes.find((node) => node.id === routeBalanceKey('auto:antigravity'))!;
  const legacyRemoteSource = legacyGroup.sources.find((node) => node.detail === 'Mac mini')!;
  expect(legacyGeminiRoute.left).toBe(80);
  expect(legacyRemoteSource.left).toBeNull();
  expect(legacyRemoteSource.usageCard?.windows).toEqual([]);

  const legacyAllNodes = new Map<string, MapNode>();
  for (const node of [...legacyGraph.groups.flatMap((group) => [...group.routes, ...group.sources]), ...legacyGraph.accounts]) {
    legacyAllNodes.set(node.id, node);
  }
  const legacyHover = createRelationGraphTraversal(legacyGraph.edges, legacyAllNodes).accountLeft(legacyGeminiRoute.id);
  expect(legacyHover.get(`account:${agyProviderId}\u0000sub1`)).toBe(80);
  expect(legacyHover.get(`account:${agyProviderId}\u0000legacy`)).toBeNull();

  const standaloneGraph = buildRelationGraph({
    ...baseInput,
    providerRoutes: [],
    standalone: [{ providerId: agyProviderId, name: 'Google Gemini' }],
  });
  const standaloneNode = standaloneGraph.groups.find((group) => group.key === 'provider')!.routes[0]!;
  expect(standaloneNode.left).toBe(80);
  const emptyStandalone = buildRelationGraph({
    ...baseInput,
    providerRoutes: [],
    standalone: [{ providerId: agyProviderId, name: 'Google Gemini' }],
    pools: new Map([[agyProviderId, { providerId: agyProviderId, configured: true, strategy: 'expiring', accounts: [claudeOnlyLegacy, makeAgyAccount('legacy2', 'legacy2@huang.co', 'plugin:agy:fp-legacy2', null, 20, geminiResetA, claudeResetA, true)] }]]),
  }).groups.find((group) => group.key === 'provider')!.routes[0]!;
  expect(emptyStandalone.left).toBeNull();
  expect(emptyStandalone.scopedLeft).toEqual({});
  expect(emptyStandalone.usageCard?.windows).toEqual([]);
  expect(emptyStandalone.resetSoon).toBeUndefined();
  for (const only of [sub1, claudeOnlyLegacy]) {
    const singleGraph = buildRelationGraph({
      ...baseInput, standalone: [],
      providerRoutes: [{ route: { ...geminiRoute, sources: [{ providerId: agyProviderId }] }, children: [{ ...agyGeminiChild, candidates: [agyGeminiChild.candidates[0]!] }] }],
      pools: new Map([[agyProviderId, { providerId: agyProviderId, configured: true, strategy: 'expiring', accounts: [only] }]]),
      remotePools: new Map(),
    });
    const singleSource = singleGraph.groups.find((group) => group.key === 'provider')!.sources[0]!;
    expect(singleSource.left).toBe(only === sub1 ? 80 : null);
    expect(singleSource.usageCard?.windows.map((window) => window.title)).toEqual(only === sub1 ? [expect.stringContaining('Gemini'), expect.stringContaining('Gemini')] : []);
    expect(singleSource.resetSoon ?? []).not.toContainEqual(expect.objectContaining({ resetsAt: claudeResetA / 1000 }));
  }

  const explicitClaudeGraph = buildRelationGraph({
    ...baseInput,
    providerRoutes: [{ route: geminiRoute, children: [agyClaudeChild] }],
    scopedModel: { id: 'claude-opus-4-6-thinking', displayName: 'Claude Opus 4.6' },
  });
  const explicitClaudeRoute = explicitClaudeGraph.groups.find((group) => group.key === 'provider')!.routes[0]!;
  expect(explicitClaudeRoute.left).toBe(0);

  const claudeRefCandidate = {
    agentKind: 'acp' as const,
    providerId: agyProviderId,
    model: 'claude-opus-4-6-thinking',
    merged: { id: 'auto:antigravity', model: 'claude-opus-4-6-thinking' },
  };
  const geminiRefCandidate = {
    agentKind: 'acp' as const,
    providerId: agyProviderId,
    model: 'gemini-4-neon',
    merged: { id: 'auto:antigravity', model: 'gemini-4-neon' },
  };
  const customRefGraph = buildRelationGraph({
    ...baseInput,
    userRoutes: [{
      id: 'coding',
      name: 'Coding',
      strategy: 'expiring',
      candidates: [claudeRefCandidate, geminiRefCandidate],
    }],
    providerRoutes: [{ route: geminiRoute, children: [agyClaudeChild, agyGeminiChild] }],
  });
  const customSources = customRefGraph.groups.find((group) => group.key === 'model')!.sources;
  expect(customSources.find((node) => node.id === referenceBalanceKey(claudeRefCandidate))?.left).toBe(0);
  expect(customSources.find((node) => node.id === referenceBalanceKey(geminiRefCandidate))?.left).toBe(83);
});

it.each([
  { placement: 'route', remaining: 0, partial: false },
  { placement: 'standalone', remaining: 0, partial: false },
  { placement: 'route', remaining: 40, partial: false },
  { placement: 'route', remaining: 0, partial: true },
])('includes hidden accounts in the shared source recovery for $placement ($remaining%, partial: $partial)', ({ placement, remaining, partial }) => {
  const providerId = 'anthropic';
  const shareId = 'share-many-accounts';
  const agentDeviceId = `share:${shareId}`;
  const now = Date.now();
  const early = now + HOUR * 1000;
  const late = now + 72 * HOUR * 1000;
  const account = (remainingPercent: number, resetsAt: number) => ({
    state: 'ready' as const, updatedAt: now, balance: null,
    windows: [{ kind: 'week' as const, label: null, remainingPercent, resetsAt, windowMinutes: 10_080 }],
  });
  const routeGraph = buildRelationGraph({
    userRoutes: placement === 'route' ? [{ id: 'shared', name: 'Shared Claude', strategy: 'order', candidates: [
      { agentKind: 'cc', providerId, agentDeviceId, model: 'claude-sonnet-4-6' },
    ] }] : [],
    providerRoutes: [],
    standalone: placement === 'standalone' ? [{ providerId, agentDeviceId, name: 'Shared Claude' }] : [],
    pools: new Map(), remotePools: new Map(), providerGroups: {},
    shareQuota: new Map([[shareId, { group: true, partial, accounts: [
      ...Array.from({ length: 12 }, () => account(0, late)), account(0, early), account(remaining, late),
    ] }]]),
    providerName: () => 'Claude', providerIcon: () => null, payAsYouGo: () => false,
    decisions: [], liveQuota: new Map(), liveNames: new Map(), onOpenRoute: () => {}, providerOpener: null,
    namesOf: (candidate) => ({ provider: undefined, modelName: candidate.model, sourceName: 'Claude', sourceLabel: 'Claude', known: true, connected: true }),
    t, locale: 'en',
  });
  const accountIds = new Set(routeGraph.accounts.map((node) => node.id));
  expect(accountIds.size).toBe(12);
  const summary = routeGraph.groups.flatMap((group) => group.routes)[0]!;
  expect(summary.poolSummary?.members).toHaveLength(14);
  expect(summary.left).toBe(Math.round(remaining / 14));
  const parentEdge = routeGraph.edges.find((edge) => !accountIds.has(edge.to))!;
  expect(parentEdge).toBeDefined();
  expect(parentEdge.unavailable).toBe(remaining > 0 || partial ? undefined : quotaResetText(early, t, routeGraph.nowMs, 'en'));
  for (const edge of routeGraph.edges.filter((item) => accountIds.has(item.to))) {
    expect(edge.unavailable).toBe(quotaResetText(late, t, routeGraph.nowMs, 'en'));
  }
});

it('uses tightest aggregation for multi-model scoped share routes while keeping unscoped share accounts on highest weekly pool', () => {
  const agyProviderId = 'acp-plugin:_root__cindy-antigravity-acp:agy';
  const shareDeviceId = 'share:share-multi-model';
  const shareBareId = 'share-multi-model';
  const now = Date.now();
  const shortBlockedReset = now + 2 * HOUR * 1000;
  const geminiReset = now + 41 * HOUR * 1000;
  const claudeReset = now + 154 * HOUR * 1000;
  const geminiRoute: ModelGroupSourceRoute = {
    id: 'auto:antigravity',
    name: 'Google Gemini',
    strategy: 'expiring',
    auto: true,
    sources: [{ providerId: agyProviderId, agentDeviceId: shareDeviceId }],
  };
  const proChild: ModelGroupRoute = {
    id: 'auto:antigravity:pro',
    name: 'Gemini Pro',
    strategy: 'expiring',
    parent: { id: geminiRoute.id, name: geminiRoute.name, model: 'gemini-3.1-pro-high' },
    candidates: [{ agentKind: 'acp', providerId: agyProviderId, agentDeviceId: shareDeviceId, model: 'gemini-3.1-pro-high' }],
  };
  const flashChild: ModelGroupRoute = {
    id: 'auto:antigravity:flash',
    name: 'Gemini Flash',
    strategy: 'expiring',
    parent: { id: geminiRoute.id, name: geminiRoute.name, model: 'gemini-3-flash' },
    candidates: [{ agentKind: 'acp', providerId: agyProviderId, agentDeviceId: shareDeviceId, model: 'gemini-3-flash' }],
  };
  const sharedAccount = {
    state: 'ready' as const,
    updatedAt: now,
    balance: null,
    windows: [
      { kind: 'session' as const, label: 'Gemini Models · 5h', remainingPercent: 0, resetsAt: shortBlockedReset, windowMinutes: 300, models: ['gemini-3.1-pro-high'] },
      { kind: 'session' as const, label: 'Gemini Models · 5h', remainingPercent: 100, resetsAt: now + 3 * HOUR * 1000, windowMinutes: 300, models: ['gemini-3-flash'] },
      { kind: 'week' as const, label: 'Gemini Models · weekly', remainingPercent: 8, resetsAt: geminiReset, windowMinutes: 10_080, models: ['gemini-3.1-pro-high', 'gemini-3-flash'] },
      { kind: 'week' as const, label: 'Claude and GPT models · weekly', remainingPercent: 0, resetsAt: claudeReset, windowMinutes: 10_080, models: ['claude-opus-4-6-thinking'] },
    ],
  };
  const namesOf = ((candidate: { model: string; providerId: string; agentDeviceId?: string }) => ({
    provider: undefined,
    pluginEngine: {
      providerId: candidate.providerId,
      name: 'Google Gemini',
      harnessBrand: 'antigravity',
      accounts: { methods: [{ id: 'oauth', label: 'Sign in' }] },
    },
    modelName: candidate.model === 'gemini-3-flash' ? 'Gemini Flash' : 'Gemini Pro',
    sourceName: 'Google Gemini',
    sourceLabel: 'Google Gemini · Shared',
    location: 'Shared',
    known: true,
    connected: true,
  })) as unknown as CandidateNames;

  const graph = buildRelationGraph({
    userRoutes: [],
    providerRoutes: [{ route: geminiRoute, children: [proChild, flashChild] }],
    standalone: [],
    pools: new Map(),
    remotePools: new Map(),
    shareQuota: new Map([[shareBareId, {
      group: false,
      accounts: [sharedAccount],
    }]]),
    providerGroups: {},
    providerName: () => 'Google Gemini',
    providerIcon: () => null,
    payAsYouGo: () => false,
    decisions: [],
    liveQuota: new Map(),
    liveNames: new Map(),
    onOpenRoute: () => {},
    providerOpener: null,
    namesOf,
    t,
    locale: 'en',
  });
  const providerGroup = graph.groups.find((group) => group.key === 'provider')!;
  const geminiSource = providerGroup.sources[0]!;
  expect(geminiSource.left).toBe(0);
  expect(geminiSource.poolSummary?.recovery.nextWave).toMatchObject({
    atMs: shortBlockedReset,
    kind: 'unlock',
    deltaPercent: 8,
    projectedPercent: 8,
  });

  const multiAccountGraph = buildRelationGraph({
    userRoutes: [],
    providerRoutes: [{ route: geminiRoute, children: [proChild, flashChild] }],
    standalone: [],
    pools: new Map(),
    remotePools: new Map(),
    shareQuota: new Map([[shareBareId, {
      group: false,
      accounts: [sharedAccount, sharedAccount],
    }]]),
    providerGroups: {},
    providerName: () => 'Google Gemini',
    providerIcon: () => null,
    payAsYouGo: () => false,
    decisions: [],
    liveQuota: new Map(),
    liveNames: new Map(),
    onOpenRoute: () => {},
    providerOpener: null,
    namesOf,
    t,
    locale: 'en',
  });
  const multiSource = multiAccountGraph.groups.find((group) => group.key === 'provider')!.sources[0]!;
  expect(multiSource.left).toBe(0);
  const unscopedShareAccount = multiAccountGraph.accounts.find((node) => node.id === `account:${shareDeviceId}\u0000${agyProviderId}\u0000#0`)!;
  expect(unscopedShareAccount.left).toBe(8);
  expect(unscopedShareAccount.poolSummary?.recovery.nextWave).toMatchObject({
    atMs: geminiReset,
    kind: 'refill',
    deltaPercent: 92,
    projectedPercent: 100,
  });
});

it('defaults Antigravity local, remote, and shared account nodes to Gemini weekly even when Claude and GPT weekly is higher', () => {
  const agyProviderId = 'acp-plugin:_root__cindy-antigravity-acp:agy';
  const shareBareId = 'share-agy-gemini-default';
  const shareDeviceId = `share:${shareBareId}`;
  const now = Date.now();
  const geminiReset = now + 46 * HOUR * 1000;
  const claudeReset = now + 63 * HOUR * 1000;
  const shortReset = now + 3 * HOUR * 1000;

  const makeAgyAccount = (
    id: string,
    identity: string,
    geminiWeekly: number,
    claudeWeekly: number,
    capacity?: SubscriptionAccountView['capacity'],
  ): SubscriptionAccountView => ({
    id,
    identity,
    accountKey: `plugin:agy:${id}`,
    paused: false,
    limit: 4,
    weight: 1,
    directory: id,
    status: 'ready',
    running: 0,
    ...(capacity ? { capacity } : {}),
    usage: {
      plugin: {
        updatedAt: now - 1_000,
        windows: [
          { label: 'Gemini Models · weekly', remainingPercent: geminiWeekly, resetsAt: geminiReset, windowMinutes: 10_080, models: ['gemini-4-neon', 'gemini-3.1-pro-high'] },
          { label: 'Gemini Models · 5h', remainingPercent: 91, resetsAt: shortReset, windowMinutes: 300, models: ['gemini-4-neon', 'gemini-3.1-pro-high'] },
          { label: 'Claude and GPT models · weekly', remainingPercent: claudeWeekly, resetsAt: claudeReset, windowMinutes: 10_080, models: ['claude-opus-4-6-thinking', 'gpt-oss-120b'] },
          { label: 'Claude and GPT models · 5h', remainingPercent: 100, resetsAt: shortReset, windowMinutes: 300, models: ['claude-opus-4-6-thinking', 'gpt-oss-120b'] },
        ],
      },
    },
  });

  const makeReadyEstimate = (poolKey: string, fullTokens: number, fullUsd: number, windowMinutes = 10_080) => ({
    poolKey,
    windowMinutes,
    status: 'ready' as const,
    fullUsd,
    fullTokens,
    remainingUsd: null,
    remainingTokens: null,
    remainingPercent: null,
    currentWindowUsd: 0,
    currentWindowTokens: 0,
    cacheReadRatio: null,
    sampleCount: 4,
    observedDeltaPercent: 40,
    requiredDeltaPercent: 10,
    updatedAtMs: now - 1_000,
  });

  const localExpiredGeminiWithUnlabeled: SubscriptionAccountView = {
    id: 'local-expired-gemini',
    identity: 'expired-gemini@example.com',
    accountKey: 'plugin:agy:local-expired-gemini',
    paused: false,
    limit: 4,
    weight: 1,
    directory: 'local-expired-gemini',
    status: 'ready',
    running: 0,
    usage: {
      plugin: {
        updatedAt: now - 1_000,
        windows: [
          { label: '5h', remainingPercent: 100, resetsAt: shortReset, windowMinutes: 300 },
          { label: 'Gemini Models · weekly', remainingPercent: 21, resetsAt: now - 60_000, windowMinutes: 10_080, models: ['gemini-4-neon'] },
          { label: 'Claude and GPT models · weekly', remainingPercent: 84, resetsAt: claudeReset, windowMinutes: 10_080, models: ['claude-opus-4-6-thinking'] },
        ],
      },
    },
  };

  const localMultiSubmodel: SubscriptionAccountView = {
    id: 'local-multi-submodel',
    identity: 'multi-submodel@example.com',
    accountKey: 'plugin:agy:local-multi-submodel',
    paused: false,
    limit: 4,
    weight: 1,
    directory: 'local-multi-submodel',
    status: 'ready',
    running: 0,
    usage: {
      plugin: {
        updatedAt: now - 1_000,
        windows: [
          { label: 'Gemini Models · 5h', remainingPercent: 0, resetsAt: shortReset, windowMinutes: 300, models: ['gemini-3.1-pro-high'] },
          { label: 'Gemini Models · 5h', remainingPercent: 100, resetsAt: shortReset, windowMinutes: 300, models: ['gemini-3-flash'] },
          { label: 'Gemini Models · weekly', remainingPercent: 8, resetsAt: geminiReset, windowMinutes: 10_080, models: ['gemini-3.1-pro-high', 'gemini-3-flash'] },
          { label: 'Claude and GPT models · weekly', remainingPercent: 84, resetsAt: claudeReset, windowMinutes: 10_080, models: ['claude-opus-4-6-thinking'] },
        ],
      },
    },
  };

  const localGenericLabelDisjointModels: SubscriptionAccountView = {
    id: 'local-generic-label-disjoint',
    identity: 'generic-disjoint@example.com',
    accountKey: 'plugin:agy:local-generic-label-disjoint',
    paused: false,
    limit: 4,
    weight: 1,
    directory: 'local-generic-label-disjoint',
    status: 'ready',
    running: 0,
    capacity: [
      makeReadyEstimate('weekly', 1_000_000, 100),
      makeReadyEstimate('5h', 100_000, 10, 300),
    ],
    usage: {
      plugin: {
        updatedAt: now - 1_000,
        windows: [
          { label: 'Models · 5h', remainingPercent: 10, resetsAt: shortReset, windowMinutes: 300, models: ['claude-opus-4-6-thinking'] },
          { label: 'Models · weekly', remainingPercent: 80, resetsAt: geminiReset, windowMinutes: 10_080, models: ['gemini-4-neon'] },
        ],
      },
    },
  };

  const sharedAccount0 = {
    state: 'ready' as const,
    updatedAt: now - 1_000,
    balance: null,
    windows: [
      { kind: 'week' as const, label: 'Gemini Models · weekly', remainingPercent: 0, resetsAt: geminiReset, windowMinutes: 10_080, models: ['gemini-4-neon'] },
      { kind: 'week' as const, label: 'Claude and GPT models · weekly', remainingPercent: 0, resetsAt: claudeReset, windowMinutes: 10_080, models: ['claude-opus-4-6-thinking'] },
    ],
  };
  const sharedAccount1 = {
    state: 'ready' as const,
    updatedAt: now - 1_000,
    balance: null,
    windows: [
      { kind: 'week' as const, label: 'Gemini Models · weekly', remainingPercent: 21, resetsAt: geminiReset, windowMinutes: 10_080, models: ['gemini-4-neon', 'gemini-3.1-pro-high'] },
      { kind: 'session' as const, label: 'Gemini Models · 5h', remainingPercent: 91, resetsAt: shortReset, windowMinutes: 300, models: ['gemini-4-neon', 'gemini-3.1-pro-high'] },
      { kind: 'week' as const, label: 'Claude and GPT models · weekly', remainingPercent: 84, resetsAt: claudeReset, windowMinutes: 10_080, models: ['claude-opus-4-6-thinking', 'gpt-oss-120b'] },
      { kind: 'session' as const, label: 'Claude and GPT models · 5h', remainingPercent: 100, resetsAt: shortReset, windowMinutes: 300, models: ['claude-opus-4-6-thinking', 'gpt-oss-120b'] },
    ],
  };
  const sharedMultiSubmodel = {
    state: 'ready' as const,
    updatedAt: now - 1_000,
    balance: null,
    windows: [
      { kind: 'session' as const, label: 'Gemini Models · 5h', remainingPercent: 0, resetsAt: shortReset, windowMinutes: 300, models: ['gemini-3.1-pro-high'] },
      { kind: 'session' as const, label: 'Gemini Models · 5h', remainingPercent: 100, resetsAt: shortReset, windowMinutes: 300, models: ['gemini-3-flash'] },
      { kind: 'week' as const, label: 'Gemini Models · weekly', remainingPercent: 8, resetsAt: geminiReset, windowMinutes: 10_080, models: ['gemini-3.1-pro-high', 'gemini-3-flash'] },
      { kind: 'week' as const, label: 'Claude and GPT models · weekly', remainingPercent: 84, resetsAt: claudeReset, windowMinutes: 10_080, models: ['claude-opus-4-6-thinking'] },
    ],
  };
  const sharedExpiredGemini = {
    state: 'ready' as const,
    updatedAt: now - 1_000,
    balance: null,
    windows: [
      { kind: 'week' as const, label: 'Gemini Models · weekly', remainingPercent: 21, resetsAt: now - 60_000, windowMinutes: 10_080, models: ['gemini-4-neon'] },
      { kind: 'week' as const, label: 'Claude and GPT models · weekly', remainingPercent: 84, resetsAt: claudeReset, windowMinutes: 10_080, models: ['claude-opus-4-6-thinking'] },
    ],
  };
  const sharedClaudeOnlyWithUnlabeled = {
    state: 'ready' as const,
    updatedAt: now - 1_000,
    balance: null,
    windows: [
      { kind: 'session' as const, label: 'Account · 5h', remainingPercent: 100, resetsAt: shortReset, windowMinutes: 300 },
      { kind: 'week' as const, label: 'Gemini Models · weekly', remainingPercent: 21, resetsAt: now - 60_000, windowMinutes: 10_080, models: ['gemini-4-neon'] },
      { kind: 'week' as const, label: 'Claude and GPT models · weekly', remainingPercent: 72, resetsAt: claudeReset, windowMinutes: 10_080 },
    ],
  };

  const anthropicRoute: ModelGroupSourceRoute = {
    id: 'auto:anthropic',
    name: 'Anthropic',
    strategy: 'expiring',
    auto: true,
    sources: [
      { providerId: agyProviderId, sameModelsOnly: true },
      { providerId: agyProviderId, agentDeviceId: 'mini', sameModelsOnly: true },
      { providerId: agyProviderId, agentDeviceId: shareDeviceId, sameModelsOnly: true },
    ],
  };
  const anthropicOpusChild: ModelGroupRoute = {
    id: 'auto:anthropic:opus',
    name: 'Claude Opus 4.6',
    strategy: 'expiring',
    parent: { id: 'auto:anthropic', name: 'Anthropic', model: 'claude-opus-4-6-thinking' },
    candidates: [
      { agentKind: 'acp', providerId: agyProviderId, model: 'claude-opus-4-6-thinking' },
      { agentKind: 'acp', providerId: agyProviderId, agentDeviceId: 'mini', model: 'claude-opus-4-6-thinking' },
      { agentKind: 'acp', providerId: agyProviderId, agentDeviceId: shareDeviceId, model: 'claude-opus-4-6-thinking' },
    ],
  };
  const geminiRoute: ModelGroupSourceRoute = {
    id: 'auto:antigravity',
    name: 'Google Gemini',
    strategy: 'expiring',
    auto: true,
    sources: [
      { providerId: agyProviderId },
      { providerId: agyProviderId, agentDeviceId: 'mini' },
      { providerId: agyProviderId, agentDeviceId: shareDeviceId },
    ],
  };
  const agyGeminiChild: ModelGroupRoute = {
    id: 'auto:antigravity:gemini',
    name: 'Gemini 4 Neon',
    strategy: 'expiring',
    parent: { id: 'auto:antigravity', name: 'Google Gemini', model: 'gemini-4-neon' },
    candidates: [
      { agentKind: 'acp', providerId: agyProviderId, model: 'gemini-4-neon' },
      { agentKind: 'acp', providerId: agyProviderId, agentDeviceId: 'mini', model: 'gemini-4-neon' },
      { agentKind: 'acp', providerId: agyProviderId, agentDeviceId: shareDeviceId, model: 'gemini-4-neon' },
    ],
  };

  const namesOf = ((candidate: { model: string; providerId: string; agentDeviceId?: string }) => ({
    provider: undefined,
    pluginEngine: {
      providerId: candidate.providerId,
      name: 'Google Gemini',
      harnessBrand: 'antigravity',
      accounts: { methods: [{ id: 'oauth', label: 'Sign in' }] },
    },
    modelName: candidate.model === 'claude-opus-4-6-thinking' ? 'Claude Opus 4.6' : 'Gemini 4 Neon',
    sourceName: 'Google Gemini',
    sourceLabel: candidate.agentDeviceId === shareDeviceId
      ? 'Google Gemini · Shared'
      : candidate.agentDeviceId
        ? 'Google Gemini · Mac mini'
        : 'Google Gemini',
    ...(candidate.agentDeviceId === shareDeviceId
      ? { location: 'Shared' }
      : candidate.agentDeviceId
        ? { location: 'Mac mini' }
        : {}),
    known: true,
    connected: true,
  })) as unknown as CandidateNames;

  const graph = buildRelationGraph({
    userRoutes: [],
    providerRoutes: [
      { route: anthropicRoute, children: [anthropicOpusChild] },
      { route: geminiRoute, children: [agyGeminiChild] },
    ],
    standalone: [],
    pools: new Map<string, SubscriptionPoolView>([
      [agyProviderId, {
        providerId: agyProviderId,
        configured: true,
        strategy: 'expiring',
        accounts: [
          makeAgyAccount('local-1', 'local-1@example.com', 21, 84, [
            makeReadyEstimate('pool:gemini', 1_000_000, 100),
            makeReadyEstimate('pool:gemini:5h', 400_000, 40, 300),
            makeReadyEstimate('pool:claude-gpt', 500_000, 50),
          ]),
          makeAgyAccount('local-2', 'local-2@example.com', 55, 92, [
            makeReadyEstimate('weekly', 2_000_000, 200),
          ]),
          localExpiredGeminiWithUnlabeled,
          localMultiSubmodel,
          localGenericLabelDisjointModels,
        ],
      }],
    ]),
    remotePools: new Map<string, SubscriptionPoolView>([
      [`mini\u0000${agyProviderId}`, {
        providerId: agyProviderId,
        configured: true,
        strategy: 'expiring',
        accounts: [makeAgyAccount('remote-1', 'remote-1@example.com', 21, 84)],
      }],
    ]),
    shareQuota: new Map([[shareBareId, {
      group: false,
      accounts: [sharedAccount0, sharedAccount1, sharedMultiSubmodel, sharedExpiredGemini, sharedClaudeOnlyWithUnlabeled],
    }]]),
    providerGroups: {},
    providerName: () => 'Google Gemini',
    providerIcon: () => null,
    payAsYouGo: () => false,
    decisions: [],
    liveQuota: new Map(),
    liveNames: new Map(),
    onOpenRoute: () => {},
    providerOpener: null,
    namesOf,
    t,
    locale: 'en',
  });

  const allNodes = new Map<string, MapNode>();
  for (const node of [...graph.groups.flatMap((group) => [...group.routes, ...group.sources]), ...graph.accounts]) {
    allNodes.set(node.id, node);
  }
  const localAccount = allNodes.get(`account:${agyProviderId}\u0000local-1`)!;
  const localLegacyCapacity = allNodes.get(`account:${agyProviderId}\u0000local-2`)!;
  const localExpiredAccount = allNodes.get(`account:${agyProviderId}\u0000local-expired-gemini`)!;
  const localMultiSubmodelAccount = allNodes.get(`account:${agyProviderId}\u0000local-multi-submodel`)!;
  const localGenericDisjointAccount = allNodes.get(`account:${agyProviderId}\u0000local-generic-label-disjoint`)!;
  const remoteAccount = allNodes.get(`account:mini\u0000${agyProviderId}\u0000remote-1`)!;
  const shareAccount1 = allNodes.get(`account:${shareDeviceId}\u0000${agyProviderId}\u0000#1`)!;
  const shareAccount2 = allNodes.get(`account:${shareDeviceId}\u0000${agyProviderId}\u0000#2`)!;
  const shareAccount3 = allNodes.get(`account:${shareDeviceId}\u0000${agyProviderId}\u0000#3`)!;
  const shareAccount4 = allNodes.get(`account:${shareDeviceId}\u0000${agyProviderId}\u0000#4`)!;

  expect(localAccount.left).toBe(21);
  expect(localAccount.poolSummary?.totalFullTokens).toBe(1_000_000);
  expect(localAccount.poolSummary?.totalUsableTokens).toBe(210_000);
  expect(localAccount.poolSummary?.members[0]?.weightSource).toBe('calibrated');
  expect(localAccount.poolSummary?.recovery.nextWave).toMatchObject({
    atMs: geminiReset,
    deltaPercent: 79,
    projectedPercent: 100,
    deltaTokens: 190_000,
  });
  expect(localAccount.usageCard?.windows).toHaveLength(4);

  expect(localLegacyCapacity.left).toBe(55);
  expect(localLegacyCapacity.poolSummary?.totalFullTokens).toBeNull();

  expect(localExpiredAccount.left).toBe(84);
  expect(localMultiSubmodelAccount.left).toBe(8);
  expect(localMultiSubmodelAccount.poolSummary?.recovery.nextWave).toMatchObject({
    atMs: geminiReset,
    deltaPercent: 92,
    projectedPercent: 100,
  });

  expect(localGenericDisjointAccount.left).toBe(80);
  expect(localGenericDisjointAccount.poolSummary?.totalFullTokens).toBeNull();
  expect(localGenericDisjointAccount.poolSummary?.totalUsableTokens).toBeNull();
  expect(localGenericDisjointAccount.poolSummary?.recovery.nextWave).toMatchObject({
    atMs: geminiReset,
    projectedPercent: 100,
    deltaTokens: null,
    deltaUsd: null,
  });

  expect(remoteAccount.left).toBe(21);
  expect(remoteAccount.poolSummary?.recovery.nextWave).toMatchObject({ atMs: geminiReset, deltaPercent: 79, projectedPercent: 100 });
  expect(remoteAccount.usageCard?.windows).toHaveLength(4);

  expect(shareAccount1.left).toBe(21);
  expect(shareAccount1.poolSummary?.recovery.nextWave).toMatchObject({ atMs: geminiReset, deltaPercent: 79, projectedPercent: 100 });
  expect(shareAccount1.usageCard?.windows).toHaveLength(4);

  expect(shareAccount2.left).toBe(8);
  expect(shareAccount2.poolSummary?.recovery.nextWave).toMatchObject({ atMs: geminiReset, deltaPercent: 92, projectedPercent: 100 });

  expect(shareAccount3.left).toBe(84);
  expect(shareAccount4.left).toBe(72);

  const traversal = createRelationGraphTraversal(graph.edges, allNodes);
  const anthropicHover = traversal.accountLeft(routeBalanceKey('auto:anthropic'));
  expect(anthropicHover.get(localAccount.id)).toBe(84);
  expect(anthropicHover.get(remoteAccount.id)).toBe(84);
  expect(anthropicHover.get(shareAccount1.id)).toBe(84);

  const geminiHover = traversal.accountLeft(routeBalanceKey('auto:antigravity'));
  expect(geminiHover.get(localAccount.id)).toBe(21);
  expect(geminiHover.get(remoteAccount.id)).toBe(21);
  expect(geminiHover.get(shareAccount1.id)).toBe(21);
});

describe('credits left on spent OpenAI subscriptions', () => {
  const spent = (id: string, credits: { hasCredits: boolean; unlimited: boolean; balance: string | null } | null, extra: Partial<SubscriptionAccountView> = {}): SubscriptionAccountView => ({
    ...account(id, 0, HOUR), accountKey: `codex:${id}`,
    usage: { codex: { credits, buckets: { codex: {
      limitId: 'codex', limitName: null, updatedAt: Date.now(),
      primary: { usedPercent: 40, windowMinutes: 300, resetsAt: nowSec() + HOUR },
      secondary: { usedPercent: 100, windowMinutes: 10_080, resetsAt: nowSec() + 72 * HOUR },
    } } } },
    ...extra,
  });
  const pool = (...accounts: SubscriptionAccountView[]): SubscriptionPoolView => ({ providerId: 'openai', configured: true, strategy: 'expiring', accounts });
  const graphInput = (local: SubscriptionPoolView, remote?: SubscriptionPoolView): RelationGraphInput => {
    const candidate = { agentKind: 'codex', providerId: 'openai', model: 'sol' } as const;
    return {
      userRoutes: [{ id: 'r', name: 'Route', strategy: 'order', candidates: [candidate, ...(remote ? [{ ...candidate, agentDeviceId: 'laptop' }] : [])] }],
      providerRoutes: [], standalone: [], pools: new Map([['openai', local]]),
      remotePools: new Map(remote ? [['laptop\u0000openai', remote]] : []),
      shareQuota: new Map(), providerGroups: {}, providerName: () => 'OpenAI', providerIcon: () => null, payAsYouGo: () => false,
      decisions: [], liveQuota: new Map(), liveNames: new Map(), onOpenRoute: () => {}, providerOpener: null,
      namesOf: () => ({ provider: { id: 'openai', auth: { method: 'oauth', native: 'codex' } } as ProviderView, modelName: 'sol', sourceName: 'OpenAI', sourceLabel: 'OpenAI', known: true, connected: true }), t, locale: 'en',
    };
  };

  const graphOf = (local: SubscriptionPoolView, remote?: SubscriptionPoolView) => buildRelationGraph(graphInput(local, remote));

  it.each(['group', 'group reference', 'reference without account keys'])('keeps the tighter subscription window on %s hover', kind => {
    const grouped = kind !== 'reference without account keys';
    const a = spent('a', null);
    const b = spent('b', null);
    if (!grouped) {
      delete a.accountKey;
      delete b.accountKey;
    }
    const bucket = a.usage!.codex!.buckets.codex!;
    bucket.primary!.usedPercent = 86;
    bucket.secondary!.usedPercent = 50;
    const local = { agentKind: 'codex', providerId: 'openai', model: 'gpt-5.3-codex' } as const;
    const target = grouped ? { ...remoteComputerGroup, model: local.model } : local;
    const owner = { id: 'owner', name: 'Owner', strategy: 'weighted', sources: [target] } satisfies ModelGroupSourceRoute;
    const child = { ...groupRoute, candidates: [target], parent: { id: owner.id, name: owner.name, model: local.model } };
    const candidate = kind === 'group' ? target : { ...target, merged: { id: owner.id, model: local.model } };
    const key = remoteAccountPoolKey({ deviceId: remoteComputerGroup.agentDeviceId, providerId: remoteComputerGroup.providerId });
    const graph = buildRelationGraph({
      ...graphInput(grouped ? pool(a) : pool(a, b), grouped ? pool({ ...a, id: 'remote' }) : undefined),
      remoteGroupQuotaMembers: new Map([[key, [computer('laptop')]]]),
      userRoutes: [{ ...groupRoute, candidates: [candidate] }, { ...groupRoute, id: 'local', candidates: [local] }],
      providerRoutes: kind === 'group' ? [] : [{ route: owner, children: [child] }],
    });
    const nodes = new Map([...graph.groups.flatMap(group => [...group.routes, ...group.sources]), ...graph.accounts].map(node => [node.id, node]));
    const traversal = createRelationGraphTraversal(graph.edges, nodes);
    const id = 'account:openai\u0000a';
    expect(nodes.get(id)?.subscriptionQuota?.left).toBe(14);
    const route = routeBalanceKey(groupRoute.id);
    const source = graph.edges.find(edge => edge.from === route)!.to;
    for (const hover of [route, source]) {
      expect(traversal.accountBalance(hover).get(id)).toEqual({ left: 14, exhausted: false });
      if (!grouped) expect(traversal.accountBalance(hover).get('account:openai\u0000b')).toEqual({ left: 0, exhausted: true });
    }
  });

  it('keeps the tighter remote subscription window visible with zero credits', () => {
    const remote = spent('remote', { hasCredits: false, unlimited: false, balance: '0' });
    const bucket = remote.usage!.codex!.buckets.codex!;
    bucket.primary!.usedPercent = 86;
    bucket.secondary!.usedPercent = 50;
    const graph = graphOf(pool(spent('local', null)), pool(remote));
    const source = graph.groups.flatMap(group => group.sources).find(node => node.candidate?.agentDeviceId === 'laptop')!;
    const remoteAccount = graph.accounts.find(node => node.id === 'account:laptop\u0000openai\u0000remote')!;
    expect(source.subscriptionQuota?.left).toBe(14);
    expect(source.remoteCredits).toBeNull();
    expect(remoteAccount.subscriptionQuota?.left).toBe(14);
    const nodes = new Map([...graph.groups.flatMap(group => [...group.routes, ...group.sources]), ...graph.accounts].map(node => [node.id, node]));
    const traversal = createRelationGraphTraversal(graph.edges, nodes);
    expect(traversal.accountBalance(source.id).get(remoteAccount.id)).toEqual({ left: 14, exhausted: false });
    expect(traversal.accountBalance(routeBalanceKey('r')).get(remoteAccount.id)).toEqual({ left: 14, exhausted: false });
  });

  it('uses the hovered bucket quota and exhausted state for pooled local, remote, and referenced Codex accounts', () => {
    const withSpark = (id: string, codexPrimary: number, codexSecondary: number, sparkPrimary: number) => {
      const base = spent(id, { hasCredits: true, unlimited: false, balance: '19000' });
      const codex = base.usage!.codex!.buckets.codex!;
      base.usage!.codex!.buckets = {
        codex: {
          ...codex,
          primary: { ...codex.primary!, usedPercent: codexPrimary },
          secondary: { ...codex.secondary!, usedPercent: codexSecondary },
        },
        spark: {
          limitId: 'spark', limitName: 'GPT-5.3-Codex-Spark', updatedAt: Date.now(),
          primary: { usedPercent: sparkPrimary, windowMinutes: 10_080, resetsAt: nowSec() + HOUR }, secondary: null,
        },
      };
      return base;
    };
    const localA = withSpark('local-a', 86, 50, 100);
    const localB = withSpark('local-b', 100, 20, 75);
    const remoteA = withSpark('remote-a', 86, 50, 100);
    const remoteB = withSpark('remote-b', 100, 20, 75);
    const codexCandidate = { agentKind: 'codex', providerId: 'openai', model: 'gpt-5.3-codex' } as const;
    const sparkCandidate = { agentKind: 'codex', providerId: 'openai', model: 'gpt-5.3-codex-spark' } as const;
    const owner = { id: 'pool-owner', name: 'Pool owner', strategy: 'weighted', sources: [{ providerId: 'openai' }] } satisfies ModelGroupSourceRoute;
    const sparkChild = { id: 'pool-spark', name: 'Spark', strategy: 'weighted', candidates: [sparkCandidate], parent: { id: owner.id, name: owner.name, model: sparkCandidate.model } } satisfies ModelGroupRoute;
    const graph = buildRelationGraph({
      userRoutes: [
        { id: 'codex-route', name: 'Codex', strategy: 'order', candidates: [codexCandidate, { ...codexCandidate, agentDeviceId: 'laptop' }] },
        { id: 'spark-route', name: 'Spark', strategy: 'order', candidates: [sparkCandidate, { ...sparkCandidate, agentDeviceId: 'laptop' }] },
        { id: 'ref-spark', name: 'Ref Spark', strategy: 'order', candidates: [{ ...sparkCandidate, merged: { id: owner.id, model: sparkCandidate.model } }] },
      ],
      providerRoutes: [{ route: owner, children: [sparkChild] }],
      standalone: [],
      pools: new Map([['openai', pool(localA, localB)]]),
      remotePools: new Map([['laptop\u0000openai', pool(remoteA, remoteB)]]),
      shareQuota: new Map(), providerGroups: {}, providerName: () => 'OpenAI', providerIcon: () => null, payAsYouGo: () => false,
      decisions: [], liveQuota: new Map(), liveNames: new Map(), onOpenRoute: () => {}, providerOpener: null,
      namesOf: () => ({ provider: { id: 'openai', auth: { method: 'oauth', native: 'codex' } } as ProviderView, modelName: 'sol', sourceName: 'OpenAI', sourceLabel: 'OpenAI', known: true, connected: true }), t, locale: 'en',
    });
    const nodes = new Map([...graph.groups.flatMap(group => [...group.routes, ...group.sources]), ...graph.accounts].map(node => [node.id, node]));
    const traversal = createRelationGraphTraversal(graph.edges, nodes);
    const localIdA = 'account:openai\u0000local-a';
    const localIdB = 'account:openai\u0000local-b';
    const remoteIdA = 'account:laptop\u0000openai\u0000remote-a';
    const remoteIdB = 'account:laptop\u0000openai\u0000remote-b';
    const codexHover = traversal.accountBalance(routeBalanceKey('codex-route'));
    expect(codexHover.get(localIdA)).toEqual({ left: 14, exhausted: false });
    expect(codexHover.get(localIdB)).toEqual({ left: 0, exhausted: true });
    expect(codexHover.get(remoteIdA)).toEqual({ left: 14, exhausted: false });
    expect(codexHover.get(remoteIdB)).toEqual({ left: 0, exhausted: true });
    const sparkHover = traversal.accountBalance(routeBalanceKey('spark-route'));
    expect(sparkHover.get(localIdA)).toEqual({ left: 0, exhausted: true });
    expect(sparkHover.get(localIdB)).toEqual({ left: 25, exhausted: false });
    expect(sparkHover.get(remoteIdA)).toEqual({ left: 0, exhausted: true });
    expect(sparkHover.get(remoteIdB)).toEqual({ left: 25, exhausted: false });
    const refHover = traversal.accountBalance(routeBalanceKey('ref-spark'));
    expect(refHover.get(localIdA)).toEqual({ left: 0, exhausted: true });
    expect(refHover.get(localIdB)).toEqual({ left: 25, exhausted: false });
  });

  it('marks a single local account source with its remaining credits', () => {
    const source = graphOf(pool(spent('only', { hasCredits: true, unlimited: false, balance: '33,804.31' }))).groups.flatMap((group) => group.sources)[0]!;
    expect(source.left).toBe(0);
    expect(source.credits).toEqual({ unlimited: false, balance: 33_804.31 });
  });

  it('marks only local accounts that still hold credits', () => {
    const graph = graphOf(
      pool(
        spent('rich', { hasCredits: true, unlimited: false, balance: '120' }),
        spent('broke', { hasCredits: false, unlimited: false, balance: '0' }),
        spent('endless', { hasCredits: true, unlimited: true, balance: null }),
        spent('held', { hasCredits: true, unlimited: false, balance: '50' }, { paused: true }),
      ),
      pool(spent('remote', { hasCredits: true, unlimited: false, balance: '900' })),
    );
    const cell = (id: string) => graph.accounts.find((node) => node.id.endsWith(`\u0000${id}`))!;
    expect(cell('rich').credits).toEqual({ unlimited: false, balance: 120 });
    expect(cell('endless').credits).toEqual({ unlimited: true, balance: 0 });
    expect(cell('broke').credits).toBeNull();
    expect(cell('held').credits).toBeNull();
    expect(cell('remote').credits).toBeUndefined();
  });

  it('keeps exhausted own remote OpenAI subscriptions solid only when an active source opts into credits with balance', () => {
    const remoteProvider = { id: 'openai', name: 'OpenAI', auth: { method: 'oauth', native: 'codex' } } as ProviderView;
    const names = () => ({
      provider: remoteProvider,
      modelName: 'sol',
      sourceName: 'OpenAI',
      sourceLabel: 'OpenAI',
      location: 'studio',
      known: true,
      connected: true,
    });
    const remoteBase = { agentKind: 'codex', providerId: 'openai', model: 'sol', agentDeviceId: 'studio' } as const;
    const remoteWithCredits = { ...remoteBase, allowCredits: true as const };
    const remotePoolWithBalance = pool(spent('remote', { hasCredits: true, unlimited: false, balance: '250' }, { status: 'limited' }));
    const remoteOptions: SourceOption[] = [{
      key: modelGroupSourceKey({ providerId: 'openai', agentDeviceId: 'studio' }),
      label: 'OpenAI · studio',
      providerId: 'openai',
      agentDeviceId: 'studio',
      provider: remoteProvider,
      remotePool: remotePoolWithBalance,
      usable: true,
    }];
    const availability = {
      candidate: (route: ModelGroupRoute, candidate: ModelGroupCandidate, context: { resolveAccount?: (account: SubscriptionAccountView) => SubscriptionAccountView }) =>
        candidateStatus(route, candidate, remoteOptions, new Map(), t, true, context),
      source: (source: ModelGroupSource, context: { resolveAccount?: (account: SubscriptionAccountView) => SubscriptionAccountView }) =>
        wholeSourceStatus(remoteOptions, source, t, true, undefined, context),
    };
    const build = (userRoutes: ModelGroupRoute[], providerRoutes: RelationGraphInput['providerRoutes'], remotePool = remotePoolWithBalance) => buildRelationGraph({
      userRoutes,
      providerRoutes,
      standalone: [],
      pools: new Map(),
      remotePools: new Map([['studio\u0000openai', remotePool]]),
      shareQuota: new Map(),
      providerGroups: {},
      providerName: () => 'OpenAI',
      providerIcon: () => null,
      payAsYouGo: () => false,
      decisions: [],
      liveQuota: new Map(),
      liveNames: new Map(),
      onOpenRoute: () => {},
      providerOpener: null,
      namesOf: names,
      availability,
      t,
      locale: 'en',
    });

    const shared = build([
      { id: 'r-on', name: 'On', strategy: 'order', candidates: [remoteWithCredits] },
      { id: 'r-off', name: 'Off', strategy: 'order', candidates: [remoteBase] },
    ], []);
    const sharedSource = shared.groups.flatMap(group => group.sources).find(node => node.candidate?.agentDeviceId === 'studio')!;
    const sharedAccount = shared.accounts.find(node => node.id === 'account:studio\u0000openai\u0000remote')!;
    const edge = (graph: typeof shared, from: string, to: string) => graph.edges.find(item => item.from === from && item.to === to);
    expect(edge(shared, routeBalanceKey('r-on'), sharedSource.id)?.unavailable).toBeUndefined();
    expect(edge(shared, sharedSource.id, sharedAccount.id)?.unavailable).toBeUndefined();
    expect(edge(shared, routeBalanceKey('r-off'), sharedSource.id)?.unavailable).toMatch(/^modelGroups\.settings\.quotaReset/);
    const weeklyReset = remotePoolWithBalance.accounts[0]!.usage!.codex!.buckets.codex!.secondary!.resetsAt!;
    expect(shared.nextQuotaResetAtMs).toBe(weeklyReset * 1000);

    const sourceRoute: ModelGroupSourceRoute = {
      id: 'auto:openai-remote', name: 'OpenAI Remote', strategy: 'expiring', auto: true,
      sources: [{ providerId: 'openai', agentDeviceId: 'studio', allowCredits: true }],
    };
    const childRoute: ModelGroupRoute = {
      id: 'src:sol-remote', name: 'sol', strategy: 'expiring',
      parent: { id: sourceRoute.id, name: sourceRoute.name, model: 'sol' },
      candidates: [remoteWithCredits],
    };
    const byProvider = build([], [{ route: sourceRoute, children: [childRoute] }]);
    const member = byProvider.groups.flatMap(group => group.sources).find(node => node.provider)!;
    const providerAccount = byProvider.accounts.find(node => node.id === 'account:studio\u0000openai\u0000remote')!;
    expect(edge(byProvider, routeBalanceKey(sourceRoute.id), member.id)?.unavailable).toBeUndefined();
    expect(edge(byProvider, member.id, providerAccount.id)?.unavailable).toBeUndefined();

    const optedOut = build([{ id: 'r-no-opt', name: 'NoOpt', strategy: 'order', candidates: [remoteBase] }], []);
    const optedOutSource = optedOut.groups.flatMap(group => group.sources)[0]!;
    const optedOutAccount = optedOut.accounts[0]!;
    expect(edge(optedOut, routeBalanceKey('r-no-opt'), optedOutSource.id)?.unavailable).toMatch(/^modelGroups\.settings\.quotaReset/);
    expect(edge(optedOut, optedOutSource.id, optedOutAccount.id)?.unavailable).toMatch(/^modelGroups\.settings\.quotaReset/);

    const disabledOptIn = build([
      { id: 'r-disabled', name: 'Disabled', strategy: 'order', candidates: [{ ...remoteWithCredits, off: true }] },
      { id: 'r-no-opt', name: 'NoOpt', strategy: 'order', candidates: [remoteBase] },
    ], []);
    const disabledSource = disabledOptIn.groups.flatMap(group => group.sources)[0]!;
    const disabledAccount = disabledOptIn.accounts[0]!;
    expect(edge(disabledOptIn, routeBalanceKey('r-no-opt'), disabledSource.id)?.unavailable).toMatch(/^modelGroups\.settings\.quotaReset/);
    expect(edge(disabledOptIn, disabledSource.id, disabledAccount.id)?.unavailable).toMatch(/^modelGroups\.settings\.quotaReset/);

    const emptyCredits = build(
      [{ id: 'r-empty', name: 'Empty', strategy: 'order', candidates: [remoteWithCredits] }],
      [],
      pool(spent('remote', { hasCredits: false, unlimited: false, balance: '0' }, { status: 'limited' })),
    );
    const emptySource = emptyCredits.groups.flatMap(group => group.sources)[0]!;
    const emptyAccount = emptyCredits.accounts[0]!;
    expect(edge(emptyCredits, routeBalanceKey('r-empty'), emptySource.id)?.unavailable).toMatch(/^modelGroups\.settings\.quotaReset/);
    expect(edge(emptyCredits, emptySource.id, emptyAccount.id)?.unavailable).toMatch(/^modelGroups\.settings\.quotaReset/);
  });

  it('adds up only the credits of accounts a referenced model actually uses', () => {
    const sourceRoute: ModelGroupSourceRoute = {
      id: 'auto:openai', name: 'OpenAI', strategy: 'expiring', auto: true,
      sources: [{ providerId: 'openai', accountId: 'small' }, { providerId: 'openai', accountId: 'big' }],
    };
    const child = (model: string, accountId: string): ModelGroupRoute => ({
      id: `src:${model}`, name: model, strategy: 'expiring', parent: { id: sourceRoute.id, name: 'OpenAI', model },
      candidates: [{ agentKind: 'codex', providerId: 'openai', accountId, model }],
    });
    const graph = buildRelationGraph({
      userRoutes: [{ id: 'r', name: 'Route', strategy: 'order', candidates: [
        { agentKind: 'codex', providerId: 'openai', accountId: 'small', model: 'sol', merged: { id: sourceRoute.id, model: 'sol' } },
      ] }],
      providerRoutes: [{ route: sourceRoute, children: [child('sol', 'small'), child('terra', 'big')] }],
      standalone: [],
      pools: new Map([['openai', pool(
        spent('small', { hasCredits: true, unlimited: false, balance: '100' }),
        spent('big', { hasCredits: true, unlimited: false, balance: '900' }),
      )]]),
      remotePools: new Map(), shareQuota: new Map(), providerGroups: {}, providerName: () => 'OpenAI', providerIcon: () => null, payAsYouGo: () => false,
      decisions: [], liveQuota: new Map(), liveNames: new Map(), onOpenRoute: () => {}, providerOpener: null,
      namesOf: () => ({ provider: undefined, modelName: 'sol', sourceName: 'OpenAI', sourceLabel: 'OpenAI', known: true, connected: true }), t, locale: 'en',
    });
    const nodes = new Map<string, MapNode>();
    for (const node of [...graph.groups.flatMap((group) => [...group.routes, ...group.sources]), ...graph.accounts]) nodes.set(node.id, node);
    const creditsAt = reachableCredits(graph.edges, nodes);
    const reference = graph.groups.flatMap((group) => group.sources).find((node) => node.sameAs)!;
    expect(creditsAt(reference.id)).toEqual({ unlimited: false, balance: 100 });
    expect(creditsAt(routeBalanceKey('r'))).toEqual({ unlimited: false, balance: 100 });
    expect(creditsAt(routeBalanceKey(sourceRoute.id))).toEqual({ unlimited: false, balance: 1000 });
  });

  it('matches shared ACP windows by group label when every window has empty models and ignores empty windows once resolved', () => {
    const nowMs = Date.now();
    const resetsAt = nowMs + 4 * HOUR * 1000;
    const unresolvedAccount = {
      state: 'ready' as const,
      updatedAt: nowMs,
      balance: null,
      windows: [
        { kind: 'session' as const, label: 'Gemini models · 5h', remainingPercent: 85, resetsAt, windowMinutes: 300, models: [] },
        { kind: 'week' as const, label: 'Claude and GPT models · weekly', remainingPercent: 32, resetsAt, windowMinutes: 10_080, models: [] },
        { kind: 'session' as const, label: 'Unused', remainingPercent: 0, resetsAt, windowMinutes: 300, models: [] },
      ],
    };
    expect(shareAccountLeftPercent(unresolvedAccount, nowMs, { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' })).toBe(85);
    expect(shareAccountLeftPercent(unresolvedAccount, nowMs, { id: 'claude-opus-4-7', displayName: 'Claude Opus 4.7' })).toBe(32);

    const resolvedAccount = {
      ...unresolvedAccount,
      windows: [
        { kind: 'session' as const, label: 'Gemini models · 5h', remainingPercent: 85, resetsAt, windowMinutes: 300, models: ['gemini-4-neon'] },
        { kind: 'week' as const, label: 'Claude and GPT models · weekly', remainingPercent: 0, resetsAt, windowMinutes: 10_080, models: [] },
      ],
    };
    expect(shareAccountLeftPercent(resolvedAccount, nowMs, { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' })).toBe(85);
    expect(shareAccountLeftPercent(resolvedAccount, nowMs, { id: 'claude-opus-4-7', displayName: 'Claude Opus 4.7' })).toBeNull();
  });

  it('dashes standard Codex share models on summary exhaustion and reserves model-scoped guarding for separate Codex buckets', () => {
    const shareId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const shareDeviceId = `share:${shareId}`;
    const now = Date.now();
    const resetsAtMs = now + 2 * HOUR * 1000;
    const resetsAtSec = Math.floor(resetsAtMs / 1000);
    const localPool: SubscriptionPoolView = {
      providerId: 'openai',
      configured: true,
      strategy: 'expiring',
      accounts: [{
        ...account('local-1', 50, HOUR),
        accountKey: 'codex:local-1',
        usage: {
          codex: {
            credits: null,
            buckets: {
              codex: {
                limitId: 'codex',
                limitName: null,
                updatedAt: now,
                primary: { usedPercent: 50, windowMinutes: 300, resetsAt: resetsAtSec },
                secondary: null,
              },
              codex_broad: {
                limitId: 'codex_broad',
                limitName: 'Codex',
                updatedAt: now,
                primary: { usedPercent: 50, windowMinutes: 300, resetsAt: resetsAtSec },
                secondary: null,
              },
              codex_promo: {
                limitId: 'codex_promo',
                limitName: 'GPT-6.2-Promo',
                updatedAt: now,
                primary: { usedPercent: 20, windowMinutes: 300, resetsAt: resetsAtSec },
                secondary: null,
              },
            },
          },
        },
      }],
    };
    const spentShareAccount = {
      state: 'ready' as const,
      updatedAt: now,
      balance: null,
      windows: [{ kind: 'week' as const, label: null, remainingPercent: 0, resetsAt: resetsAtMs, windowMinutes: 10_080 }],
    };
    const sameModelsRoute: ModelGroupSourceRoute = {
      id: 'auto:openai-mixed',
      name: 'OpenAI Mixed',
      strategy: 'expiring',
      auto: true,
      sources: [{ providerId: 'openai', agentDeviceId: shareDeviceId, sameModelsOnly: true }],
    };
    const graph = buildRelationGraph({
      userRoutes: [{
        id: 'r:mixed',
        name: 'Mixed',
        strategy: 'order',
        candidates: [
          { agentKind: 'codex', providerId: 'openai', model: 'gpt-6.2-sol', agentDeviceId: shareDeviceId },
          { agentKind: 'codex', providerId: 'openai', model: 'gpt-5.3-codex', agentDeviceId: shareDeviceId },
          { agentKind: 'codex', providerId: 'openai', model: 'gpt-5.3-codex-spark', agentDeviceId: shareDeviceId },
          { agentKind: 'codex', providerId: 'openai', model: 'gpt-6.2-promo', agentDeviceId: shareDeviceId },
        ],
      }],
      providerRoutes: [{
        route: sameModelsRoute,
        children: [
          {
            id: 'src:sol',
            name: 'GPT-6.2-Sol',
            strategy: 'expiring',
            parent: { id: sameModelsRoute.id, name: sameModelsRoute.name, model: 'gpt-6.2-sol' },
            candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-6.2-sol', agentDeviceId: shareDeviceId }],
          },
          {
            id: 'src:spark',
            name: 'GPT-5.3-Codex-Spark',
            strategy: 'expiring',
            parent: { id: sameModelsRoute.id, name: sameModelsRoute.name, model: 'gpt-5.3-codex-spark' },
            candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-5.3-codex-spark', agentDeviceId: shareDeviceId }],
          },
        ],
      }],
      standalone: [],
      pools: new Map([['openai', localPool]]),
      remotePools: new Map(),
      shareQuota: new Map([[shareId, { group: true, partial: false, accounts: [spentShareAccount, spentShareAccount] }]]),
      providerGroups: {},
      providerName: () => 'OpenAI',
      providerIcon: () => null,
      payAsYouGo: () => false,
      decisions: [],
      liveQuota: new Map(),
      liveNames: new Map(),
      onOpenRoute: () => {},
      providerOpener: null,
      namesOf: (candidate) => ({
        provider: { id: 'openai', auth: { method: 'oauth', native: 'codex' } } as ProviderView,
        modelName: candidate.model,
        sourceName: 'OpenAI',
        sourceLabel: 'OpenAI',
        known: true,
        connected: true,
      }),
      t,
      locale: 'en',
    });
    const edgeToAcc0 = (modelFragment: string) => {
      const source = graph.groups
        .find((group) => group.key === 'model')!
        .sources.find((node) => node.candidate?.model === modelFragment)!;
      return graph.edges.find((edge) => edge.from === source.id && edge.to === `account:${shareDeviceId}\u0000openai\u0000#0`)!;
    };
    const providerSource = graph.groups.find((group) => group.key === 'provider')!.sources[0]!;
    const mixedProviderEdge = graph.edges.find((edge) => edge.from === providerSource.id && edge.to === `account:${shareDeviceId}\u0000openai\u0000#0`)!;

    expect(edgeToAcc0('gpt-6.2-sol').unavailable).toBeTruthy();
    expect(edgeToAcc0('gpt-5.3-codex').unavailable).toBeTruthy();
    expect(edgeToAcc0('gpt-5.3-codex-spark').unavailable).toBeUndefined();
    expect(edgeToAcc0('gpt-6.2-promo').unavailable).toBeUndefined();
    expect(mixedProviderEdge.unavailable).toBeUndefined();
  });
});
