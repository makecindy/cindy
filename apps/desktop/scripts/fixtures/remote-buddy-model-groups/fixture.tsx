import { useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { MODEL_FAVORITES_GET, REMOTE_RESOURCE_INVOKE_CHANNEL, REMOTE_RESOURCE_MANIFEST_CHANNEL } from '@cindy/device-link';
import { BUNDLED_CATALOG, type ProviderView } from '@cindy/model-providers';
import { ModelSelector } from '../../../src/renderer/components/new-chat/ModelSelector';
import { RemoteBuddyModelsPage } from '../../../src/renderer/components/settings/RemoteBuddyModelsPage';
import { RemoteTeammateSettings } from '../../../src/renderer/features/bots/RemoteTeammateSettings';
import type { BotModelRoute } from '../../../src/shared/botModelChain';
import type { ModelGroupsConfig, ModelGroupSelection } from '../../../src/shared/modelGroups';
import { ctx, mountPage, subscription } from '../../ui-page/harness';

const A = 'fixture-a';
const B = 'fixture-b';
const names = { [A]: 'Control Computer A', [B]: 'Buddy Computer B' };
const providers = { [A]: 'a-provider', [B]: 'b-provider' };
const routes = (device: typeof A | typeof B): ModelGroupsConfig => {
  const side = device === A ? 'A' : 'B';
  return {
    routes: ['Original', 'Replacement'].map((variant) => ({
      id: `${side}-${variant.toLowerCase()}`,
      name: `${side}-only ${variant} Route`,
      strategy: 'order',
      candidates: [{
        agentKind: 'codex',
        providerId: providers[device],
        model: `${side.toLowerCase()}-${variant.toLowerCase()}`,
        effort: 'high',
      }],
    })),
  };
};
const asConcrete = (device: typeof A | typeof B, model: string): BotModelRoute => ({
  harness: 'codex', model, providerId: providers[device], effort: 'high', fastMode: false,
});
const catalogs = Object.fromEntries(([A, B] as const).map(device => {
  const side = device === A ? 'A' : 'B';
  const provider = {
    ...BUNDLED_CATALOG.providers.find(item => item.id === 'openai')!,
    id: providers[device], name: `${side} Provider`, customName: `${side} Provider`, connected: true,
    agents: ['codex'], routing: { codex: {} },
    models: { codex: ['Original', 'Replacement', 'Plain'].map(name => ({
      id: `${side.toLowerCase()}-${name.toLowerCase()}`,
      name: `${side} ${name} Model`, contextWindow: 200000, efforts: ['high'],
      defaultEffort: 'high', defaultEnabled: true,
    })) },
  } as ProviderView;
  return [device, { providers: [provider], providerOrder: [provider.id], loading: false, error: null,
    unsupported: false, refetch: async () => {}, ownerGeneration: 1 }];
}));
const emptyCatalog = { ...catalogs[A], providers: [], providerOrder: [] };
const capabilities = (device: typeof A | typeof B) => ({
  hasFastMode: false,
  availableModels: catalogs[device].providers[0].models.codex!.map(model => ({ ...model, displayName: model.name })),
  effortLevels: [{ id: 'high', displayName: 'High' }],
  permissionModes: [],
});
const buddy = {
  id: 'fixture-buddy-b', deviceId: B, deviceName: names[B], name: 'Fixture Buddy B',
  avatar: '🤖', avatarColor: 'violet', description: '', preview: '', activityAt: 0,
  sessionId: 'fixture-task-b', online: true,
};
const initial = [
  { ...asConcrete(B, 'b-original'), modelGroup: 'B-original' },
  asConcrete(B, 'b-plain'),
];
let profile = {
  id: buddy.id, name: buddy.name, avatar: buddy.avatar, avatarColor: buddy.avatarColor, currentVersion: 1,
  capabilities: {
    ...initial[0], modelChain: initial, modelChainOverride: initial, modelOverride: initial[0],
  },
};
const ok = (value: unknown) => ({ result: { ok: true, value }, effects: [] });
const calls: Array<{ deviceId: string; op: string; buddyId?: string; chain?: BotModelRoute[] }> = [];
const fixture = {
  calls, catalogs, emptyCatalog, buddy,
  cloud: { enabled: false, selfDeviceId: A, actors: [], demotedBotIds: [] },
  saved: () => profile.capabilities.modelChain,
};
Object.assign(window, { remoteBuddyModelsFixture: fixture });

function TaskPicker({ device }: { device: typeof A | typeof B }) {
  const [active, setActive] = useState<ModelGroupSelection | null>(null);
  const side = device === A ? 'a' : 'b';
  return (
    <div className="flex items-end justify-end" data-testid="new-task-model-picker">
      <ModelSelector
        purpose="chat" deviceId={device === B ? B : undefined} modelId={`${side}-plain`} currentProviderId={providers[device]} vendorKey="codex"
        effort="high" configurationEnabled onModelChange={() => {}} onEffortChange={() => {}}
        modelGroups={{ config: routes(device), active, onSelect: setActive }} />
    </div>
  );
}

function Fixture() {
  const [view, setView] = useState<'buddy' | 'task-b' | 'task-a' | 'summary' | 'closed'>(ctx.case === 'summary' ? 'summary' : 'buddy');
  const beforeCloseRef = useRef<(() => Promise<boolean>) | null>(null);
  const location = useLocation();
  return (
    <main className="min-h-screen bg-[var(--surface)] p-8 text-[var(--text-primary)]"
      data-testid="fixture-root" data-location={location.pathname + location.search}>
      <div className="mx-auto flex max-w-[740px] flex-col gap-5">
        <div className="flex gap-3">
          <button type="button" onClick={() => setView('buddy')}>Open B buddy settings</button>
          <button type="button" onClick={() => setView('task-b')}>Open B new-task picker</button>
          <button type="button" onClick={() => setView('task-a')}>Open A new-task picker</button>
        </div>
        {view === 'buddy' && <RemoteBuddyModelsPage deviceId={B} onBack={() => setView('closed')} />}
        {view === 'task-b' && <TaskPicker key={B} device={B} />}
        {view === 'task-a' && <TaskPicker key={A} device={A} />}
        {view === 'summary' && <RemoteTeammateSettings bot={buddy} initialPage="model"
          beforeCloseRef={beforeCloseRef} onBack={() => setView('closed')} onDeleted={() => {}} />}
      </div>
    </main>
  );
}

void mountPage({
  route: '/settings',
  host: {
    maker: {
      listPluginEngines: async () => [],
      onPluginEnginesChanged: subscription('plugin-engines'),
      listAvailableAgents: async () => ['codex'],
      getCapabilities: async () => capabilities(A),
      onProvidersChanged: subscription('providers'),
      getModelContextLimit: async () => ({ limit: 200000, isCustomized: false }),
    },
    modelGroups: { get: async () => routes(A), onChanged: subscription('model-groups') },
    deviceLink: {
      onRemotePush: subscription('remote-push'),
      onStatusChanged: subscription('remote-status'),
      async invoke(deviceId: string, channel: string, args: unknown[]) {
        if (channel === 'maker:provider:list') return catalogs[deviceId] ?? emptyCatalog;
        if (channel === 'maker:get-capabilities') return capabilities(deviceId === B ? B : A);
        if (channel === 'maker:plugin-engines:list') return [];
        if (channel === 'maker:list-available-agents') return ['codex'];
        if (channel === MODEL_FAVORITES_GET) return [];
        if (channel === REMOTE_RESOURCE_MANIFEST_CHANNEL && deviceId === B)
          return { collections: [{ id: 'teammates', actions: [{ id: 'management:settings' }] }] };
        if (channel !== REMOTE_RESOURCE_INVOKE_CHANNEL || deviceId !== B)
          throw new Error(`Unexpected fixture channel or device: ${channel} ${deviceId}`);
        const [{ input, resourceRef }] = args as Array<{
          input: { op: string; args?: { patch: { capabilities: typeof profile.capabilities } } };
          resourceRef?: { id: string };
        }>;
        const chain = input.args?.patch.capabilities.modelChain;
        calls.push({ deviceId, op: input.op, ...(resourceRef && { buddyId: resourceRef.id }), ...(chain && { chain }) });
        if (input.op === 'caps') return ok({ version: 1, ops: ['models.default', 'profile.get', 'profile.update'] });
        if (input.op === 'models.default') return ok({ modelChain: ctx.case === 'empty-default' ? [] : [asConcrete(B, 'b-plain')], modelGroups: routes(B) });
        if (resourceRef?.id !== buddy.id) throw new Error('Unexpected fixture buddy');
        if (input.op === 'profile.get' && ctx.case === 'empty-default') {
          return ok({ profile: { ...profile, capabilities: { ...profile.capabilities, modelChainOverride: null, modelOverride: null } } });
        }
        if (input.op === 'profile.get') return ok({ profile });
        if (input.op === 'profile.update' && chain?.[0]) {
          const chosen = chain[0];
          const group = routes(B).routes.find(route => route.id === chosen.modelGroup);
          if (chosen.modelGroup && !group) throw new Error('Route does not belong to B');
          const resolved = group ? { ...asConcrete(B, group.candidates[0].model), modelGroup: group.id } : chosen;
          profile = { ...profile, currentVersion: profile.currentVersion + 1,
            capabilities: { ...profile.capabilities, ...input.args!.patch.capabilities, ...resolved,
              modelChain: [resolved], modelChainOverride: [resolved] } };
          return ok({ profile });
        }
        throw new Error(`Unexpected fixture operation: ${input.op}`);
      },
    },
  },
  render: () => <Fixture />,
});
