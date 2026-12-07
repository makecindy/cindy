import { useEffect, useState } from 'react';
import { mountPage, subscription, ctx } from '../../ui-page/harness';
import { ModelSelector } from '../../../src/renderer/components/new-chat/ModelSelector';
import { resolveDraftModelPending } from '../../../src/renderer/features/cc-agent/draftModelPending';
import type { ProviderView } from '@cindy/model-providers';

const provider = (id: string, name: string, model = 'gpt-6-astra'): ProviderView => ({
  id, name, source: 'builtin', agents: ['codex'], auth: { method: 'oauth' },
  connected: true, routing: { codex: {} }, subscriptionAccountKeys: ['fixture-account'],
  models: { codex: [{ id: model, name: model === 'viewer-only' ? 'Alternative model' : 'GPT-6-Astra',
    contextWindow: 200000, efforts: ['high'], defaultEffort: 'high', defaultEnabled: true }] },
} as ProviderView);
const target = [provider('openai', 'OpenAI · alex@example.com'), provider('openai-old', 'OpenAI · alex@example.com')];
// Another own computer offering the same source the task computer already lists.
const otherComputer = ctx.case.startsWith('remote-other-');
if (ctx.case === 'remote-single' || otherComputer) target.pop();
const rogOffer = { ...provider('openai', 'OpenAI · alex@example.com'), remoteInvocationEnabled: true } as ProviderView;
if (ctx.case === 'remote-other-distinct') rogOffer.subscriptionAccountKeys = ['another-fixture-account'];
if (ctx.case === 'remote-distinct') target[1].subscriptionAccountKeys = ['another-fixture-account'];
if (ctx.case === 'remote-extra-model') target[1].models.codex!.push({ ...target[1].models.codex![0], id: 'extra-model', name: 'Extra model' });
const savedDraft = ctx.case === 'saved-draft-source-unavailable';
const local = ctx.case === 'local' ? target : [provider('viewer', savedDraft ? 'Alternative source' : 'MBP ONLY', 'viewer-only')];
// ChatInput omits remoteAgent when the host offers no alternative run locations.
if (!savedDraft && ctx.case !== 'local') local[0].models.codex![0].name = 'VIEWER ONLY MODEL';
const deviceOnly = ctx.case === 'remote-device-only';
const draftRestore = ctx.case === 'draft-pending-local' || ctx.case === 'draft-pending-remote';
const draftTarget = provider('openai', 'OpenAI');
if (draftRestore) {
  const dormant = draftTarget.models.codex![0];
  dormant.efforts = ['medium', 'high'];
  draftTarget.models.codex!.push({ ...dormant, id: 'restored-model', name: 'Restored model' });
}
const snapshot = (providers: ProviderView[]) => ({ providers, providerOrder: providers.map(p => p.id), loading: false,
  error: null, unsupported: false, refetch: async () => {}, ownerGeneration: 1 });
Object.assign(window, { selectorRepro: {
  local: snapshot(ctx.case === 'draft-pending-local' ? [draftTarget] : local),
  target: snapshot(ctx.case === 'draft-pending-remote' ? [draftTarget] : target), empty: snapshot([]),
  others: otherComputer ? { rog: { providers: [rogOffer], loading: false, error: null } } : {} } });

function DraftRestore({ remote }: { remote: boolean }) {
  const [restored, setRestored] = useState(false);
  useEffect(() => {
    const complete = () => setRestored(true);
    window.addEventListener('fixture:draft-model-restored', complete);
    return () => window.removeEventListener('fixture:draft-model-restored', complete);
  }, []);

  const pending = resolveDraftModelPending({
    isDeviceLinkDraft: remote,
    isAgentDeviceDraft: false,
    hasDlSel: remote && restored,
    hasActivePluginEngine: false,
    hasActivePluginModel: false,
    hasActiveModelGroup: false,
    remoteDraftStatus: remote ? 'ready' : 'idle',
    remoteModelListStatus: remote ? 'ready' : 'idle',
    deviceDraftDefaultsReady: true,
    remoteEngineFollowPending: remote && !restored,
    hasCapabilities: true,
    capabilitiesLoading: false,
    deviceProvidersLoading: false,
    deviceProvidersUnsupported: false,
    controlledPluginEnginePending: false,
    controlledModelGroupPending: false,
    localPluginEnginePending: false,
    localPluginModelPending: false,
    localModelGroupPending: false,
    localWorkdirRestorePending: !remote && !restored,
  });

  return (
    <div data-repro-trigger>
      <ModelSelector purpose="chat" modelId={restored ? 'restored-model' : 'gpt-6-astra'} currentProviderId="openai"
        deviceId={remote ? 'studio' : undefined} vendorKey="codex" engineMarkVendor="codex" effort="high"
        onModelChange={() => {}} onEffortChange={() => {}} draftModelPending={pending} preserveDraftModel
        configurationEnabled showEffortShortcut useMorphPopover
      />
    </div>
  );
}

void mountPage({
  host: { maker: {
    getModelContextLimit: async () => ({ limit: 200000, isCustomized: false }),
    onProvidersChanged: subscription('providersChanged'),
    getCapabilities: async () => ({ hasFastMode: false, availableModels: [], effortLevels: [{ id: 'high', displayName: 'High' }], permissionModes: [] }),
  } },
  render: () => <main className="flex h-screen items-end justify-end p-8">
    {draftRestore ? <DraftRestore remote={ctx.case === 'draft-pending-remote'} /> : (
      <div data-repro-trigger><ModelSelector purpose="chat" modelId="gpt-6-astra" currentProviderId={ctx.case === 'remote-current' ? 'openai-old' : 'openai'} agentKind="codex"
        effort="high" onModelChange={() => {}} onEffortChange={() => {}} actualRoute={!savedDraft} useMorphPopover
        preserveDraftModel={savedDraft}
        onProviderChange={savedDraft ? () => {} : undefined}
        onNavigateToProviders={savedDraft ? () => {} : undefined}
        onUnifiedSelect={savedDraft ? () => {} : undefined}
        sessionEngineFilter={{ currentAgent: 'codex', onCrossEngineSelect: () => {} }}
        deviceId={deviceOnly ? 'studio' : undefined}
        remoteAgent={deviceOnly ? undefined : { devices: otherComputer ? [{ deviceId: 'rog', name: 'ROG' }] : [], selectedDeviceId: null, ...(ctx.case !== 'local' && !savedDraft ? { homeDeviceId: 'studio', homeDeviceName: 'Mac Studio', catalogHostDeviceId: 'studio' } : {}) }}
        />
      </div>
    )}
  </main>,
});
