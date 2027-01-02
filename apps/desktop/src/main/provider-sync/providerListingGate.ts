type ProviderListingGate = (requesterDeviceId: string, providerId: string) => boolean;
export type ProviderUseGateDecision =
  | { mode: 'direct' }
  | { mode: 'via'; via: string }
  | { mode: 'off' };
type ProviderUseDecisionGate = (providerId: string, agentDeviceId?: string | null) => ProviderUseGateDecision | null;

let gate: ProviderListingGate | null = null;
let decisionGate: ProviderUseDecisionGate | null = null;

export function setProviderListingGate(next: ProviderListingGate | null): void {
  gate = next;
}

export function providerListingAllowedByGate(requesterDeviceId: string, providerId: string): boolean {
  return gate ? gate(requesterDeviceId, providerId) : true;
}

export function setProviderUseDecisionGate(next: ProviderUseDecisionGate | null): void {
  decisionGate = next;
}

export function providerUseDecisionFromGate(
  providerId: string,
  agentDeviceId?: string | null,
): ProviderUseGateDecision | null {
  return decisionGate ? decisionGate(providerId, agentDeviceId) : null;
}
