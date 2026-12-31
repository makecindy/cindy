import { AsyncLocalStorage } from 'node:async_hooks';

interface Claim {
  readonly sessionId: string;
  instance: string | null;
}

const claims = new AsyncLocalStorage<Claim>();

export function createSessionRestoreClaim(sessionId: string) {
  const claim: Claim = { sessionId, instance: null };
  return {
    run<T>(work: () => Promise<T>): Promise<T> {
      return claims.run(claim, work);
    },
    owns(instance: unknown): instance is string {
      return claim.instance !== null && claim.instance === instance;
    },
  };
}

export function recordRestoredSession(session: { id?: unknown; instanceId?: unknown } | null | undefined) {
  const claim = claims.getStore();
  if (!claim || claim.instance !== null || !session || session.id !== claim.sessionId) return;
  if (typeof session.instanceId === 'string' && session.instanceId) claim.instance = session.instanceId;
}
