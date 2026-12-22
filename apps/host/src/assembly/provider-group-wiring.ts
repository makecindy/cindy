import { activeOwnerScopeKey, onAppSessionCommitted, onAppSessionInvalidated, onAppSessionStable } from '../../../desktop/src/main/appSessionState.js';
import { onCurrentDbClientInstalled } from '../../../desktop/src/main/localDb/client/current.js';
import { createHostProviderGroupRuntime } from '../agent/provider-group-runtime.js';
import {
  createProviderGroupHostRuntime, type ProviderGroupCutoverSources, type ProviderGroupHostRuntimeSources, type ProviderGroupHostScope,
  type ProviderGroupSharePorts, type ProviderGroupWriterSlot,
} from '../agent/wave4/providerGroup/hostRuntimeCore.js';
import { createHostOpenAiAccountSources, type HostOpenAiAccountSourcesOptions } from '../agent/wave4/providerGroup/openAiAccountSourcesCore.js';
import type { ProviderGroupHostQuotaSources } from '../agent/wave4/providerGroup/quotaRefreshCore.js';
import type { ProviderGroupRebalanceSessionPorts } from '../agent/wave4/providerGroup/rebalanceCore.js';
import { createHostProviderGroupCommand } from './provider-group-command.js';
import type { SharedWiringServices } from './wiring/services.js';

export interface ProviderGroupWiringSources {
  readonly storage: ProviderGroupHostRuntimeSources['storage'];
  readonly writer: ProviderGroupWriterSlot;
  deviceLink: ProviderGroupHostScope['deviceLink'];
  withAvailabilityPolicyMutation: ProviderGroupHostRuntimeSources['withAvailabilityPolicyMutation'];
  readonly runtime: ProviderGroupHostRuntimeSources['runtime'];
  readonly command: ProviderGroupHostRuntimeSources['command'];
  readonly accounts: HostOpenAiAccountSourcesOptions;
  readonly share: ProviderGroupSharePorts;
  readonly session: ProviderGroupRebalanceSessionPorts;
  readonly quota: ProviderGroupHostQuotaSources;
  cutover(lifetime: AbortSignal): ProviderGroupCutoverSources;
  onChanged?(listener: () => void): () => void;
}

export type ProviderGroupWiringServices = Pick<SharedWiringServices,
  'profileDir' | 'sessionControlAdmission' | 'taskWriteAdmission' | 'profileHolds' | 'hostLog'> & {
  readonly inputQueue: Pick<SharedWiringServices['inputQueue'], 'isHeldForDesktop'>;
  readonly providerGroup: ProviderGroupWiringSources;
};

export function wireProviderGroup(services: ProviderGroupWiringServices) {
  const group = services.providerGroup;
  const admission = services.taskWriteAdmission;
  const runtime = createProviderGroupHostRuntime({
    profileDir: services.profileDir,
    scope: {
      readOwnerStamp: () => admission.readOwnerStamp(),
      ownerKey: () => activeOwnerScopeKey(),
      isBoundaryPending: () => admission.isOwnerBoundaryPending(),
      admission: () => services.sessionControlAdmission?.current() ?? null,
      isHeldForDesktop: () => services.inputQueue.isHeldForDesktop(),
      profileHoldGeneration: () => admission.profileHoldGeneration(),
      assertWritable: () => admission.assertWritable(),
      deviceLink: () => group.deviceLink(),
      onInvalidated(listener) {
        const offs = [services.profileHolds.subscribe(listener), onAppSessionInvalidated(listener), onAppSessionCommitted(listener),
          onAppSessionStable(listener), onCurrentDbClientInstalled(listener), group.onChanged?.(listener) ?? (() => {})];
        return () => { for (const off of offs) off(); };
      },
    },
    storage: group.storage,
    writer: group.writer,
    withAvailabilityPolicyMutation: (providerId, work) => group.withAvailabilityPolicyMutation(providerId, work),
    runtime: group.runtime,
    command: group.command,
    accounts: () => createHostOpenAiAccountSources(group.accounts),
    share: group.share,
    session: group.session,
    quota: group.quota,
    cutover: lifetime => group.cutover(lifetime),
    createRuntime: createHostProviderGroupRuntime,
    createCommand: createHostProviderGroupCommand,
    warn: code => services.hostLog.warn('provider group owner', { code }),
  });
  const releaseGate = services.profileHolds.addReleaseGate(async () => {
    await runtime.drained();
    return true;
  });
  return {
    providerGroupCommand: runtime.providerGroupCommand,
    providerGroup: runtime.providerGroup,
    writerPolicy: () => group.writer.policy(),
    sync: runtime.sync,
    async close() {
      try {
        await runtime.dispose();
      } finally {
        releaseGate();
      }
    },
  };
}
