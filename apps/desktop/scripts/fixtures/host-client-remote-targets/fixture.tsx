import { mountPage, subscription, ctx } from '../../ui-page/harness';
import { ModelSelector } from '../../../src/renderer/components/new-chat/ModelSelector';
import { AddRemoteProjectDialog } from '../../../src/renderer/components/new-chat/AddRemoteProjectDialog';
import { useHostClientTargets } from '../../../src/renderer/hooks/useHostClientTargets';
import type { ProviderView } from '@cindy/model-providers';

const provider = (id: string, name: string, model: string, modelName: string, remote = false): ProviderView => ({
  id, name, source: 'builtin', agents: ['codex'], auth: { method: 'oauth' }, connected: true, routing: { codex: {} },
  ...(remote ? { remoteInvocationEnabled: true } : {}),
  models: { codex: [{ id: model, name: modelName, contextWindow: 200000, efforts: ['high'], defaultEffort: 'high', defaultEnabled: true }] },
} as ProviderView);
const snapshot = (providers: ProviderView[]) => ({ providers, providerOrder: providers.map(p => p.id), loading: false,
  error: null, unsupported: false, refetch: async () => {}, ownerGeneration: 1 });
const clientMode = ctx.case !== 'standalone';
Object.assign(window, { hostTargetsFixture: {
  local: snapshot([provider('openai', 'OpenAI', 'gpt-6-astra', 'GPT-6-Astra'), provider('team-pool', 'Team pool', 'gpt-6-astra', 'GPT-6-Astra')]),
  remote: { providers: [provider('anthropic', 'Anthropic', 'claude-opus-6', 'Claude Opus 6', true)], loading: false, error: null },
  groups: { 'team-pool': { strategy: 'balanced', autoSwitch: true, members: [] } },
} });

function SshDialog() {
  const targets = useHostClientTargets();
  return <AddRemoteProjectDialog open onOpenChange={() => {}} sshUnavailableReason={targets.targetUnavailable('ssh')} onProjectAdded={() => {}} />;
}

void mountPage({
  host: {
    ...(clientMode ? {
      hostClientMode: true,
      hostConnection: {
        client: 'desktop',
        onStateChanged: (listener: (state: unknown) => void) => {
          listener({ status: 'connected', connection: 1, recovery: 0, capabilities: [] });
          return () => {};
        },
        retry: () => {},
      },
    } : {}),
    deviceLink: { getState: async () => ({ remoteControlEnabled: false, disabledControlDeviceIds: [] }), onControlTargetChanged: () => () => {}, invoke: async () => { throw new Error('[UNSUPPORTED_CAPABILITY] fixture'); }, onRemotePush: () => () => {}, onStatusChanged: () => () => {}, onOwnershipChanged: () => () => {} },
    remoteSsh: {
      list: async () => ({ hosts: [{ status: 'ready', config: { id: 'build-box', user: 'dev', hostname: 'build.example.test' } }] }),
      onStatusChanged: () => () => {},
    },
    maker: {
      getModelContextLimit: async () => ({ limit: 200000, isCustomized: false }),
      onProvidersChanged: subscription('providersChanged'),
      getCapabilities: async () => ({ hasFastMode: false, availableModels: [], effortLevels: [{ id: 'high', displayName: 'High' }], permissionModes: [] }),
    },
  },
  render: () => ctx.case === 'ssh' ? <SshDialog /> : (
    <main className="flex h-screen items-end justify-end p-8">
      <div data-fixture-trigger>
        <ModelSelector purpose="chat" modelId="gpt-6-astra" currentProviderId="openai" agentKind="codex" effort="high"
          onModelChange={() => {}} onEffortChange={() => {}} onUnifiedSelect={() => {}} useMorphPopover
          remoteAgent={{ devices: [{ deviceId: 'studio', name: 'Studio Mac' }], selectedDeviceId: null }}
        />
      </div>
    </main>
  ),
});
