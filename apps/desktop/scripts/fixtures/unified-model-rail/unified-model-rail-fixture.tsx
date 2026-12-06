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

// Cindy AI 一家里有十几家厂商的模型：这份清单是 2026-11-30 从一台正在运行的 Cindy 读到的可用模型(id 与显示名)，
// 用来看列表顶上按厂商分的那一层(PickerSubTabs)在真实数量下的样子。
const CINDY_AI_MODELS: [string, string][] = [
  ["auto", "Auto"],
  ["claude-haiku-4-5", "Haiku 4.5"],
  ["claude-sonnet-5", "Sonnet 5"],
  ["claude-opus-5", "Opus 5"],
  ["claude-opus-4-8", "Opus 4.8"],
  ["claude-opus-4-7", "Opus 4.7"],
  ["claude-opus-4-6", "Opus 4.6"],
  ["claude-sonnet-4-6", "Sonnet 4.6"],
  ["anthropic/claude-haiku-5-5", "Claude Code Haiku 5.5"],
  ["anthropic/claude-opus-5-5", "Claude Code Opus 5.5"],
  ["anthropic/claude-sonnet-5-5", "Claude Code Sonnet 5.5"],
  ["gpt-5.6-luna", "GPT-5.6 Luna"],
  ["gpt-5.6-sol", "GPT-5.6 Sol"],
  ["gpt-5.6-terra", "GPT-5.6 Terra"],
  ["gpt-5.5", "GPT-5.5"],
  ["gpt-5.4", "GPT-5.4"],
  ["gpt-5.4-mini", "GPT-5.4 Mini"],
  ["gpt-5.4-nano", "GPT-5.4 Nano"],
  ["openai/gpt-6-astra", "GPT-6 Astra"],
  ["openai/gpt-6-luna", "GPT-6 Luna"],
  ["openai/gpt-6-sol", "GPT-6 Sol"],
  ["openai/gpt-6.1-sol", "GPT-6.1 Sol"],
  ["openai/gpt-6.1-terra", "GPT-6.1 Terra"],
  ["openai/gpt-6.2-astra", "GPT-6.2 Astra"],
  ["openai/gpt-6.2-sol", "GPT-6.2 Sol"],
  ["google/gemini-3.7-flash", "Gemini 3.7 Flash"],
  ["gemini-3.6-flash", "Gemini 3.6 Flash"],
  ["gemini-3.5-flash", "Gemini 3.5 Flash"],
  ["gemini-3.1-pro-preview", "Gemini 3.1 Pro Preview"],
  ["gemini-3-flash-preview", "Gemini 3 Flash Preview"],
  ["google/gemini-3.8-flash", "Gemini 3.8 Flash"],
  ["google/gemini-4-argon", "Gemini 4 Argon"],
  ["google/gemini-4-carbon", "Gemini 4 Carbon"],
  ["google/gemini-4-hydrogen", "Gemini 4 Hydrogen"],
  ["google/gemini-4-neon", "Gemini 4 Neon"],
  ["x-ai-grok/grok-4.6", "Grok 4.6"],
  ["x-ai-grok/grok-4.7", "Grok 4.7"],
  ["x-ai/grok-4.5", "Grok 4.5"],
  ["x-ai/grok-4.6", "Grok 4.6"],
  ["x-ai/grok-4.7", "Grok 4.7"],
  ["deepseek/deepseek-v4-pro", "DeepSeek V4 Pro"],
  ["deepseek/deepseek-v4-flash", "DeepSeek V4 Flash"],
  ["deepseek/deepseek-flash", "DeepSeek Flash"],
  ["deepseek/deepseek-flash:discount", "DeepSeek Flash (Discount)"],
  ["deepseek/deepseek-v4-flash-vision-exp", "DeepSeek V4 Flash Vision Exp"],
  ["deepseek/deepseek-v4.1-flash", "DeepSeek V4.1 Flash"],
  ["qwen/qwen3.7-max", "Qwen3.7 Max"],
  ["qwen/qwen3.6-plus", "Qwen3.6 Plus"],
  ["qwen/qwen3.8-27b", "Qwen3.8 27B"],
  ["qwen/qwen3.8-flash", "Qwen3.8 Flash"],
  ["qwen/qwen3.8-max", "Qwen3.8 Max"],
  ["qwen/qwen3.8-omni-flash", "Qwen3.8 Omni Flash"],
  ["qwen/qwen4-max", "Qwen4 Max"],
  ["moonshotai/kimi-k3", "Kimi K3"],
  ["moonshotai/kimi-k2.6", "Kimi K2.6"],
  ["moonshotai/kimi-k2.8-preview", "Kimi K2.8 Preview"],
  ["moonshotai/kimi-k3.1-pro", "Kimi K3.1 Pro"],
  ["moonshotai/kimi-k3.1-pro-highspeed", "Kimi K3.1 Pro Highspeed"],
  ["z-ai/glm-5.2", "GLM 5.2"],
  ["z-ai/glm-5.3", "GLM 5.3"],
  ["z-ai/glm-5.3-flash", "GLM 5.3 Flash"],
  ["z-ai/glm-5.3-flashx", "GLM 5.3 FlashX"],
  ["z-ai/glm-5.4", "GLM 5.4"],
  ["minimax/minimax-m3.1-flash", "MiniMax M3.1 Flash"],
  ["bytedance-seed/seed-2.1-pro", "Seed 2.1 Pro"],
  ["tencent/hy3", "Hy3"],
  ["tencent/hy4", "Hy4"],
  ["tencent/hy4-flash", "Hy4 Flash"],
  ["tencent/hy4-preview", "Hy4 preview"],
  ["xiaomi/mimo-v2.6-flash", "MiMo V2.6 Flash"],
  ["xiaomi/mimo-v2.6-pro", "MiMo V2.6 Pro"],
  ["meta/muse-ember", "Muse Ember"],
  ["meta/muse-spark-1.3", "Muse Spark 1.3"],
  ["meta/muse-spark-open", "Muse Spark Open"],
  ["meta/muse-wonder", "Muse Wonder"],
  ["stepfun/step-5-preview", "Step 5 Preview"],
];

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

