let generation = 0;
const listeners = new Set<() => void>();

export function bumpSkillFactsGeneration(): void {
  generation += 1;
  for (const listener of [...listeners]) {
    try { listener(); } catch { }
  }
}

export function readSkillFactsGeneration(): number {
  return generation;
}

export function onSkillFactsGenerationChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
