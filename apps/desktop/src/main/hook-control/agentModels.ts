import { isModelVisible, visibleModelUnion } from '@cindy/model-providers';
import { readImRuntimePorts } from '../im/shared/runtimePorts.js';
import { hookModelProviderName } from './modelProviderName.js';

export async function listHookAgentModels() {
  const ports = readImRuntimePorts();
  const providers = await ports.listProviders(true);
  const visibility = await ports.prepareModelVisibility();
  const maker = ports.maker();
  return maker.listAvailableAgents().map(agentKind => {
    const models = visibleModelUnion(providers, agentKind, (providerId, model) =>
      isModelVisible(visibility(agentKind, providerId, model.id), model.defaultEnabled));
    return {
      agentKind,
      models: models.map(model => {
        const provider = hookModelProviderName(providers, agentKind, model.id);
        return {
          id: model.id,
          displayName: model.name,
          efforts: model.efforts,
          defaultEffort: model.defaultEffort,
          ...(model.group !== undefined && { group: model.group }),
          ...(provider !== undefined && { provider }),
        };
      }),
      permissionModes: maker.getCapabilities(agentKind).permissionModes
        .map(({ id, displayName }) => ({ id, displayName })),
    };
  });
}
