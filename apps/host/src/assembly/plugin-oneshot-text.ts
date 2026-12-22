import type { Maker } from '@cindy/maker-core';
import type { AgentKind, Provider } from '@cindy/model-providers';

import { readAllPluginTaskConfigs } from '../../../desktop/src/main/cindy-brain/pluginTaskPrefsStore.js';
import { getActiveCatalog } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { readModelDisableOverrides } from '../../../desktop/src/main/maker-host/model-disable-store.js';
import { readProviderOrder } from '../../../desktop/src/main/maker-host/provider-order-store.js';
import type { ModelGroupCandidate } from '../../../desktop/src/shared/modelGroups.js';
import type { HostPluginOneshotAgent, HostPluginOneshotTextPorts } from '../plugins/pluginOneshotTextCore.js';
import { hostPluginInflightLimit, hostPluginModelAccess, type HostPluginModelAccessSource } from './plugin-model-access.js';

export interface HostPluginOneshotTextSources {
  graph(): { maker: Maker; autoReview: { oneShot: Pick<HostPluginOneshotAgent, 'requestUtilityText'> } } | null;
  modelAccess(): HostPluginModelAccessSource | null;
  modelGroups(): { localRouteCandidatesInPickOrder(routeId: string): readonly ModelGroupCandidate[] };
  auxiliaryModels(): { hasOneshotProviderCredential(provider: Provider, agentKind: AgentKind): boolean };
}

export function createHostPluginOneshotTextPorts(
  sources: HostPluginOneshotTextSources,
): Omit<HostPluginOneshotTextPorts, 'pendingCallSignal'> {
  const agents = new WeakMap<object, HostPluginOneshotAgent>();
  return {
    models: {
      readTaskConfig: ghostId => readAllPluginTaskConfigs({ allowMigrate: false })[ghostId] ?? {},
      routeCandidates: routeId => sources.modelGroups().localRouteCandidatesInPickOrder(routeId),
      catalog: () => getActiveCatalog(),
      disableOverrides: () => readModelDisableOverrides(),
      providerOrder: () => readProviderOrder(),
      hasCredential: (provider, agentKind) => sources.auxiliaryModels().hasOneshotProviderCredential(provider, agentKind),
    },
    agent() {
      const graph = sources.graph();
      if (!graph) return null;
      let agent = agents.get(graph);
      if (!agent) {
        const oneShot = graph.autoReview.oneShot;
        agent = { maker: graph.maker, requestUtilityText: (maker, prompt, options) => oneShot.requestUtilityText(maker, prompt, options) };
        agents.set(graph, agent);
      }
      return agent;
    },
    modelAccess: hostPluginModelAccess(() => sources.modelAccess()),
    inflightLimit: hostPluginInflightLimit,
  };
}
