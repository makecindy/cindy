import type { Catalog } from '@cindy/model-providers';
import { readPool, readProviderBoundAccountIds } from '../subscription-accounts/store.js';
import { accountProviderId, readMergedProviderAccount } from '../subscription-accounts/placement.js';
import { readSubscriptionPoolClaudeModels, readSubscriptionPoolCodexModels } from '../subscription-accounts/runtime.js';
import { getActiveCatalog, getActiveCatalogWithClaudeModels, getActiveCatalogWithCodexModels } from './active-catalog.js';
import { codexAccountState } from './codex-account-auth.desktop.js';
import { projectSubscriptionPoolCatalog as projectWithPorts } from './subscriptionPoolCatalog.js';

export function projectDesktopSubscriptionPoolCatalog(catalog: Catalog, routingCatalog = false,
  include?: (provider: Catalog['providers'][number]) => boolean, includeLastConfirmed = false, retainUnreachable = false,
): Catalog {
  return projectWithPorts(catalog, {
    readPool: (...args) => readPool(...args),
    codexAccountState: (...args) => codexAccountState(...args),
    readSubscriptionPoolCodexModels: (providerId, options) =>
      readSubscriptionPoolCodexModels(providerId, retainUnreachable ? { ...options, retainUnreachable } : options),
    getActiveCatalogWithCodexModels: (...args) => getActiveCatalogWithCodexModels(...args),
    readSubscriptionPoolClaudeModels: (...args) => readSubscriptionPoolClaudeModels(...args),
    getActiveCatalogWithClaudeModels: (...args) => getActiveCatalogWithClaudeModels(...args),
    readMergedProviderAccount: (...args) => readMergedProviderAccount(...args),
    accountProviderId: (...args) => accountProviderId(...args),
    readProviderBoundAccountIds: (...args) => readProviderBoundAccountIds(...args),
  }, routingCatalog, include, includeLastConfirmed);
}

export function getDesktopProviderModelAccessCatalog(): Catalog {
  return projectDesktopSubscriptionPoolCatalog(getActiveCatalog(), true);
}

export function getDesktopProviderLastConfirmedCatalog(): Catalog {
  return projectDesktopSubscriptionPoolCatalog(getActiveCatalog(), false, undefined, true);
}
