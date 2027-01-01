import type { createHostCompanionAssembly } from '../../agent/companion-assembly.js';
import type { HostCompanionProfilePorts } from '../../agent/companion-local.js';
import type { HostCompanionPackagePorts } from '../../agent/companion-packages.js';
import type { createHostGroupEntry } from '../../agent/group-entry.js';
import type { createHostModelGroups } from '../../agent/model-groups.ts';
import type { HostOrca } from '../../agent/orca.js';
import type { createHostCompanionCloudReadPort } from '../../ipc-bindings/companion-cloud.js';
import type { CompanionProfileIpcPorts } from '../../ipc-bindings/companion-profile.js';
import type { AgentKind, ProviderView } from '@cindy/model-providers';
import { waitForModelVisibilityMirror } from '../../../../desktop/src/main/maker-host/model-visibility-mirror.js';
import { modelGroupCandidateRoute } from '../../../../desktop/src/main/model-groups/botRoutes.js';
import { isExpandedModelGroupId } from '../../../../desktop/src/shared/modelGroups.js';
import { connectedProvidersForAgent } from '@cindy/model-providers';
import type { HostAssemblySources } from '../context.js';
import type { SharedWiringServices } from './services.js';
import type { SessionsServices } from './sessions.js';

export interface GroupChatServices extends Pick<SharedWiringServices,
  'admission' | 'agentGraph' | 'captureOwnerCredentials' | 'captureOwnerDecrypt' | 'currentGateway' | 'insertSessionMessage'
  | 'listProviders' | 'runtime' | 'taskWriteAdmission'
>, Pick<SessionsServices, 'interactionBroker'> {
  readonly companionAutomations: Pick<HostCompanionPackagePorts, 'automationLoader' | 'automationScheduler'>;
  readonly importedImBot: HostCompanionPackagePorts['importedImBot'];
  readonly resumeCompanionImports: HostCompanionPackagePorts['resumeImports'];
  readonly companionAssembly: ReturnType<typeof createHostCompanionAssembly> | null;
  readonly companionCloudReads: ReturnType<typeof createHostCompanionCloudReadPort>;
  readonly companionProfilePorts: Omit<HostCompanionProfilePorts, 'onChanged'> & Pick<CompanionProfileIpcPorts, 'ensureExecutionAuthority'>;
  readonly groupEntry: ReturnType<typeof createHostGroupEntry> | null;
  readonly hostModelGroups: ReturnType<typeof createHostModelGroups>;
  readonly layout: { readonly botPackagesDir: string };
  readonly isHostCompanionModelVisible: (provider: ProviderView, agent: AgentKind, modelId: string) => boolean;
  readonly memberCatalogAccess: NonNullable<HostAssemblySources['memberCatalogAccess']>;
  readonly orca: HostOrca | null;
  readonly publishCompanionProfileChanged: (botId: string, change?: 'created' | 'updated') => void;
}

export function wireGroupChat(ports: GroupChatServices) {
  return {
    memberOrca: () => ports.orca,
    memberCatalogAccess: () => ports.memberCatalogAccess(),
    groupMessageEditor: () => ports.groupEntry,
    companionCloudReads: () => ports.companionCloudReads,
    companionPackages: {
      ...ports.companionAutomations,
      packageRoot: () => ports.layout.botPackagesDir,
      memory: () => ports.agentGraph?.maker.makerMemory,
      credentials: authorize => ports.captureOwnerCredentials('codec', authorize),
      readCredentials: authorize => ports.captureOwnerDecrypt(authorize),
      isHandedOver: () => ports.admission !== null,
      maker: () => ports.agentGraph?.maker ?? null,
      review: () => ports.agentGraph?.autoReview.reviewAutoPermissionAction ?? null,
      requestHost: () => ports.interactionBroker?.requestHost ?? null,
      importedImBot: check => ports.importedImBot(check),
      resumeImports: () => ports.resumeCompanionImports(),
      insertMessage: ports.insertSessionMessage,
    },
    companionProfile: {
      ...ports.taskWriteAdmission, ...ports.companionProfilePorts,
      insertMessage: ports.insertSessionMessage,
      async resolveTaskModel(route) {
        if (route.modelGroup) {
          await waitForModelVisibilityMirror();
          const picked = await ports.hostModelGroups.pickModelGroupRoute(route.modelGroup, {
            dryRun: true, readOnlyLocal: true, acceptLocalModel: ports.isHostCompanionModelVisible,
            ...(route.effort && isExpandedModelGroupId(route.modelGroup) ? { context: { effort: route.effort } } : {}),
          });
          if (picked) return modelGroupCandidateRoute(picked.route, route.modelGroup, picked.route.effort);
        }
        if (route.harness === 'acp' || route.agentDeviceId) return null;
        const agent = route.harness === 'claude' ? 'claude-code' : route.harness;
        if (!ports.agentGraph?.agents.includes(agent)) return null;
        await waitForModelVisibilityMirror();
        const { providers } = await ports.listProviders({ gateway: ports.currentGateway(), ownerId: ports.runtime.owner });
        const available = ports.agentGraph?.agents.includes(agent) === true && connectedProvidersForAgent(providers, agent).some(provider =>
          (!route.providerId || provider.id === route.providerId) && ports.isHostCompanionModelVisible(provider, agent, route.model)
          && (provider.models[agent] ?? []).some(model => model.id === route.model
            && (!route.effort || model.efforts.some(effort => effort === route.effort))
            && (!route.fastMode || model.supportsFastMode)));
        return available ? route : null;
      },
      onChanged(id, change) {
        ports.publishCompanionProfileChanged(id, change);
        if (change === 'created') ports.companionAssembly?.refresh();
      },
    },
  } satisfies Partial<HostAssemblySources>;
}
