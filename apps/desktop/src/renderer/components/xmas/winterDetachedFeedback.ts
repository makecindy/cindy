import { getActiveLimitedAppearance, subscribeLimitedAppearance } from '@/hooks/useLimitedAppearancePreference';

const live = new Set<() => void>();
let unsubscribe: (() => void) | null = null;

function dropWhenTurnedOff() {
  if (getActiveLimitedAppearance()) return;
  for (const cleanup of [...live]) cleanup();
}

export function holdWinterFeedback(cleanup: () => void): () => void {
  live.add(cleanup);
  unsubscribe ??= subscribeLimitedAppearance(dropWhenTurnedOff);
  return () => {
    live.delete(cleanup);
    if (live.size === 0 && unsubscribe) {
      unsubscribe();
      unsubscribe = null;
    }
  };
}
