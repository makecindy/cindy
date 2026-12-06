import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';

type EmbeddedTarget = {
  hostSessionId: string;
  deviceId: string | null;
  owner: ReturnType<typeof getDataOwnerGeneration>;
};

// Scoped to the mounted details and plugin views in the current account.
const embeddedTargets = new Map<string, Set<EmbeddedTarget>>();

export function registerEmbeddedSidebarHost(
  embeddedSessionId: string,
  hostSessionId: string,
  deviceId: string | null = null,
): () => void {
  if (!embeddedSessionId || !hostSessionId || embeddedSessionId === hostSessionId) return () => undefined;
  const target = { hostSessionId, deviceId, owner: getDataOwnerGeneration() };
  const entries = embeddedTargets.get(embeddedSessionId) ?? new Set<EmbeddedTarget>();
  entries.add(target);
  embeddedTargets.set(embeddedSessionId, entries);
  return () => {
    entries.delete(target);
    if (!entries.size) embeddedTargets.delete(embeddedSessionId);
  };
}

export function resolveEmbeddedSidebarTarget(sessionId: string): EmbeddedTarget | undefined {
  const entries = embeddedTargets.get(sessionId);
  return entries && [...entries].findLast((entry) => isDataOwnerGenerationCurrent(entry.owner));
}

export function resolveEmbeddedSidebarHost(sessionId: string): string {
  return resolveEmbeddedSidebarTarget(sessionId)?.hostSessionId ?? sessionId;
}
