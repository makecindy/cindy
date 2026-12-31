import type { AccountRateLimitsResponse, CodexAgent } from '@cindy/maker-core';
import { activeOwnerScopeKey } from '../../../desktop/src/main/appSessionState.js';
import { createRemoteModelAccessStore } from '../../../desktop/src/main/device-link/remoteModelAccessCore.js';
import type { CodexLoginRenewalPorts } from '../../../desktop/src/main/maker-host/codexLoginRenewalCore.js';
import { readModelDisableOverrides } from '../../../desktop/src/main/maker-host/model-disable-store.js';
import { setProfileHandoverEpoch } from '../../../desktop/src/main/profileHandoverEpoch.js';
import { ownerScopedPath } from '../../../desktop/src/main/ownerContext.js';
import type { SubscriptionProvider } from '../../../desktop/src/shared/subscriptionAccounts.js';
import { createHostChatgptAccounts } from '../agent/chatgptAccountsCore.js';
import { createHostSubscriptionAccountsCore, setActiveHostSubscriptionAccounts,
  type HostSubscriptionAccountsPorts } from '../agent/subscriptionAccountsCore.js';
import { createGroupRouteAccess } from '../agent/wave4/providerGroup/groupAccountPortsCore.js';
import { readHostBoundSubscriptionBelowReserve } from '../device-link-usage-plugins.js';
import { createHostMixedAccountAllocator, createHostSubscriptionCoolingStore } from './mixed-account-allocator.js';
import { createHostSubscriptionAccountFactsSource, type HostSubscriptionAccountFactsDeps } from './subscription-account-facts.js';

export interface HostSubscriptionAccountsDeps
  extends Pick<HostSubscriptionAccountsPorts, 'held' | 'holdGeneration' | 'changed' | 'firstReadMs'>,
  Pick<HostSubscriptionAccountFactsDeps, 'claude' | 'codexHome' | 'legacyCodexProvider'>, Pick<CodexLoginRenewalPorts, 'outboundFetch'> {
  assertWritable(): void;
  remoteInvocationAllowed(providerId: string): boolean;
}

type CodexEngine = Pick<CodexAgent, 'refreshLocalModels' | 'disposeAccountHosts' | 'readAccountRateLimits'>;

export function createHostSubscriptionAccounts({ claude, codexHome, legacyCodexProvider, outboundFetch, assertWritable, remoteInvocationAllowed, ...ports }: HostSubscriptionAccountsDeps) {
  setProfileHandoverEpoch(() => `:${ports.holdGeneration()}:${ports.held()}`);
  let codex: CodexEngine | null = null;
  const chatgpt = createHostChatgptAccounts({
    codexHome, engine: () => codex, outboundFetch,
    captureCheck: (): (() => void) => accounts.captureCheck(),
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
  const remoteModels = createRemoteModelAccessStore({ filePath: () => ownerScopedPath('remote-model-access.json'), scopeKey: activeOwnerScopeKey });
  const { legacyCanRun } = createGroupRouteAccess({ remoteProviderAccess: () => ({ isRemoteProviderInvocationAllowed: remoteInvocationAllowed }),
    remoteModelAccess: () => remoteModels, readModelDisableOverrides });
  const allocator = (kind: SubscriptionProvider) => createHostMixedAccountAllocator({
    kind, facts, coolingStore, assertWritable,
    apiKeys: { hasKey: () => false, usable: () => false, unavailable: () => true, revision: () => 0 },
    routeAllows: () => false,
    legacyCanRun,
  });
  const allocators = { anthropic: allocator('anthropic'), openai: allocator('openai') };
  const accounts = createHostSubscriptionAccountsCore({ ...ports, facts, allocators, chatgpt,
    readLegacySubscriptionBelowReserve: (provider, model, reservePercent) =>
      readHostBoundSubscriptionBelowReserve(provider, '', model ?? '', reservePercent) });
  const retire = setActiveHostSubscriptionAccounts(accounts);
  return {
    ...accounts,
    discoverCodexAccount: chatgpt.discoverModels,
    attachCodex(engine: CodexEngine | null): void { codex = engine; },
    async close(): Promise<void> {
      retire();
      await Promise.all([allocators.anthropic.close(), allocators.openai.close()]);
      facts.close();
    },
  };
}
