import { useEffect } from 'react';

import { useAuth } from '@/contexts/AuthContext';

export function useNewMakerPrefsOwnerResync(sync: () => void, syncWorker: () => void): void {
  const { dataOwnerId, dataOwnerRecoveryEpoch, dataOwnerGeneration } = useAuth();
  useEffect(() => {
    sync();
    syncWorker();
  }, [sync, syncWorker, dataOwnerId, dataOwnerRecoveryEpoch, dataOwnerGeneration]);
}
