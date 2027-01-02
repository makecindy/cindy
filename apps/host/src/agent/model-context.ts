import type { Catalog, CatalogModel } from '@cindy/model-providers';

import { getActiveCatalog, getActiveCatalogWithCodexModels, getActiveCatalogWithClaudeModels } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { filterLegacyGptContextProfiles } from '../../../desktop/src/main/maker-host/legacy-context-profiles.js';
import { createModelContextProviderResolver } from '../../../desktop/src/main/maker-host/modelContextProvider.js';
import { hasClaudeNativeLogin } from '../../../desktop/src/main/maker-host/claude-native-auth.js';
import type { ModelContextProviderResolver } from '../../../desktop/src/main/maker-host/engineModelResolvers.js';
import { filterProviderCatalogForAccount } from '../../../desktop/src/main/maker-host/provider-access-policy.js';
import { projectSubscriptionPoolCatalog } from '../../../desktop/src/main/maker-host/subscriptionPoolCatalog.js';
import { readMergedProviderAccount, accountProviderId } from '../../../desktop/src/main/subscription-accounts/placement.js';
import { readPool, readProviderBoundAccountIds } from '../../../desktop/src/main/subscription-accounts/store.js';
import { getAppCapabilities } from '../../../desktop/src/main/appCapabilities.js';
import { setGuestProviderModelCatalogReader } from '../../../desktop/src/main/maker-host/guest-provider-route-store.js';

export interface HostModelContext {
  getSelectableCatalog(): Catalog;
  getRoutingCatalog(): Catalog;
  resolveContextProviderId: ModelContextProviderResolver;
}

export function createHostModelContext(ports: {
  readGatewayKey(): string | null;
  hasCodexOAuthLogin(): boolean;
  codexAccountState(providerId: string): { authenticated: boolean };
  projectCatalog?(catalog: Catalog): Catalog;
  readSubscriptionPoolCodexModels?: (providerId?: string, options?: { includeBoundAccounts?: boolean; includeLastConfirmed?: boolean }) => readonly CatalogModel[] | null;
  readSubscriptionPoolClaudeModels?: (providerId?: string, options?: { includeBoundAccounts?: boolean; includeLastConfirmed?: boolean }) => readonly CatalogModel[] | null;
  check?(): void;
}): HostModelContext {
  const check = ports.check ?? (() => {});
  const readCatalog = (routing = false): Catalog => {
    check();
    const active = getActiveCatalog();
    const base = filterProviderCatalogForAccount(ports.projectCatalog?.(active) ?? active, {
      canUseCindyGateway: getAppCapabilities().canUseCindyGateway,
    });
    const catalog = projectSubscriptionPoolCatalog(base, { readPool, codexAccountState: ports.codexAccountState,
      getActiveCatalogWithCodexModels, getActiveCatalogWithClaudeModels, readMergedProviderAccount, accountProviderId, readProviderBoundAccountIds,
      readSubscriptionPoolCodexModels: ports.readSubscriptionPoolCodexModels ?? (() => null),
      readSubscriptionPoolClaudeModels: ports.readSubscriptionPoolClaudeModels ?? (() => null) }, routing);
    return routing ? catalog : filterLegacyGptContextProfiles(catalog);
  };
  setGuestProviderModelCatalogReader(() => readCatalog(true));
  return {
    getSelectableCatalog: () => readCatalog(),
    getRoutingCatalog: () => readCatalog(true),
    resolveContextProviderId: createModelContextProviderResolver({
      readGatewayKey: ports.readGatewayKey, hasClaudeNativeLogin, hasCodexOAuthLogin: ports.hasCodexOAuthLogin,
    }),
  };
}
