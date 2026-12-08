export interface ThreadStripController {
  markActive(threadId: string, model: string, scope?: string): void;
  reconcile(threadId: string, model: string, scope?: string): void;
  shouldStrip(threadId: string): boolean;
  clear(threadId: string): void;
}

export function createThreadStripController(): ThreadStripController {
  const activeByThread = new Map<string, { model: string; scope?: string }>();

  return {
    markActive(threadId, model, scope) {
      const tid = threadId.trim();
      const mid = model.trim();
      if (!tid || !mid) return;
      activeByThread.set(tid, { model: mid, scope });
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
      return activeByThread.has(threadId.trim());
    },

    clear(threadId) {
      activeByThread.delete(threadId.trim());
    },
  };
}
