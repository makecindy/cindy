export interface EmbeddingJobForProvider {
  rowid: number;
  sourceId: string;
  chunkIndex: number;
}

export interface EmbeddingProvider {
  source: string;
  isPaused?(): boolean;
  getTextsForJobs(
    jobs: EmbeddingJobForProvider[],
  ): Promise<Array<{ rowid: number; text: string | null }>>;
}

const providers = new Map<string, EmbeddingProvider>();
const suspendedSources = new Set<string>();

export function registerProvider(provider: EmbeddingProvider): void {
  providers.set(provider.source, provider);
}

export function getProvider(source: string): EmbeddingProvider | undefined {
  return providers.get(source);
}

export function listProviderSources(): string[] {
  return Array.from(providers.keys());
}

export function isProviderPaused(source: string): boolean {
  return providers.get(source)?.isPaused?.() === true;
}

export function listPausedProviderSources(): string[] {
  return listProviderSources().filter(isProviderPaused);
}

export function setProviderSuspended(source: string, suspended: boolean): void {
  if (suspended) suspendedSources.add(source);
  else suspendedSources.delete(source);
}

export function isProviderSuspended(source: string): boolean {
  return suspendedSources.has(source);
}

export function listSuspendedProviderSources(): string[] {
  return Array.from(suspendedSources);
}

export function clearProviders(): void {
  providers.clear();
  suspendedSources.clear();
}
