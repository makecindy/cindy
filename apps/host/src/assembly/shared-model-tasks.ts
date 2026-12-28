import type { MakerDeps } from '@cindy/maker-core';
import { isProviderShareAgentDeviceId } from '../../../desktop/src/shared/providerShare.js';
import { createShareTaskLease, type ShareTaskRoute, type ShareTaskTurnScope } from '../agent/shareTaskLeaseCore.js';
import { createHostShareGuestExecution, type HostShareGuestExecutionDeps } from './provider-share-guest-execution.js';
import type { HostSharedModelSource } from './shared-model-source.js';

export interface HostSharedModelScope {
  readonly source: Pick<HostSharedModelSource, 'session' | 'deviceLink' | 'location' | 'recheckAccess' | 'onChanged'>;
  realm(): 'cn' | 'global' | null;
  writable(): boolean;
  held(): boolean;
  holdGeneration(): number;
  credentialConsentSkipped?: (shareId: string) => boolean;
  canInheritProjectMemory?: (sessionId: string) => Promise<boolean>;
}

export type HostSharedModelTaskDeps = Pick<HostShareGuestExecutionDeps,
  | 'deviceStarter' | 'readProviderGroupBinding' | 'rgPath' | 'codexPath' | 'mcpProviders' | 'prepareMcpBridge'
  | 'makerMemory' | 'canInheritProjectMemory' | 'skipCredentialConsent'
  | 'managedSkills' | 'disabledSkillPaths' | 'ghostRoster' | 'webFetch'>;

export function createHostSharedModelTasks(scope: HostSharedModelScope, deps: HostSharedModelTaskDeps) {
  const { source } = scope;
  const skipCredentialConsent = deps.skipCredentialConsent ?? scope.credentialConsentSkipped;
  const canInheritProjectMemory = deps.canInheritProjectMemory ?? scope.canInheritProjectMemory;
  const guest = createHostShareGuestExecution({
    ...deps,
    ...(skipCredentialConsent ? { skipCredentialConsent } : {}),
    ...(canInheritProjectMemory ? { canInheritProjectMemory } : {}),
    writable: scope.writable, held: scope.held, holdGeneration: scope.holdGeneration, realm: scope.realm,
    session: () => source.session,
    deviceLink: source.deviceLink,
    changes: [source.onChanged],
  });
  const lease = createShareTaskLease({ handoff: guest.handoff, prepareAccess: source.location.prepareAccess });
  async function explained<T>(agentDeviceId: string, signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
    try { return await run(); } catch (error) {
      if (isProviderShareAgentDeviceId(agentDeviceId) && !signal?.aborted) await source.recheckAccess(agentDeviceId);
      throw error;
    }
  }
  const startDeviceAgentSession: NonNullable<MakerDeps['startDeviceAgentSession']> = input => explained(input.deviceId, input.options.startupSignal, async () => {
    const { sessionId, providerId, model, startupSignal: signal } = input.options;
    const open = () => guest.starter.startDeviceAgentSession(input);
    if (!isProviderShareAgentDeviceId(input.deviceId) || !sessionId) return open();
    return lease.start({ sessionId, agentDeviceId: input.deviceId, providerId, agentKind: input.agentKind, model }, { signal, check() {} }, open);
  });
  return {
    startDeviceAgentSession,
    renew: (route: ShareTaskRoute, turn: ShareTaskTurnScope) =>
      explained(route.agentDeviceId, turn.signal, () => lease.acquire(route, turn)),
    release: lease.release,
    dispose: guest.dispose,
  };
}

export type HostSharedModelTasks = ReturnType<typeof createHostSharedModelTasks>;
