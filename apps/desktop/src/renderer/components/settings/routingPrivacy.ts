import { createContext, useContext, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ANTIGRAVITY_HARNESS_NAME, isAntigravityEngine } from '@cindy/maker-shared/branding';
import { BUNDLED_CATALOG } from '@cindy/model-providers';
import type { ModelGroupSource, ModelGroupsConfig } from '../../../shared/modelGroups';
import type { SourceOption } from './ModelGroupsAutoRoutes';

function numbering() {
  const numbers = new Map<string, number>();
  return (key: string) => {
    if (!numbers.has(key)) numbers.set(key, numbers.size + 1);
    return numbers.get(key)!;
  };
}

export function useRoutingAliases(hidden: boolean, options: readonly SourceOption[], config: ModelGroupsConfig) {
  const { t } = useTranslation();
  const [numbers] = useState(() => ({ account: numbering(), route: numbering(), source: numbering() }));
  return useMemo(() => {
    if (!hidden) return null;
    const account = (key: string) => t('providerGroup.member.accountFallback', { index: numbers.account(key) });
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
      const auto = config.sourceRoutes?.find(item => item.id === id && item.auto);
      const first = auto?.sources[0];
      return first ? source({ providerId: first.providerId, agentDeviceId: first.agentDeviceId })
        : t('modelGroups.privateRoute', { index: numbers.route(id) });
    };
    const model = (name: string) => name.replace(/[^\s·<>@]+@[^\s·<>@]+/gu, '•••');
    return { account, source, route, model };
  }, [hidden, options, config, t, numbers]);
}

export const RoutingPrivacy = createContext<ReturnType<typeof useRoutingAliases>>(null);
export const useRoutingPrivacy = () => useContext(RoutingPrivacy);
