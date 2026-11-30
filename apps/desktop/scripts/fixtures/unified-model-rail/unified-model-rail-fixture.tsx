import { ctx, mountPage, subscription } from '../../ui-page/harness';
import { ModelSelectorContent } from '../../../src/renderer/components/new-chat/ModelSelector';
import { recordRecentModel } from '../../../src/renderer/state/recentModels';
import { addModelFavorite, setModelFavoritesOwner } from '../../../src/renderer/state/modelFavorites';
import { providerShareFavoriteSource } from '../../../src/renderer/state/providerShareFavorites';
import { getDataOwnerGeneration } from '../../../src/renderer/contexts/dataOwnerGeneration';
import { UnifiedModelPanel } from '../../../src/renderer/components/new-chat/UnifiedModelPanel';
import type { ProviderShareReceived } from '@cindy/device-link';
import type { ProviderView, UnifiedModelEntry } from '@cindy/model-providers';
import { useTranslation } from 'react-i18next';
import { cindyAiAccountName } from '../../../src/shared/cindyAiPresentation';

// 与 unifiedModelPanelRendering.test.tsx 同一套供应商夹具:归一化行 gpt-5.6 在 codex 上
// 是 root 条目、在 cc 上是 `chatgpt/` bridge 壳;Opus 5 在 anthropic 上只有 cc。
const providers = [
  {
    id: 'anthropic',
    name: 'Anthropic',
    source: 'builtin',
    agents: ['claude-code'],
    auth: { method: 'oauth' },
    routing: { 'claude-code': {} },
    connected: true,
    models: {
      'claude-code': [
        {
          id: 'claude-opus-5',
          name: 'Opus 5',
          group: 'anthropic',
          sortOrder: 1,
          contextWindow: 200000,
          efforts: ['low', 'medium', 'high'],
          defaultEffort: 'medium',
        },
      ],
    },
  },
  {
    id: 'openai',
    name: 'OpenAI',
    source: 'builtin',
    agents: ['claude-code', 'codex'],
    auth: { method: 'oauth' },
    routing: { 'claude-code': {}, codex: {} },
    connected: true,
    models: {
      codex: [
        {
          id: 'gpt-5.6',
          name: 'GPT-5.6',
          group: 'gpt',
          sortOrder: 3,
          contextWindow: 400000,
          efforts: ['low', 'medium', 'high'],
          defaultEffort: 'medium',
          // 承载「最近」里 fast:'ultrafast' 的条目:Fast 与 Ultrafast 都要显式声明,
          // 否则解析(unifiedModelSelection)会把速度折成 false,后缀消失。
          supportsFastMode: true,
          supportsUltrafastMode: true,
        },
      ],
      'claude-code': [
        {
          id: 'chatgpt/gpt-5.6',
          name: 'GPT-5.6',
          group: 'gpt',
          sortOrder: 3,
          contextWindow: 400000,
          efforts: ['low', 'medium', 'high'],
          defaultEffort: 'medium',
          // 承载「最近」里 fast:true 的条目。
          supportsFastMode: true,
        },
      ],
    },
  },
] as unknown as ProviderView[];

const customProviders = [{
  id: 'custom-identity', name: 'Example API', source: 'user',
  agents: ['codex'], auth: { method: 'apiKey' }, routing: { codex: {} }, connected: true,
  models: { codex: [
    { id: 'deepseek-current', name: 'DeepSeek-V4.1-Flash' },
    { id: 'deepseek-compat', name: 'DeepSeek V4.1 Flash' },
    { id: `example/${'long-model-identifier-'.repeat(8)}current`, name: 'Same display name' },
    { id: `example/${'long-model-identifier-'.repeat(8)}compat`, name: 'Same display name' },
  ].map(model => ({ ...model, contextWindow: 200000, efforts: ['high'], defaultEffort: 'high' })) },
}] as ProviderView[];

// 「最近」与 ★ 在组件挂载前落库:这些正是 PR 语义所在的三态 Fast 载体
// (`true` / `'ultrafast'` 必须原样保留,不能都折成 true)。
recordRecentModel({ providerId: 'openai', modelId: 'gpt-5.6', agent: 'codex', effort: 'high', fast: 'ultrafast' }, Date.now() - 60_000);
recordRecentModel({ providerId: 'openai', modelId: 'gpt-5.6', agent: 'cc', effort: 'medium', fast: true }, Date.now() - 30_000);
recordRecentModel({ providerId: 'anthropic', modelId: 'claude-opus-5', agent: 'cc', effort: 'high' }, Date.now() - 10_000);
addModelFavorite({ providerId: 'anthropic', modelId: 'claude-opus-5', agent: 'cc', effort: 'high' });

