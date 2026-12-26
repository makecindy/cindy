import type { AccountRateLimitsResponse, CodexAgent } from '@cindy/maker-core';
import { activeOwnerScopeKey } from '../../../desktop/src/main/appSessionState.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { createCodexLoginRenewal, type CodexLoginRenewalPorts } from '../../../desktop/src/main/maker-host/codexLoginRenewalCore.js';
import { readModelDisableOverrides } from '../../../desktop/src/main/maker-host/model-disable-store.js';
import { setProfileHandoverEpoch } from '../../../desktop/src/main/profileHandoverEpoch.js';
import { legacyCodexAccountCanRunWith } from '../../../desktop/src/main/subscription-accounts/legacyAccountAccessCore.js';
import type { SubscriptionProvider } from '../../../desktop/src/shared/subscriptionAccounts.js';
import { createHostChatgptAccounts } from '../agent/chatgptAccountsCore.js';
import { createHostSubscriptionAccountsCore, setActiveHostSubscriptionAccounts,
  type HostSubscriptionAccountsPorts } from '../agent/subscriptionAccountsCore.js';
import { createHostMixedAccountAllocator, createHostSubscriptionCoolingStore } from './mixed-account-allocator.js';
import { createHostSubscriptionAccountFactsSource, type HostSubscriptionAccountFactsDeps } from './subscription-account-facts.js';

export interface HostSubscriptionAccountsDeps
  extends Pick<HostSubscriptionAccountsPorts, 'held' | 'holdGeneration' | 'changed' | 'firstReadMs'>,
  Pick<HostSubscriptionAccountFactsDeps, 'claude' | 'codexHome' | 'legacyCodexProvider'>, Pick<CodexLoginRenewalPorts, 'outboundFetch'> {
  assertWritable(): void;
}

type CodexEngine = Pick<CodexAgent, 'refreshLocalModels' | 'disposeAccountHosts' | 'readAccountRateLimits'>;

export function createHostSubscriptionAccounts({ claude, codexHome, legacyCodexProvider, outboundFetch, assertWritable, ...ports }: HostSubscriptionAccountsDeps) {
  const owner = activeOwnerScopeKey();
  setProfileHandoverEpoch(() => `:${ports.holdGeneration()}:${ports.held()}`);
  let codex: CodexEngine | null = null;
  const chatgpt = createHostChatgptAccounts({
    codexHome, engine: () => codex,
    renewal: createCodexLoginRenewal({ outboundFetch, log: createLogger('host-chatgpt-accounts') }),
    captureCheck() {
      const generation = ports.holdGeneration();
      return () => {
        if (activeOwnerScopeKey() !== owner || ports.held() || ports.holdGeneration() !== generation) throw new Error('Subscription account owner changed');
      };
    },
  });
  const facts = createHostSubscriptionAccountFactsSource({
    owner: activeOwnerScopeKey, held: ports.held, holdGeneration: ports.holdGeneration, claude, codexHome, legacyCodexProvider,
    codexRateLimits: { async readRateLimits(providerId): Promise<AccountRateLimitsResponse> {
      if (!codex) throw new Error('Codex is not ready');
      return codex.readAccountRateLimits(providerId);
    } },
    discoverModels: chatgpt.discoverModels, signingIn: () => false,
  });
  const coolingStore = createHostSubscriptionCoolingStore(ports.holdGeneration);
  const allocator = (kind: SubscriptionProvider) => createHostMixedAccountAllocator({
    kind, facts, coolingStore, assertWritable,
    apiKeys: { hasKey: () => false, usable: () => false, unavailable: () => true, revision: () => 0 },
    routeAllows: () => false,
    legacyCanRun: (providerId, model, options) => legacyCodexAccountCanRunWith({
      remoteInvocationAllowed: () => false, remoteModelAllowed: () => false, disableOverrides: readModelDisableOverrides,
    }, providerId, model, options),
  });
  const allocators = { anthropic: allocator('anthropic'), openai: allocator('openai') };
  const accounts = createHostSubscriptionAccountsCore({ ...ports, facts, allocators, chatgpt });
  const retire = setActiveHostSubscriptionAccounts(accounts);
  return {
    ...accounts,
    attachCodex(engine: CodexEngine | null): void { codex = engine; },
    async close(): Promise<void> {
      retire();
      await Promise.all([allocators.anthropic.close(), allocators.openai.close()]);
      facts.close();
    },
  };
}
