type ProviderListingGate = (requesterDeviceId: string, providerId: string) => boolean;

let gate: ProviderListingGate | null = null;

export function setProviderListingGate(next: ProviderListingGate | null): void {
  gate = next;
}

export function providerListingAllowedByGate(requesterDeviceId: string, providerId: string): boolean {
  return gate ? gate(requesterDeviceId, providerId) : true;
}
