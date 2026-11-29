import { useState } from 'react';
import { mountPage, subscription } from '../../ui-page/harness';
import { ModelSelector } from '../../../src/renderer/components/new-chat/ModelSelector';
import type { Effort, ProviderView } from '@cindy/model-providers';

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

function Fixture({ data }: { data: Record<string, unknown> }) {
  const [current, setCurrent] = useState({
    providerId: String(data.providerId ?? 'openai'), modelId: String(data.modelId ?? 'gpt-6-astra'),
    effort: (data.effort ?? 'medium') as Effort, fast: false as boolean | 'ultrafast', engine: (data.engine ?? 'codex') as Engine,
  });
  const remote = typeof data.device === 'string';
  return (
    <main className="flex h-screen items-end justify-end p-6">
      <div data-quick-trigger>
        <ModelSelector
          useMorphPopover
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
          {...(remote ? { deviceId: 'studio' } : {})}
          quickConfig={{ device: remote ? { deviceId: 'studio', name: String(data.device) } : null }}
          providersOverride={providers(data.long === true)} providersOverrideState={ready}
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
    // Remote control: the controlled computer's catalog and (empty) favorites come over device-link.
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
