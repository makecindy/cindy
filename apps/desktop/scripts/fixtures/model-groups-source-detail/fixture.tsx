import { useEffect, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { mountPage } from '../../ui-page/harness';
import { SourceRouteDetail, useSourceOptions } from '../../../src/renderer/components/settings/ModelGroupsAutoRoutes';
import { ModelGroupsSection } from '../../../src/renderer/components/settings/ModelGroupsSection';
import { useProviderTaskHeader } from '../../../src/renderer/components/settings/ProviderTasksInUse';
import { useProviderTasksInUse } from '../../../src/renderer/components/settings/useProviderTasksInUse';
import { ToastContainer } from '../../../src/renderer/components/ui/toast';
import { SystemCard } from '../../../src/renderer/components/chat/SystemCard';
import { buildModelGroupRouteNote, deviceLinkNameSources, modelGroupLocationNameFrom, routeSourceNameForSelf } from '../../../src/renderer/features/model-groups/modelGroupsClient';
import { ConfirmDialogProvider } from '../../../src/renderer/components/ui/confirm-dialog-provider';
import type { ProviderView } from '@cindy/model-providers';
import type { Session } from '../../../src/renderer/lib/ccAgent.types';
import { sessionsStore } from '../../../src/renderer/lib/sessionsStore';
import { providerTaskKey, type ProviderTaskRouteIndex } from '../../../src/renderer/components/settings/providerTaskRows';
import { modelGroupCandidateKey, modelGroupSourceKey, type ModelGroupAlignmentActivityWindow, type ModelGroupAlignmentPlanView, type ModelGroupAlignmentTaskView, type ModelGroupResolveResult, type ModelGroupsConfig, type ModelGroupSourceRoute } from '../../../src/shared/modelGroups';
import { pickModelGroupCandidate, type ModelGroupCandidateFacts } from '../../../src/main/model-groups/pick';
import { evaluateModelGroupBeforeSend } from '../../../src/main/model-groups/turnRouting';
import { MODEL_GROUP_ALIGNMENT_WINDOW_MS, planModelGroupAlignment, type AlignmentTask } from '../../../src/main/model-groups/alignmentCore';
import type { SubscriptionPoolView } from '../../../src/shared/subscriptionAccounts';
import { collectRemoteProviderGroups } from '../../../src/shared/remoteProviderGroups';
import type { ProviderGroupConfig } from '../../../src/shared/providerGroup';
import type { PluginEngineView } from '../../../src/shared/pluginEngines';
import { SUBAGENT_MODEL_SETTINGS_DEFAULTS } from '../../../src/shared/subagentModelSettings';

const provider = (id: string, name: string, models: [string, string][], extra: Record<string, unknown> = {}) => ({
  id, name, source: 'builtin', agents: ['codex'], auth: { method: 'oauth' }, connected: true, routing: { codex: {} },
  models: { codex: models.map(([modelId, modelName], sortOrder) => ({ id: modelId, name: modelName, group: 'gpt', sortOrder, contextWindow: 400000 })) },
  ...extra,
}) as unknown as ProviderView;

const GPT: [string, string][] = [
  ['gpt-6.2-sol', 'GPT-6.2-Sol'],
  ['gpt-6.2-astra', 'GPT-6.2-Astra'],
  ['gpt-6.1-terra', 'GPT-6.1 Terra'],
];

const localProviders = [
  provider('openai', 'OpenAI', GPT, { subscriptionAccountPool: 'openai', subscriptionAccountKeys: ['acct-a', 'acct-b'] }),
  provider('byok-1', 'OpenAI-Codex', GPT, { source: 'organization', logoKind: 'openai-spectrum', auth: { method: 'api-key' } }),
  provider('mixed-kimi', 'Kimi', [], {
    source: 'user', auth: { method: 'apiKey' }, access: { kind: 'api' },
    agents: ['claude-code', 'pi'],
    routing: {
      'claude-code': { upstream: 'https://api.kimi.com/coding/v1' },
      pi: { upstream: 'https://api.kimi.com/v1' },
    },
  }),
];

const alignmentDevice = { deviceId: 'alignment-fixture-device', name: '演示电脑' };
const activityPoolMembers = [
  { providerId: 'openai', accountId: 'default', weight: 2 },
  { providerId: 'openai', agentDeviceId: alignmentDevice.deviceId, weight: 1 },
  { providerId: 'byok-1', weight: 1, off: true },
];

const polishMembers = [
  { ...activityPoolMembers[0]!, weight: 1 },
  activityPoolMembers[1]!,
  activityPoolMembers[2]!,
  { providerId: 'openai', agentDeviceId: 'share:alex', weight: 1, off: true },
];

const labelDemoDevice = { deviceId: 'fixture-label-destination', name: 'MBP-DemoUser (9)' };
const labelAccount = { providerId: 'openai', accountId: 'default', weight: 1 };
const labelLocalApi = { providerId: 'fixture-local-api', weight: 1 };
const labelRemote = { providerId: 'fixture-remote-subscription', agentDeviceId: labelDemoDevice.deviceId, weight: 1 };
const labelRemoteApi = { providerId: 'fixture-remote-api', agentDeviceId: labelDemoDevice.deviceId, weight: 1 };
const labelLong = { providerId: 'fixture-remote-long', agentDeviceId: labelDemoDevice.deviceId, weight: 1 };
const labelRetiring = { providerId: 'openai', agentDeviceId: 'share:alex', off: true };
const labelDemoMembers = (edge: boolean) => [
  ...(edge ? [labelRemote, labelRemoteApi, labelLong] : [labelAccount, labelLocalApi, labelRemote]), labelRetiring,
];

function labelDemoPlan(edge: boolean, applied: boolean): ModelGroupAlignmentPlanView {
  const members = labelDemoMembers(edge);
  const sources = members.map((member, index) => ({
    key: modelGroupSourceKey(member), actual: [24, 8, 4, 2][index]!, projected: index === 3 ? 0 : 12,
    target: index === 3 ? 0 : 12, ...(index === 3 ? { retiring: true as const } : {}),
  }));
  const model = 'gpt-6.2-sol';
  const task = (index: number, to: number, retiring = false): ModelGroupAlignmentTaskView => ({
    sessionId: `fixture-source-label-${index}`,
    title: ['整理发布记录', '核对订单摘要', '补全测试说明', '汇总评审反馈'][index]!,
    model, providerId: members[retiring ? 3 : 0]!.providerId, running: false, agentKind: 'codex',
    activeAt: Date.now() - 3_600_000, source: sources[retiring ? 3 : 0]!.key,
    ...(retiring ? { fromDisabledSource: true as const } : {}),
    destination: { ...members[to]!, model: index === 1 ? 'gpt-6.2-astra' : model, source: sources[to]!.key },
  });
  const planId = 'fixture-source-labels';
  const next = [task(0, 2), task(1, 1), task(2, 2, true), task(3, edge ? 1 : 2, true)];
  const proposed = applied ? [] : next.slice(1);
  return {
    planId, total: 38, unassigned: 0, sources, aligned: applied, blocked: [],
    moves: proposed.map(({ sessionId, title, source, destination }) => ({
      sessionId, title, from: source!, to: destination!.source,
      targetKey: modelGroupCandidateKey({ ...destination!, providerId: destination!.providerId!, agentKind: 'codex' }),
    })),
    details: {
      sources, older: 0, actualRatio: [24, 8, 4], targetRatio: [1, 1, 1], proposed,
      pending: (applied ? next : next.slice(0, 1)).map(row => ({ ...row, planId })),
      unchanged: [], unchangedCounts: [], retiringSources: [{ key: sources[3]!.key, count: 2 }],
    },
  };
}

function activityPoolPlan(activityWindow: ModelGroupAlignmentActivityWindow, appliedMoves: ModelGroupAlignmentPlanView['moves'] = [], polish = false): ModelGroupAlignmentPlanView {
  const now = Date.now();
  const day = MODEL_GROUP_ALIGNMENT_WINDOW_MS;
  const model = 'gpt-6.2-sol';
  const agentKind = 'codex' as const;
  const members = (polish ? polishMembers : activityPoolMembers).map(member => ({
    ...member, source: modelGroupSourceKey(member), model, agentKind,
  }));
  const [local, remote, disabled, shared] = members;
  const targets = [local, remote].map(member => ({ source: member.source, key: modelGroupCandidateKey(member), accountOnly: false }));
  const makeTask = (id: string, source: string, days: number): AlignmentTask => ({
    id, source, activeAt: now - (days + 0.5) * day, running: false, pending: false,
    cacheExpired: true, contextTokens: 20, targets, blocked: [],
  });
  const [today, threeDays, sevenDays] = polish ? [37, 49, 53] : [31, 35, 39];
  const disabledCount = polish ? 33 : 43;
  const tasks = [
    ...Array.from({ length: sevenDays }, (_, i) => makeTask(`active-${i + 1}`, local.source, i < today ? 0 : i < threeDays ? 2 : 5)),
    ...Array.from({ length: disabledCount }, (_, i) => ({ ...makeTask(`disabled-${i + 1}`, disabled.source, i === 0 ? 0 : i < 26 ? 5 : 8), retiring: true })),
    ...(polish && shared ? [
      ...Array.from({ length: 7 }, (_, i) => makeTask(`remote-${i + 1}`, remote.source, 0)),
      ...Array.from({ length: 8 }, (_, i) => ({ ...makeTask(`shared-${i + 1}`, shared.source, 4), retiring: true })),
    ] : []),
  ];
  const sources = members.map(member => ({
    key: member.source, weight: member.weight, ...(member.off ? { retiring: true as const } : {}),
  }));
  const applied = new Map(appliedMoves.map(move => [move.sessionId, move]));
  const plan = planModelGroupAlignment(sources, tasks.map(task => {
    const move = applied.get(task.id);
    return move ? { ...task, source: move.to, currentSource: move.from, pending: true } : task;
  }), 'weighted', now, activityWindow);
  const view = (move: { sessionId: string; from: string; to: string }) => {
    const task = tasks.find(task => task.id === move.sessionId)!;
    const [kind, number] = task.id.split('-');
    const title = kind === 'disabled' ? `停用订阅任务 ${number}` : kind === 'shared' ? `停用分享任务 ${number}` : `活跃任务 ${number}`;
    return {
      sessionId: move.sessionId, source: move.from, providerId: move.from === disabled.source ? disabled.providerId : local.providerId,
      title,
      model, agentKind, activeAt: task.activeAt, running: false, reasons: ['cache-expired' as const],
      ...(task.retiring ? { fromDisabledSource: true as const } : {}),
      destination: move.to === remote.source ? remote : local,
    };
  };
  const proposed = plan.moves.map(view);
  const movingIds = new Set([...plan.moves, ...appliedMoves].map(move => move.sessionId));
  const unchanged = tasks.filter(task => !task.retiring && task.activeAt > now - Number(activityWindow) * day && !movingIds.has(task.id))
    .map(task => ({ sessionId: task.id, title: `活跃任务 ${task.id.split('-')[1]}`, source: task.source ?? undefined,
      model, agentKind, activeAt: task.activeAt, running: false, stayReason: 'at-target' as const }));
  const planId = 'fixture-activity-pool';
  const before = new Map(sources.map(source => [source.key, 0]));
  for (const task of tasks) {
    if (task.source && (task.retiring || task.activeAt > now - Number(activityWindow) * day)) {
      before.set(task.source, before.get(task.source)! + 1);
    }
  }
  return {
    ...plan, planId,
    moves: plan.moves.map((move, i) => ({ ...move, title: proposed[i]!.title })),
    details: { older: 0, actualRatio: [], targetRatio: polish ? [1, 1] : [2, 1],
      pending: appliedMoves.map(move => ({ ...view(move), planId })), proposed, unchanged, unchangedCounts: [{ reason: 'at-target', count: unchanged.length }],
      sources: plan.sources.map(source => ({ ...source, actual: before.get(source.key)! })),
      retiringSources: sources.filter(source => source.retiring).map(source => ({ key: source.key, count: before.get(source.key)! })) },
  };
}
const additionalAlignmentDevices = ['构建机', '测试机', '演示笔记本', '办公室电脑', '备用电脑', '共享工作站', '设计工作站']
  .map((name, index) => ({ deviceId: `alignment-fixture-extra-${index}`, name }));
const manyAlignmentSources = [
  { providerId: 'openai', accountId: 'default', actual: 6, projected: 3 },
  { providerId: 'openai', agentDeviceId: alignmentDevice.deviceId, actual: 2, projected: 3 },
  { providerId: 'openai', agentDeviceId: 'share:alex', actual: 1, projected: 3 },
  ...additionalAlignmentDevices.map(({ deviceId }, index) => ({
    providerId: 'openai', agentDeviceId: deviceId,
    actual: [8, 1, 4, 2, 2, 1, 3][index]!,
    projected: [6, 2, 5, 2, 2, 1, 3][index]!,
  })),
];
const alignmentTasks = [
  { title: '整理发布记录', agentDeviceId: alignmentDevice.deviceId },
  { title: '核对订单摘要', agentDeviceId: 'share:alex' },
  { title: '补全测试说明', agentDeviceId: 'share:alex' },
];
const shareProviders = [
  provider('openai', 'OpenAI', GPT, { remoteInvocationEnabled: true }),
];

const catalog = (providers: ProviderView[]) => ({
  providers,
  providerOrder: providers.map((item) => item.id),
  loading: false,
  error: null,
  unsupported: false,
  refetch: async () => {},
  ownerGeneration: 1,
});

const sourceDetailFixture = {
    local: catalog(localProviders),
    remote: new Map([['share:alex', catalog(shareProviders)]]),
    selectable: { devices: [] },
    shareName: {
      devices: [{ deviceId: 'share:alex', name: 'OpenAI · Alex' }],
      pluginEngineDevices: [],
      loaded: true,
      nameFor: (id: string) => (id === 'share:alex' ? 'Alex' : null),
      isKnown: (id: string) => id === 'share:alex',
      isReceived: (id: string) => id === 'share:alex',
    },
    modelRouteDevices: {
      devices: [{ deviceId: 'share:alex', name: 'OpenAI · Alex' }],
      leadAgentDeviceId: null,
    },
    pluginEngines: [],
    devicesPluginEngines: { catalogues: new Map(), read: async () => {} },
    localGroups: {},
};

Object.assign(window, { sourceDetailFixture });

const taskRouteIndex: ProviderTaskRouteIndex = {
  selfDeviceId: null,
  local: localProviders,
  remote: new Map([['share:alex', catalog(shareProviders)]]),
  shares: [{ shareId: 'alex', providerId: 'openai' }],
  engines: [],
  visible: new Set([providerTaskKey(null, 'byok-1'), providerTaskKey('share:alex', 'openai')]),
  foldedInto: new Map(),
  groupMembers: new Map(),
};

const fixtureSessions = [
  ['routed-session', '检查接口超时', 'byok-1', undefined],
  ['shared-session', '整理发布记录', 'openai', 'share:alex'],
  ['direct-session', '直接使用 OpenAI-Codex', 'byok-1', undefined],
].map(([id, title, providerId, agentDeviceId]) => ({
  id, title, providerId, agentDeviceId, agentKind: 'codex', model: 'gpt-6.2-sol', status: 'active', workspaceKind: 'dialogue',
  updatedAt: '2026-12-09T10:00:00Z',
  ...(id !== 'direct-session' ? { modelGroupBinding: {
    selection: { type: 'route', id: 'src:gpt-6.2-sol' }, routeName: 'OpenAI',
    parentId: 'auto:openai', parentName: 'OpenAI', isSourceRoute: true, autoSwitch: true,
  } } : {}),
}) as Session);

const alignmentTaskRows = (applied: boolean): Session[] => alignmentTasks.map(({ title, agentDeviceId }, index) => {
  const local = fixtureSessions[0]!;
  return {
    ...local, id: `fixture-align-${index}`, title, providerId: 'openai',
    modelGroupBinding: {
      ...local.modelGroupBinding!, currentAccountId: 'default',
      ...(applied ? { alignmentTarget: { agentKind: 'codex', providerId: 'openai', model: local.model, agentDeviceId } } : {}),
    },
  };
});

const alignmentIndex: ProviderTaskRouteIndex = {
  ...taskRouteIndex, remote: new Map([...taskRouteIndex.remote, [alignmentDevice.deviceId, catalog(shareProviders)]]),
};

const modelRouteName = '模型路由验收';
const modelRouteId = 'fixture-model-alignment';
const modelRouteModel = 'gpt-6-luna';
const modelRouteDeviceName = '演示 MBP (9)';
const modelRouteDevices = ['model-route-mbp-a', 'model-route-mbp-b'].map(deviceId => ({ deviceId, name: modelRouteDeviceName }));
const modelRouteLocal = provider('loopback-fixture', '演示订阅 · 本机回环', [[modelRouteModel, 'GPT-6 Luna']]);
const modelRouteRemote = provider('openai', 'OpenAI', [[modelRouteModel, 'GPT-6-Luna']], { remoteInvocationEnabled: true });
const modelRouteFrom = { agentKind: 'codex', providerId: modelRouteLocal.id, model: modelRouteModel, off: true } as const;
const modelRouteTo = { agentKind: 'codex', providerId: modelRouteRemote.id, model: modelRouteModel, agentDeviceId: modelRouteDevices[0]!.deviceId } as const;
const modelRouteConfig: ModelGroupsConfig = {
  routes: [{ id: modelRouteId, name: modelRouteName, strategy: 'weighted', candidates: [modelRouteFrom, modelRouteTo] }],
};
const modelRouteRemoteCatalogs = new Map(modelRouteDevices.map(({ deviceId }) => [deviceId, catalog([modelRouteRemote])]));
const modelRouteIndex: ProviderTaskRouteIndex = {
  ...taskRouteIndex, local: [modelRouteLocal], remote: modelRouteRemoteCatalogs,
  visible: new Set([providerTaskKey(null, modelRouteLocal.id)]),
  deviceNames: new Map(modelRouteDevices.map(({ deviceId, name }) => [deviceId, name])),
};
const modelRouteTaskId = 'fixture-model-route-task';
const modelRouteBinding = { selection: { type: 'route', id: modelRouteId }, routeName: modelRouteName, autoSwitch: true } as const;

function ModelRouteAlignmentDemo() {
  const usage = useProviderTasksInUse(providerTaskKey(null, modelRouteLocal.id), modelRouteIndex.local, modelRouteIndex);
  const tasks = useProviderTaskHeader(usage, { providerName: modelRouteLocal.name });
  return <ConfirmDialogProvider>
    <main className="mx-auto w-full max-w-[780px] p-6">
      <div ref={tasks.rootRef} data-model-alignment-task-list>{tasks.usageStatus}{tasks.dialog}</div>
      <ModelGroupsSection taskRouteIndex={modelRouteIndex} />
    </main>
  </ConfirmDialogProvider>;
}

const modelFilterSessions: Session[] = [
  ...fixtureSessions,
  { ...fixtureSessions[0]!, id: 'same-model-session', title: '核对发布清单' },
  {
    ...fixtureSessions[0]!, id: 'next-model-session', title: '检查新模型表现',
    runtimePending: {
      generation: 1, source: 'agent',
      profile: { model: 'gpt-6.2-astra', providerId: 'byok-1', agentKind: 'codex', effort: null, fastMode: false },
    },
  },
  {
    ...fixtureSessions[0]!, id: 'manual-next-session', title: '复核接口性能',
    runtimePending: {
      generation: 1, source: 'agent',
      profile: { model: 'gpt-6.2-sol', providerId: 'openai', agentKind: 'codex', effort: null, fastMode: false },
    },
  },
  { ...fixtureSessions[1]!, id: 'shared-same-model-session', title: '复核发布记录' },
];

const deviceId = 'preview-device';
const groupProvider = provider('preview-group', '研发电脑组', GPT);
const memberProvider = provider('preview-member', '测试 API', GPT, { remoteInvocationEnabled: true });
const secondaryMember = provider('preview-secondary-member', '备用 API', GPT, { remoteInvocationEnabled: true });
const pluginEngine = {
  key: 'demo-harness:demo', providerId: 'acp-plugin:demo-harness:demo', ghostId: 'demo-harness',
  harnessId: 'demo', name: '演示插件引擎', availability: { state: 'available' },
  models: [{ id: 'gpt-6.2-astra', displayName: 'GPT-6.2-Astra' }],
} as PluginEngineView;
const groupConfig: ProviderGroupConfig = {
  strategy: 'expiring', autoSwitch: true,
  members: [
    { key: 'local', kind: 'local', agentDeviceId: null, providerId: groupProvider.id, weight: 1, limit: 1, paused: false },
    ...[memberProvider, secondaryMember].map(item => ({
      key: `device:${deviceId}:${item.id}`, kind: 'device' as const, agentDeviceId: deviceId,
      providerId: item.id, weight: 1, limit: 1, paused: false,
    })),
  ],
};
const coverageLocal = [...localProviders, groupProvider];
const coverageRemote = new Map([...taskRouteIndex.remote, [deviceId, catalog([memberProvider, secondaryMember])]]);
const coverageIndex: ProviderTaskRouteIndex = {
  ...taskRouteIndex,
  local: coverageLocal,
  remote: coverageRemote,
  engines: [{ deviceId: null, engine: pluginEngine }],
  visible: new Set([...taskRouteIndex.visible, providerTaskKey(null, groupProvider.id), providerTaskKey(null, pluginEngine.providerId)]),
  groupMembers: collectRemoteProviderGroups(
    Array.from(coverageRemote, ([id, value]) => ({ deviceId: id, providers: value.providers })),
    { [groupProvider.id]: groupConfig },
  ).memberOf,
};
const coverageSources: ModelGroupSourceRoute['sources'] = [
  { providerId: groupProvider.id },
  { providerId: memberProvider.id, agentDeviceId: deviceId },
  { providerId: pluginEngine.providerId, sameModelsOnly: true },
];
const coverageSessions: Session[] = [
  ...fixtureSessions,
  { ...fixtureSessions[0]!, id: 'account-session', title: '检查线上配额', providerId: 'openai',
    modelGroupBinding: { ...fixtureSessions[0]!.modelGroupBinding!, currentAccountId: 'default' } },
  { ...fixtureSessions[0]!, id: 'group-session', title: '整理构建脚本', providerId: groupProvider.id },
  { ...fixtureSessions[0]!, id: 'group-secondary-session', title: '核对接口文档', providerId: secondaryMember.id, agentDeviceId: deviceId },
  { ...fixtureSessions[0]!, id: 'group-member-session', title: '复核部署差异', providerId: memberProvider.id, agentDeviceId: deviceId },
  { ...fixtureSessions[0]!, id: 'plugin-session', title: '验证插件输出', providerId: pluginEngine.providerId,
    agentKind: 'acp' as Session['agentKind'], model: 'gpt-6.2-astra' },
];

const longModel = 'GPT-6.2-Enterprise-Long-Context-Model-For-Large-Document-Review-And-Audit';
const longModelSession: Session = { ...fixtureSessions[0]!, id: 'long-model-session', title: '复核跨季度账目', model: longModel };

Object.assign(window, {
  settleTaskModelFilterSwitch: () => sessionsStore.patchLocal('next-model-session', { runtimePending: null }),
  addLongModelFilterTask: () => sessionsStore.prependCreated(longModelSession),
});

const creditsWindow = () => ({ usedPercent: 100, resetAtMs: Date.now() + 86_400_000, windowMs: 604_800_000 });

let creditsRoute: ModelGroupsConfig['routes'][number] | undefined;
let firstAccountHasQuota = false;
type CreditsPersistenceFixture = {
  read(): Promise<ModelGroupsConfig>;
  write(config: ModelGroupsConfig): Promise<ModelGroupsConfig>;
};

const creditsPersistence = (window as Window & { creditsPersistenceFixture?: CreditsPersistenceFixture }).creditsPersistenceFixture;


function demoCandidateFacts(candidate: ModelGroupsConfig['routes'][number]['candidates'][number]): ModelGroupCandidateFacts {
  return {
    available: true,
    modelName: 'GPT-6.2-Sol',
    sourceName: candidate.accountId === 'default' ? 'OpenAI · account-a@example.com'
      : candidate.accountId === 'second' ? 'OpenAI · account-b@example.com' : candidate.providerId,
    windows: candidate.accountId ? [{ ...creditsWindow(), usedPercent: candidate.accountId === 'default' && firstAccountHasQuota ? 20 : 100 }] : null,
    ...(candidate.accountId ? { credits: true } : {}),
  };
}

function inspectCreditsRouting() {
  if (!creditsRoute) return null;
  const [first, second, current] = creditsRoute.candidates;
  const now = Date.now();
  const retryRoute = {
    ...creditsRoute,
    candidates: [
      first, second,
      { ...current, off: false },
      { ...current, providerId: 'fixture-later', off: false },
    ],
  };
  const retryFacts = retryRoute.candidates.map((candidate, index) => ({
    ...demoCandidateFacts(candidate),
    windows: [{ ...creditsWindow(), resetAtMs: now + (index + 1) * 3_600_000 }],
  }));
  const pick = pickModelGroupCandidate(retryRoute, retryFacts, { now });
  return { selected: pick.index === null ? null : pick.trace[pick.index] };
}

async function inspectTurnRouting(cause: 'disabled' | 'unavailable' | 'ready') {
  if (!creditsRoute) return null;
  const route = {
    ...creditsRoute,
    candidates: creditsRoute.candidates.map((candidate) => candidate.providerId === 'byok-1'
      ? { ...candidate, off: cause === 'disabled' } : candidate),
  };
  const current = route.candidates.find(candidate => candidate.providerId === 'byok-1')!;
  return evaluateModelGroupBeforeSend({
    now: Date.now,
    config: () => ({ routes: [route] }),
    readBinding: () => ({ selection: { type: 'route', id: route.id }, pickedKey: modelGroupCandidateKey(current), at: Date.now() }),
    candidateFacts: async () => route.candidates.map(candidate => ({
      ...demoCandidateFacts(candidate),
      ...(cause === 'ready' && candidate.accountId === 'second'
        ? { windows: [{ ...creditsWindow(), usedPercent: 20 }] } : {}),
    })),
  }, 'fixture-credits-task', { ...current, source: 'user' }, { forceCurrentUnavailable: cause !== 'disabled' });
}

function buildInitialConfig(weighted: boolean, mixedTier: boolean, creditsDemo: boolean, coverage: boolean, disabledShare: boolean): ModelGroupsConfig {
  const strategy = weighted ? 'weighted' : 'expiring';
  const route: ModelGroupSourceRoute = {
    id: 'auto:openai',
    name: 'OpenAI',
    strategy,
    auto: true,
    sources: [
      { providerId: 'openai', accountId: 'default', ...(weighted ? { weight: 3 } : {}) },
      { providerId: 'openai', accountId: 'second', ...(weighted ? { off: true } : {}), ...(creditsDemo ? { allowCredits: true } : {}) },
      ...(coverage ? coverageSources : []),
      { providerId: 'byok-1', ...(weighted ? { weight: 2 } : {}), ...(creditsDemo ? { off: true } : {}) },
      { providerId: 'openai', agentDeviceId: 'share:alex', ...(creditsDemo || disabledShare ? { off: true } : {}) },
      ...(mixedTier ? [{ providerId: 'mixed-kimi' }] : []),
    ],
  };
  return {
    sourceRoutes: [route],
    routes: GPT.map(([model, name]) => ({
      id: `src:${model}`,
      name,
      strategy,
      parent: { id: 'auto:openai', name: 'OpenAI' },
      candidates: route.sources.filter((source) => source.providerId !== 'mixed-kimi').map((source) => ({
        agentKind: source.providerId === pluginEngine.providerId ? 'acp' as const : 'codex' as const,
        providerId: source.providerId,
        ...(source.accountId ? { accountId: source.accountId } : {}),
        ...(source.agentDeviceId ? { agentDeviceId: source.agentDeviceId } : {}),
        ...(source.off ? { off: true } : {}),
        ...(source.allowCredits === true ? { allowCredits: true } : {}),
        ...(source.weight ? { weight: source.weight } : {}),
        model,
      })),
    })),
  };
}

function SourceDetailDemo({ weighted, mixedTier, showTasks, creditsDemo, alignment, alignmentDevices, manySources, activityPool, polish, retiring, allClosed, coverage, disabledShare, labelDemo }: {
  weighted: boolean; mixedTier: boolean; showTasks: boolean; creditsDemo: boolean; alignment: boolean; alignmentDevices: boolean; retiring: boolean; allClosed: boolean; coverage: boolean; disabledShare: boolean;
  manySources: boolean;
  activityPool: boolean;
  polish: boolean;
  labelDemo?: 'mixed' | 'edge';
}) {
  const location = useLocation();
  const [config, setConfig] = useState<ModelGroupsConfig>(() => buildInitialConfig(weighted, mixedTier, creditsDemo, coverage, disabledShare));
  const { options, localProvidersLoaded } = useSourceOptions();
  const route = config.sourceRoutes?.[0] ?? buildInitialConfig(weighted, mixedTier, creditsDemo, coverage, disabledShare).sourceRoutes![0];
  const [persisted, setPersisted] = useState<ModelGroupsConfig | null>(null);
  useEffect(() => {
    if (creditsDemo && creditsPersistence) void creditsPersistence.read().then(setPersisted);
  }, [creditsDemo]);
  const persistedSources = persisted?.autoSources?.[route.id] ?? config.autoSources?.[route.id];
  const alignmentRoute = useState<ModelGroupSourceRoute>(() => ({
    ...route, sources: labelDemo ? labelDemoMembers(labelDemo === 'edge') : polish ? polishMembers : activityPool ? activityPoolMembers : manySources ? manyAlignmentSources.map(({ actual, projected, ...source }) => ({ ...source, weight: projected })) : [
      { providerId: 'openai', accountId: 'default', weight: 1, ...(retiring || allClosed ? { off: true } : {}) },
      ...(alignmentDevices ? [
        { providerId: 'openai', agentDeviceId: alignmentDevice.deviceId, weight: 1 },
        { providerId: 'openai', agentDeviceId: 'share:alex', weight: 1 },
      ] : [{ providerId: 'openai', accountId: 'second', weight: 3, ...(allClosed ? { off: true } : {}) }]),
    ],
  }))[0];
  const [alternate, setAlternate] = useState(false);
  useEffect(() => {
    if (!alignment) return;
    const update = () => setAlternate(window.location.hash === '#alternate');
    window.addEventListener('hashchange', update);
    return () => window.removeEventListener('hashchange', update);
  }, [alignment]);
  const visibleRoute = alignment ? (alternate ? { ...alignmentRoute, id: 'alignment-alternate' } : alignmentRoute)
    : persistedSources ? { ...route, sources: persistedSources } : route;
  if (creditsDemo) {
    creditsRoute = {
      ...config.routes[0],
      candidates: config.routes[0].candidates.map((candidate, index) => ({
        ...candidate, allowCredits: (persistedSources ?? route.sources)[index]?.allowCredits,
      })),
    };
  }
  return (
    <ConfirmDialogProvider>
      <main data-fixture-path={location.pathname} data-credits-loaded={persisted ? true : undefined} className="mx-auto max-h-dvh w-full max-w-[780px] overflow-y-auto p-6">
        <SourceRouteDetail
          route={visibleRoute}
          config={config}
          options={options}
          localProvidersLoaded={localProvidersLoaded}
          taskRouteIndex={coverage ? coverageIndex : labelDemo ? {
            ...alignmentIndex,
            local: sourceDetailFixture.local.providers,
            remote: sourceDetailFixture.remote,
            deviceNames: new Map([[labelDemoDevice.deviceId, labelDemoDevice.name]]),
          } : polish ? {
            ...alignmentIndex, deviceNames: new Map([[alignmentDevice.deviceId, '演示 MBP']]),
          } : alignmentDevices ? alignmentIndex : showTasks || manySources ? taskRouteIndex : undefined}
          save={async (change) => {
            if (creditsDemo && creditsPersistence) {
              const current = { ...config, sourceRoutes: [visibleRoute], autoSources: persisted?.autoSources };
              const saved = await creditsPersistence.write(change(current));
              setPersisted(saved);
              return true;
            }
            setConfig((current) => {
              const next = change(current);
              if (!creditsDemo) return next;
              return { ...next, sourceRoutes: next.sourceRoutes?.map(item => ({
                ...item, sources: next.autoSources?.[item.id] ?? item.sources,
              })) };
            });
            return true;
          }}
          onBack={() => undefined}
        />
      </main>
    </ConfirmDialogProvider>
  );
}

function RemoteSourceNote() {
  const { t, i18n } = useTranslation();
  const devices = deviceLinkNameSources([
    { deviceId: 'desk', name: '剪辑室', selfName: 'STUDIO-PC', isSelf: true, platform: 'win32' } as DeviceLinkDeviceView,
    { deviceId: 'render', name: '渲染室', isSelf: false, platform: 'win32' } as DeviceLinkDeviceView,
  ], routeSourceNameForSelf('render'));
  const note = buildModelGroupRouteNote({
    outcome: 'routed', groupName: 'Writing', modelName: 'GPT-5.4', sourceName: 'OpenAI',
    route: { agentKind: 'codex', providerId: 'demo', model: 'gpt-5.4', agentDeviceId: 'desk' },
    why: 'weighted', quota: null, trace: [],
  }, '', t, i18n.language, modelGroupLocationNameFrom(devices));
  return <main className="mx-auto max-w-[680px] px-8 py-10">
    {note && <SystemCard cardType="plugin-model-route" data={{ ...note }} />}
  </main>;
}

void mountPage({
  route: '/settings?tab=model-groups',
  host: (ctx) => {
    if (ctx.data.mode === 'alignment-model-route') {
      Object.assign(sourceDetailFixture, {
        local: catalog([modelRouteLocal]), remote: modelRouteRemoteCatalogs,
        selectable: { devices: modelRouteDevices.map(device => ({ ...device, online: true, platform: 'darwin' })) },
        modelRouteDevices: { devices: modelRouteDevices, leadAgentDeviceId: null },
      });
      let applied = false;
      const from = modelGroupCandidateKey(modelRouteFrom);
      const to = modelGroupCandidateKey(modelRouteTo);
      const sources = [{ key: from, actual: 1, projected: 0, target: 0 }, { key: to, actual: 0, projected: 1, target: 1 }];
      const task = { sessionId: modelRouteTaskId, title: '整理交接记录', agentKind: 'codex', model: modelRouteModel,
        providerId: modelRouteLocal.id, running: false, activeAt: Date.now(), destination: { ...modelRouteTo, source: to },
      } satisfies ModelGroupAlignmentTaskView;
      return {
        maker: {
          auxiliaryModelHealthGet: async () => ({ status: 'ok' }),
          auxiliaryModelSettingsGet: async () => ({ models: [], defaults: { models: [] }, isCustomized: false, customizedKeys: [] }),
          subagentModelSettingsGet: async () => ({
            ...SUBAGENT_MODEL_SETTINGS_DEFAULTS, defaults: SUBAGENT_MODEL_SETTINGS_DEFAULTS, isCustomized: false, customizedKeys: [],
          }),
        },
        localDb: { sessions: { list: async () => [{
          ...fixtureSessions[0], ...modelRouteFrom, id: modelRouteTaskId, title: task.title,
          modelGroupBinding: { ...modelRouteBinding, ...(applied ? { alignmentTarget: modelRouteTo } : {}) },
        }] } },
        modelGroups: {
          get: async () => modelRouteConfig,
          decisions: async () => [],
          alignmentPlan: async (): Promise<ModelGroupAlignmentPlanView> => ({
            planId: 'fixture-model-alignment-plan', total: 1, unassigned: 0, sources, aligned: applied,
            moves: applied ? [] : [{ sessionId: task.sessionId, title: task.title, from, to, targetKey: to }], blocked: [],
            details: { older: 0, actualRatio: [1, 0], targetRatio: [0, 1], sources, unchanged: [], unchangedCounts: [],
              pending: applied ? [{ ...task, planId: 'fixture-model-alignment-plan' }] : [], proposed: applied ? [] : [task] },
          }),
          alignmentApply: async () => {
            applied = true;
            sessionsStore.patchLocal(modelRouteTaskId, { modelGroupBinding: { ...modelRouteBinding, alignmentTarget: modelRouteTo } });
            return { planId: 'fixture-model-alignment-plan', pending: 1 };
          },
        },
      };
    }
    const weighted = ctx.data.mode === 'weighted' || ctx.data.mode === 'alignment';
    const now = Date.parse('2026-11-28T10:00:00Z');
    const creditsDemo = ctx.data.mode === 'credits';
    const coverage = ctx.data.mode === 'source-coverage';
    if (coverage) {
      Object.assign(sourceDetailFixture, {
        local: catalog(coverageLocal),
        remote: coverageRemote,
        modelRouteDevices: { devices: [...sourceDetailFixture.modelRouteDevices.devices, { deviceId, name: '演示电脑' }], leadAgentDeviceId: null },
        pluginEngines: [pluginEngine],
        localGroups: { [groupProvider.id]: groupConfig },
      });
    }
    const polish = ctx.data.alignmentState === 'ui-polish';
    const labelDemo = ctx.data.labelDemo;
    if (labelDemo) {
      Object.assign(sourceDetailFixture, {
        local: catalog([...localProviders, provider(labelLocalApi.providerId, 'OpenAI API', GPT, { auth: { method: 'api-key' } })]),
        remote: new Map([...sourceDetailFixture.remote, [labelDemoDevice.deviceId, catalog([
          provider(labelRemote.providerId, 'OpenAI', GPT),
          provider(labelRemoteApi.providerId, 'OpenAI API', GPT, { auth: { method: 'api-key' } }),
          provider(labelLong.providerId, 'OpenAI API · 团队测试专用的超长来源显示名称示例', GPT, { auth: { method: 'api-key' } }),
        ])]]),
        modelRouteDevices: { devices: [...sourceDetailFixture.modelRouteDevices.devices.map(device => device.deviceId === 'share:alex'
          ? { ...device, name: '来自队友的分享' } : device), labelDemoDevice], leadAgentDeviceId: null },
      });
    }
    const activityPool = ctx.data.alignmentState === 'activity-pool' || polish;
    const alignmentDevices = ctx.data.alignmentState === 'remote-running' || activityPool;
    const manySources = ctx.data.alignmentState === 'many-sources';
    if (alignmentDevices || manySources) {
      const devices = manySources ? [alignmentDevice, ...additionalAlignmentDevices] : [alignmentDevice];
      Object.assign(sourceDetailFixture, {
        remote: new Map([...sourceDetailFixture.remote, ...devices.map(device => [device.deviceId, catalog(shareProviders)] as const)]),
        modelRouteDevices: { devices: [...sourceDetailFixture.modelRouteDevices.devices, ...devices], leadAgentDeviceId: null },
      });
    }
    if (polish) {
      Object.assign(sourceDetailFixture, {
        modelRouteDevices: {
          ...sourceDetailFixture.modelRouteDevices,
          devices: sourceDetailFixture.modelRouteDevices.devices.map(device => device.deviceId === alignmentDevice.deviceId
            ? { ...device, name: '演示 MBP' }
            : device.deviceId === 'share:alex' ? { ...device, name: '来自队友的分享' } : device),
        },
      });
    }
    const disabledShare = ctx.data.mode === 'next-turn-source-changes';
    const shareTask = fixtureSessions[1]!;
    const localTask = fixtureSessions[0]!;
    const effective = (providerId: string, agentDeviceId: string | null) => ({
      agentKind: 'codex' as const, model: shareTask.model, providerId, agentDeviceId, effort: null, fastMode: false,
    });
    const settledRows = () => sessionStorage.getItem('next-turn-source-changes') === 'settled' ? [
      { ...shareTask, runtimeEffective: effective('byok-1', null) },
      { ...localTask, runtimeEffective: effective('openai', 'share:alex') },
    ] : [shareTask, localTask];
    if (disabledShare) Object.assign(window, {
      markSourceTransfer: () => sessionsStore.patchLocal(shareTask.id, { runtimePending: {
        generation: 1, source: 'agent', profile: effective('byok-1', null),
      } }),
      settleSourceTransfers: () => {
        sessionStorage.setItem('next-turn-source-changes', 'settled');
        for (const row of settledRows()) sessionsStore.patchLocal(row.id, { runtimeEffective: row.runtimeEffective, runtimePending: null });
      },
    });
    firstAccountHasQuota = ctx.data.firstAccountHasQuota === true;
    if (creditsDemo) Object.assign(window, { inspectCreditsRouting, inspectTurnRouting });
    const usage = (balance: string, usedPercent = 100) => ({
      codex: {
        buckets: { codex: {
          limitId: 'codex', limitName: null, updatedAt: Date.now(), secondary: null,
          primary: { usedPercent, windowMinutes: 10080, resetsAt: Math.floor(creditsWindow().resetAtMs / 1000) },
        } },
        credits: { hasCredits: true, unlimited: false, balance },
      },
    });
    const pool: SubscriptionPoolView = {
      provider: 'openai',
      providerId: 'openai',
      strategy: 'expiring',
      accounts: [
        { id: 'default', identity: labelDemo ? 'user@example.com' : 'account-a@example.com', status: 'ready', ...(creditsDemo ? { usage: usage('32400', firstAccountHasQuota ? 20 : 100) } : {}), running: 0, weight: 1, limit: 4, paused: false },
        { id: 'second', identity: 'account-b@example.com', status: 'ready', ...(creditsDemo ? { usage: usage('12600') } : {}), running: 0, weight: 1, limit: 4, paused: false },
      ],
    };
    const resolveResult = (): ModelGroupResolveResult => ({
      outcome: 'routed',
      groupName: 'OpenAI',
      route: { agentKind: 'codex', providerId: 'openai', accountId: 'default', model: 'gpt-6.2-sol' },
      modelName: 'GPT-6.2-Sol',
      sourceName: 'OpenAI · account-a@example.com',
      why: weighted ? 'weighted' : 'expiring',
      quota: { usedPercent: 18, resetAtMs: now + 2 * 3_600_000, windowMs: 5 * 3_600_000 },
      trace: [
        {
          agentKind: 'codex', providerId: 'openai', accountId: 'default', model: 'gpt-6.2-sol',
          modelName: 'GPT-6.2-Sol', sourceName: 'OpenAI · account-a@example.com',
          state: 'picked', why: weighted ? 'weighted' : 'expiring',
          quota: { usedPercent: 18, resetAtMs: now + 2 * 3_600_000, windowMs: 5 * 3_600_000 },
        },
        {
          agentKind: 'codex', providerId: 'openai', accountId: 'second', model: 'gpt-6.2-sol',
          modelName: 'GPT-6.2-Sol', sourceName: 'OpenAI · account-b@example.com',
          state: weighted ? 'skipped' : 'standby', why: weighted ? 'off' : 'standby',
          quota: { usedPercent: 52, resetAtMs: now + 4 * 3_600_000, windowMs: 5 * 3_600_000 },
        },
        {
          agentKind: 'codex', providerId: 'byok-1', model: 'gpt-6.2-sol',
          modelName: 'GPT-6.2-Sol', sourceName: 'OpenAI-Codex',
          state: 'standby', why: 'standby', quota: null,
        },
        {
          agentKind: 'codex', providerId: 'openai', agentDeviceId: 'share:alex', model: 'gpt-6.2-sol',
          modelName: 'GPT-6.2-Sol', sourceName: 'OpenAI',
          state: 'standby', why: 'standby',
          quota: { usedPercent: 10, resetAtMs: now + 4 * 3_600_000, windowMs: 5 * 3_600_000 },
        },
      ],
    });
    let applied = false;
    let appliedActivityMoves: ModelGroupAlignmentPlanView['moves'] = [];
    let lastActivityWindow: ModelGroupAlignmentActivityWindow = '1';
    const alignmentPlan = async ({ activityWindow = '1' }: { activityWindow?: ModelGroupAlignmentActivityWindow } = {}): Promise<ModelGroupAlignmentPlanView> => {
      const windowChanged = lastActivityWindow !== activityWindow;
      lastActivityWindow = activityWindow;
      if ((polish || labelDemo) && windowChanged) await new Promise(resolve => setTimeout(resolve, 1600));
      if (labelDemo) return labelDemoPlan(labelDemo === 'edge', applied);
      if (activityPool) return activityPoolPlan(activityWindow, appliedActivityMoves, polish);
      const extra = ctx.data.alignmentState === 'activity-window' ? { '1': 0, '3': 1, '7': 2 }[activityWindow] ?? 0 : 0;
      const balanced = ctx.data.alignmentState === 'activity-window' && activityWindow === '1';
      const blocked = ['blocked', 'all-closed'].includes(ctx.data.alignmentState);
      const retiring = ctx.data.alignmentState === 'retiring';
      const first = modelGroupSourceKey({ providerId: 'openai', accountId: 'default' });
      const second = modelGroupSourceKey(alignmentDevices
        ? { providerId: 'openai', agentDeviceId: alignmentDevice.deviceId } : { providerId: 'openai', accountId: 'second' });
      const shared = modelGroupSourceKey({ providerId: 'openai', agentDeviceId: 'share:alex' });
      const model = 'gpt-6.2-sol';
      const targetKey = modelGroupCandidateKey({ providerId: 'openai', accountId: 'second', agentKind: 'codex', model });
      const view = (title: string, i: number): ModelGroupAlignmentTaskView => ({
        sessionId: `fixture-align-${i}`, title, model, providerId: 'openai', agentKind: 'codex',
        activeAt: Date.now() - (i + 1) * 10 * 60_000, running: false,
      });
      const planId = 'fixture-plan';
      requestAnimationFrame(() => requestAnimationFrame(() => Object.assign(window, { alignmentFixtureReady: true })));
      if (manySources) {
        const destinations = [1, 2, 2, 4, 5];
        const titles = ['整理发布记录', '核对订单摘要', '补全测试说明', '汇总评审反馈', '核对迁移进度'];
        const sources = manyAlignmentSources.map(source => ({
          key: modelGroupSourceKey(source), actual: source.actual, projected: source.projected, target: source.projected,
        }));
        const proposed = destinations.map((destination, index): ModelGroupAlignmentTaskView => {
          const { providerId, agentDeviceId } = manyAlignmentSources[destination]!;
          return {
            ...view(titles[index]!, index), running: index === 4, reasons: ['shorter'],
            destination: { providerId, agentDeviceId, model, source: sources[destination]!.key },
          };
        });
        const moves = proposed.map((task, index) => ({
          sessionId: task.sessionId, title: task.title, from: sources[index < 3 ? 0 : 3]!.key, to: task.destination!.source,
          targetKey: modelGroupCandidateKey({ providerId: task.destination!.providerId!, agentDeviceId: task.destination!.agentDeviceId,
            agentKind: 'codex', model }),
        }));
        return { planId, total: 30, unassigned: 0, sources, aligned: applied, moves: applied ? [] : moves, blocked: [], details: {
          older: 4, otherComputers: 2, sources, actualRatio: sources.map(source => source.actual),
          targetRatio: sources.map(source => source.projected),
          pending: applied ? proposed.map(task => ({ ...task, planId })) : [],
          proposed: applied ? [] : proposed,
          unchanged: Array.from({ length: 25 }, (_, i) => ({ ...view(`演示任务 ${i + 1}`, i + 5), stayReason: 'at-target' })),
          unchangedCounts: [{ reason: 'at-target', count: 25 }],
        } };
      }
      const proposed: ModelGroupAlignmentTaskView[] = blocked || balanced ? [] : ['整理发布记录', '核对订单摘要', '补全测试说明', '汇总评审反馈', '核对迁移进度'].slice(0, retiring ? 2 : 3 + extra).map((title, i) => ({
        ...view(title, i),
        running: alignmentDevices && i === 2,
        ...(retiring ? { fromDisabledSource: true as const, activeAt: now - 8 * MODEL_GROUP_ALIGNMENT_WINDOW_MS } : {}),
        destination: { source: alignmentDevices && i !== 0 ? shared : second, providerId: 'openai', model,
          ...(alignmentDevices ? { agentDeviceId: alignmentTasks[i]!.agentDeviceId } : {}) },
        reasons: i === 0 ? ['cache-expired', 'shorter'] : i === 1 ? ['cache-expired'] : ['shorter'],
      }));
      const unchanged: ModelGroupAlignmentTaskView[] = retiring ? [] : [
        { ...view('检查跨端消息', 3), running: true, stayReason: alignmentDevices ? 'at-target' : 'running' },
        { ...view('同步迭代计划', 4), running: true, stayReason: alignmentDevices ? 'at-target' : 'running' },
        ...['检查安装包', '更新需求清单', '检查入口文案', ...(alignmentDevices ? ['归档测试结果'] : [])].map((title, i) => ({ ...view(title, i + 5), stayReason: 'at-target' as const })),
      ];
      if (blocked) unchanged.push(...['整理发布记录', '核对订单摘要', '补全测试说明'].map((title, i) => ({
        ...view(title, i), stayReason: 'context' as const,
      })));
      const sources = alignmentDevices ? [
        { key: first, actual: 6, projected: 3, target: 3 },
        { key: second, actual: 2, projected: 3, target: 3 },
        { key: shared, actual: 1, projected: 3, target: 3 },
      ] : balanced ? [
        { key: first, actual: 1, projected: 1, target: 1 },
        { key: second, actual: 2, projected: 2, target: 2 },
      ] : retiring ? [
        { key: first, actual: 2, projected: 0, target: 0, retiring: true as const },
        { key: second, actual: 0, projected: 0, target: 0 },
      ] : [
        { key: first, actual: applied ? 3 : 6 + extra, projected: blocked ? 6 : 3, target: 2 },
        { key: second, actual: applied ? 5 : 2, projected: blocked ? 2 : 5 + extra, target: 6 },
      ];
      const moves = proposed.map(task => ({
        sessionId: task.sessionId, title: task.title, from: first, to: task.destination!.source,
        targetKey: alignmentDevices ? modelGroupCandidateKey({ providerId: 'openai', agentKind: 'codex', model,
          agentDeviceId: task.destination!.source === shared ? 'share:alex' : alignmentDevice.deviceId,
        }) : targetKey,
      }));
      return { planId, total: alignmentDevices ? 9 : balanced ? 3 : 8 + extra, unassigned: 0, sources, aligned: applied || balanced, moves: applied ? [] : moves,
        blocked: blocked ? [ctx.data.alignmentState === 'all-closed' ? 'unavailable' : 'context'] : [], details: {
          older: 4, otherComputers: 2,
          ...(ctx.data.alignmentState === 'retiring' ? { retiringSources: [{ key: first, count: 2 }] } : {}),
          actualRatio: alignmentDevices ? [6, 2, 1] : applied ? [3, 5] : [3, 1], targetRatio: alignmentDevices ? [1, 1, 1] : [1, 3],
          sources: alignmentDevices || retiring || balanced ? sources : sources.map((source, i) => ({ ...source, actual: i ? 2 : 6 + extra })),
          pending: applied ? proposed.map(task => ({ ...task, planId })) : [], proposed: applied ? [] : proposed,
          unchanged, unchangedCounts: alignmentDevices ? [{ reason: 'at-target', count: 6 }] : [{ reason: 'running', count: 2 }, { reason: 'at-target', count: 3 }, ...(blocked ? [{ reason: 'context' as const, count: 3 }] : [])],
        } };
    };
    return {
      ...(coverage || ctx.data.mode === 'alignment' || ctx.data.mode === 'source-tasks' || ctx.data.mode === 'source-task-model-filter' || disabledShare
        ? { localDb: { sessions: { get: async () => null, list: async () => coverage ? coverageSessions : alignmentDevices ? alignmentTaskRows(applied) : manySources ? []
          : ctx.data.mode === 'source-task-model-filter' ? modelFilterSessions : disabledShare ? settledRows() : fixtureSessions } } }
        : {}),
      subscriptionAccounts: {
        command: async () => pool,
        onChanged: () => () => undefined,
      },
      modelGroups: {
        ...(ctx.data.mode === 'alignment' ? {
          alignmentPlan,
          alignmentApply: async ({ activityWindow = '1' }: { activityWindow?: ModelGroupAlignmentActivityWindow } = {}) => {
            if (labelDemo) {
              const plan = labelDemoPlan(labelDemo === 'edge', applied);
              applied = true;
              return { planId: plan.planId, pending: plan.moves.length };
            }
            if (activityPool) {
              const plan = activityPoolPlan(activityWindow, appliedActivityMoves, polish);
              appliedActivityMoves = [...appliedActivityMoves, ...plan.moves];
              return { planId: plan.planId, pending: plan.moves.length };
            }
            applied = true;
            if (alignmentDevices) {
              for (const row of alignmentTaskRows(true)) sessionsStore.patchLocal(row.id, { modelGroupBinding: row.modelGroupBinding });
            }
            return { planId: 'fixture-plan', pending: manySources ? 5 : 3 };
          },
          alignmentUndo: async () => {
            if (activityPool) {
              const undone = appliedActivityMoves.length;
              appliedActivityMoves = [];
              return { undone };
            }
            applied = false;
            return { undone: 3 };
          },
        } : {}),
        ...(disabledShare ? { get: async () => buildInitialConfig(false, false, false, false, true) } : {}),
        resolve: async () => {
          if (!creditsDemo || !creditsRoute) return resolveResult();
          const facts = creditsRoute.candidates.map(demoCandidateFacts);
          const pick = pickModelGroupCandidate(creditsRoute, facts, { now: Date.now() });
          if (pick.index === null) return { outcome: 'unavailable', groupName: creditsRoute.name, trace: pick.trace };
          const selected = pick.trace[pick.index];
          return {
            ...resolveResult(), route: creditsRoute.candidates[pick.index],
            why: selected.why, sourceName: selected.sourceName, quota: selected.quota, trace: pick.trace,
          };
        },
      },
    };
  },
  render: (ctx) => ctx.data.mode === 'remote-task-source-name' ? <RemoteSourceNote />
    : ctx.data.mode === 'alignment-model-route' ? <ModelRouteAlignmentDemo /> : ctx.data.mode === 'alignment-note' ? (
    <main className="mx-auto max-w-[680px] px-8 py-10">
      <SystemCard cardType="plugin-model-route" data={{
        pluginName: 'OpenAI', outcome: 'routed', modelName: 'GPT-6.2-Sol', source: 'model-group',
        reason: '按路由比例调整，从 OpenAI-Codex 换到 OpenAI 订阅',
      }} />
    </main>
  ) : <><SourceDetailDemo labelDemo={ctx.data.labelDemo} weighted={ctx.data.mode === 'weighted' || ctx.data.mode === 'alignment'} alignment={ctx.data.mode === 'alignment'} alignmentDevices={ctx.data.alignmentState === 'remote-running' || ctx.data.alignmentState === 'activity-pool'} manySources={ctx.data.alignmentState === 'many-sources'} activityPool={ctx.data.alignmentState === 'activity-pool'} polish={ctx.data.alignmentState === 'ui-polish'} retiring={ctx.data.alignmentState === 'retiring'} allClosed={ctx.data.alignmentState === 'all-closed'} mixedTier={ctx.data.mode === 'mixed-tier'}
    showTasks={ctx.data.mode === 'source-tasks' || ctx.data.mode === 'source-task-model-filter' || ctx.data.mode === 'next-turn-source-changes'}
    creditsDemo={ctx.data.mode === 'credits'} coverage={ctx.data.mode === 'source-coverage'} disabledShare={ctx.data.mode === 'next-turn-source-changes'} />
    {ctx.data.alignmentState === 'ui-polish' && <ToastContainer />}
  </>,
});
