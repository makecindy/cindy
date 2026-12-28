import { useRef, useState } from 'react';
import { mountPage, subscription } from '../../ui-page/harness';
import { ModelSelector } from '../../../src/renderer/components/new-chat/ModelSelector';
import { MODEL_FIELD_MIN_WIDTH_CLASS } from '../../../src/renderer/components/new-chat/modelFieldWidth';
import { ToastContainer } from '../../../src/renderer/components/ui/toast/ToastContainer';
import { addModelFavorite } from '../../../src/renderer/state/modelFavorites';
import { agentDeviceFavoriteSource } from '@cindy/device-link';
import type { ProviderView } from '@cindy/model-providers';

function providers(count: number, keyboard = false, remote = false): ProviderView[] {
  return ['openai', 'anthropic'].map((id, providerIndex) => {
    const agent = providerIndex ? 'claude-code' : 'codex';
    return {
      id, name: providerIndex ? 'Anthropic' : 'OpenAI', source: 'builtin',
      agents: [agent], auth: { method: 'api-key' }, connected: true,
      ...(remote ? { remoteInvocationEnabled: true } : {}),
      routing: { [agent]: {} },
      models: { [agent]: Array.from({ length: Math.floor(count / 2) + (providerIndex === 0 ? count % 2 : 0) }, (_, i) => ({
        id: `${id}-model-${i}`, name: keyboard && i === 78 && id === 'openai'
          ? 'GPT Model 78 Coding · 中文目标' : `${id === 'openai' ? 'GPT' : 'Claude'} Model ${i} Coding`,
        group: providerIndex ? 'anthropic' : 'gpt', sortOrder: i,
        contextWindow: 200000, efforts: ['low', 'medium', 'high'], defaultEffort: 'medium',
        supportsFastMode: true,
      })) },
    } as ProviderView;
  });
}

const sources = new Map([20, 79, 200, 600, 2000].map(count => [count, providers(count)]));
const keyboardSources = providers(200, true);
const offlineDevice = { deviceId: 'fixture-offline', name: 'Offline desktop' };
const ready = { status: 'ready' as const, refresh: () => {} };
const studio = (long: boolean) => ({
  deviceId: 'desk-2', name: long ? 'Mac Studio in the design team meeting room' : 'Mac Studio',
  config: { routes: [
    { id: 'daily', name: long ? 'Everyday coding with the cheapest working source first' : 'Daily coding', strategy: 'order' as const, candidates: [] },
    { id: 'review', name: 'Review', strategy: 'order' as const, candidates: [] },
  ] },
});

function OpeningClickFixture() {
  const [modelId, setModelId] = useState('openai-model-0');
  return (
    <main className="flex h-screen items-end justify-end p-8">
      <div data-perf-trigger>
        <ModelSelector
          purpose="chat"
          modelId={modelId}
          currentProviderId="openai"
          effort="medium"
          onModelChange={setModelId}
          onProviderChange={(_provider, id) => { if (id) setModelId(id); }}
          onEffortChange={() => {}}
          useMorphPopover
          providersOverride={sources.get(20)!}
          providersOverrideState={ready}
        />
      </div>
    </main>
  );
}

function CompactionSwitchFixture() {
  const [modelId, setModelId] = useState('openai-model-0');
  const [switching, setSwitching] = useState(false);
  const finishCompaction = useRef<() => void>(undefined);
  const switched = modelId !== 'openai-model-0';
  const currentAgent = switched ? 'claude-code' : 'codex';

  return (
    <main className="flex h-screen items-end justify-end p-8">
      <button type="button" data-ui-page-control onClick={() => finishCompaction.current?.()}>
        Finish compaction
      </button>
      <div data-perf-trigger>
        <ModelSelector
          purpose="chat"
          modelId={modelId}
          currentProviderId={switched ? 'anthropic' : 'openai'}
          vendorKey={switched ? 'cc' : 'codex'}
          effort="medium"
          onModelChange={() => {}}
          onEffortChange={() => {}}
          useMorphPopover
          disabled={switching}
          switchWaitingForCompaction={switching}
          remoteAgent={undefined}
          providersOverride={sources.get(20)!}
          providersOverrideState={ready}
          sessionEngineFilter={{
            currentAgent,
            onCrossEngineSelect: async (selection) => {
              setSwitching(true);
              await new Promise<void>((resolve) => { finishCompaction.current = resolve; });
              setModelId(selection.modelId);
              setSwitching(false);
              return true;
            },
          }}
        />
      </div>
      <ToastContainer />
    </main>
  );
}

