/** Main-only ephemeral credentials. The owner-scoped synchronizer supplies the readers. */
let keyReader: (providerId: string, agent: string) => string | null = () => null;
let endpointReader: (providerId: string) => string | null = () => null;
let managedProviderReader: (providerId: string) => boolean = () => false;

// Opaque Main-only stamp: differs when usable key or endpoint changes, not with catalog metadata.
let relayAuthorityReader: (providerId: string) => object | null = () => null;

export function setByokRelayAuthorityReader(next: typeof relayAuthorityReader): void {
  relayAuthorityReader = next;
}

export function readByokRelayAuthority(providerId: string): object | null {
  return relayAuthorityReader(providerId);
}

let readyOrganizationReader: (providerId: string) => string | null = () => null;

export function setReadyByokOrganizationReader(next: typeof readyOrganizationReader): void {
  readyOrganizationReader = next;
}

export function readReadyByokOrganization(providerId: string): string | null {
  return readyOrganizationReader(providerId);
}

export function setByokCredentialReader(next: typeof keyReader): void {
  keyReader = next;
}

export function setByokEndpointReader(next: typeof endpointReader): void {
  endpointReader = next;
}

export function setByokManagedProviderReader(next: typeof managedProviderReader): void {
  managedProviderReader = next;
}

export function readByokCredential(providerId: string, agent: string): string | null {
  return keyReader(providerId, agent);
}

/** Includes pending directory entries, so a personal same-id connection cannot be revived. */
export function isInstalledByokProvider(providerId: string): boolean {
  return managedProviderReader(providerId);
}

/** Live OpenAI-images origin: no trailing slash, no trailing `/v1`. */
export function readByokInferenceBase(providerId: string): string | null {
  return normalizeByokInferenceBase(endpointReader(providerId));
}

export function normalizeByokInferenceBase(endpoint: string | null): string | null {
  return endpoint?.trim().replace(/\/+$/, '').replace(/\/v1$/, '') || null;
}