const share: ProviderShareReceived = {
  shareId: 'fixture-share', memberId: 'fixture-member', providerId: 'anthropic',
  providerLabel: 'Anthropic', hostDeviceId: 'fixture-host', deviceName: 'Fixture',
  owner: { displayName: 'Fixture', avatarUrl: null, region: 'cn' },
  status: 'active', hostOnline: true, hostCapable: true,
};
let shareVisible = true;
let receivedChanged: ((received: ProviderShareReceived[]) => void) | undefined;

function SharedFavoritesFixture() {
  return <main className="p-4"><UnifiedModelPanel
    deviceId={`share:${share.shareId}`} providers={[providers[0]!]} scope="draft"
    query="" sourceVersion="fixture" isVisible={() => true}
    selected={{ providerId: 'anthropic', modelId: 'claude-opus-5' }}
    liveAgentKind="claude-code" agentFastModeCapable={() => false} priceOf={() => null}
    providerLabel={() => 'Anthropic'} effortLabelOf={(_agent, effort) => effort}
    onSelect={() => {}}
  /></main>;
}

function Fixture({ scenario }: { scenario: string }) {
  const { t } = useTranslation();
  const gateway = scenario.startsWith('cindy-');
  const accountName = cindyAiAccountName(scenario === 'cindy-personal'
    ? { membershipKind: 'personal', orgSlug: null, orgName: null }
    : { membershipKind: 'org', orgSlug: scenario === 'cindy-xd' ? 'xd' : 'example', orgName: 'Example International Game Studio' }, t);
  const custom = scenario.startsWith('custom-ids');
  const uploadedIcon = ctx.data.customIcon;
  const sourceProviders = typeof uploadedIcon === 'string'
    ? [{ ...providers[0]!, customIcon: uploadedIcon }, providers[1]!]
    : custom ? customProviders : gateway ? [...providers, {
    ...providers[1], id: 'xd', name: accountName, auth: { method: 'managed' },
    logoKind: scenario === 'cindy-xd' ? 'xd' : 'cindy',
    models: { codex: [{ id: 'auto', name: 'Auto', group: 'gpt', contextWindow: 272000, efforts: [] }] },
  } as ProviderView] : providers;
  return (
    <main className="mx-auto w-full max-w-[720px] p-4">
      <div className="rounded-xl border border-[var(--border-default)] bg-[var(--bg-primary)] p-3">
        <ModelSelectorContent purpose="chat"
          {...(custom ? {
            vendorKey: 'codex' as const,
            unifiedPanel: scenario !== 'custom-ids-legacy',
            onProviderChange: () => {},
          } : {})}
          providersOverride={sourceProviders}
          providersOverrideState={{ status: 'ready', refresh: () => {} }}
          modelId="claude-opus-5"
          effort="medium"
          currentProviderId={custom ? 'custom-identity' : 'anthropic'}
          onModelChange={() => {}}
          onEffortChange={() => {}}
          onFastModeChange={() => {}}
          recordRecentUsage
        />
      </div>
    </main>
  );
}

void mountPage({
  host: (ctx) => {
    const owner = getDataOwnerGeneration();
    if (ctx.case === 'share-favorite-recovery') {
      setModelFavoritesOwner(owner.dataOwnerId);
      addModelFavorite({ providerId: providerShareFavoriteSource(share), modelId: 'claude-opus-5', agent: 'cc' });
      Object.assign(window, { setFixtureShareVisible: (visible: boolean) => {
        shareVisible = visible;
        receivedChanged?.(visible ? [share] : []);
      } });
    }
    return { maker: {
    getModelContextLimit: async () => ({ limit: 272000, isCustomized: false }),
    onProvidersChanged: subscription('providersChanged'),
    // agent 级 Fast 能力:useAgentCapabilities → electronAPI.maker.getCapabilities;
    // 缺了它 unifiedAgentFastCapable 恒 false,行速度同样会被折掉。
    getCapabilities: async () => ({
      hasFastMode: true,
      availableModels: [],
      effortLevels: [
        { id: 'low', displayName: 'Low' },
        { id: 'medium', displayName: 'Medium' },
        { id: 'high', displayName: 'High' },
      ],
      permissionModes: [{ id: 'default', displayName: 'Default' }],
    }),
    }, ...(ctx.case === 'share-favorite-recovery' ? { providerShare: {
      command: async () => ({
        ownerStamp: { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation },
        confirmedRegions: ['cn'], received: shareVisible ? [share] : [],
      }),
      onReceivedChanged: (listener: typeof receivedChanged) => {
        receivedChanged = listener;
        return () => { receivedChanged = undefined; };
      },
    } } : {}) };
  },
  render: ctx => ctx.case === 'share-favorite-recovery' ? <SharedFavoritesFixture /> : <Fixture scenario={ctx.case} />,
});
