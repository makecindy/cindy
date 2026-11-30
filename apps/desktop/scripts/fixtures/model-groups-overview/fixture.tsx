import { mountPage, subscription } from '../../ui-page/harness';
import { ModelGroupsOverview } from '../../../src/renderer/components/settings/ModelGroupsOverview';
import { ModelGroupsSection } from '../../../src/renderer/components/settings/ModelGroupsSection';
import { ConfirmDialogProvider } from '../../../src/renderer/components/ui/confirm-dialog-provider';
import { ProviderOpenerContext } from '../../../src/renderer/components/settings/ProviderLink';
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
  // Two accounts signed in to this one provider: the map draws them as a third column after the provider.
  provider('openai', 'OpenAI', 'codex', GPT, { subscriptionAccountKeys: ['account-a', 'account-b'] }),
  provider('byok-1', 'OpenAI-Codex', 'codex', GPT, { source: 'organization', logoKind: 'openai-spectrum' }),
  // A computer group: this computer and a Mac mini run the same Anthropic provider; this computer has two accounts.
  provider('anthropic', 'Anthropic', 'claude-code', CLAUDE, { subscriptionAccountPool: 'anthropic' }),
];
const groups = {
  anthropic: { strategy: 'expiring', autoSwitch: true, members: [
    { key: 'local', kind: 'local', agentDeviceId: null, providerId: 'anthropic', limit: 4, weight: 1, paused: false },
    { key: 'device:mini:anthropic', kind: 'device', agentDeviceId: 'mini', providerId: 'anthropic', label: 'Mac mini', limit: 4, weight: 1, paused: false },
  ] },
};
const shared = () => provider('anthropic', 'Anthropic', 'claude-code', CLAUDE, { remoteInvocationEnabled: true });

const gpt = (providerId: string, model: string): ModelGroupCandidate => ({ agentKind: 'codex', providerId, model });
const claude = (agentDeviceId: string | null, model: string): ModelGroupCandidate => ({ agentKind: 'cc', providerId: 'anthropic', model, ...(agentDeviceId ? { agentDeviceId } : {}) });
const MEMBERS = [null, ...SHARES];
// A plugin engine of another brand that also offers Claude Opus: the Anthropic route counts it as one more source, for
// that model only (2026-11-29 user decision). Its other models stay its own, so it is still drawn on its own below.
const ENGINE_ID = 'acp-plugin:demo-engine:agy';
const lent: ModelGroupCandidate = { agentKind: 'acp', providerId: ENGINE_ID, model: 'claude-opus' };
// What the main process hands to the settings page: one route the user arranged by model, two that combine whole
// providers, and what those two expand into for every model.
const config: ModelGroupsConfig = {
  sourceRoutes: [
    { id: 'auto:openai', name: 'OpenAI', strategy: 'expiring', auto: true, sources: [{ providerId: 'openai' }, { providerId: 'byok-1' }] },
    { id: 'auto:anthropic', name: 'Anthropic', strategy: 'expiring', auto: true,
      sources: [...MEMBERS.map((agentDeviceId) => ({ providerId: 'anthropic', ...(agentDeviceId ? { agentDeviceId } : {}) })),
        { providerId: ENGINE_ID, sameModelsOnly: true as const }] },
  ],
  routes: [
    { id: 'mine', name: 'Daily driver', strategy: 'expiring', candidates: [gpt('openai', 'gpt-6-astra'), claude(null, 'claude-opus'), claude(SHARES[0], 'claude-opus')] },
    ...GPT.map(([model, name]) => ({ id: `src:${model}`, name, strategy: 'expiring' as const, parent: { id: 'auto:openai', name: 'OpenAI' },
      candidates: [gpt('openai', model), gpt('byok-1', model)] })),
    ...CLAUDE.map(([model, name]) => ({ id: `src:${model}`, name, strategy: 'expiring' as const, parent: { id: 'auto:anthropic', name: 'Anthropic' },
      candidates: [...MEMBERS.map((agentDeviceId) => claude(agentDeviceId, model)), ...(model === lent.model ? [lent] : [])] })),
  ],
};

