import { useEffect, useState, useSyncExternalStore } from 'react';
import { isSharedTaskPeer } from '@cindy/device-link';
import { PrDetailsCache, prDetailsSignature, prStatusKey, type PrDetails, type PrIdentity, type PrStatusResult } from '@cindy/maker-shared';
import { getDataOwnerGeneration, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { GITHUB_READ_CHANNEL } from '../../../shared/githubReadInvoke';

const cache = new PrDetailsCache();

export function usePrDetails({ prRef, status, deviceLinkDeviceId }: {
  prRef: PrIdentity;
  status?: PrStatusResult;
  deviceLinkDeviceId?: string | null;
}) {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const scope = JSON.stringify([owner.dataOwnerId, owner.generation, deviceLinkDeviceId ?? null]);
  const key = JSON.stringify([scope, prStatusKey(prRef), prDetailsSignature(status)]);
  const [loaded, setLoaded] = useState<{ key: string; details: PrDetails }>();
  useEffect(() => {
    if (!status?.ok || prRef.provider === 'gitlab' || isSharedTaskPeer(deviceLinkDeviceId)) return;
    let active = true;
    // Ignore a pointer sweeping over cards. Closing the popover cancels this timer.
    const timer = setTimeout(() => {
      void cache.read(scope, prRef, status, args => deviceLinkDeviceId
        ? window.electronAPI.deviceLink.invoke(deviceLinkDeviceId, GITHUB_READ_CHANNEL, [{ method: 'get_pr_details', args }])
        : window.electronAPI.gitContext.readGithub('get_pr_details', args)
      ).then(details => { if (active) setLoaded({ key, details }); });
    }, 200);
    return () => { active = false; clearTimeout(timer); };
  }, [scope, key, deviceLinkDeviceId, prRef, status]);
  return { details: loaded?.key === key ? loaded.details : null };
}