void mountPage({
  host: ctx => {
    if (ctx.data.offlineFavorites) {
      const providerId = agentDeviceFavoriteSource({ deviceId: offlineDevice.deviceId, providerId: 'offline-source' });
      for (let index = 0; index < 24; index++) {
        addModelFavorite({ providerId, modelId: `offline-model-${index}`, agent: 'codex' });
      }
      if (ctx.data.removeFavorite) {
        addModelFavorite({ providerId: 'openai', modelId: 'openai-model-0', agent: 'codex' });
      }
    }
    return {
      maker: {
        getModelContextLimit: async () => ({ limit: 200000, isCustomized: false }),
        onProvidersChanged: subscription('providersChanged'),
        getCapabilities: async () => ({ hasFastMode: true, availableModels: [],
          effortLevels: ['low', 'medium', 'high'].map(id => ({ id, displayName: id })),
          permissionModes: [{ id: 'default', displayName: 'Default' }],
        }),
      },
      ...(ctx.data.offlineFavorites ? { deviceLink: {
        invoke: async () => { throw new Error('DEVICE_LINK_UNREACHABLE'); },
        onRemotePush: subscription('remotePush'),
        onStatusChanged: subscription('status'),
        onPresenceChanged: subscription('presence'),
        onPeerLinkReset: subscription('peerReset'),
      } } : { deviceLink: {
          invoke: async (_deviceId: string, channel: string) => {
            if (channel === "maker:provider:list") return { providers: providers(8, false, true) };
            throw new Error("Unexpected device-link channel " + channel);
          },
        } }),
    };
  },
  render: ctx => {
    if (ctx.case === 'opening-click') return <OpeningClickFixture />;
    if (ctx.data.compactionSwitch) return <CompactionSwitchFixture />;
    const device = ctx.data.device === undefined ? null : studio(ctx.data.device === 'long');
    const modelId = ctx.data.openAll ? '' : ctx.data.offlineFavorites ? 'missing-model' : ctx.data.keyboard ? 'openai-model-78' : 'openai-model-0';
    return <main className="flex h-screen items-end justify-end p-8">
    <div data-perf-trigger className={ctx.data.readable ? MODEL_FIELD_MIN_WIDTH_CLASS : undefined}>
      <ModelSelector purpose="chat" modelId={modelId} currentProviderId="openai"
        vendorKey={ctx.data.offlineFavorites ? 'codex' : undefined}
        effort="medium" onModelChange={() => {}} onEffortChange={() => {}}
        useMorphPopover={!ctx.data.readable}
        triggerVariant={ctx.data.readable ? 'field' : 'toolbar'}
        remoteAgent={ctx.data.offlineFavorites ? { devices: [offlineDevice], selectedDeviceId: null } : device ? { devices: [device], selectedDeviceId: null } : undefined}
        {...(ctx.data.offlineFavorites ? {} : { sessionEngineFilter: { currentAgent: 'codex', onCrossEngineSelect: () => {} } })}
        modelGroups={ctx.data.groups === undefined ? undefined : {
          config: { routes: ctx.data.groups ? [{ id: 'mode', name: 'Daily mode', strategy: 'order', candidates: [] }] : [] },
          active: device && ctx.data.selected ? { type: 'route', id: 'daily', deviceId: device.deviceId } : null,
          onSelect: () => {}, onManage: () => {},
          ...(device ? { devices: [device], readDevices: () => {} } : {}),
        }}
        providersOverride={ctx.data.keyboard ? keyboardSources : sources.get(Number(ctx.data.count))!} providersOverrideState={ready} />
    </div>
  </main>; },
});
