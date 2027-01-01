import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ProviderView } from '@cindy/model-providers';
import { ctx, mountPage, subscription } from '../../ui-page/harness';
import { getDefaultVoiceInputSettings } from '../../../src/shared/voiceInputData';
import { pickModelGroupCandidate } from '../../../src/main/model-groups/pick';
import type { ModelGroupResolveResult, ModelGroupRoute } from '../../../src/shared/modelGroups';
import { ChatInput } from '../../../src/renderer/components/new-chat/ChatInput';
import { PluginUiProvider } from '../../../src/renderer/cindy-brain/PluginUiContributions';
import { useAttachments } from '../../../src/renderer/hooks/useAttachments';
import { isExcludedDraftFallback } from '../../../src/renderer/features/model-groups/draftModelGroupRouting';

const providers: ProviderView[] = ['openai', 'spare'].map<ProviderView>(id => ({
  id, name: id, source: 'builtin', connected: true, agents: ['codex'],
  auth: { method: 'oauth' }, routing: { codex: { upstream: 'https://example.test', authStrategy: 'oauth-passthrough' } },
  models: { codex: [{ id: 'fixture-chat', name: 'Fixture', contextWindow: 200000, efforts: [], defaultEffort: null }] },
}));

const account = { providerId: 'openai', accountId: 'default', agentKind: 'codex' as const };
const fallback = {
  providerId: ctx.data.different ? 'spare' : 'openai',
  persistedAgentKind: account.agentKind,
  model: 'fixture-chat',
};
const catalogDeviceId = ctx.data.remote ? 'fixture-computer' : null;
const candidate = catalogDeviceId
  ? { providerId: account.providerId, agentKind: account.agentKind, agentDeviceId: catalogDeviceId, model: fallback.model }
  : { ...account, model: ctx.data.explicitAccount ? fallback.model : 'other-chat' };
const route: ModelGroupRoute = {
  id: 'test', name: 'Test', strategy: 'order',
  candidates: [{ ...candidate, ...(ctx.data.optedIn ? { allowCredits: true } : {}), ...(ctx.data.explicitAccount ? { off: true } : {}) }],
};
const now = Date.now();
const picked = pickModelGroupCandidate(route, [{
  available: true, modelName: 'Example', sourceName: 'example@example.test',
  ...(ctx.data.remote ? { excludeLimitedFallback: true } : { credits: true }),
  windows: [{ usedPercent: ctx.data.quotaReady ? 40 : 100, resetAtMs: now + 3600000, windowMs: 604800000 }],
}], { now });
const chosen = picked.index === null ? null : picked.trace[picked.index];
const modelGroupRoute: ModelGroupResolveResult = chosen
  ? { outcome: 'routed', groupName: 'Test', route: candidate, modelName: chosen.modelName,
      sourceName: chosen.sourceName, why: chosen.why, quota: chosen.quota, trace: picked.trace }
  : { outcome: 'unavailable', groupName: 'Test', trace: picked.trace,
      ...(picked.creditsExcludedIndices ? { creditsExcludedSources: [{ ...account, soleAccount: true }] } : {}) };

type DraftGuard = (env: {
  providers: ProviderView[];
  sendBaseRoute: typeof fallback;
  catalogDeviceId: string | null;
  modelGroupRoute: ModelGroupResolveResult;
  isExcludedDraftFallback: typeof isExcludedDraftFallback;
}) => boolean;
const fixtureWindow = window as Window & { checkDraftFallback: DraftGuard };

function Fixture() {
  const { t } = useTranslation();
  const attachments = useAttachments('fixture-credits-draft');
  const [outcome, setOutcome] = useState('');
  return <main className="flex h-screen flex-col justify-end gap-4 p-6 text-[var(--text-primary)]">
    <ChatInput initialWorkingDir="/fixture" runtimeAgentKind="codex" vendorKey="codex" deviceLinkDeviceId={null}
      initialModel={fallback.model} initialProviderId={fallback.providerId} attachmentState={attachments}
      hideRuntimeControls showFolderPicker={false} disableAutofocus onSend={async () => {
        if (fixtureWindow.checkDraftFallback({ providers, sendBaseRoute: fallback, catalogDeviceId, modelGroupRoute, isExcludedDraftFallback })) {
          setOutcome(t('newChat.modelSelector.source.emptyTitle'));
          return false;
        }
        setOutcome(modelGroupRoute.outcome === 'routed'
          ? `${modelGroupRoute.route.providerId} · ${modelGroupRoute.why}` : fallback.providerId);
        return true;
      }} />
    <output role="status" data-testid="draft-routing-outcome">{outcome}</output>
  </main>;
}

void mountPage({
  route: '/bots/fixture',
  host: {
    maker: {
      onPiPackagesChanged: subscription('pi-packages'),
      scanAtResources: async () => ({ success: true, items: [], truncated: false }),
      listAtContext: async () => ({ success: true, items: [], truncated: false }),
    },
    voiceInput: {
      getDataSnapshot: () => ({ settings: { ...getDefaultVoiceInputSettings('darwin'), playInteractionSound: false } }),
      onDataChanged: subscription('voice-data'),
      getMicrophonePermissionCached: () => ({ ok: true, status: 'granted' }),
      onGlobalShortcutTrigger: subscription('voice-shortcut'),
    },
    deviceLink: { onRemotePush: subscription('remote-push') },
    ghosts: { listSync: () => ({ ghosts: [] }), onChanged: subscription('ghosts') },
  },
  render: () => <PluginUiProvider><Fixture /></PluginUiProvider>,
});
