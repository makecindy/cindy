import type { SubscriptionAccountView, SubscriptionPoolView } from '../../../shared/subscriptionAccounts';

type PluginUsage = NonNullable<NonNullable<SubscriptionAccountView['usage']>['plugin']>;
type PluginWindow = NonNullable<PluginUsage['windows']>[number];

export function verifiedPluginQuota(pools: Iterable<SubscriptionPoolView>) {
  const readings = new Map<string, Map<string, { at: number; windows: PluginWindow[] }>>();
  for (const pool of pools) {
    for (const account of pool.accounts) {
      const usage = account.usage?.plugin;
      if (!account.accountKey || account.paused || !usage?.windows?.length) continue;
      const snapshot = new Map<string, PluginWindow[]>();
      for (const window of usage.windows) {
        const key = JSON.stringify([window.label, window.windowMinutes, [...new Set(window.models)].sort(), window.resetsAt]);
        const matching = snapshot.get(key);
        if (matching) matching.push(window);
        else snapshot.set(key, [window]);
      }
      const windows = readings.get(account.accountKey) ?? new Map();
      readings.set(account.accountKey, windows);
      for (const [key, matching] of snapshot) {
        const previous = windows.get(key);
        if (!previous || matching.length > previous.windows.length
          || (matching.length === previous.windows.length && usage.updatedAt > previous.at)) {
          windows.set(key, { at: usage.updatedAt, windows: matching });
        }
      }
    }
  }
  const merged = new Map([...readings].map(([key, windows]) => {
    const entries = [...windows.values()];
    return [key, {
      updatedAt: Math.max(...entries.map(({ at }) => at)),
      windows: entries.flatMap(({ windows }) => windows),
    }] as const;
  }));
  return (account: SubscriptionAccountView): SubscriptionAccountView => {
    const quota = account.accountKey ? merged.get(account.accountKey) : undefined;
    return quota ? { ...account, usage: { ...account.usage, plugin: { ...account.usage?.plugin, ...quota } } } : account;
  };
}
