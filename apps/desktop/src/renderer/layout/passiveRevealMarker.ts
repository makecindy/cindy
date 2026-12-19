export interface PassiveRevealMarker {
  mark(targetSessionId: string): void;
  consume(committedSessionId: string | null): boolean;
  drop(targetSessionId: string): void;
  clear(): void;
}

const LIMIT = 32;

export function createPassiveRevealMarker(): PassiveRevealMarker {
  const targets = new Set<string>();
  return {
    mark(targetSessionId: string): void {
      targets.delete(targetSessionId);
      targets.add(targetSessionId);
      while (targets.size > LIMIT) {
        const oldest = targets.values().next().value;
        if (oldest === undefined) break;
        targets.delete(oldest);
      }
    },
    consume(committedSessionId: string | null): boolean {
      if (!committedSessionId || !targets.has(committedSessionId)) return false;
      targets.delete(committedSessionId);
      return true;
    },
    drop(targetSessionId: string): void {
      targets.delete(targetSessionId);
    },
    clear(): void {
      targets.clear();
    },
  };
}
