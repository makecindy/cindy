import { useEffect, useState } from 'react';

import { remoteSshHostsStore } from '@/lib/remoteSshHostsStore';

export function useRemoteSshHosts(): readonly RemoteHostSnapshot[] {
  const [hosts, setHosts] = useState<readonly RemoteHostSnapshot[]>(
    () => remoteSshHostsStore.get() ?? [],
  );

  useEffect(() => {
    const cached = remoteSshHostsStore.get();
    if (cached !== null) setHosts(cached);

    const unsubscribe = remoteSshHostsStore.subscribe(() => {
      setHosts(remoteSshHostsStore.get() ?? []);
    });
    if (remoteSshHostsStore.get() === null) {
      void remoteSshHostsStore.ensure().catch(() => {
      });
    }
    return unsubscribe;
  }, []);

  return hosts;
}
