import type { AccountRateLimitsResponse, CodexAgent } from '@cindy/maker-core';
import { activeOwnerScopeKey } from '../../../desktop/src/main/appSessionState.js';
import { createRemoteModelAccessStore } from '../../../desktop/src/main/device-link/remoteModelAccessCore.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import type { CodexLoginRenewalPorts } from '../../../desktop/src/main/maker-host/codexLoginRenewalCore.js';
import { readModelDisableOverrides, setProviderDisabled } from '../../../desktop/src/main/maker-host/model-disable-store.js';
import { setProfileHandoverEpoch } from '../../../desktop/src/main/profileHandoverEpoch.js';
import { ownerScopedPath } from '../../../desktop/src/main/ownerContext.js';
import { providerGroupCodexUsageFromReads } from '../../../desktop/src/main/provider-group/usage.js';
import { createStandaloneCodexReserve, throttleReserveFailures, type ReportReserveFailure,
  type StandaloneCodexReservePorts } from '../../../desktop/src/main/subscription-accounts/standaloneCodexReserveCore.js';
import { codexResetScope, type SubscriptionProvider } from '../../../desktop/src/shared/subscriptionAccounts.js';
import { createHostChatgptAccounts } from '../agent/chatgptAccountsCore.js';
import { createHostSubscriptionAccountCommands } from '../agent/subscriptionAccountCommandsCore.js';
import { createHostSubscriptionAccountsCore, setActiveHostSubscriptionAccounts,
  type HostSubscriptionAccountsPorts } from '../agent/subscriptionAccountsCore.js';
import { createGroupRouteAccess } from '../agent/wave4/providerGroup/groupAccountPortsCore.js';
import { readHostBoundSubscriptionBelowReserve } from '../device-link-usage-plugins.js';
import { createHostMixedAccountAllocator, createHostSubscriptionCoolingStore } from './mixed-account-allocator.js';
import { createHostAccountSignIn, type HostAccountSignInDeps, type HostMainCodexLogin } from './subscription-account-sign-in.js';
import { createHostSubscriptionAccountFactsSource, type HostSubscriptionAccountFactsDeps } from './subscription-account-facts.js';

export interface HostSubscriptionAccountsDeps
  extends Pick<HostSubscriptionAccountsPorts, 'held' | 'holdGeneration' | 'changed' | 'firstReadMs'>,
  Pick<HostSubscriptionAccountFactsDeps, 'codexHome' | 'legacyCodexProvider'>, Pick<CodexLoginRenewalPorts, 'outboundFetch'>,
  Omit<HostAccountSignInDeps, 'claude' | 'mainCodex' | 'stopUsageReader'> {
  claude: HostSubscriptionAccountFactsDeps['claude'] & HostAccountSignInDeps['claude'];
  codexLogins?: Omit<StandaloneCodexReservePorts, 'readUsage'>;
  assertWritable(): void;
  remoteInvocationAllowed(providerId: string): boolean;
  republish(): Promise<unknown>;
}

type CodexEngine = Pick<CodexAgent, 'refreshLocalModels' | 'disposeAccountHosts' | 'disposeAccountUsageHost' | 'readAccountRateLimits'>;

const log = createLogger('host-subscription-accounts');

export const createReserveFailureLog = () =>
  throttleReserveFailures(failure => log.warn('hosted reserve check could not read the quota', failure));

export function createHostSubscriptionAccounts({ claude, codexHome, legacyCodexProvider, codexLogins, outboundFetch, assertWritable, remoteInvocationAllowed, codexAccounts, codexBinary,
  profileDir, republish, ...ports }: HostSubscriptionAccountsDeps) {
  setProfileHandoverEpoch(() => `:${ports.holdGeneration()}:${ports.held()}`);
  let codex: CodexEngine | null = null;
  let mainCodex: HostMainCodexLogin | null = null;
  const captureCheck = (): (() => void) => accounts.captureCheck();
  const chatgpt = createHostChatgptAccounts({
    codexHome, engine: () => codex, outboundFetch, captureCheck,
  });
  async function readRateLimits(providerId?: string): Promise<AccountRateLimitsResponse> {
    if (!codex) throw new Error('Codex is not ready');
    return codex.readAccountRateLimits(providerId);
  }
  const standalone = codexLogins && createStandaloneCodexReserve({
    ...codexLogins,
    readUsage: async ({ providerId }) => ({ codexUsage: providerGroupCodexUsageFromReads(null, await readRateLimits(providerId), Date.now()) }),
  });
  const standaloneReserveHold = (report: ReturnType<typeof createReserveFailureLog>) =>
    async (providerId: string, model: string, reservePercent: number) =>
      await standalone?.readStandaloneCodexReserveHold(providerId, model, reservePercent, report) ?? null;
  const facts = createHostSubscriptionAccountFactsSource({
    owner: activeOwnerScopeKey, held: ports.held, holdGeneration: ports.holdGeneration, claude, codexHome, legacyCodexProvider,
    codexRateLimits: { readRateLimits },
    discoverModels: chatgpt.discoverModels, signingIn: (kind, accountId) => commands.signingIn(kind, accountId),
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
  const commands = createHostSubscriptionAccountCommands({
    facts, captureCheck,
    occupied: (kind, accountId) => accounts.occupied(kind, accountId),
    clearCooling: (kind, accountId) => allocators[kind].clearCooling(kind, accountId),
    signIn: createHostAccountSignIn({ claude, codexAccounts, codexBinary, profileDir, mainCodex: () => mainCodex,
      stopUsageReader: async accountId => codex?.disposeAccountUsageHost(codexResetScope(accountId)) }),
    setConnectionPaused: setProviderDisabled,
    async changed(kind) {
      await republish().catch(() => log.warn('could not refresh the provider list after an account change', { kind }));
      ports.changed(kind);
    },
  });
  const accounts = {
    ...createHostSubscriptionAccountsCore({ ...ports, facts, allocators, chatgpt,
      readLegacySubscriptionBelowReserve: (provider, model, reservePercent) =>
        readHostBoundSubscriptionBelowReserve(provider, '', model ?? '', reservePercent),
      readStandaloneReserveHold: standaloneReserveHold(throttleReserveFailures(failure =>
        log.warn('local reserve check could not read the quota', failure))) }),
    readStandaloneReserveHold: standaloneReserveHold(createReserveFailureLog()),
    change: commands.run, signingIn: commands.signingIn,
  };
  const retire = setActiveHostSubscriptionAccounts(accounts);
  return {
    ...accounts,
    discoverCodexAccount: chatgpt.discoverModels,
    attachCodex(engine: CodexEngine | null, login: HostMainCodexLogin): void { codex = engine; mainCodex = login; },
    cancelLogins: commands.cancelLogins,
    async close(): Promise<void> {
      retire();
      await Promise.all([allocators.anthropic.close(), allocators.openai.close()]);
      facts.close();
    },
  };
}
