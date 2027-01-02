import { useMemo, useRef, useState } from 'react';
import { mountPage, subscription } from '../../ui-page/harness';
import { ModelSelector } from '../../../src/renderer/components/new-chat/ModelSelector';
import { BUNDLED_CATALOG, buildUserProvider, type Effort, type ProviderView } from '@cindy/model-providers';

type Engine = 'cc' | 'codex' | 'pi';
const model = (id: string, name: string, efforts: Effort[], defaultEffort: Effort, extra: Record<string, unknown> = {}) => ({
  id, name, group: 'gpt', sortOrder: 1, contextWindow: 272000, efforts, defaultEffort, ...extra,
});
function providers(long: boolean): ProviderView[] {
  return [
    {
      id: 'openai', name: 'OpenAI', source: 'builtin', agents: ['codex'], auth: { method: 'oauth' },
      connected: true, routing: { codex: {} },
      models: { codex: [
        model('gpt-6-astra', long ? 'GPT-6 Astra Extended Reasoning Context Preview' : 'GPT-6 Astra',
          ['low', 'medium', 'high', 'xhigh'], 'medium', { supportsFastMode: true, supportsUltrafastMode: true }),
        model('gpt-5.5', 'GPT-5.5', ['low', 'medium', 'high'], 'high', { supportsFastMode: true }),
      ] },
    },
    {
      id: 'anthropic', name: 'Anthropic', source: 'builtin', agents: ['claude-code'], auth: { method: 'oauth' },
      connected: true, routing: { 'claude-code': {} },
      models: { 'claude-code': [
        { ...model('claude-opus-5', 'Opus 5', ['low', 'medium', 'high', 'max'], 'high'), group: 'anthropic' },
      ] },
    },
    {
      id: 'relay', name: 'Relay', source: 'builtin', agents: ['claude-code', 'codex'], auth: { method: 'api-key' },
      connected: true, routing: { 'claude-code': {}, codex: {} },
      models: {
        'claude-code': [model('gpt-5.6', 'GPT-5.6', ['low', 'medium', 'high'], 'medium')],
        codex: [model('gpt-5.6', 'GPT-5.6', ['low', 'medium', 'high'], 'medium', { supportsFastMode: true })],
      },
    },
  ] as unknown as ProviderView[];
}
const ready = { status: 'ready' as const, refresh: () => {} };

function glmProviders(engine: unknown, noReasoning: boolean): ProviderView[] {
  const agent = engine === 'cc' ? 'claude-code' : 'codex';
  const preset = BUNDLED_CATALOG.presets!.find(item => item.id === 'aliyun-bailian-token-plan-cn')!;
  const models = [
    { id: 'glm-5.4', name: 'GLM-5.4', discoveredMetadata: noReasoning ? { supportsReasoning: false } : undefined },
    { id: 'glm-5.3', name: 'GLM-5.3' },
  ];
  const provider = buildUserProvider({ id: 'token-plan', name: preset.name, runtimes: {
    [agent]: { ...preset.runtimes[agent]!, catalogPresetId: preset.id, models },
  } }, BUNDLED_CATALOG);
  return [{ ...provider, connected: true }];
}

function Fixture({ data }: { data: Record<string, unknown> }) {
  const catalog = useMemo(() => data.providerId === 'token-plan'
    ? glmProviders(data.engine, data.noReasoning === true) : providers(data.long === true), [data]);
  const [current, setCurrent] = useState({
    providerId: String(data.providerId ?? 'openai'), modelId: String(data.modelId ?? 'gpt-6-astra'),
    effort: (data.effort ?? 'medium') as Effort, fast: false as boolean | 'ultrafast', engine: (data.engine ?? 'codex') as Engine,
  });
  const remote = typeof data.device === 'string';
  const memory = useRef(new Map<string, { effort?: Effort; fast?: boolean | 'ultrafast' }>());
  const [memoryVersion, setMemoryVersion] = useState(0);
  const modelMemory = useMemo(() => {
    const key = (agent: string, providerId: string, modelId: string) => `${agent}\n${providerId}\n${modelId}`;
    const edit = (id: string, patch: { effort?: Effort; fast?: boolean | 'ultrafast' }) => {
      memory.current.set(id, { ...memory.current.get(id), ...patch });
      setMemoryVersion((value) => value + 1);
    };
    return {
      getEffort: (agent: string, providerId: string, modelId: string) => memory.current.get(key(agent, providerId, modelId))?.effort,
      setEffort: (agent: string, providerId: string, modelId: string, effort: Effort) => edit(key(agent, providerId, modelId), { effort }),
      getFast: (agent: string, providerId: string, modelId: string) => memory.current.get(key(agent, providerId, modelId))?.fast,
      setFast: (agent: string, providerId: string, modelId: string, fast: boolean | 'ultrafast') => edit(key(agent, providerId, modelId), { fast }),
    };
  }, [memoryVersion]);
  return (
    <main className="flex h-screen items-end justify-end p-6">
      <div data-quick-trigger className="flex h-[30px] items-center">
        <ModelSelector purpose="chat"
          useMorphPopover
          showEffortShortcut
          modelId={current.modelId} currentProviderId={current.providerId} effort={current.effort}
          fastMode={current.fast} vendorKey={current.engine}
          onModelChange={() => {}}
          onEffortChange={(effort) => setCurrent((value) => ({ ...value, effort }))}
          onFastModeChange={(fast) => setCurrent((value) => ({ ...value, fast }))}
          onUnifiedSelect={(selection) => {
            setCurrent({ providerId: selection.providerId, modelId: selection.modelId,
              effort: (selection.effort ?? 'medium') as Effort, fast: selection.fast, engine: selection.engine as Engine });
            return true;
          }}
          onNavigateToProviders={() => {}}
          modelMemory={modelMemory}
          {...(remote ? { deviceId: 'studio' } : {})}
          quickConfig={{ device: remote ? { deviceId: 'studio', name: String(data.device) } : null }}
          providersOverride={catalog} providersOverrideState={ready}
        />
      </div>
    </main>
  );
}

void mountPage({
  host: () => ({
    maker: {
      getModelContextLimit: async () => ({ limit: 272000, isCustomized: false }),
      onProvidersChanged: subscription('providersChanged'),
      getCapabilities: async () => ({ hasFastMode: true, availableModels: [],
        effortLevels: ['low', 'medium', 'high'].map((id) => ({ id, displayName: id })),
        permissionModes: [{ id: 'default', displayName: 'Default' }] }),
    },
    deviceLink: {
      invoke: async (_deviceId: string, channel: string) => {
        if (channel === 'maker:provider:list') return { providers: providers(false) };
        if (channel === 'maker:model-favorites:get') return [];
        throw new Error(`Unexpected device-link channel ${channel}`);
      },
      onRemotePush: subscription('remotePush'),
      onStatusChanged: subscription('status'),
      onPresenceChanged: subscription('presence'),
      onPeerLinkReset: subscription('peerReset'),
    },
  }),
  render: (ctx) => <Fixture data={ctx.data} />,
});
