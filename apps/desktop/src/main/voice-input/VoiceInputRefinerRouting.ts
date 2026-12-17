import {
  type VoiceInputRefinerProfile,
  type VoiceInputRefinerProviderKind,
  type VoiceInputRefinerTransport,
} from '../../shared/voiceInputRefinerProfiles.js';
import type { VoiceInputProviderChainSource } from './VoiceInputModelSelection.js';
import { orderVoiceInputProvidersByHealth } from './VoiceInputProviderHealth.js';

export type VoiceInputRefinerRoutingSelection = {
  refinerProvider: VoiceInputRefinerProviderKind;
  refinerProviderChain: readonly VoiceInputRefinerProviderKind[];
  refinerProviderChainSource: VoiceInputProviderChainSource;
};

export type VoiceInputRefinerRoutingReadiness = {
  provider: VoiceInputRefinerProviderKind;
  ok: boolean;
};

export function orderVoiceInputRefinerChainForRuntime(
  selection: VoiceInputRefinerRoutingSelection,
  _readinessList: readonly VoiceInputRefinerRoutingReadiness[],
): VoiceInputRefinerProviderKind[] {
  return orderVoiceInputProvidersByHealth('refiner', [...selection.refinerProviderChain]);
}

export function collectRefinerPrewarmTransports(
  profiles: readonly VoiceInputRefinerProfile[],
): VoiceInputRefinerTransport[] {
  const transports: VoiceInputRefinerTransport[] = [];
  for (const profile of profiles) {
    if (!transports.includes(profile.transport)) transports.push(profile.transport);
  }
  return transports;
}
