export function watchScreenLock(onUnlock: () => void): { locked: () => boolean; stop: () => void } {
  let locked = false;
  const api = window.electronAPI;
  const off = api?.hostConnection?.client === 'browser'
    ? undefined
    : api?.onScreenLockedChange?.((next) => {
        const unlocked = locked && !next;
        locked = next;
        if (unlocked) onUnlock();
      });
  return { locked: () => locked, stop: () => off?.() };
}

export function startUnlockedInterval(read: () => void, intervalMs: number): () => void {
  let owed = false;
  const lock = watchScreenLock(() => {
    if (!owed) return;
    owed = false;
    read();
  });
  const timer = window.setInterval(() => {
    if (lock.locked()) owed = true;
    else read();
  }, intervalMs);
  return () => {
    window.clearInterval(timer);
    lock.stop();
  };
}
