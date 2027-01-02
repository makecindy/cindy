let holds = 0;
const listeners = new Set<() => void>();

export const backgroundTransfersHeld = () => holds > 0;

export function holdBackgroundTransfers(): () => void {
  holds += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holds -= 1;
    if (holds === 0) for (const listener of [...listeners]) listener();
  };
}

export function onBackgroundTransfersReleased(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
