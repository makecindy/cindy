import { useSyncExternalStore } from 'react';
import { onRepositoryTrusted, repositoryTrustGeneration } from '@/lib/repositoryTrust';

export function useRepositoryTrustGeneration(enabled = true): number {
  const read = () => (enabled ? repositoryTrustGeneration() : 0);
  return useSyncExternalStore(onRepositoryTrusted, read, read);
}
