import type { LocalRequestHandler } from '@cindy/anthropic-compat-proxy';

interface WorkerBudgetRoute {
  agent: string;
  model: string;
  providerId: string | null;
  remote: boolean;
}

type WorkerBinding = { handle?: LocalRequestHandler; inner: number; lead?: string };
type WorkerBudgetGrant = {
  selectSender: (route: WorkerBudgetRoute, workerSessionId: string) => LocalRequestHandler | undefined;
};

export interface PiWorkerBudgetCheckpoint {
  /** 受保护会话及其所属预算作用域（重启后 Worker 的花费仍归同一任务）。 */
  listProtectedWorkers(): Promise<readonly { workerSessionId: string; lead?: string }[]>;
  rememberProtectedWorker(workerSessionId: string, lead?: string): Promise<void>;
}

// Only the protection marker is durable. Sending requires an active grant
// and a trusted adapter re-established by the owning host process.
export function createPiWorkerBudgetBindings(requireCheckpoint = false) {
  const grants = new Map<string, WorkerBudgetGrant>();
  const workers = new Map<string, WorkerBinding>();
  const pending = new Set<string>();
  let checkpoint: PiWorkerBudgetCheckpoint | undefined;
  return {
    async restore(store: PiWorkerBudgetCheckpoint): Promise<void> {
      if (checkpoint || workers.size || grants.size) throw new Error('Restore budgets before enabling Worker grants');
      const protectedIds = await store.listProtectedWorkers();
      if (checkpoint || workers.size || grants.size) throw new Error('Worker budgets changed during restore');
      for (const entry of protectedIds) workers.set(entry.workerSessionId, { inner: 0, ...(entry.lead ? { lead: entry.lead } : {}) });
      checkpoint = store;
    },
    setGrant(leadId: string, grant: WorkerBudgetGrant): void {
      if (requireCheckpoint && !checkpoint) throw new Error('Worker budget checkpoint is unavailable');
      if (grants.has(leadId)) throw new Error('Worker budget is already bound to this lead');
      grants.set(leadId, grant);
    },
    hasGrant: (leadId: string) => grants.has(leadId),
    async bind(leadId: string, workerSessionId: string, route: WorkerBudgetRoute): Promise<boolean> {
      const grant = grants.get(leadId);
      if (!grant) return true;
      if (route.agent !== 'pi' || route.remote || !route.providerId ||
          workers.has(workerSessionId) || pending.has(workerSessionId)) return false;
      const handle = grant.selectSender(route, workerSessionId);
      if (!handle) return false;
      pending.add(workerSessionId);
      workers.set(workerSessionId, { inner: 0, lead: leadId });
      try {
        await checkpoint?.rememberProtectedWorker(workerSessionId, leadId);
        if (!pending.has(workerSessionId)) return false;
        workers.set(workerSessionId, { handle, inner: 0, lead: leadId });
        return true;
      } finally {
        pending.delete(workerSessionId);
      }
    },
    resolve: (workerSessionId: string) => workers.get(workerSessionId),
    /** 受保护会话归属的预算作用域：Worker 的花费必须算在同一个任务下。 */
    scopeOf: (workerSessionId: string) => workers.get(workerSessionId)?.lead,
    /** The budgeted sender calls the proxy once more for its own request. That
     * nested call must take the normal route, not re-enter the budget path. */
    beginInner(workerSessionId: string): (() => void) | null {
      const worker = workers.get(workerSessionId);
      if (!worker) return null;
      worker.inner += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        worker.inner = Math.max(0, worker.inner - 1);
      };
    },
    disable(workerSessionId: string): void {
      // A bound runtime must stay on the protected path even when revoked.
      pending.delete(workerSessionId);
      if (workers.has(workerSessionId)) workers.set(workerSessionId, { inner: 0 });
    },
  };
}

export const piWorkerBudgetBindings = createPiWorkerBudgetBindings(true);
