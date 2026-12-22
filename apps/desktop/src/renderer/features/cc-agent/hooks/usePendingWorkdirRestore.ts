import { useLayoutEffect, useRef, useState } from 'react';
import { getDataOwnerGeneration, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { WorkdirModelChoice } from '@/state/workdirModelMemory';

interface PendingWorkdirRestore {
  workdirKey: string;
  remoteHostId: string | null;
  ownerGeneration: DataOwnerGeneration;
  choice: WorkdirModelChoice;
}

const suspendedSshRestores = new WeakMap<DataOwnerGeneration, PendingWorkdirRestore>();

export function usePendingWorkdirRestore(workdirKey: string | null, remoteHostId: string | null) {
  const suspended = suspendedSshRestores.get(getDataOwnerGeneration());
  const initial = remoteHostId && suspended?.remoteHostId === remoteHostId && suspended.workdirKey === workdirKey
    ? suspended : null;
  const pendingWorkdirRestoreRef = useRef<PendingWorkdirRestore | null>(initial);
  const [pendingWorkdirModelRestore, setPendingWorkdirModelRestore] = useState(initial !== null);
  useLayoutEffect(() => {
    suspendedSshRestores.delete(getDataOwnerGeneration());
    return () => {
      const pending = pendingWorkdirRestoreRef.current;
      if (pending?.remoteHostId) suspendedSshRestores.set(pending.ownerGeneration, pending);
    };
  }, []);
  return { pendingWorkdirRestoreRef, pendingWorkdirModelRestore, setPendingWorkdirModelRestore };
}
