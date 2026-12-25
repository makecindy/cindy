import { ctx, mountPage, subscription } from '../../ui-page/harness';
import { ModelSelector } from '../../../src/renderer/components/new-chat/ModelSelector';
import { UnifiedModelList } from '../../../src/renderer/components/settings/UnifiedModelList';
import { addModelFavorite } from '../../../src/renderer/state/modelFavorites';
import { recordRecentModel } from '../../../src/renderer/state/recentModels';
import type { ByokUpstreamAccess, ProviderView } from '@cindy/model-providers';
import { useTranslation } from 'react-i18next';

const EFFORTS = ['low', 'medium', 'high'];
const upstreamAccess: ByokUpstreamAccess = {
  state: 'requires_application', reason: 'not_listed',
  ...(ctx.case.endsWith('no-link') ? {} : { applyUrl: 'https://console.example.com/#/work-orders/apply/22' }),
};
const upstreamGuide = ctx.case === 'custom-copy'
  ? { hint: 'Complete the model training before you apply.', description: 'Read the onboarding checklist.\nThen apply for access at the destination below.' }
  : ctx.case === 'settings-custom-no-link' ? { description: 'Read the onboarding checklist.\nThen contact your organization.' } : undefined;
const provider = (id: string, name: string, modelIds: string[], extra: Record<string, unknown> = {}, locked = false) => ({
  id, name, source: 'builtin', agents: ['codex'], auth: { method: 'api-key' }, connected: true, routing: { codex: {} },
  models: { codex: modelIds.map((modelId, sortOrder) => ({
    id: modelId, name: modelId.split('/').pop()!.toUpperCase(), group: 'gpt', sortOrder, contextWindow: 400000,
    efforts: EFFORTS, defaultEffort: 'medium', supportsFastMode: true,
    ...(locked ? { availability: 'requires_payment', icon: 'codex', upstreamAccess, upstreamGuide } : {}),
  })) },
  ...extra,
}) as unknown as ProviderView;

const builtIn = provider('xd', 'Cindy AI', ['gpt-5.5'], { logoKind: 'xd' });
const openai = provider('byok-1', 'OpenAI-Codex', ['byok-openai-codex/gpt-6-sol', 'byok-openai-codex/gpt-6-luna'],
  { source: 'organization', logoKind: 'openai-spectrum' }, true);
const local = ctx.case === 'hide' ? [builtIn] : [builtIn, openai];
const calls: { unified: unknown[]; external: string[] } = { unified: [], external: [] };
const catalog = (providers: ProviderView[]) => ({ providers, providerOrder: providers.map(item => item.id), loading: false, error: null,
  unsupported: false, refetch: async () => {}, ownerGeneration: 1 });
function saveModel(providerId: string, modelId: string) {
  const item = { providerId, modelId, agent: 'codex' as const };
  addModelFavorite(item);
  recordRecentModel(item);
}
Object.assign(window, { upstreamAccessFixture: { calls, saveModel, local: catalog(local), empty: catalog([]) } });

function SettingsModels() {
  const { t } = useTranslation();
  return (
    <main className="mx-auto mt-8 w-[calc(100%-32px)] max-w-[560px]" data-upstream-settings>
      <p className="mb-2 text-13 text-[var(--text-secondary)]">{t('settings.providers.title')}</p>
      <h1 className="mb-4 text-20 font-medium text-[var(--text-primary)]">{openai.name}</h1>
      <UnifiedModelList provider={openai} />
    </main>
  );
}

void mountPage({
  host: { openExternal: async (url: string) => { calls.external.push(url); return { success: true }; }, maker: {
    getModelContextLimit: async () => ({ limit: 400000, isCustomized: false }),
    getModelPricing: async () => null,
    onProvidersChanged: subscription('providersChanged'),
    getCapabilities: async () => ({ hasFastMode: true, availableModels: [],
      effortLevels: EFFORTS.map(id => ({ id, displayName: id })), permissionModes: [{ id: 'default', displayName: 'Default' }] }),
  } },
  render: () => {
    if (ctx.case.startsWith('settings')) return <SettingsModels />;
    return (
    <main className="flex h-screen items-end justify-end p-6">
      <div data-upstream-trigger>
        <ModelSelector purpose="chat" modelId="gpt-5.5" currentProviderId="xd" vendorKey="codex" effort="medium"
          onModelChange={() => {}} onEffortChange={() => {}} useMorphPopover
          onUnifiedSelect={(selection) => { calls.unified.push(selection.modelId); }} />
      </div>
    </main>
    );
  },
});
