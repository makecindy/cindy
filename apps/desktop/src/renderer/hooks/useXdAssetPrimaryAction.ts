import { useEffect, useState } from 'react';

import { billingApi } from '../features/billing/api';
import { useAuth } from '../contexts/AuthContext';
import {
  canUpgradeBillingPlan,
  hasBlockingBillingSubscription,
  resolveXdAssetActionLayout,
  type XdAssetPrimaryAction,
} from '../components/settings/providerAssetModule';

export function useXdAssetPrimaryAction(enabled: boolean): XdAssetPrimaryAction | null {
  const { dataOwnerId, mode, user } = useAuth();
  const actionEnabled = enabled && mode === 'cloud' && user?.membershipKind === 'personal';
  const [primary, setPrimary] = useState<XdAssetPrimaryAction | null>(null);

  useEffect(() => {
    if (!actionEnabled || !dataOwnerId) {
      setPrimary(null);
      return;
    }
    let cancelled = false;
    setPrimary(null);

    void Promise.all([
      billingApi
        .getCurrentSubscription()
        .then((res) => res.subscription)
        .catch(() => null),
      billingApi.getCatalog().catch(() => null),
    ]).then(([subscription, catalog]) => {
      if (cancelled) return;
      const hasBlocking = hasBlockingBillingSubscription(subscription);
      const canUpgrade = canUpgradeBillingPlan(subscription, catalog);
      const resolvedCanUpgrade = catalog == null && canUpgrade == null ? true : canUpgrade;
      setPrimary(
        resolveXdAssetActionLayout({
          hasBlockingSubscription: hasBlocking,
          canUpgrade: resolvedCanUpgrade,
        }).primary,
      );
    });

    return () => {
      cancelled = true;
    };
  }, [actionEnabled, dataOwnerId]);

  if (!actionEnabled || !dataOwnerId) return null;
  return primary;
}
