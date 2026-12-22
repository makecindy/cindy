import { mountPage, subscription } from '../../ui-page/harness';
import { BotRosterView } from '../../../src/renderer/features/bots/BotRosterView';
import { refreshBotProfiles } from '../../../src/renderer/features/bots/botStore';
import { beginProvidersRefresh, commitProvidersSnapshot } from '../../../src/renderer/lib/providersSnapshotStore';
import { getDataOwnerGeneration } from '../../../src/renderer/contexts/dataOwnerGeneration';
import { BUNDLED_CATALOG, type ProviderView } from '@cindy/model-providers';

const route = { harness: 'codex' as const, model: 'fixture-model', providerId: 'openai', effort: 'high', fastMode: false };
const model = { id: route.model, name: 'GPT', contextWindow: 200000, efforts: ['high'], defaultEffort: 'high' };
const provider: ProviderView = { ...BUNDLED_CATALOG.providers.find(p => p.id === 'openai')!,
  connected: true, agents: ['codex'], access: { kind: 'subscription' }, models: { codex: [model] } };

void mountPage({
  route: '/bots',
  host: () => {
    if (!crypto.randomUUID) crypto.randomUUID = () => '00000000-0000-4000-8000-000000000001';
    Math.random = () => 0;
    const owner = getDataOwnerGeneration();
    commitProvidersSnapshot(beginProvidersRefresh(), { dataOwnerId: owner.dataOwnerId,
      ownerGeneration: owner.generation, providers: [provider], providerOrder: ['openai'] });
    return {
      deviceLink: {
        openLink: async () => ({}),
        invoke: async (_deviceId: string, channel: string) => {
          if (channel === 'maker:remote-resources:get') return {
            ref: { collectionId: 'teammates', kind: 'bot', id: 'create' },
            revision: '1', display: { title: 'Create' }, actions: [{ id: 'new-buddy', label: 'Create' }],
            blocks: [{ id: 'create', primitive: 'form', fallbackMarkdown: 'Create', data: { actionId: 'new-buddy' } }],
          };
          if (channel === 'maker:remote-resources:invoke') throw new Error('[MODEL_VISIBILITY_NOT_READY] Model settings have not synced');
          throw new Error('Unexpected buddy fixture request');
        },
      },
      localDb: { bots: {
        list: async () => [],
        getModelChainSettings: async () => ({ modelChain: [route], isCustomized: true }),
        create: () => {
          (window as unknown as { __buddyCreationPending: boolean }).__buddyCreationPending = true;
          return new Promise(() => {});
        },
      } },
      maker: {
        listAvailableAgents: async () => ['codex'],
        getCapabilities: async () => ({ hasFastMode: false, availableModels: [{ ...model, displayName: model.name }],
          effortLevels: [], permissionModes: [], turnPermissionPolicy: { supported: { supported: true }, unsupportedPermissionModes: [] } }),
        onProvidersChanged: subscription('providers'),
      },
    };
  },
  render: () => { refreshBotProfiles(); return <BotRosterView />; },
});
