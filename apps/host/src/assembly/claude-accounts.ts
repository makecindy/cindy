import { activeOwnerScopeKey } from '../../../desktop/src/main/appSessionState.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createHostClaudeAccountsCore, setActiveHostClaudeAccounts, type HostClaudeAccountsPorts } from '../agent/claudeAccountsCore.js';
import { createHostMixedAccountAllocator, createHostSubscriptionCoolingStore } from './mixed-account-allocator.js';
import { createHostSubscriptionAccountFactsSource, type HostSubscriptionAccountFactsDeps } from './subscription-account-facts.js';

export interface HostClaudeAccountsDeps extends Pick<HostClaudeAccountsPorts, 'held' | 'holdGeneration' | 'changed' | 'firstReadMs'> {
  claude: HostSubscriptionAccountFactsDeps['claude'];
  assertWritable(): void;
}

function claudeOnly(): never {
  throwIpcError('UNSUPPORTED_CAPABILITY', 'Only Claude accounts are served here');
}

export function createHostClaudeAccounts({ claude, assertWritable, ...ports }: HostClaudeAccountsDeps) {
  const facts = createHostSubscriptionAccountFactsSource({
    owner: activeOwnerScopeKey, held: ports.held, holdGeneration: ports.holdGeneration, claude,
    codexHome: claudeOnly, codexRateLimits: { readRateLimits: async () => claudeOnly() }, signingIn: () => false,
  });
  const allocator = createHostMixedAccountAllocator({
    kind: 'anthropic', facts, coolingStore: createHostSubscriptionCoolingStore(ports.holdGeneration), assertWritable,
    apiKeys: { hasKey: () => false, usable: () => false, unavailable: () => true, revision: () => 0 },
    routeAllows: () => false, legacyCanRun: () => false,
  });
  const accounts = createHostClaudeAccountsCore({ ...ports, facts, allocator });
  const retire = setActiveHostClaudeAccounts(accounts);
  return {
    ...accounts,
    async close(): Promise<void> {
      retire();
      await allocator.close();
      facts.close();
    },
  };
}
