import { useCallback, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { displayNameOfStoredModelId, findCatalogModel } from '@cindy/model-providers';
import { getCachedDeviceProviders, subscribeDeviceProviders } from '@/hooks/useDeviceProviders';
import type { Session } from '@/lib/ccAgent.types';
import { localizedModelName } from '@/lib/modelDisplayNames';
import { providerDisplayName } from '@/lib/providerDisplayName';
import { getCachedProvidersSnapshot, subscribeProvidersSnapshot } from '@/lib/providersSnapshotStore';
import { dbToMakerAgentKind, isPluginEngineKind } from '../../../../../shared/agentKindConversion';
import { modelCatalogKey } from '../../../../../shared/controlledModelCatalog';
import { PLUGIN_ENGINE_DEFAULT_MODEL } from '../../../../../shared/pluginEngines';

export function BotTaskModelMetadata({ session, deviceId }: { session: Session; deviceId?: string }) {
  const { t } = useTranslation();
  const catalogKey = modelCatalogKey(session.agentDeviceId ?? deviceId, deviceId);
  const providers = useSyncExternalStore(
    useCallback((notify: () => void) => catalogKey
      ? subscribeDeviceProviders(catalogKey, notify, { observeOnly: true })
      : subscribeProvidersSnapshot(notify), [catalogKey]),
    () => catalogKey
      ? getCachedDeviceProviders(catalogKey, { allowRetainedDisplay: true })?.providers
      : getCachedProvidersSnapshot()?.providers,
  );
  const current = session.runtimeEffective ?? session;
  const modelId = current.model?.trim();
  const plugin = isPluginEngineKind(session.agentKind);
  if (!modelId || (plugin && modelId === PLUGIN_ENGINE_DEFAULT_MODEL)) return null;

  const provider = current.providerId && !plugin && !session.remoteHostId
    ? providers?.find(item => item.id === current.providerId)
    : undefined;
  const agent = session.runtimeEffective?.agentKind ?? dbToMakerAgentKind(session.agentKind);
  const name = findCatalogModel(provider, modelId, agent)?.name;
  const model = name ? localizedModelName(name, t) : displayNameOfStoredModelId(modelId);
  const source = provider ? providerDisplayName(provider, t) : null;
  return (
    <>
      <dt className="text-[var(--text-tertiary)]">{t('usageHistory.tasks.col.model')}</dt>
      <dd
        className="flex min-w-0 items-center gap-1 text-[var(--text-secondary)]"
        title={source ? `${model} · ${source}` : model}
      >
        <span className="truncate">{model}</span>
        {source ? (
          <>
            <span aria-hidden>·</span>
            <span className="max-w-[50%] shrink-0 truncate">{source}</span>
          </>
        ) : null}
      </dd>
    </>
  );
}
