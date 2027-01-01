import { activeOwnerScopeKey } from '../../../desktop/src/main/appSessionState.js';
import { captureDataOwnerBroadcastScope, isDataOwnerBroadcastScopeCurrent, tapWindowBroadcast } from '../../../desktop/src/main/device-link/broadcast-tap.js';
import { isSessionSharedTaskActive } from '../../../desktop/src/main/device-link/sharedTaskDispatch.js';
import { getDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { readCompanionFailoverSnapshot } from '../../../desktop/src/main/localDb/companionFailoverSnapshot.js';
import { getSessionRowSnapshot } from '../../../desktop/src/main/localDb/sessionDispatchSnapshot.js';
import { readProviderLocalLoadRoutes } from '../../../desktop/src/main/provider-group/localLoadRoutes.js';
import { readProviderGroupSessionRow } from '../../../desktop/src/main/provider-group/sessionGroupCore.js';
import { createProviderGroupHostInputs, type ProviderGroupOwnerServices } from '../agent/wave4/providerGroup/hostInputsCore.js';
import type { ProviderGroupEligibilitySources, ProviderGroupGoalSource } from '../agent/wave4/providerGroup/ownerLoadCore.js';
import { readAuthEndpoints } from '../auth/endpoints.mjs';
import { readDefaultSubscriptionPoolUsage, readDefaultSubscriptionPoolView } from '../device-link-usage-plugins.js';
import { readHostDeviceName } from '../platform/machine-status.js';
import type { HostProviderGroupCommandSources } from './provider-group-command.js';
import type { SharedWiringServices } from './wiring/services.js';

export type ProviderGroupInputServices = Pick<SharedWiringServices,
  'eventHub' | 'agentGraph' | 'account' | 'ownerConfirmations' | 'captureOwnerCredentials' | 'listProviders' | 'currentGateway' | 'runtime'> & {
  readonly inputQueue: SharedWiringServices['inputQueue'];
  readonly layout: { readonly version: string };
  readonly currentDeviceId: string | null;
  readonly providerConfig: ProviderGroupOwnerServices['providerConfig'];
};

export interface ProviderGroupOwnerHostServices {
  hostUsageService(): ProviderGroupOwnerServices['usage'];
  fastPolicies(): ProviderGroupOwnerServices['fastPolicies'];
  goal?(): ProviderGroupGoalSource | null;
  companionShadow?(): ((botId: string) => boolean) | null;
}

type EligibilityCoordinator = ReturnType<SharedWiringServices['inputQueue']['orcaCoordinator']>;

export function hostProviderGroupEligibility(
  coordinator: () => EligibilityCoordinator | null,
  hosts: { goal?(): ProviderGroupGoalSource | null; companionShadow?(): ((botId: string) => boolean) | null },
): Omit<ProviderGroupEligibilitySources, 'ownerKey'> {
  return {
    isPaused: sessionId => coordinator()?.isExecutionPaused(sessionId) ?? true,
    readSession: sessionId => getSessionRowSnapshot(sessionId),
    isShared: sessionId => isSessionSharedTaskActive(sessionId),
    goal: () => hosts.goal?.() ?? null,
    companionShadow: () => hosts.companionShadow?.() ?? null,
    readCompanion: (sessionId, isShadowed) => readCompanionFailoverSnapshot(sessionId, isShadowed),
    ownsCompanionInput: (sessionId, context) => (context.kind === 'failure' || context.kind === 'before-send')
      && (coordinator()?.ownsCompanionProviderGroupInput(sessionId, context) ?? false),
    ownsScheduledQuotaInput: (sessionId, clientId) => !!coordinator()?.scheduledQuotaOrigin(sessionId, clientId),
  };
}

export function hostProviderGroupInputs(
  services: ProviderGroupInputServices,
  hosts: ProviderGroupOwnerHostServices,
  bindings: Pick<HostProviderGroupCommandSources['storage']['bindings'], 'readProviderGroupBinding'>,
) {
  const coordinator = () => services.inputQueue.orcaCoordinator();
  return createProviderGroupHostInputs({
    owner: () => ({
      usage: hosts.hostUsageService(),
      providerConfig: services.providerConfig,
      fastPolicies: hosts.fastPolicies(),
      confirmations: services.ownerConfirmations ?? null,
      agentGraph: services.agentGraph,
    }),
    runtime: {
      listLocalProviders: async () => (await services.listProviders({ gateway: services.currentGateway(), ownerId: services.runtime.owner })).providers,
      pluginGroups: null,
      localDeviceName: readHostDeviceName,
      localAppVersion: () => services.layout.version,
      deviceLinkEndpoint() {
        const { realm } = services.account;
        return realm === 'cn' || realm === 'global' ? readAuthEndpoints(realm).deviceLinkApiBaseUrl : undefined;
      },
      readSubscriptionPoolUsage: readDefaultSubscriptionPoolUsage,
    },
    readProviderGroupBinding: sessionId => bindings.readProviderGroupBinding(sessionId),
    readSessionRow: sessionId => readProviderGroupSessionRow(getDbClient().drizzle, sessionId, true),
    readPoolView: providerId => readDefaultSubscriptionPoolView(providerId, { localView: true }),
    readLocalLoadRoutes: sessionIds => readProviderLocalLoadRoutes(getDbClient().drizzle, sessionIds),
    eligibility: hostProviderGroupEligibility(coordinator, hosts),
    ownerKey: activeOwnerScopeKey,
    currentDeviceId: () => services.currentDeviceId,
    credentials: authorize => services.captureOwnerCredentials?.('codec', authorize) ?? null,
    isQueuedTurnRunning: sessionId => services.inputQueue.isTurnRunning(sessionId) || services.inputQueue.isTurnRecovering(sessionId),
    captureBroadcastScope() {
      const scope = captureDataOwnerBroadcastScope();
      return () => isDataOwnerBroadcastScopeCurrent(scope);
    },
    publish: event => services.eventHub.publish(event),
    tapBroadcast: tapWindowBroadcast,
  });
}
