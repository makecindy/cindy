export interface HostPeerCollabRecoveryPorts {
  isCurrent(): boolean;
  scopeKey(): string;
  holdGeneration(): number;
  isHeld(): boolean;
  isEnabled(): boolean;
  recover(): Promise<unknown>;
  logWarn(message: string, fields?: Record<string, unknown>): void;
}

export interface HostPeerCollabRecoveryController {
  runIfReady(trigger: 'startup' | 'release'): Promise<boolean>;
  reset(): void;
}

export function createHostPeerCollabRecovery(
  ports: HostPeerCollabRecoveryPorts,
): HostPeerCollabRecoveryController {
  let lastRecoveredKey: string | null = null;
  let inFlightKey: string | null = null;
  let inFlightPromise: Promise<boolean> | null = null;

  function currentKey(): string {
    return `${ports.scopeKey()}::${ports.holdGeneration()}`;
  }

  function reset(): void {
    lastRecoveredKey = null;
    inFlightKey = null;
    inFlightPromise = null;
  }

  async function runIfReady(trigger: 'startup' | 'release'): Promise<boolean> {
    if (!ports.isCurrent() || ports.isHeld() || !ports.isEnabled()) {
      return false;
    }
    const key = currentKey();
    if (lastRecoveredKey === key) return false;
    if (inFlightPromise && inFlightKey === key) {
      return inFlightPromise;
    }
    inFlightKey = key;
    let run!: Promise<boolean>;
    run = (async (): Promise<boolean> => {
      try {
        if (!ports.isCurrent() || ports.isHeld() || !ports.isEnabled()) {
          return false;
        }
        await ports.recover();
        if (ports.isCurrent() && !ports.isHeld() && currentKey() === key) {
          lastRecoveredKey = key;
        }
        return true;
      } catch (error) {
        ports.logWarn('peer collab recovery failed', {
          trigger,
          error: error instanceof Error ? error.message : String(error),
        });
        return false;
      } finally {
        if (inFlightPromise === run) {
          inFlightPromise = null;
          inFlightKey = null;
        }
      }
    })();
    inFlightPromise = run;
    return run;
  }

  return { runIfReady, reset };
}
