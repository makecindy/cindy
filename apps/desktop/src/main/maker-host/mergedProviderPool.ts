let mergedProviderPool: ((providerId: string) => string | undefined) | null = null;

export function setMergedProviderPoolResolver(resolver: ((providerId: string) => string | undefined) | null): void {
  mergedProviderPool = resolver;
}

export function remoteAccessProviderId(providerId: string): string {
  try {
    return mergedProviderPool?.(providerId) ?? providerId;
  } catch {
    return providerId;
  }
}
