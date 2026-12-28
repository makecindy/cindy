export interface PacedNotifier {
  now(): void;
  soon(): void;
}

export function createPacedNotifier(notify: () => void, intervalMs: number): PacedNotifier {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastPacedAt = Number.NEGATIVE_INFINITY;

  const now = (): void => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    notify();
  };
  const paced = (): void => {
    lastPacedAt = Date.now();
    now();
  };
  const soon = (): void => {
    if (timer !== null) return;
    const elapsedMs = Date.now() - lastPacedAt;
    if (elapsedMs < 0 || elapsedMs >= intervalMs) {
      paced();
      return;
    }
    timer = setTimeout(paced, intervalMs - elapsedMs);
  };

  return { now, soon };
}
