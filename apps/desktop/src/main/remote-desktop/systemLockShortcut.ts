export const SYSTEM_LOCK_ACCELERATOR = 'Ctrl+Command+Q';

let holds = 0;
const listeners = new Set<() => void>();

export function isSystemLockShortcutHeld(): boolean {
  return holds > 0;
}

export function subscribeSystemLockShortcutHold(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function holdSystemLockShortcut(): () => void {
  let released = false;
  holds += 1;
  if (holds === 1) {
    for (const listener of [...listeners]) listener();
  }
  return () => {
    if (released) return;
    released = true;
    holds -= 1;
    if (holds === 0) {
      for (const listener of [...listeners]) listener();
    }
  };
}