// Remaining quota per member: the second share is nearly used up.
const USED: Record<string, number> = { openai: 9, 'byok-1': 40, anthropic: 14, [SHARES[0]]: 53, [SHARES[1]]: 98, [ENGINE_ID]: 28 };
const reset = Date.now() + 3 * 86_400_000;
const quotaOf = (candidate: ModelGroupCandidate) => ({ usedPercent: USED[candidate.agentDeviceId ?? candidate.providerId], resetAtMs: reset, windowMs: 7 * 86_400_000 });
const at = (minutesAgo: number) => Date.now() - minutesAgo * 60_000;
const decision = (minutesAgo: number, groupId: string, groupName: string, picked: ModelGroupCandidate, modelName: string, sourceName: string, why: ModelGroupDecision['why']): ModelGroupDecision => ({
  at: at(minutesAgo), groupType: 'route', groupId, groupName, outcome: 'routed', ...picked, modelName, sourceName, effort: 'high', why, quota: quotaOf(picked),
});
const decisions: ModelGroupDecision[] = [
  // The latest task went through the combined Anthropic route and landed on the first share.
  decision(12, 'src:claude-sonnet', 'Anthropic', claude(SHARES[0], 'claude-sonnet'), 'Sonnet 5.5', 'Anthropic', 'expiring'),
  decision(95, 'mine', 'Daily driver', gpt('openai', 'gpt-6-astra'), 'GPT-6-Astra', 'OpenAI', 'expiring'),
  decision(60 * 26, 'src:gpt-6-sol', 'OpenAI', gpt('byok-1', 'gpt-6-sol'), 'GPT-6-Sol', 'OpenAI-Codex', 'only'),
  { at: at(60 * 50), groupType: 'route', groupId: 'mine', groupName: 'Daily driver', outcome: 'unavailable' },
];

// Account pools on this computer: the OpenAI provider above, and a plugin engine that is merged into no route (it only
// lends Claude Opus to the Anthropic one) and has two accounts of its own (drawn at the end of the by-provider part
// with nothing on its left).
const nowSeconds = Math.floor(Date.now() / 1000);
const codexUsage = (fiveHour: number, weekly: number) => ({ codex: { buckets: { codex: { limitId: 'codex', limitName: null, updatedAt: Date.now(),
  primary: { usedPercent: fiveHour, windowMinutes: 300, resetsAt: nowSeconds + 3_600 },
  secondary: { usedPercent: weekly, windowMinutes: 10_080, resetsAt: nowSeconds + 3 * 86_400 } } }, credits: null } });
const claudeUsage = (fiveHour: number, weekly: number) => ({ claude: {
  fiveHour: { utilization: fiveHour, resetsAt: nowSeconds + 3_600 }, sevenDay: { utilization: weekly, resetsAt: nowSeconds + 3 * 86_400 } } });
// As the real engine reports it: every window belongs to a group of models, none covers all of them. An account's own
// cell states the tightest of them all.
const pluginUsage = (remainingPercent: number) => ({ plugin: { updatedAt: Date.now(), windows: [
  { label: 'Gemini Models · weekly', remainingPercent, resetsAt: Date.now() + 2 * 86_400_000, models: ['gemini-4-neon'] },
  { label: 'Claude and GPT models · 5 h', remainingPercent: 100, resetsAt: Date.now() + 3_600_000, models: ['claude-opus'] },
  { label: 'Claude and GPT models · weekly', remainingPercent: 100, resetsAt: Date.now() + 2 * 86_400_000, models: ['claude-opus'] },
] } });
const account = (id: string, identity: string, usage: unknown, extra: Record<string, unknown> = {}) => ({
  id, identity, paused: false, limit: 4, weight: 1, directory: id, status: 'ready', running: 0, usage, ...extra,
});
const POOLS: Record<string, unknown> = {
  openai: { providerId: 'openai', configured: true, strategy: 'expiring', accounts: [
    account('a', 'ada@example.com', codexUsage(20, 35)), account('b', 'lin@example.com', codexUsage(70, 92)),
  ] },
  anthropic: { providerId: 'anthropic', configured: true, strategy: 'expiring', accounts: [
    account('default', 'sub1@example.com', claudeUsage(5, 5)), account('third', 'sub3@example.com', claudeUsage(30, 20)),
  ] },
  [ENGINE_ID]: { providerId: ENGINE_ID, configured: true, strategy: 'expiring', accounts: [
    account('default', 'kai@example.com', pluginUsage(72)), account('second', 'mo@example.com', pluginUsage(40), { paused: true }),
  ] },
};
const engines = [{ key: 'demo-engine:agy', providerId: ENGINE_ID, ghostId: 'demo-engine', harnessId: 'agy', name: 'Antigravity',
  availability: { state: 'available' }, models: [], permissionModes: [], defaultPermissionMode: 'ask', accounts: { methods: [] } }];

