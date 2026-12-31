import { createContext, useContext, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ANTIGRAVITY_HARNESS_NAME, isAntigravityEngine } from '@cindy/maker-shared/branding';
import { BUNDLED_CATALOG } from '@cindy/model-providers';
import { CONNECTION_BRANDS, CONNECTION_BRAND_OPTIONS } from '@cindy/model-providers/branding';
import { MODEL_GROUP_AUTO_PREFIX, type ModelGroupSource, type ModelGroupsConfig } from '../../../shared/modelGroups';
import type { SubscriptionPoolView } from '../../../shared/subscriptionAccounts';
import type { SourceOption } from './ModelGroupsAutoRoutes';

const autoRouteBrand = new Map<string, string>([
  ...CONNECTION_BRAND_OPTIONS.map(({ value, label }): [string, string] => [CONNECTION_BRANDS[value], label]),
  ...BUNDLED_CATALOG.providers.map(({ id, name }): [string, string] => [id, name]),
  ['antigravity', ANTIGRAVITY_HARNESS_NAME],
]);

function numbering() {
  const numbers = new Map<string, number>();
  const linked = new Set<string>();
  let next = 1;
  return (key: string, equivalent = key) => {
    const canReuse = equivalent === key || !linked.has(key);
    const index = numbers.get(equivalent) ?? (canReuse ? numbers.get(key) : undefined) ?? next++;
    if (key !== equivalent) linked.add(key);
    numbers.set(key, index);
    numbers.set(equivalent, index);
    return index;
  };
}

export function useRoutingAliases(
  hidden: boolean,
  options: readonly SourceOption[],
  config: ModelGroupsConfig,
  pools: ReadonlyMap<string, SubscriptionPoolView>,
  remotePools: ReadonlyMap<string, SubscriptionPoolView>,
) {
  const { t } = useTranslation();
  const [numbers] = useState(() => ({ account: numbering(), route: numbering(), source: numbering() }));
  return useMemo(() => {
    if (!hidden) return null;
    const loginKeys = new Map<string, string>();
    for (const [poolKey, pool] of [...pools, ...remotePools]) {
      for (const account of pool.accounts) {
        if (account.accountKey) loginKeys.set(`${poolKey}\0${account.id}`, account.accountKey);
      }
    }
    const account = (key: string) => {
      const login = loginKeys.get(key);
      const index = numbers.account(`account:${key}`, login ? `login:${login}` : undefined);
      return t('providerGroup.member.accountFallback', { index });
    };
    const source = ({ providerId, agentDeviceId, accountId }: ModelGroupSource) => {
      const option = options.find(item => item.providerId === providerId && item.agentDeviceId === agentDeviceId);
      const engine = option?.pluginEngine;
      const brand = BUNDLED_CATALOG.providers.find(item => item.id === providerId)?.name
        ?? (engine && isAntigravityEngine(engine) ? ANTIGRAVITY_HARNESS_NAME : undefined);
      const key = agentDeviceId ? `${agentDeviceId}\0${providerId}` : providerId;
      const label = !brand || agentDeviceId ? t('modelGroups.privateSource', { index: numbers.source(key) }) : '';
      return [brand, label, accountId && account(`${key}\0${accountId}`)].filter(Boolean).join(' · ');
    };
    const route = (id: string) => {
      const ownerId = config.routes.find(item => item.id === id)?.parent?.id ?? id;
      const auto = config.sourceRoutes?.find(item => item.id === ownerId && item.auto);
      const brand = auto && ownerId.startsWith(MODEL_GROUP_AUTO_PREFIX)
        ? autoRouteBrand.get(ownerId.slice(MODEL_GROUP_AUTO_PREFIX.length))
        : undefined;
      return brand ?? t('modelGroups.privateRoute', { index: numbers.route(ownerId) });
    };
    const model = (name: string) => name.replace(/[^\s·<>@]+@[^\s·<>@]+/gu, '•••');
    return { account, source, route, model };
  }, [hidden, options, config, pools, remotePools, t, numbers]);
}

export const RoutingPrivacy = createContext<ReturnType<typeof useRoutingAliases>>(null);
export const useRoutingPrivacy = () => useContext(RoutingPrivacy);
