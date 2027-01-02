import { ScriptStateStore } from '../../../desktop/src/main/scheduler-host/script-state-store.js';
import type { ResidentLeaseStore } from '../../../desktop/src/main/scheduler-host/resident-lease-store.js';
import type { ProviderView } from '@cindy/model-providers';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';
import { isTrustedXdGhostForScriptTarget } from '../../../desktop/src/main/cindy-brain/ghostTrustedXdTarget.js';
import { findTrustedPublicFeishuGhostForScriptTarget } from '../../../desktop/src/main/cindy-brain/ghostTrustedPublicFeishuTarget.js';
import { hasConnectedDefaultOauthAccounts } from '../../../desktop/src/main/cindy-brain/ghostScriptAccountConnection.js';
import { projectForNewTask } from '../../../desktop/src/main/mcp-integrations/projectManagementCore.js';
import { resolveDefaultScheduleRouteFromProviders } from '../../../desktop/src/main/maker-host/schedulerModelRouteCore.js';
import { SchedulerScriptCapabilityBroker } from '../../../desktop/src/main/scheduler-host/script-capability-broker.js';
import { getSessionRowSnapshotStrict } from '../../../desktop/src/main/localDb/sessionDispatchSnapshot.js';
import type { createHostPluginRuntime } from '../plugins/runtime.js';
import { createHostSchedulerScriptUsage, type HostSchedulerScriptUsageDeps } from '../assembly/scheduler-script-usage.js';

type Plugins = Awaited<ReturnType<typeof createHostPluginRuntime>>;

export function createHostSchedulerScriptBroker(ports: {
  plugins(): Plugins | null;
  residentLeaseStore: ResidentLeaseStore;
  scriptStateDir: string;
  listProviders(): Promise<ProviderView[]>;
  restoreArchivedSessionForSend(sessionId: string): Promise<void>;
  usage: HostSchedulerScriptUsageDeps;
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
    residentLeaseStore: ports.residentLeaseStore,
    scriptStateStore: () => new ScriptStateStore(ports.scriptStateDir),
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
    findTrustedPublicFeishuGhostForScript() {
      const runtime = plugins();
      return findTrustedPublicFeishuGhostForScriptTarget(
        runtime.availableGhosts(),
        ghost => runtime.identity.loadFirstPartyFacts(installedGhostStoragePart(ghost), 'runtime'),
      );
    },
    isScriptGhostAccountConnected(ghost) {
      const { oauth } = plugins().authorization;
      return hasConnectedDefaultOauthAccounts(ghost, (instance, key, decl) => oauth.listAccounts(instance, key, decl));
    },
    getGhostCardService: () => plugins().cards,
    getGhostPipeDispatcher: () => plugins().dispatcher,
    tryGetOrcaCollabService: () => null,
    sessionDispatchAvailable: () => false,
    getSessionRowSnapshotStrict,
    restoreArchivedSessionForSend: ports.restoreArchivedSessionForSend,
    subscriptionUsage: createHostSchedulerScriptUsage(ports.usage),
  });
}
