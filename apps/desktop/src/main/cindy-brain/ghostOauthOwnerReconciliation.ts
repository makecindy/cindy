export function createGhostOauthOwnerReconciliationGate(): {
  run: (
    ownerScope: string,
    reconcile: () => Promise<boolean>,
  ) => Promise<boolean>;
} {
  let reconciledOwnerScope: string | null = null;
  const inFlightByOwnerScope = new Map<string, Promise<boolean>>();

  return {
    async run(ownerScope, reconcile): Promise<boolean> {
      if (reconciledOwnerScope === ownerScope) return true;
      const existing = inFlightByOwnerScope.get(ownerScope);
      if (existing) return existing;

      let task!: Promise<boolean>;
      task = (async () => {
        const completed = await reconcile();
        if (completed) reconciledOwnerScope = ownerScope;
        return completed;
      })();
      inFlightByOwnerScope.set(ownerScope, task);
      try {
        return await task;
      } finally {
        if (inFlightByOwnerScope.get(ownerScope) === task) {
          inFlightByOwnerScope.delete(ownerScope);
        }
      }
    },
  };
}
