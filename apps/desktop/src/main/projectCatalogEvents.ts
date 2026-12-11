type Listener = () => void;

const listeners = new Set<Listener>();

export function onProjectCatalogChanged(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function emitProjectCatalogChanged(): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
    }
  }
}
