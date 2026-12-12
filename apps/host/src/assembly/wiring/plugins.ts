import type { createHostAgentHandoffPending } from '../../agent/handoff-pending.ts';
import type { createHostGhostsIpcService } from '../../plugins/ghosts-ipc-service.js';
import type { hostRuntimeLayout } from '../../runtime-layout.mjs';
import type { createSkillhubMarketFetcher } from '../../skills/skillhub-ipc-service.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../../../desktop/src/main/appSessionState.js';
import { tapWindowBroadcast } from '../../../../desktop/src/main/device-link/broadcast-tap.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.ts';
import { readModelDisableOverrides } from '../../../../desktop/src/main/maker-host/model-disable-store.js';
import { getNewTaskDraftSelection } from '../../../../desktop/src/main/maker-host/newMakerDefaultsCache.js';
import { listPluginEngineViews } from '../../../../desktop/src/main/maker-ipc/pluginEnginesIpc.js';
import { isCindyLearnSkillEnabled } from '../../../../desktop/src/main/skillhub/activationPreferences.js';
import { readAuthEndpoints } from '../../auth/endpoints.mjs';
import { resolveHostRegion } from '../../profile-path.mjs';
import type { HostAssemblySources } from '../context.js';
import type { SharedWiringServices } from './services.js';

export interface PluginsServices extends Pick<SharedWiringServices,
  'account' | 'accountUser' | 'agentGraph' | 'currentGateway'
  | 'inputQueue' | 'insertSessionMessage' | 'listProviders'
  | 'runtime' | 'serverApi' | 'taskWriteAdmission'
> {
  readonly canPublishSkillhub: () => boolean;
  readonly ghostsIpcService: ReturnType<typeof createHostGhostsIpcService>;
  readonly layout: ReturnType<typeof hostRuntimeLayout>;
  readonly pendingHandoff: ReturnType<typeof createHostAgentHandoffPending>;
  readonly recoverSkillInstalls: NonNullable<HostAssemblySources['learn']>['recoverInstalls'] | undefined;
  readonly sessionDraftPorts: NonNullable<HostAssemblySources['learn']>['sessions'];
  readonly skillhubMarketFetch: ReturnType<typeof createSkillhubMarketFetcher>;
}

export function wirePlugins(ports: PluginsServices) {
  return {
    canPublishSkillhub: ports.canPublishSkillhub,
    learn: {
      readOwnerStamp: ports.taskWriteAdmission.readOwnerStamp, isOwnerBoundaryPending: ports.taskWriteAdmission.isOwnerBoundaryPending,
      profileHoldGeneration: ports.taskWriteAdmission.profileHoldGeneration,
      getDatabase: getCurrentDbClientSnapshot, inputQueue: ports.inputQueue, maker: () => ports.agentGraph?.maker ?? null,
      isReady: () => ports.runtime.state === 'ready' && !!ports.agentGraph, isEnabled: isCindyLearnSkillEnabled,
      listProviders: ports.listProviders, readGateway: ports.currentGateway,
      readOwnerScopeKey: activeOwnerScopeKey, readDraft: getNewTaskDraftSelection,
      listPluginEngines: listPluginEngineViews, readModelDisableOverrides,
      market: ports.skillhubMarketFetch, pendingHandoff: ports.pendingHandoff, insertMessage: ports.insertSessionMessage,
      sessions: ports.sessionDraftPorts,
      recoverInstalls: owner => ports.recoverSkillInstalls?.(owner), broadcastWindow: tapWindowBroadcast,
    },
    pluginAuthor: {
      fetch: ports.serverApi,
      pluginBaseUrl: () => readAuthEndpoints((ports.account.realm ?? resolveHostRegion()) as 'cn' | 'global').pluginApiBaseUrl ?? '',
      authBaseUrl: () => readAuthEndpoints((ports.account.realm ?? resolveHostRegion()) as 'cn' | 'global').authApiBaseUrl,
      clientVersion: () => ports.layout.version,
      ownerKey: () => {
        if (isAppSessionBoundaryPending()) return null;
        const user = ports.account.authenticated ? ports.accountUser : null;
        if (!user || user.membershipKind !== 'org' || !user.orgId) return null;
        return JSON.stringify([activeOwnerScopeKey(), ports.account.realm ?? resolveHostRegion(), user.id, user.orgId]);
      },
    },
    getGhostsIpcService: () => ports.ghostsIpcService,
  } satisfies Partial<HostAssemblySources>;
}
