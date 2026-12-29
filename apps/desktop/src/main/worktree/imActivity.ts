const probes = new Set<(sessionId: string) => boolean>();

export function registerImActivityProbe(probe: (sessionId: string) => boolean): () => void {
  probes.add(probe);
  return () => { probes.delete(probe); };
}

export function isIdleInImDispatchers(sessionId: string): boolean {
  if (!probes.size) return false;
  try {
    for (const probe of probes) if (probe(sessionId)) return false;
    return true;
  } catch {
    return false;
  }
}
