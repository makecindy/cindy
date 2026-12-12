export interface UserRevealMarker {
  mark(targetSessionId: string): void;
  consume(committedSessionId: string | null): boolean;
  target(): string | null;
  cancel(): void;
}

export function createUserRevealMarker(): UserRevealMarker {
  let pending: string | null = null;
  return {
    mark(targetSessionId: string): void {
      pending = targetSessionId;
    },
    consume(committedSessionId: string | null): boolean {
      if (!pending || pending !== committedSessionId) return false;
      pending = null;
      return true;
    },
    target(): string | null {
      return pending;
    },
    cancel(): void {
      pending = null;
    },
  };
}
