export type DesktopIdentity = { id: string; pid: number };

export function isRetiredDesktop({ pid }: DesktopIdentity): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

export function createDesktopProcessPresence(
  onLastExit: () => void,
  isRetired = isRetiredDesktop,
  retryMs = 1_000,
) {
  const instances = new Map<string, { identity: DesktopIdentity; connected: boolean }>();
  let timer: NodeJS.Timeout | undefined;

  function recheck() {
    clearTimeout(timer);
    timer = undefined;
    for (const [key, entry] of instances) {
      if (!entry.connected && isRetired(entry.identity)) instances.delete(key);
    }
    if (!instances.size) onLastExit();
    else if ([...instances.values()].some(entry => !entry.connected)) {
      timer = setTimeout(recheck, retryMs);
      timer.unref();
    }
  }

  return {
    attach(identity: DesktopIdentity) {
      const key = JSON.stringify([identity.id, identity.pid]);
      const entry = { identity, connected: true };
      instances.set(key, entry);
      return () => {
        if (instances.get(key) !== entry || !entry.connected) return;
        entry.connected = false;
        recheck();
      };
    },
    hasExecutor: () => [...instances.values()].some(entry => entry.connected),
    close() {
      clearTimeout(timer);
      instances.clear();
    },
  };
}
