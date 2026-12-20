import type { Maker } from '@cindy/maker-core';
import type { AgentKind, Provider } from '@cindy/model-providers';

import { readGhostCindyInflightLimit } from '../../../desktop/src/main/cindy-brain/cindyPrefsStore.js';
import { readAllPluginTaskConfigs } from '../../../desktop/src/main/cindy-brain/pluginTaskPrefsStore.js';
import { getActiveCatalog } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { readModelDisableOverrides } from '../../../desktop/src/main/maker-host/model-disable-store.js';
import { readProviderOrder } from '../../../desktop/src/main/maker-host/provider-order-store.js';
import type { ModelAccessStatus } from '../../../desktop/src/shared/modelAccess.js';
import type { ModelGroupCandidate } from '../../../desktop/src/shared/modelGroups.js';
import type { HostPluginOneshotAgent, HostPluginOneshotTextPorts } from '../plugins/pluginOneshotTextCore.js';

export interface HostPluginOneshotTextSources {
  graph(): { maker: Maker; autoReview: { oneShot: Pick<HostPluginOneshotAgent, 'requestUtilityText'> } } | null;
  modelAccess(): { gateway: { credential: string; endpoint: string }; sync: { getStatus(): ModelAccessStatus } } | null;
  routeCandidates(routeId: string): readonly ModelGroupCandidate[];
  hasCredential(provider: Provider, agentKind: AgentKind): boolean;
}

/** Plugin `oneshot_text` reads the same stores Desktop reads and never writes them. */
export function createHostPluginOneshotTextPorts(
  sources: HostPluginOneshotTextSources,
): Omit<HostPluginOneshotTextPorts, 'pendingCallSignal'> {
  const agents = new WeakMap<object, HostPluginOneshotAgent>();
  return {
    models: {
      // Read-only projection: unmigrated legacy oneshot pins apply as on Desktop, without migrating the file.
      readTaskConfig: ghostId => readAllPluginTaskConfigs({ allowMigrate: false })[ghostId] ?? {},
      routeCandidates: routeId => sources.routeCandidates(routeId),
      catalog: () => getActiveCatalog(),
      disableOverrides: () => readModelDisableOverrides(),
      providerOrder: () => readProviderOrder(),
      hasCredential: (provider, agentKind) => sources.hasCredential(provider, agentKind),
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
    modelAccess: {
      ready() {
        const access = sources.modelAccess();
        return Boolean(access?.gateway.credential && access.gateway.endpoint);
      },
      transient() {
        const state = sources.modelAccess()?.sync.getStatus().state;
        return state === 'syncing' || state === 'failed';
      },
    },
    inflightLimit: ghostId => readGhostCindyInflightLimit(ghostId),
  };
}
