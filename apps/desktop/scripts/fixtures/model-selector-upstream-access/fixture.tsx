import { mountPage, subscription } from '../../ui-page/harness';
import { ModelSelector } from '../../../src/renderer/components/new-chat/ModelSelector';
import type { ProviderView } from '@cindy/model-providers';

const EFFORTS = ['low', 'medium', 'high'];
const upstreamAccess = { state: 'requires_application', reason: 'not_listed', applyUrl: 'https://console.example.com/#/work-orders/apply/22' };
const provider = (id: string, name: string, modelIds: string[], extra: Record<string, unknown> = {}, locked = false) => ({
  id, name, source: 'builtin', agents: ['codex'], auth: { method: 'api-key' }, connected: true, routing: { codex: {} },
  models: { codex: modelIds.map((modelId, sortOrder) => ({
    id: modelId, name: modelId.split('/').pop()!.toUpperCase(), group: 'gpt', sortOrder, contextWindow: 400000,
    efforts: EFFORTS, defaultEffort: 'medium', supportsFastMode: true,
    ...(locked ? { availability: 'requires_payment', upstreamAccess } : {}),
  })) },
  ...extra,
}) as unknown as ProviderView;

const local = [
  provider('xd', 'Cindy AI', ['gpt-5.5'], { logoKind: 'xd' }),
  provider('byok-1', 'OpenAI-Codex', ['byok-openai-codex/gpt-6-sol', 'byok-openai-codex/gpt-6-luna'],
    { source: 'organization', logoKind: 'openai-spectrum' }, true),
];
const calls: { unified: unknown[] } = { unified: [] };
const catalog = (providers: ProviderView[]) => ({ providers, providerOrder: providers.map(item => item.id), loading: false, error: null,
  unsupported: false, refetch: async () => {}, ownerGeneration: 1 });
Object.assign(window, { upstreamAccessFixture: { calls, local: catalog(local), empty: catalog([]) } });

void mountPage({
  host: { maker: {
    getModelContextLimit: async () => ({ limit: 400000, isCustomized: false }),
    onProvidersChanged: subscription('providersChanged'),
    getCapabilities: async () => ({ hasFastMode: true, availableModels: [],
      effortLevels: EFFORTS.map(id => ({ id, displayName: id })), permissionModes: [{ id: 'default', displayName: 'Default' }] }),
  } },
  render: () => (
    <main className="flex h-screen items-end justify-end p-6">
      <div data-upstream-trigger>
        <ModelSelector modelId="gpt-5.5" currentProviderId="xd" agentKind="codex" effort={'medium' as never}
          onModelChange={() => {}} onEffortChange={() => {}} useMorphPopover
          onUnifiedSelect={(selection) => { calls.unified.push(selection.modelId); }} />
      </div>
    </main>
  ),
});