const calls: { resolved: string[]; opened: string[]; accountReads: string[] } = { resolved: [], opened: [], accountReads: [] };
const selectable = { devices: [] };
const shareNames: Record<string, string> = { [SHARES[0]]: 'Shared by Ada', [SHARES[1]]: 'Shared by Lin' };
const catalog = (providers: ProviderView[]) => ({ providers, providerOrder: providers.map((item) => item.id), loading: false, error: null,
  unsupported: false, refetch: async () => {}, ownerGeneration: 1 });
const overviewFixture = {
  calls, selectable, engines, groups, capabilityReads: [] as string[], editDevices: [] as { deviceId: string; name: string }[], shareName: { nameFor: (id: string) => shareNames[id] ?? null },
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
let saved: ModelGroupsConfig = { routes: [config.routes[0]!] };

void mountPage({
  host: (ctx) => ({
    maker: {
      getModelContextLimit: async () => ({ limit: 400000, isCustomized: false }),
      onProvidersChanged: subscription('providersChanged'),
      requestProviderModelsAutoRefresh: async () => undefined,
    },
    subscriptionAccounts: {
      command: async ({ providerId }: { providerId: string }) => {
        calls.accountReads.push(providerId);
        return POOLS[providerId] ?? Promise.reject(new Error('no pool'));
      },
      onChanged: () => () => {},
    },
    modelGroups: {
    get: async () => saved,
    set: async (next: ModelGroupsConfig) => { saved = next; return next; },
    decisions: async () => (ctx.data.empty === true ? [] : decisions),
    resolve: async ({ selection, cachedQuota }: { selection: ModelGroupSelection; cachedQuota?: boolean }) => {
      // The map asks twice: readings on hand first, then the usual read. Only the first round is counted.
      if (cachedQuota) calls.resolved.push(selection.id);
      const route = (ctx.data.harness ? saved : config).routes.find((item) => item.id === selection.id)!;
      return { outcome: 'routed', trace: route.candidates.map((candidate) => ({ ...candidate, modelName: candidate.model, sourceName: candidate.providerId,
        state: 'standby', why: 'expiring', quota: quotaOf(candidate) })) };
    },
  } }),
  render: (ctx) => {
    if (ctx.data.harness) {
      overviewFixture.local = catalog([dualRuntime, local[1]!, local[2]!]);
      overviewFixture.remote[SHARES[0]!] = catalog([
        provider('anthropic', 'Anthropic', 'claude-code',
          [['claude-opus', 'Shared Opus']], { remoteInvocationEnabled: true }),
      ]);
      overviewFixture.editDevices = [{ deviceId: SHARES[0]!, name: 'Shared by Ada' }];
      return <ConfirmDialogProvider><main className="mx-auto w-full max-w-[920px] p-6"><ModelGroupsSection /></main></ConfirmDialogProvider>;
    }
    return (
    <main className="mx-auto w-full max-w-[920px] p-6">
      {/* What the provider page hands down: every source has a page to open except the second share (its owner is offline). */}
      <ProviderOpenerContext.Provider value={(source) => (source.agentDeviceId === SHARES[1] ? null
        : () => { calls.opened.push(`provider:${source.agentDeviceId ?? 'local'}:${source.providerId}`); })}>
        <ModelGroupsOverview config={config} onOpenRoute={(id) => calls.opened.push(`route:${id}`)} onOpenSourceRoute={(id) => calls.opened.push(`source:${id}`)} />
      </ProviderOpenerContext.Provider>
    </main>
    );
  },
});
