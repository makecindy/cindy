const subscribers = new Set<() => void>();

export function subscribeBotProfilesChanged(next: () => void): () => void {
  subscribers.add(next);
  return () => { subscribers.delete(next); };
}

export function signalBotProfilesChanged(): void {
  for (const next of subscribers) {
    try { next(); } catch { }
  }
}
