export interface ThreadStripController {
  markActive(threadId: string, model: string, scope?: string): void;
  reconcile(threadId: string, model: string, scope?: string): void;
  shouldStrip(threadId: string): boolean;
  clear(threadId: string): void;
}

const DEFAULT_MAX_ACTIVE_THREADS = 2048;

export function createThreadStripController(maxEntries = DEFAULT_MAX_ACTIVE_THREADS): ThreadStripController {
  const limit = Number.isFinite(maxEntries) && maxEntries > 0 ? Math.floor(maxEntries) : DEFAULT_MAX_ACTIVE_THREADS;
  const activeByThread = new Map<string, { model: string; scope?: string }>();

  return {
    markActive(threadId, model, scope) {
      const tid = threadId.trim();
      const mid = model.trim();
      if (!tid || !mid) return;
      activeByThread.delete(tid);
      activeByThread.set(tid, { model: mid, scope });
      while (activeByThread.size > limit) {
        const oldest = activeByThread.keys().next().value;
        if (oldest === undefined) break;
        activeByThread.delete(oldest);
      }
    },

    reconcile(threadId, model, scope) {
      const tid = threadId.trim();
      const mid = model.trim();
      if (!tid || !mid) return;
      const active = activeByThread.get(tid);
      if (active && (active.model !== mid || active.scope !== scope)) {
        activeByThread.delete(tid);
      }
    },

    shouldStrip(threadId) {
      const tid = threadId.trim();
      const active = activeByThread.get(tid);
      if (!active) return false;
      activeByThread.delete(tid);
      activeByThread.set(tid, active);
      return true;
    },

    clear(threadId) {
      activeByThread.delete(threadId.trim());
    },
  };
}
