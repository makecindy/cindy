import { useEffect, useState } from 'react';
import { ctx as page, mountPage, subscription } from '../../ui-page/harness';
import { OpenAiAccountGroupSection, useOpenAiAccountGroup } from '../../../src/renderer/components/settings/OpenAiAccountGroupSection';
import { ModelGroupsOverview, useModelGroupsOverviewData } from '../../../src/renderer/components/settings/ModelGroupsOverview';
import { RoutingPrivacy, useRoutingAliases } from '../../../src/renderer/components/settings/routingPrivacy';
import { localProviderTaskIndex, providerTaskKey } from '../../../src/renderer/components/settings/providerTaskRows';
import { SourceRouteDetail, useSourceOptions } from '../../../src/renderer/components/settings/ModelGroupsAutoRoutes';
import { ModelGroupsSection } from '../../../src/renderer/components/settings/ModelGroupsSection';
import { ConfirmDialogProvider } from '../../../src/renderer/components/ui/confirm-dialog-provider';
import { ProviderOpenerContext } from '../../../src/renderer/components/settings/ProviderLink';
import { MixedBalanceProvider } from '../../../src/renderer/components/new-chat/MixedBalance';
import { UnifiedModelRail } from '../../../src/renderer/components/new-chat/UnifiedModelRail';
import type { UnifiedRailItem } from '../../../src/renderer/components/new-chat/unifiedModelSelection';
import { QuotaHoverCard } from '../../../src/renderer/components/status/QuotaHoverCard';
import { MixedBalanceHeader, mixedBalanceSections, mixedBalanceSegments } from '../../../src/renderer/components/status/MixedBalanceCard';
import { TaskMixedBalanceScope } from '../../../src/renderer/features/model-groups/TaskMixedBalance';
import { withSourceRouteProviders } from '../../../src/renderer/features/model-groups/sourceRouteProviders';
import { resetModelGroupMapFoldsForTest } from '../../../src/renderer/lib/modelGroupMapFolds';
import { useTranslation } from 'react-i18next';
import { MemoryRouter } from 'react-router-dom';
import type { ProviderView } from '@cindy/model-providers';
import type { ModelGroupDecision } from '../../../src/shared/modelGroupDecisions';
import type { ModelGroupCandidate, ModelGroupsConfig, ModelGroupSelection } from '../../../src/shared/modelGroups';

