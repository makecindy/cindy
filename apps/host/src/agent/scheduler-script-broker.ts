import type { ProviderView } from '@cindy/model-providers';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import { isTrustedXdGhostForScriptTarget } from '../../../desktop/src/main/cindy-brain/ghostTrustedXdTarget.js';
import { projectForNewTask } from '../../../desktop/src/main/mcp-integrations/projectManagementCore.js';
import { resolveDefaultScheduleRouteFromProviders } from '../../../desktop/src/main/maker-host/schedulerModelRouteCore.js';
import { SchedulerScriptCapabilityBroker } from '../../../desktop/src/main/scheduler-host/script-capability-broker.js';
import { getSessionRowSnapshotStrict } from '../../../desktop/src/main/localDb/sessionDispatchSnapshot.js';
import type { createHostPluginRuntime } from '../plugins/runtime.js';

type Plugins = Awaited<ReturnType<typeof createHostPluginRuntime>>;

/** Bind the Desktop script capability broker to this owner's Host services. */
export function createHostSchedulerScriptBroker(ports: {
  plugins(): Plugins | null;
  listProviders(): Promise<ProviderView[]>;
  restoreArchivedSessionForSend(sessionId: string): Promise<void>;
}) {
  const plugins = () => {
    const current = ports.plugins();
    if (!current?.current()) throw new Error('Host plugin runtime is unavailable');
    return current;
  };
  return new SchedulerScriptCapabilityBroker({
    projectForNewTask,
    async resolveDefaultModelRoute(agent, provider) {
      return resolveDefaultScheduleRouteFromProviders(await ports.listProviders(), () => null, agent, provider);
    },
  }, {
    findTrustedXdGhostForScript(id) {
      const runtime = plugins();
      const ghost = runtime.getGhost(id);
      if (!ghost?.enabled) return null;
      const instance = installedGhostStoragePart(ghost);
      const facts = runtime.identity.loadFirstPartyFacts(instance, 'runtime');
      return isTrustedXdGhostForScriptTarget(
        ghost, facts, runtime.manager.isPendingLegacyNamespace(instance),
      ) ? ghost : null;
    },
    getGhostCardService: () => plugins().cards,
    getGhostPipeDispatcher: () => plugins().dispatcher,
    // The Desktop collaboration service is not present on Node Host. A granted
    // sessions.dispatch request is rejected explicitly and omitted from discovery.
    tryGetOrcaCollabService: () => null,
    sessionDispatchAvailable: () => false,
    getSessionRowSnapshotStrict,
    restoreArchivedSessionForSend: ports.restoreArchivedSessionForSend,
  });
}
