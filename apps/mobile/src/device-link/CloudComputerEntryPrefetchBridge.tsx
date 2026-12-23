import { useEffect } from 'react';
import { useAuth } from '@/auth/AuthContext';
import { getActiveMobileSessionRealm } from '@/config/env';
import { prefetchCloudComputerEntry } from './cloudComputerEntry';

export function CloudComputerEntryPrefetchBridge() {
  const { isAuthenticated, accountGeneration, user, apiFetch } = useAuth();
  const realm = getActiveMobileSessionRealm();
  const member = user?.membershipKind === 'org' ? user.id : undefined;
  const org = user?.orgId ?? null;

  useEffect(() => {
    if (!isAuthenticated || !member || !org) return;
    void prefetchCloudComputerEntry(apiFetch, {
      id: member,
      membershipKind: 'org',
      orgId: org,
    });
  }, [accountGeneration, apiFetch, isAuthenticated, member, org, realm]);

  return null;
}