const provider = (id: string, name: string, agent: 'codex' | 'claude-code', models: [string, string][], extra: Record<string, unknown> = {}) => ({
  id, name, source: 'builtin', agents: [agent], auth: { method: 'api-key' }, connected: true, routing: { [agent]: {} },
  models: { [agent]: models.map(([modelId, modelName], sortOrder) => ({ id: modelId, name: modelName, group: 'g', sortOrder, contextWindow: 400000, efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' })) },
  ...extra,
}) as unknown as ProviderView;

const GPT: [string, string][] = [['gpt-6-astra', 'GPT-6-Astra'], ['gpt-6-sol', 'GPT-6-Sol'], ['gpt-6-luna', 'GPT-6-Luna']];
const CLAUDE: [string, string][] = [['claude-opus', 'Opus 5.5'], ['claude-sonnet', 'Sonnet 5.5']];
const SHARES = ['share:11111111-1111-4111-8111-111111111111', 'share:22222222-2222-4222-8222-222222222222'];
const local = [
  provider('openai', 'OpenAI', 'codex', GPT, { subscriptionAccountKeys: ['account-a', 'account-b'] }),
  provider('byok-1', 'OpenAI-Codex', 'codex', GPT, { source: 'organization', logoKind: 'openai-spectrum' }),
  provider('anthropic', 'Anthropic', 'claude-code', CLAUDE, { subscriptionAccountPool: 'anthropic' }),
];
const groups = {
  anthropic: { strategy: 'expiring', autoSwitch: true, members: [
    { key: 'local', kind: 'local', agentDeviceId: null, providerId: 'anthropic', limit: 4, weight: 1, paused: false },
    { key: 'device:mini:anthropic', kind: 'device', agentDeviceId: 'mini', providerId: 'anthropic', label: 'Mac mini', limit: 4, weight: 1, paused: false },
    { key: 'device:studio:anthropic', kind: 'device', agentDeviceId: 'studio', providerId: 'anthropic', label: 'Studio', limit: 4, weight: 1, paused: false },
  ] },
};
const shared = () => provider('anthropic', 'Anthropic', 'claude-code', CLAUDE, { remoteInvocationEnabled: true });

const gpt = (providerId: string, model: string): ModelGroupCandidate => ({ agentKind: 'codex', providerId, model });
const claude = (agentDeviceId: string | null, model: string): ModelGroupCandidate => ({ agentKind: 'cc', providerId: 'anthropic', model, ...(agentDeviceId ? { agentDeviceId } : {}) });
const MEMBERS = [null, ...SHARES];
const ENGINE_ID = 'acp-plugin:demo-engine:agy';
const lent: ModelGroupCandidate = { agentKind: 'acp', providerId: ENGINE_ID, model: 'claude-opus' };
const config: ModelGroupsConfig = {
  sourceRoutes: [
    { id: 'auto:openai', name: 'OpenAI', strategy: 'expiring', auto: true, sources: [{ providerId: 'openai' }, { providerId: 'byok-1' }] },
    { id: 'auto:anthropic', name: 'Anthropic', strategy: 'expiring', auto: true,
      sources: [...MEMBERS.map((agentDeviceId) => ({ providerId: 'anthropic', ...(agentDeviceId ? { agentDeviceId } : {}) })),
        ...(page.data.fractionalQuota ? [] : [{ providerId: ENGINE_ID, sameModelsOnly: true as const }])] },
  ],
  routes: [
    { id: 'mine', name: 'Daily driver', strategy: 'expiring', candidates: [gpt('openai', 'gpt-6-astra'), claude(null, 'claude-opus'), claude(SHARES[0], 'claude-opus')] },
    ...GPT.map(([model, name]) => ({ id: `src:${model}`, name, strategy: 'expiring' as const, parent: { id: 'auto:openai', name: 'OpenAI' },
      candidates: [gpt('openai', model), gpt('byok-1', model)] })),
    ...CLAUDE.map(([model, name]) => ({ id: `src:${model}`, name, strategy: 'expiring' as const, parent: { id: 'auto:anthropic', name: 'Anthropic' },
      candidates: [...MEMBERS.map((agentDeviceId) => claude(agentDeviceId, model)), ...(!page.data.fractionalQuota && model === lent.model ? [lent] : [])] })),
  ],
};

const USED: Record<string, number> = { openai: 9, 'byok-1': 40, anthropic: 14, [SHARES[0]]: 53, [SHARES[1]]: 98, [ENGINE_ID]: 28 };
const reset = Date.now() + 3 * 86_400_000;
const quotaOf = (candidate: ModelGroupCandidate) => ({ usedPercent: USED[candidate.agentDeviceId ?? candidate.providerId], resetAtMs: reset, windowMs: 7 * 86_400_000 });
const at = (minutesAgo: number) => Date.now() - minutesAgo * 60_000;
const decision = (minutesAgo: number, groupId: string, groupName: string, picked: ModelGroupCandidate, modelName: string, sourceName: string, why: ModelGroupDecision['why']): ModelGroupDecision => ({
  at: at(minutesAgo), groupType: 'route', groupId, groupName, outcome: 'routed', ...picked, modelName, sourceName, effort: 'high', why, quota: quotaOf(picked),
});
const decisions: ModelGroupDecision[] = [
  decision(12, 'src:claude-sonnet', 'Anthropic', claude(SHARES[0], 'claude-sonnet'), 'Sonnet 5.5', 'Anthropic', 'expiring'),
  decision(95, 'mine', 'Daily driver', gpt('openai', 'gpt-6-astra'), 'GPT-6-Astra', 'OpenAI', 'expiring'),
  decision(60 * 26, 'src:gpt-6-sol', 'OpenAI', gpt('byok-1', 'gpt-6-sol'), 'GPT-6-Sol', 'OpenAI-Codex', 'only'),
  { at: at(60 * 50), groupType: 'route', groupId: 'mine', groupName: 'Daily driver', outcome: 'unavailable' },
];

const nowSeconds = Math.floor(Date.now() / 1000);
const codexUsage = (fiveHour: number, weekly: number, weeklyResetIn = 3 * 86_400) => ({ codex: { buckets: { codex: { limitId: 'codex', limitName: null, updatedAt: Date.now(),
  primary: { usedPercent: fiveHour, windowMinutes: 300, resetsAt: nowSeconds + 3_600 },
  secondary: { usedPercent: weekly, windowMinutes: 10_080, resetsAt: nowSeconds + weeklyResetIn } } }, credits: null } });
const claudeUsage = (fiveHour: number, weekly: number) => ({ claude: {
  fiveHour: { utilization: fiveHour, resetsAt: nowSeconds + 3_600 }, sevenDay: { utilization: weekly, resetsAt: nowSeconds + 3 * 86_400 } } });
const pluginUsage = (remainingPercent: number) => ({ plugin: { updatedAt: Date.now(), windows: [
  { label: 'Gemini Models · weekly', remainingPercent, resetsAt: Date.now() + 2 * 86_400_000, models: ['gemini-4-neon'] },
  { label: 'Claude and GPT models · 5 h', remainingPercent: 100, resetsAt: Date.now() + 3_600_000, models: ['claude-opus'] },
  { label: 'Claude and GPT models · weekly', remainingPercent: 100, resetsAt: Date.now() + 2 * 86_400_000, models: ['claude-opus'] },
] } });
const account = (id: string, identity: string, usage: unknown, extra: Record<string, unknown> = {}) => ({
  id, identity, paused: false, limit: 4, weight: 1, directory: id, status: 'ready', running: 0, usage, ...extra,
});
const adaUsage = () => (page.data.mixed ? codexUsage(20, 35, 5 * 3_600) : codexUsage(20, 35));
const POOLS: Record<string, unknown> = {
  openai: { providerId: 'openai', configured: true, strategy: 'expiring', get accounts() {
    return [account('a', 'ada@example.com', adaUsage()), account('b', 'lin@example.com', codexUsage(70, 92))];
  } },
  anthropic: { providerId: 'anthropic', configured: true, strategy: 'expiring', accounts: [
    account('default', 'sub1@example.com', claudeUsage(5, 5)), account('third', 'sub3@example.com', claudeUsage(30, 20), { accountKey: 'login-sub3' }),
  ] },
  [ENGINE_ID]: { providerId: ENGINE_ID, configured: true, strategy: 'expiring', accounts: page.data.fractionalQuota ? [
    account('default', 'kai@example.com', pluginUsage(0.13)), account('second', 'mo@example.com', pluginUsage(0.81)),
    account('third', 'zero@example.com', pluginUsage(0)), account('fourth', 'one@example.com', pluginUsage(1)),
  ] : [
    account('default', 'kai@example.com', pluginUsage(72)), account('second', 'mo@example.com', pluginUsage(40), { paused: true }),
  ] },
};
const REMOTE_POOLS: Record<string, unknown> = {
  'mini\u0000anthropic': { providerId: 'anthropic', configured: true, strategy: 'expiring', accounts: [
    account('default', 'sub3@example.com', claudeUsage(30, 20), { accountKey: 'login-sub3' }),
    account('second', 'ops@example.com', claudeUsage(60, 45), { accountKey: 'login-ops' }),
  ] },
};
const GROUP_DEVICES = [{ deviceId: 'group-host', name: '演示电脑 A' }, { deviceId: 'group-member', name: '演示电脑 B' }];
const sharedGroupLogin = 'demo-group-login';
const remoteGroupConfig: ModelGroupsConfig = { routes: [{
  id: 'remote-computer-group', name: '跨电脑订阅', strategy: 'weighted',
  candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-6-astra', agentDeviceId: 'group-host' }],
}, {
  id: 'local-group-account', name: '本机订阅', strategy: 'weighted',
  candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-6-astra' }],
}] };
const groupAccounts = [
  [account('demo-0', 'demo-0@example.com', codexUsage(10, 20), { plan: 'Team', accountKey: sharedGroupLogin })],
  [
    account('demo-1', 'demo-1@example.com', codexUsage(10, 60), { plan: 'Plus', accountKey: 'demo-group-second' }),
    account('demo-2', 'demo-2@example.com', codexUsage(10, 40), { plan: 'Plus', accountKey: 'demo-group-third' }),
  ],
];
for (const [index, device] of GROUP_DEVICES.entries()) {
  REMOTE_POOLS[`${device.deviceId}\u0000openai`] = {
    providerId: 'openai', configured: true, strategy: 'weighted', accounts: groupAccounts[index],
  };
}
const SINGLE_ACCOUNT_DEVICES = [
  { deviceId: 'demo-map-mac', name: '演示 Mac' },
  { deviceId: 'demo-map-pc', name: '演示电脑' },
];
const localSingleConfig = (withRemote: boolean): ModelGroupsConfig => ({ routes: [{
  id: 'local-single', name: '演示路由', strategy: 'weighted',
  candidates: [
    { agentKind: 'codex', providerId: 'openai', model: 'gpt-6-astra' },
    { agentKind: 'codex', providerId: 'demo-api', model: 'gpt-6-astra' },
    ...(withRemote ? SINGLE_ACCOUNT_DEVICES.map(({ deviceId }, index) => ({
      agentKind: 'codex' as const, providerId: 'openai', model: 'gpt-6-astra', agentDeviceId: deviceId, off: index === 1,
    })) : []),
  ],
}] });
for (const [index, { deviceId }] of SINGLE_ACCOUNT_DEVICES.entries()) {
  REMOTE_POOLS[`${deviceId}\u0000openai`] = {
    providerId: 'openai', configured: true, strategy: 'weighted',
    accounts: [0, 1].map(accountIndex => {
      const id = `demo-${index}-${accountIndex}`;
      return account(id, `${id}@example.com`, codexUsage(10, 20 + accountIndex * 20), { accountKey: id, plan: 'Plus' });
    }),
  };
}
const REMOTE_CREDITS_DEVICES = [
  { deviceId: 'credits-single', name: '测试电脑 A' },
  { deviceId: 'credits-pool', name: '测试电脑 B' },
];
const remoteCreditsAccounts = (id: string, balance: string) => account(id, `${id}@example.com`, {
  codex: { ...codexUsage(15, 100).codex, credits: { hasCredits: true, unlimited: false, balance } },
}, { status: 'limited' });
REMOTE_POOLS['credits-single\u0000openai'] = {
  providerId: 'openai', kind: 'openai', configured: true, strategy: 'expiring',
  accounts: [remoteCreditsAccounts('remote-single', '33804.31')],
};
REMOTE_POOLS['credits-pool\u0000openai'] = {
  providerId: 'openai', kind: 'openai', configured: true, strategy: 'expiring',
  accounts: [remoteCreditsAccounts('remote-pool-one', '8700'), remoteCreditsAccounts('remote-pool-two', '1600')],
};
const remoteCreditsSources = [{ providerId: 'byok-1' }, ...REMOTE_CREDITS_DEVICES.map(({ deviceId }) =>
  ({ providerId: 'openai', agentDeviceId: deviceId }))];
const recoveredTaskAt = Date.parse('2026-12-15T08:00:00Z');
const recoveredTask = {
  id: 'recovered-task', title: '核对接口超时', providerId: 'byok-1', agentKind: 'codex', model: 'gpt-6-sol',
  status: 'active', workspaceKind: 'dialogue', updatedAt: new Date(recoveredTaskAt).toISOString(),
  activeTurnStartedAt: recoveredTaskAt - 1_000, lastTurnEndedAt: recoveredTaskAt,
  modelGroupBinding: {
    selection: { type: 'route', id: 'src:gpt-6-sol' }, routeName: 'OpenAI',
    parentId: 'auto:openai', parentName: 'OpenAI', isSourceRoute: true, autoSwitch: true,
  },
};
const readFailedTask = {
  ...recoveredTask,
  activeTurnStartedAt: recoveredTaskAt - 3_000,
  lastTurnEndedAt: recoveredTaskAt - 2_000,
};
const remoteCreditsConfig: ModelGroupsConfig = {
  sourceRoutes: [{ id: 'auto:openai', name: 'OpenAI', strategy: 'expiring', auto: true, sources: remoteCreditsSources }],
  routes: [{
    id: 'src:gpt-6-sol', name: 'GPT-6-Sol', strategy: 'expiring', parent: { id: 'auto:openai', name: 'OpenAI' },
    candidates: remoteCreditsSources.map(source => ({ agentKind: 'codex', model: 'gpt-6-sol', ...source })),
  }],
};
const week = (remainingPercent: number) => ({ kind: 'week', label: null, remainingPercent, resetsAt: Date.now() + 3 * 86_400_000, windowMinutes: 10_080 });
const SHARE_QUOTA: Record<string, unknown> = {
  [SHARES[0]!.slice('share:'.length)]: { version: 1, capabilities: { quota: true, usage: false }, status: { quota: 'ready', usage: 'disabled' }, usage: null,
    quota: { group: false, partial: false, accounts: [
      { state: 'ready', updatedAt: Date.now(), windows: [week(47)], balance: null },
      { state: 'ready', updatedAt: Date.now(), windows: [week(81)], balance: null },
    ] } },
};
const engines = [{ key: 'demo-engine:agy', providerId: ENGINE_ID, ghostId: 'demo-engine', harnessId: 'agy', name: 'Antigravity',
  availability: { state: 'available' }, models: [], permissionModes: [], defaultPermissionMode: 'ask', accounts: { methods: [] } }];

const calls: { resolved: string[]; opened: string[]; accountReads: string[]; remoteReads: string[]; shareReads: string[] } = { resolved: [], opened: [], accountReads: [], remoteReads: [], shareReads: [] };
const selectable = { devices: [] };
const shareNames: Record<string, string> = { [SHARES[0]]: 'Shared by Ada', [SHARES[1]]: 'Shared by Lin' };
const catalog = (providers: ProviderView[]) => ({ providers, providerOrder: providers.map((item) => item.id), loading: false, error: null,
  unsupported: false, refetch: async () => {}, ownerGeneration: 1 });
const overviewFixture = {
  calls, selectable, engines, capabilityReads: [] as string[], editDevices: [] as { deviceId: string; name: string }[], shareName: { nameFor: (id: string) => shareNames[id] ?? null },
  local: catalog(local), remote: Object.fromEntries(SHARES.map((id) => [id, catalog([shared()])])), empty: catalog([]),
  old: { ...catalog([]), unsupported: true, error: new Error('provider:list is not supported') },
};
Object.assign(window, { overviewFixture });

const dualRuntime = {
  ...local[0]!,
  agents: ['codex', 'pi'],
  routing: { ...local[0]!.routing, pi: {} },
  models: { ...local[0]!.models, pi: local[0]!.models.codex },
} as ProviderView;
const billingSources = [
  { providerId: 'openai', accountId: 'subscription', weight: 2 }, { providerId: 'demo-key' }, { providerId: 'byok-1' },
  { providerId: 'openai', agentDeviceId: SHARES[0], off: true },
];
const billingConfig: ModelGroupsConfig = {
  sourceRoutes: [{ id: 'auto:openai', name: 'OpenAI', auto: true, strategy: 'weighted', sources: billingSources }],
  routes: GPT.map(([model, name]) => ({
    id: 'src:' + model, name, strategy: 'weighted', parent: { id: 'auto:openai', name: 'OpenAI' },
    candidates: billingSources.map(source => ({ ...gpt(source.providerId, model), ...source })),
  })),
};
if (page.data.customBilling) billingConfig.routes.unshift({
  id: 'custom-billing', name: 'Custom billing', strategy: 'weighted',
  candidates: [
    { ...gpt('demo-key', 'gpt-6-astra'), weight: 2 },
    gpt('byok-1', 'gpt-6-astra'),
    { ...gpt('openai', 'gpt-6-astra'), agentDeviceId: SHARES[0], off: true },
  ],
});
const exhaustedProvider = page.data.codex ? 'openai' : 'demo-claude';
const exhaustedName = page.data.codex ? 'Demo OpenAI' : 'Demo Claude';
const exhaustedModel = page.data.codex ? 'gpt-6-sol' : 'claude-opus';
const exhaustedSources = (page.data.creditsPool || page.data.creditsSingle ? [undefined] : ['spent', 'ready']).map(accountId => ({
  providerId: exhaustedProvider,
  accountId,
  ...((accountId === 'spent' || page.data.creditsSingle) && page.data.credits && !page.data.creditsDisabled ? { allowCredits: true as const } : {}),
}));
const exhaustedRoute = { id: `auto:${exhaustedProvider}`, name: exhaustedName, strategy: 'weighted' as const, auto: true as const, sources: exhaustedSources };
const exhaustedConfig: ModelGroupsConfig = { sourceRoutes: [exhaustedRoute], routes: [{
  id: `src:${exhaustedModel}`, name: exhaustedModel, strategy: 'weighted', parent: { id: exhaustedRoute.id, name: exhaustedRoute.name },
  candidates: exhaustedSources.map(source => ({ ...source, agentKind: page.data.codex ? 'codex' : 'cc', model: exhaustedModel })),
}] };
let saved: ModelGroupsConfig = { routes: [config.routes[0]!] };
const commandModel = 'deepseek-v4.1-flash';
const commandProviders = ([
  ['command-ready', 'Command Code', 'https://api.commandcode.ai/provider/v1'],
  ['command-pending', 'Command Code 2', 'https://api.commandcode.ai/provider/v1'],
  ['kimi-ready', 'Kimi Coding', 'https://api.kimi.com/coding/v1'],
  ['bailian', 'Bailian Token Plan', 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'],
  ['metered', 'API', 'https://example.test/v1'],
] as const).map(([id, name, upstream]) => provider(
  id, name, 'codex', [[id === 'kimi-ready' ? 'kimi-for-coding' : commandModel, id === 'kimi-ready' ? 'Kimi' : 'DeepSeek V4.1 Flash']],
  { auth: { method: 'apiKey' }, access: { kind: 'api' }, routing: { codex: { upstream } } },
));
const commandRoute: ModelGroupsConfig = { routes: [{
  id: 'command', name: 'DeepSeek', strategy: 'order', candidates: commandProviders.map(p => gpt(p.id, p.models.codex![0]!.id)),
}] };
const quotaRoute: ModelGroupsConfig = { routes: [{
  id: 'quota', name: 'OpenAI', strategy: 'order', candidates: [
    gpt('openai', 'gpt-6-astra'), { ...gpt('openai', 'gpt-6-astra'), agentDeviceId: 'mini' },
  ],
}] };
const mergedRef = (routeId: string, member: ModelGroupCandidate): ModelGroupCandidate => ({ ...member, merged: { id: routeId, model: `src:${member.model}` } });
const expanded = config.routes.filter((item) => item.parent);
const mergedConfig: ModelGroupsConfig = {
  ...config,
  routes: [
    { id: 'mine', name: '日常主力', strategy: 'order', candidates: [mergedRef('auto:anthropic', claude(null, 'claude-opus')), gpt('byok-1', 'gpt-6-astra')] },
    ...expanded,
  ],
};
const busyConfig: ModelGroupsConfig = {
  ...config,
  routes: [
    { id: 'mine', name: '日常主力', strategy: 'order', candidates: [mergedRef('auto:anthropic', claude(null, 'claude-opus')), mergedRef('auto:openai', gpt('openai', 'gpt-6-astra')), gpt('byok-1', 'gpt-6-astra')] },
    { id: 'code', name: '写代码', strategy: 'expiring', candidates: [mergedRef('auto:openai', gpt('openai', 'gpt-6-sol')), mergedRef('auto:anthropic', claude(null, 'claude-sonnet')), claude(SHARES[0], 'claude-opus')] },
    { id: 'cheap', name: '省钱', strategy: 'cheapest', candidates: [mergedRef('auto:openai', gpt('openai', 'gpt-6-luna')), mergedRef('auto:anthropic', claude(null, 'claude-opus')), gpt('openai', 'gpt-6-luna')] },
    ...expanded,
  ],
};

const RAIL: UnifiedRailItem[] = [
  { kind: 'all' },
  { kind: 'provider', providerId: 'sroute:auto:openai' },
  { kind: 'provider', providerId: 'sroute:auto:anthropic' },
  { kind: 'plugin-engine', providerId: ENGINE_ID },
];
function TaskIndicator({ routeId = null, providerId = null, caption }: { routeId?: string | null; providerId?: string | null; caption: string }) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col gap-2" data-task-indicator={routeId ?? providerId ?? ''}>
      <div className="text-12 text-[var(--text-tertiary)]">{caption}</div>
      <TaskMixedBalanceScope source={{ config, routeId, providerId, running: false }}>{(balance) => (<>
        <div className="inline-flex h-5 items-center gap-2 text-12 font-medium tabular-nums text-[var(--msg-tool-card-chevron)]" data-task-indicator-label>
          {balance ? mixedBalanceSegments(balance, t).map((segment, index) => (
            <span key={index} className="inline-flex items-center gap-2">{index > 0 && <span aria-hidden className="opacity-40">|</span>}{segment}</span>
          )) : '…'}
        </div>
        {balance && <QuotaHoverCard account={{ windows: [] }} nowMs={Date.now()}
          header={<MixedBalanceHeader balance={balance} t={t} />} sections={mixedBalanceSections(balance, t)} />}
      </>)}</TaskMixedBalanceScope>
    </div>
  );
}
function MixedElsewhere() {
  const providers = withSourceRouteProviders(local, config).providers;
  const names: Record<string, string> = Object.fromEntries(providers.map((item) => [item.id, item.name]));
  return (
    <section className="mt-8 flex flex-wrap items-start gap-8" data-mixed-elsewhere>
      <div className="flex flex-col gap-2">
        <div className="text-12 text-[var(--text-tertiary)]">Model picker rail</div>
        <div className="flex h-[220px] rounded-xl border border-[var(--model-dropdown-border)]">
          <MixedBalanceProvider config={config} enabled>
            <UnifiedModelRail items={RAIL} active={{ kind: 'all' }} onSelect={() => {}} providers={providers}
              providerLabel={(id) => names[id] ?? id} providerUsage={{ deviceId: null }}
              pluginEngineTabs={[{ providerId: ENGINE_ID, name: 'Antigravity', key: 'demo-engine:agy', reportsUsage: true } as never]} />
          </MixedBalanceProvider>
        </div>
      </div>
      <TaskIndicator routeId="src:gpt-6-astra" caption="Task on the OpenAI route" />
      <TaskIndicator routeId="mine" caption="Task on Daily driver" />
    </section>
  );
}

function StandaloneConnectionDetail() {
  const group = useOpenAiAccountGroup('demo-key');
  return <OpenAiAccountGroupSection providerId="demo-key" group={group} />;
}

function RecoveredTaskRoute() {
  const { options, localProvidersLoaded } = useSourceOptions();
  return <SourceRouteDetail route={remoteCreditsConfig.sourceRoutes![0]!} config={remoteCreditsConfig}
    options={options} localProvidersLoaded={localProvidersLoaded}
    taskRouteIndex={localProviderTaskIndex([local[1]!], providerTaskKey(null, local[1]!.id), null)}
    save={async () => true} onBack={() => undefined} />;
}

const noPrivacySources: [] = [];
function OverviewPage({ config: overviewConfig = config, privacyToggle = false }: { config?: ModelGroupsConfig; privacyToggle?: boolean } = {}) {
  const data = useModelGroupsOverviewData(overviewConfig);
  const [hidden, setHidden] = useState(false);
  const privacy = useRoutingAliases(hidden, noPrivacySources, overviewConfig, data.graph.pools, data.graph.remotePools);
  useEffect(() => {
    if (!privacyToggle) return;
    const enablePrivacy = () => setHidden(true);
    window.addEventListener('fixture-routing-privacy', enablePrivacy);
    return () => window.removeEventListener('fixture-routing-privacy', enablePrivacy);
  }, [privacyToggle]);
  return (
    <ProviderOpenerContext.Provider value={(source) => (source.agentDeviceId === SHARES[1] ? null
      : () => { calls.opened.push(`provider:${source.agentDeviceId ?? 'local'}:${source.providerId}`); })}>
      <RoutingPrivacy.Provider value={privacy}>
        <ModelGroupsOverview config={overviewConfig} data={data} onOpenRoute={(id) => calls.opened.push(`route:${id}`)}
          onOpenSourceRoute={(id) => calls.opened.push(`source:${id}`)} />
      </RoutingPrivacy.Provider>
    </ProviderOpenerContext.Provider>
  );
}

function RemoteGroupOverview() {
  const [version, setVersion] = useState(0);
  useEffect(() => {
    const reopen = () => {
      resetModelGroupMapFoldsForTest();
      setVersion(value => value + 1);
    };
    window.addEventListener('fixture-reopen-overview', reopen);
    return () => window.removeEventListener('fixture-reopen-overview', reopen);
  }, []);
  return <main className="mx-auto w-full max-w-[920px] p-6">
    <OverviewPage key={version} config={remoteGroupConfig} privacyToggle />
  </main>;
}

void mountPage({
  host: (ctx) => (ctx.data.remoteCredits ? (saved = remoteCreditsConfig) : ctx.data.commandQuota ? (saved = commandRoute) : ctx.data.sourceStatus ? (saved = ctx.data.exhausted ? exhaustedConfig : billingConfig) : ctx.data.quotaHistory ? (saved = quotaRoute) : ctx.data.mergedSource ? (saved = ctx.data.busy ? busyConfig : mergedConfig) : null, {
    ...(ctx.data.recoveredTask ? { localDb: { sessions: { list: async () => [ctx.data.readFailedTask ? readFailedTask : recoveredTask] } } } : {}),
    maker: {
      getModelContextLimit: async () => ({ limit: 400000, isCustomized: false }),
      onProvidersChanged: subscription('providersChanged'),
      requestProviderModelsAutoRefresh: async () => undefined,
    },
    providerGroup: {
      command: async ({ action, includeKeyChecks }: { action: string; includeKeyChecks?: boolean }) => {
        if (ctx.data.standalone && action === 'account-detail') return { accounts: [{ id: 'demo-key', name: 'Demo API Key', kind: 'apiKey', connected: true, included: true,
          checks: ['codex', 'pi'].map(agent => ({ agent, blocked: true, result: { ok: false, code: 'QUOTA_EXCEEDED' } })) }] };
        if (action === 'list' && includeKeyChecks) return { groups, keyChecks: ctx.data.standalone ? [{ providerId: 'demo-key',
          checks: ['codex', 'pi'].map(agent => ({ agent, hold: 'QUOTA_EXCEEDED' })) }] : [] };
        if (action === 'list') return groups;
        throw new Error(`Unexpected group action: ${action}`);
      },
      onChanged: () => () => {},
    },
    subscriptionAccounts: {
      command: async ({ providerId }: { providerId: string }) => {
        calls.accountReads.push(providerId);
        if (ctx.data.remoteGroup && providerId === 'openai') return {
          providerId, kind: 'openai', configured: true, strategy: 'weighted',
          accounts: [account('demo-0', 'demo-0@example.com', { codex: {
            ...codexUsage(10, 20).codex, credits: { hasCredits: true, unlimited: false, balance: '50' },
          } }, { accountKey: sharedGroupLogin, plan: 'Team' })],
        };
        if (ctx.data.localSingle && providerId === 'openai') return {
          providerId, configured: true, strategy: 'weighted',
          accounts: [account('local-demo', 'local-demo@example.com', { codex: {
            ...codexUsage(8, 11).codex, credits: { hasCredits: true, unlimited: false, balance: '19000' },
          } }, { accountKey: 'local-demo', plan: 'Plus' })],
        };
        if (ctx.data.exhausted && providerId === exhaustedProvider) return { providerId, kind: ctx.data.codex ? 'openai' : 'anthropic', strategy: 'weighted', configured: true, accounts: [
          account('spent', 'week@example.com', ctx.data.codex
            ? { codex: { ...codexUsage(20, ctx.data.creditsQuotaReady ? 25 : 100).codex, credits: ctx.data.credits ? { hasCredits: true, unlimited: false, balance: '33804.31' } : null } }
            : claudeUsage(20, 100), { status: 'limited' }),
          ...(ctx.data.creditsSingle ? [] : [account('ready', 'daily@example.com', ctx.data.codex ? codexUsage(10, 30) : claudeUsage(10, 30))]),
        ] };
        if (ctx.data.sourceStatus && providerId === 'openai') return {
          providerId, kind: 'openai', configured: true, strategy: 'weighted', accounts: [
            account('subscription', 'Demo Subscription', codexUsage(20, 25)),
            ...(ctx.data.standalone ? [] : [account('imported-key', 'Demo API Key', null, { apiKey: { connectionId: 'demo-key',
              checks: ['codex', 'pi'].map(agent => ({ agent, blocked: true,
                result: { ok: false, code: 'QUOTA_EXCEEDED', billingCode: 'credit_balance_exhausted' } })),
            } })]),
          ],
        };
        if (ctx.data.quotaHistory) return null;
        return POOLS[providerId] ?? Promise.reject(new Error('no pool'));
      },
      onChanged: () => () => {},
    },
    deviceLink: new Proxy({
      invoke: async (deviceId: string, channel: string, args: [{ action: string; providerId: string }]) => {
        if (channel !== 'maker:subscription-accounts' || args[0]?.action !== 'read') throw new Error(`unexpected remote call ${channel}`);
        calls.remoteReads.push(`${deviceId}:${args[0].providerId}`);
        return REMOTE_POOLS[`${deviceId}\u0000${args[0].providerId}`] ?? Promise.reject(new Error('no pool there'));
      },
    } as Record<string, unknown>, {
      get: (target, name) => (name in target ? target[name as string]
        : typeof name === 'string' && name.startsWith('on') ? () => () => {} : async () => undefined),
    }),
    ...(ctx.data.harness ? {} : { providerShare: new Proxy({
      onReceivedChanged: () => () => {},
      onRemoteCatalogChanged: () => () => {},
      command: async (command: { action: string; shareId: string; includeUsage?: boolean }) => {
        if (command.action === 'received') return [];
        if (command.action === 'received-snapshot') return { received: [], confirmedRegions: [] };
        if (command.action !== 'insights' || command.includeUsage) throw new Error(`unexpected share call ${command.action}`);
        calls.shareReads.push(command.shareId);
        return SHARE_QUOTA[command.shareId] ?? { version: 1, capabilities: { quota: false, usage: false }, status: { quota: 'disabled', usage: 'disabled' }, quota: null, usage: null };
      },
    } as Record<string, unknown>, {
      get: (target, name) => (name in target ? target[name as string]
        : typeof name === 'string' && name.startsWith('on') ? () => () => {} : async () => undefined),
    }) }),
    modelGroups: {
    get: async () => saved,
    set: async (next: ModelGroupsConfig) => {
      if (ctx.data.remoteCredits) {
        const route = remoteCreditsConfig.sourceRoutes![0]!;
        saved = { ...next, sourceRoutes: [{ ...route, sources: next.autoSources?.[route.id] ?? route.sources }] };
      } else {
        saved = ctx.data.mergedSource ? { ...next, sourceRoutes: config.sourceRoutes, routes: [...next.routes.filter((item) => !item.parent), ...expanded] } : next;
      }
      return saved;
    },
    decisions: async () => (ctx.data.empty === true ? [] : decisions),
    resolve: async ({ selection, cachedQuota }: { selection: ModelGroupSelection; cachedQuota?: boolean }) => {
      if (cachedQuota) calls.resolved.push(selection.id);
      if (ctx.data.localSingle) return { outcome: 'routed', trace: localSingleConfig(ctx.data.withRemote === true).routes[0]!.candidates.map(candidate => ({
        ...candidate, state: candidate.off ? 'skipped' : 'standby', why: candidate.off ? 'off' : 'order',
        sourceName: candidate.providerId === 'demo-api' ? 'OpenAI API' : 'OpenAI', modelName: 'GPT-6-Astra',
      })) };
      if (ctx.data.remoteGroup) return { outcome: 'routed', trace: (remoteGroupConfig.routes.find(route => route.id === selection.id)?.candidates ?? []).map(candidate => ({
        ...candidate, state: 'standby', why: 'order', sourceName: 'OpenAI', modelName: 'GPT-6-Astra',
        quota: { usedPercent: 100, resetAtMs: reset, windowMs: 7 * 86_400_000 },
      })) };
      if (ctx.data.remoteCredits) return { outcome: 'routed', trace: remoteCreditsConfig.routes[0]!.candidates.map(candidate => ({
        ...candidate, state: candidate.agentDeviceId ? 'skipped' : 'picked', why: candidate.agentDeviceId ? 'limited' : 'only',
        sourceName: candidate.providerId, modelName: 'GPT-6-Sol',
        quota: candidate.agentDeviceId ? { usedPercent: 100, resetAtMs: reset, windowMs: 7 * 86_400_000 } : null,
      })) };
      if (ctx.data.commandQuota) return { outcome: 'routed', trace: commandRoute.routes[0]!.candidates.map(candidate => ({
        ...candidate, state: 'standby', why: 'order', modelName: candidate.providerId === 'kimi-ready' ? 'Kimi' : 'DeepSeek V4.1 Flash',
        sourceName: commandProviders.find(p => p.id === candidate.providerId)!.name,
        quota: ['command-ready', 'kimi-ready'].includes(candidate.providerId) ? { usedPercent: candidate.providerId === 'command-ready' ? 52 : 30, resetAtMs: reset, windowMs: 7 * 86400000 } : null,
      })) };
      if (ctx.data.quotaHistory) {
        const [local, remote] = quotaRoute.routes[0]!.candidates;
        return { outcome: 'routed', trace: [local, ...(cachedQuota ? [remote] : [])].map((candidate) => ({
          ...candidate, state: 'standby', why: 'order', sourceName: 'OpenAI', modelName: 'GPT-6-Astra',
          quota: { usedPercent: candidate?.agentDeviceId ? 80 : 20, resetAtMs: Date.now() + 3600000, windowMs: 18000000 },
        })) };
      }
      const route = (ctx.data.sourceStatus || ctx.data.harness || ctx.data.mergedSource ? saved : config).routes.find((item) => item.id === selection.id)!;
      return { outcome: 'routed', trace: route.candidates.map((candidate) => ({ ...candidate, modelName: candidate.model, sourceName: candidate.providerId,
        state: 'standby', why: 'expiring', quota: ctx.data.exhausted ? { usedPercent: candidate.accountId === 'spent' ? (ctx.data.creditsQuotaReady ? 25 : 100) : 30, windowMs: 7 * 86400000, resetAtMs: reset } : candidate.providerId === 'demo-key' ? null : quotaOf(candidate) })) };
    },
  } }),
  render: (ctx) => {
    if (ctx.data.localSingle) {
      overviewFixture.local = catalog([
        provider('openai', 'OpenAI', 'codex', GPT, { auth: { method: 'oauth', native: 'codex' } }),
        provider('demo-api', 'OpenAI API', 'codex', GPT),
      ]);
      overviewFixture.engines = [];
      overviewFixture.editDevices = ctx.data.withRemote ? SINGLE_ACCOUNT_DEVICES : [];
      Object.assign(overviewFixture.selectable, { devices: overviewFixture.editDevices.map(device => ({ ...device, online: true })) });
      for (const { deviceId } of overviewFixture.editDevices) {
        overviewFixture.remote[deviceId] = catalog([provider('openai', 'OpenAI', 'codex', GPT, {
          auth: { method: 'oauth', native: 'codex' }, subscriptionAccountPool: 'openai', remoteInvocationEnabled: true,
          subscriptionAccountKeys: ['demo-one', 'demo-two'],
        })]);
      }
      return <main className="mx-auto w-full max-w-[1160px] p-6">
        <OverviewPage config={localSingleConfig(ctx.data.withRemote === true)} privacyToggle />
      </main>;
    }
    if (ctx.data.remoteGroup) {
      overviewFixture.local = catalog([provider('openai', 'OpenAI', 'codex', GPT, { auth: { method: 'oauth', native: 'codex' } })]);
      overviewFixture.engines = [];
      overviewFixture.editDevices = GROUP_DEVICES;
      Object.assign(overviewFixture.selectable, { devices: GROUP_DEVICES.map(device => ({ ...device, online: true })) });
      for (const { deviceId } of GROUP_DEVICES) {
        overviewFixture.remote[deviceId] = catalog([provider('openai', 'OpenAI', 'codex', GPT, {
          auth: { method: 'oauth', native: 'codex' }, remoteInvocationEnabled: true,
          ...(deviceId === 'group-host' ? { group: { strategy: 'weighted', autoSwitch: true, members: [
            { kind: 'local', agentDeviceId: null, providerId: 'openai' },
            { kind: 'device', agentDeviceId: 'group-member', providerId: 'openai' },
          ] } } : {}),
        })]);
      }
      return <RemoteGroupOverview />;
    }
    if (ctx.data.remoteCredits) {
      overviewFixture.local = catalog([local[1]!]);
      if (ctx.data.recoveredTask) Object.assign(window, {
        recoveredTaskSchedules: new Map([[recoveredTask.id, {
          hasUnreadFailedRun: !ctx.data.readFailedTask, hasUnreadRun: !ctx.data.readFailedTask,
          latestFailedRun: { runId: 'previous-failure', firedAt: recoveredTaskAt - 3_000, finishedAt: recoveredTaskAt - 2_000 },
        }]]),
      });
      overviewFixture.engines = [];
      overviewFixture.editDevices = REMOTE_CREDITS_DEVICES;
      Object.assign(overviewFixture.selectable, { devices: REMOTE_CREDITS_DEVICES.map(device => ({ ...device, online: true })) });
      for (const { deviceId } of REMOTE_CREDITS_DEVICES) {
        overviewFixture.remote[deviceId] = catalog([provider('openai', 'OpenAI', 'codex', GPT, {
          auth: { method: 'oauth', native: 'codex' }, subscriptionAccountPool: 'openai', remoteInvocationEnabled: true,
          subscriptionAccountKeys: deviceId === 'credits-single' ? ['single'] : ['one', 'two'],
        })]);
      }
      if (ctx.data.recoveredTask) return <MemoryRouter><ConfirmDialogProvider>
        <main className="mx-auto w-full max-w-[920px] p-6"><RecoveredTaskRoute /></main>
      </ConfirmDialogProvider></MemoryRouter>;
      return <ConfirmDialogProvider>
        <main className="mx-auto w-full max-w-[920px] p-6"><ModelGroupsSection /></main>
      </ConfirmDialogProvider>;
    }
    if (ctx.data.sourceStatus) {
      overviewFixture.engines = [];
      overviewFixture.local = ctx.data.exhausted ? catalog([ctx.data.codex ? provider('openai', exhaustedName, 'codex', GPT, { subscriptionAccountPool: 'openai' })
        : provider(exhaustedProvider, exhaustedName, 'claude-code', CLAUDE, { subscriptionAccountPool: 'anthropic' })]) : catalog([provider('openai', 'OpenAI', 'codex', GPT, { subscriptionAccountPool: 'openai' }),
        { ...dualRuntime, id: 'demo-key', name: 'Demo API Key', subscriptionAccountKeys: undefined }, local[1]!]);
      overviewFixture.remote[SHARES[0]!] = catalog([provider('openai', 'OpenAI', 'codex', GPT, { remoteInvocationEnabled: true })]);
    }
    if (ctx.data.connectionDetail) return <ConfirmDialogProvider>
      <main className="mx-auto w-full max-w-[920px] p-6"><StandaloneConnectionDetail /></main>
    </ConfirmDialogProvider>;
    if (ctx.data.commandQuota) {
      overviewFixture.local = catalog(commandProviders);
      overviewFixture.engines = [];
    }
    if (ctx.data.sourceStatus || ctx.data.mergedSource || ctx.data.quotaHistory || ctx.data.commandQuota) {
      overviewFixture.editDevices = [{ deviceId: SHARES[0]!, name: 'Shared by Ada' }];
      return (
        <ConfirmDialogProvider>
          <ProviderOpenerContext.Provider value={() => () => {}}>
            <main className="mx-auto w-full max-w-[920px] p-6"><ModelGroupsSection /></main>
          </ProviderOpenerContext.Provider>
        </ConfirmDialogProvider>
      );
    }
    if (ctx.data.harness) {
      overviewFixture.local = catalog([dualRuntime, local[1]!, local[2]!]);
      overviewFixture.remote[SHARES[0]!] = catalog([
        provider('anthropic', 'Anthropic', 'claude-code',
          [['claude-opus', 'Shared Opus']], { remoteInvocationEnabled: true }),
      ]);
      overviewFixture.editDevices = [{ deviceId: SHARES[0]!, name: 'Shared by Ada' }];
      return <ConfirmDialogProvider><main className="mx-auto h-screen w-full max-w-[920px] overflow-y-auto p-6"><ModelGroupsSection /></main></ConfirmDialogProvider>;
    }
    return (
    <main className="mx-auto max-h-screen w-full max-w-[920px] overflow-y-auto p-6">
      <OverviewPage />
      {ctx.data.mixed ? <MixedElsewhere /> : null}
    </main>
    );
  },
});