const bailianProvider: ProviderView = {
  id: 'fixture-bailian', name: '阿里云百炼 Token Plan', source: 'user',
  agents: ['codex'], auth: { method: 'apiKey' }, access: { kind: 'api' }, connected: true,
  routing: { codex: {
    upstream: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    authStrategy: 'api-key-header',
    catalogPresetId: 'aliyun-bailian-token-plan-cn', usagePresetId: 'aliyun-bailian-token-plan-cn',
  } },
  models: { codex: [{ id: 'qwen4-max', name: 'Qwen4 Max', contextWindow: 200000, efforts: [] }] },
};

function BailianQuotaFixture() {
  return <main className="p-4"><UnifiedModelPanel
    providers={[bailianProvider]} scope="draft" providerUsage={{ deviceId: null }}
    query="" sourceVersion="fixture" isVisible={() => true}
    selected={{ providerId: bailianProvider.id, modelId: 'qwen4-max' }}
    liveAgentKind="codex" agentFastModeCapable={() => false} priceOf={() => null}
    providerLabel={() => bailianProvider.name} effortLabelOf={(_agent, effort) => effort}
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
    models: { codex: scenario === 'cindy-brands'
      ? CINDY_AI_MODELS.map(([id, name], sortOrder) => ({ id, name, group: 'gateway', sortOrder, contextWindow: 272000,
          efforts: id === 'auto' ? [] : ['low', 'medium', 'high'], ...(id === 'auto' ? {} : { defaultEffort: 'medium' }) }))
      : [{ id: 'auto', name: 'Auto', group: 'gpt', contextWindow: 272000, efforts: [] }] },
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
    ...(ctx.case === 'bailian-personal' ? {
      fetchProviderAccountUsage: async () => ({
        status: 'ready', stale: false,
        snapshot: {
          kind: 'bailian-personal-quota', usedPercent: 23,
          resetsAt: Date.now() + (12 * 24 + 3) * 3_600_000, fetchedAt: Date.now(),
        },
      }),
    } : {}),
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
  render: ctx => ctx.case === 'share-favorite-recovery' ? <SharedFavoritesFixture />
    : ctx.case === 'bailian-personal' ? <BailianQuotaFixture /> : <Fixture scenario={ctx.case} />,
});
