import { getActiveAppSession } from '../appSessionState.js';
import { createLogger } from '../logger.js';
import { currentProviderPartyUsageStore, type ProviderPartyUsageStore } from '../usage/providerPartyUsageStore.js';
import { getProviderGroupRemoteClient } from './runtime.js';
import { createProviderGroupUsageReporter, type ProviderGroupUsageReporter } from './usageReporter.js';
import { readProviderGroupUsageSeq, writeProviderGroupUsageSeq } from './usageSeqStore.js';

const log = createLogger('providerGroupUsageReport');

const reporters = new Map<ProviderPartyUsageStore, ProviderGroupUsageReporter>();

export function ensureProviderGroupUsageReporter(): ProviderGroupUsageReporter | null {
  if (!getActiveAppSession().dataOwnerId) return null;
  const store = currentProviderPartyUsageStore();
  const existing = reporters.get(store);
  if (existing) return existing;
  const reporter = createProviderGroupUsageReporter({
    owners: () => store.groupOwners(),
    rows: (owner, sinceDay) => store.groupReport(owner, sinceDay),
    send: async (owner, report) => {
      await getProviderGroupRemoteClient().usage(owner, report, () => {
        if (currentProviderPartyUsageStore() !== store) throw new Error('account is not active');
      });
    },
    now: () => Date.now(),
    log,
    loadLastSeq: () => readProviderGroupUsageSeq(),
    saveLastSeq: (seq) => writeProviderGroupUsageSeq(seq),
  });
  reporters.set(store, reporter);
  return reporter;
}

export function notifyProviderGroupUsage(groupDeviceId: string, day: string): void {
  ensureProviderGroupUsageReporter()?.notify(groupDeviceId, day);
}

export function disposeProviderGroupUsageReporters(): void {
  for (const reporter of reporters.values()) reporter.dispose();
  reporters.clear();
}
