import { activeOwnerScopeKey, onAppSessionCommitted, onAppSessionInvalidated, onAppSessionStable } from '../../../desktop/src/main/appSessionState.js';
import { onCurrentDbClientInstalled } from '../../../desktop/src/main/localDb/client/current.js';
import { createHostProviderGroupRuntime } from '../agent/provider-group-runtime.js';
import type { ProviderExecutionCore } from '../agent/wave4/providerGroup/executionCore.js';
import {
  createProviderGroupHostRuntime, type ProviderGroupCutoverSources, type ProviderGroupHostRuntimeSources, type ProviderGroupHostScope,
  type ProviderGroupSharePorts, type ProviderGroupWriterSlot,
} from '../agent/wave4/providerGroup/hostRuntimeCore.js';
import { createHostOpenAiAccountSources } from '../agent/wave4/providerGroup/openAiAccountSourcesCore.js';
import { createHostProviderGroupCommand } from './provider-group-command.js';
import { hostProviderGroupInputs, type ProviderGroupInputServices, type ProviderGroupOwnerHostServices } from './provider-group-inputs.js';
import { hostProviderGroupScheduling } from './provider-group-scheduling.js';
import type { SharedWiringServices } from './wiring/services.js';

export interface ProviderGroupWiringSources extends ProviderGroupOwnerHostServices {
  readonly storage: ProviderGroupHostRuntimeSources['storage'];
  readonly writer: ProviderGroupWriterSlot;
  deviceLink: ProviderGroupHostScope['deviceLink'];
  withAvailabilityPolicyMutation: ProviderGroupHostRuntimeSources['withAvailabilityPolicyMutation'];
  readonly share: ProviderGroupSharePorts;
  readonly execution?: ProviderGroupHostRuntimeSources['execution'];
  cutover(lifetime: AbortSignal): ProviderGroupCutoverSources;
  onChanged?(listener: () => void): () => void;
}

export type ProviderGroupWiringServices = Pick<SharedWiringServices,
  'profileDir' | 'sessionControlAdmission' | 'taskWriteAdmission' | 'profileHolds' | 'hostLog'> & ProviderGroupInputServices;

export function wireProviderGroup(services: ProviderGroupWiringServices, group: ProviderGroupWiringSources) {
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
    inputs: hostProviderGroupInputs(services, group, group.storage.bindings),
    scheduling: hostProviderGroupScheduling(services.eventHub, group.storage),
    ...(group.execution ? { execution: group.execution } : {}),
    createAccounts: createHostOpenAiAccountSources,
    share: group.share,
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
    execution: (): ProviderExecutionCore | null => runtime.current()?.execution ?? null,
    writerPolicy: () => group.writer.policy(),
    sync: runtime.sync,
    drained: runtime.drained,
    async close() {
      try {
        await runtime.dispose();
      } finally {
        releaseGate();
      }
    },
  };
}
