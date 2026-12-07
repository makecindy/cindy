/**
 * What this computer's group settings show: a group of OpenAI accounts on this computer that was
 * migrated to the account pool reads without its local accounts, or as no group at all when only
 * this computer was in it. Platform-free, so the desktop (store.ts) and the Node Host apply the
 * same projection to their own store.
 */
import { isDeepStrictEqual } from 'node:util';

import type { ProviderGroupConfig } from '../../shared/providerGroup.js';
import { migratedLocalAccountGroup } from '../subscription-accounts/apiKeyMembers.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { createProviderGroupStore } from './storeCore.js';

type ProviderGroupStore = Pick<ReturnType<typeof createProviderGroupStore>,
  'readProviderGroup' | 'listProviderGroups' | 'writeProviderGroup'>;

export function createProviderGroupStoreView(store: ProviderGroupStore) {
  function computerGroup(providerId: string, config: ProviderGroupConfig | null): ProviderGroupConfig | null {
    if (!config?.localAccountIds?.length || !migratedLocalAccountGroup(providerId)) return config;
    if (!config.members.some(member => member.kind !== 'local')) return null;
    const result = { ...config };
    delete result.localAccountIds;
    delete result.localAccountSettings;
    return result;
  }

  function readProviderGroup(providerId: string): ProviderGroupConfig | null {
    return computerGroup(providerId, store.readProviderGroup(providerId));
  }

  function listProviderGroups(): Record<string, ProviderGroupConfig> {
    return Object.fromEntries(Object.entries(store.listProviderGroups()).flatMap(([id, config]) => {
      const visible = computerGroup(id, config);
      return visible ? [[id, visible]] : [];
    }));
  }

  async function writeProviderGroup(providerId: string, config: unknown, expectedConfig?: ProviderGroupConfig | null, assertCaller?: () => void) {
    const raw = store.readProviderGroup(providerId);
    if (!raw?.localAccountIds?.length || !migratedLocalAccountGroup(providerId))
      return store.writeProviderGroup(providerId, config, expectedConfig, assertCaller);
    if (expectedConfig !== undefined && !isDeepStrictEqual(computerGroup(providerId, raw), expectedConfig))
      throwIpcError('PROVIDER_GROUP_CHANGED', 'The provider group changed while it was being edited');
    return store.writeProviderGroup(providerId, config, raw, assertCaller);
  }

  return { readProviderGroup, listProviderGroups, writeProviderGroup };
}
