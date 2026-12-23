import { displayNameOfStoredModelId, getModel } from '@cindy/model-providers';
import { useAgentCapabilities } from '@/hooks/useAgentCapabilities';
import { useDeviceProviders } from '@/hooks/useDeviceProviders';
import { useProviders } from '@/hooks/useProviders';
import { usePluginEngineIdentity } from '@/hooks/usePluginEngines';
import { useCurrentAuthDeviceId } from '@/lib/authDeviceIdStore';
import { workerCatalogDisplayName } from '@/lib/modelDisplayNames';
import { modelCatalogKey } from '../../../shared/controlledModelCatalog';
import { isExpandedModelGroupId } from '../../../shared/modelGroups';
import type { WorkerInfo } from './hooks/workerProjectionStore';

export function selectedWorkerModelId(modelId: string | undefined, modelGroup: string | null | undefined) {
  return modelGroup && !isExpandedModelGroupId(modelGroup) ? undefined : modelId;
}

export function formatWorkerModelName({ modelId, modelName, pluginModelName, routeName }: {
  modelId?: string;
  modelName?: string;
  pluginModelName?: string;
  routeName?: string;
}): string | undefined {
  if (pluginModelName) return modelName || pluginModelName;
  const id = modelId?.trim();
  if (!id) return modelName || routeName;
  return workerCatalogDisplayName(id, modelName) ?? displayNameOfStoredModelId(id);
}

export function useWorkerModelName({ agent, providerId, modelId, modelGroupRouteName, agentDeviceId, executionDeviceId }: {
  agent?: WorkerInfo['agent'];
  providerId?: string;
  modelId?: string;
  modelGroupRouteName?: string;
  agentDeviceId?: string;
  executionDeviceId?: string | null;
}, leadDeviceId?: string, reachable = true) {
  const currentDeviceId = useCurrentAuthDeviceId();
  const taskDeviceId = executionDeviceId ?? leadDeviceId;
  const host = agentDeviceId ?? taskDeviceId;
  const catalogId = host === currentDeviceId ? undefined : modelCatalogKey(host, taskDeviceId);
  const catalogAgent = reachable && modelId && agent !== 'acp' ? agent : undefined;
  const { capabilities } = useAgentCapabilities(catalogAgent ?? null, catalogId);
  const local = useProviders();
  const remote = useDeviceProviders(catalogAgent ? catalogId : undefined);
  const plugin = usePluginEngineIdentity(agent === 'acp' && reachable ? providerId : undefined, catalogId, {
    modelId, readRemote: reachable,
  });
  const providers = catalogId ? [...remote.providers, ...local.providers] : local.providers;
  const preferred = providers.find(provider => provider.id === providerId);
  const catalogName = catalogAgent && modelId
    ? capabilities?.availableModels?.find(model => model.id === modelId)?.displayName
      ?? (preferred && getModel(preferred, modelId, catalogAgent)?.name)
      ?? providers.map(provider => getModel(provider, modelId, catalogAgent)?.name).find(Boolean)
    : undefined;
  return reachable ? formatWorkerModelName({
    modelId, modelName: catalogName, pluginModelName: plugin.modelName, routeName: modelGroupRouteName,
  }) : undefined;
}
