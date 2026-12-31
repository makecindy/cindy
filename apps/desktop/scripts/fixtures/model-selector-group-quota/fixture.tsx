import { ctx, mountPage, subscription } from '../../ui-page/harness';
import { ModelSelector } from '../../../src/renderer/components/new-chat/ModelSelector';
import type { CatalogModel, ProviderView } from '@cindy/model-providers';
import type { PluginEngineView } from '../../../src/shared/pluginEngines';
import type { ByokGroupQuotaSnapshot } from '../../../src/shared/modelAccess';

const builtinModel = 'gpt-5.5';
const astra = 'byok-openai-codex/gpt-6.3-astra';
const sol = 'byok-openai-codex/gpt-6.2-sol';
const luna = 'byok-openai-codex/gpt-6.1-luna';
const locked = ctx.case === 'locked';
const enterprise = ctx.case === 'enterprise';
const pluginOnly = ctx.case === 'plugin-only';
const managedOnly = ctx.case === 'managed-only';
const pluginId = 'byok-studio/sonnet';
const states = ctx.case === 'states';
const catalogModel = (id: string, name: string, sortOrder: number): CatalogModel => ({
  id, name, sortOrder, contextWindow: 400_000, efforts: ['medium'], defaultEffort: 'medium',
  supportsFastMode: false, ...(locked && id !== builtinModel ? { availability: 'requires_payment' as const,
    upstreamAccess: { state: 'requires_application' as const, reason: 'not_listed' as const, applyUrl: 'https://console.example.test/apply' } } : {}),
});
const provider = (id: string, name: string, models: CatalogModel[], extras: Partial<ProviderView>) => ({
  id, name, agents: ['codex'], auth: { method: 'managed' }, connected: true, routing: { codex: {} }, models: { codex: models }, ...extras,
}) as ProviderView;
const specialModels = [catalogModel(astra, 'GPT-6.3 Astra', 1), catalogModel(sol, 'GPT-6.2 Sol', 2),
  ...(states || locked ? [catalogModel(luna, 'GPT-6.1 Luna', 3)] : []),
  ...(states ? [catalogModel('byok-openai-codex/gpt-6.0-orion', 'GPT-6 Orion', 4)] : [])];
const managed = provider('xd', 'XD Gateway', [{ ...catalogModel(builtinModel, 'GPT-5.5', 1),
  ...(locked ? { availability: 'requires_payment' as const } : {}) }], { source: 'builtin', logoKind: 'xd' });
const plugin = provider('byok-studio', 'Studio', [], {
  source: 'organization', agents: [], routing: {}, models: {},
  byokPluginEngine: { market: 'organization', pluginId: 'c' + 'a'.repeat(24), ghostId: 'droid', name: 'Factory Droid' },
  byokPluginInstallState: 'installed',
  byokPluginModels: [{ ...catalogModel(pluginId, 'Sonnet', 1), icon: 'claude', byokPluginOnly: true,
    byokPluginEngine: { wireProtocol: 'anthropic-messages' } }],
});
const engine: PluginEngineView = {
  key: '_ns__studio__droid:droid', providerId: 'acp-plugin:_ns__studio__droid:droid', ghostId: '_ns__studio__droid',
  harnessId: 'droid', name: 'Factory Droid', models: [], availability: { state: 'available' },
  permissionModes: [{ id: 'ask', displayName: 'Ask' }], defaultPermissionMode: 'ask',
  byokModelRelay: true, hostModelRouting: { protocols: ['anthropic-messages'], providers: ['byok'] },
  boundByokModels: { [plugin.id]: [pluginId] },
};
const providers = pluginOnly ? [plugin] : managedOnly ? [managed] : [
  managed,
  provider('byok-fixture', 'OpenAI-Codex', specialModels, { source: 'organization', logoKind: 'openai-spectrum' }),
  ...(enterprise ? [plugin, provider('custom-studio', 'Personal', [catalogModel(builtinModel, 'Personal GPT', 1)], { source: 'user' })] : []),
];
const group = (name: string, modelIds: string[], spend: number) => ({ accessGroupId: name, name, modelIds,
  models: modelIds.map(id => specialModels.find(model => model.id === id)?.name ?? 'GPT-6.3 Astra Preview'),
  limit: 1500, spend, resetAt: new Date(Date.now() + 30 * 86_400_000).toISOString() });
const consoleUsageUrl = 'https://console.example.test/orgs/fixture-org/personal/overview';
const studioModels = enterprise ? [builtinModel, pluginId] : [pluginOnly ? pluginId : builtinModel];
const nextMonday = new Date();
nextMonday.setDate(nextMonday.getDate() + 7 - (nextMonday.getDay() + 6) % 7);
nextMonday.setHours(0, 0, 0, 0);
const weekly = { ...group('Weekly', [astra], 55), weekly: true, limit: 100, resetAt: nextMonday.toISOString() };
const quota: ByokGroupQuotaSnapshot = { organizationId: 'fixture-org', currency: 'CNY', consoleUsageUrl,
  groups: ctx.case === 'weekly' ? [weekly] : [...(enterprise || pluginOnly || managedOnly ? [
    { ...group('Studio', studioModels, 5), daily: true, limit: 20, resetAt: new Date(Date.now() + 86_400_000).toISOString() },
    group('Studio', studioModels, 320),
  ] : []), ...(ctx.case === 'dual' || ctx.case === 'triple' ? [{ ...group('Daily', [astra], 20), daily: true, limit: 20, resetAt: new Date(Date.now() + 86_400_000).toISOString() }] : []),
    ...(ctx.case === 'triple' ? [weekly] : []),
    group('Astra', [astra, 'byok-extra/astra-preview'], 320), ...(states ? [group('Sol', [sol], 1418), group('Luna', [luna], 1485),
    group('Orion', ['byok-openai-codex/gpt-6.0-orion'], 1505)] : [])] };
const calls: { requests: number; choices: string[]; external: string[] } = { requests: 0, choices: [], external: [] };
const catalog = (items: ProviderView[]) => ({ providers: items, providerOrder: items.map(item => item.id), loading: false, error: null,
  unsupported: false, refetch: async () => {}, ownerGeneration: 1 });
Object.assign(window, { groupQuotaFixture: { calls, local: catalog(providers), empty: catalog([]) } });

void mountPage({
  host: {
    modelAccess: { getByokGroupQuota: async () => { calls.requests++; return quota; } },
    openExternal: async (url: string) => { calls.external.push(url); return { success: true }; },
    maker: {
      getModelContextLimit: async () => ({ limit: 400_000, isCustomized: false }),
      getModelPricing: async () => null, onProvidersChanged: subscription('providersChanged'),
      getCapabilities: async () => ({ hasFastMode: false, availableModels: [], effortLevels: [{ id: 'medium', displayName: 'Medium' }], permissionModes: [] }),
    },
  },
  render: () => <main className="flex h-screen items-end justify-end px-8 pb-4">
    <div data-quota-picker-trigger><ModelSelector purpose="chat" modelId={builtinModel} currentProviderId="xd" vendorKey="codex" effort="medium"
      {...(enterprise || pluginOnly ? { pluginEngines: { engines: [engine], active: null, onSelect: () => { calls.choices.push(pluginId); } } } : {})}
      onModelChange={() => {}} onEffortChange={() => {}} useMorphPopover
      onUnifiedSelect={selection => { calls.choices.push(selection.modelId); }} /></div>
  </main>,
});
