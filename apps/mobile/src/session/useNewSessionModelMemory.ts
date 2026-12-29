import { useEffect } from 'react';
import { hydrateDraftModelMemory, useDraftModelMemoryVersion } from './draftModelMemory';
import { hydrateRemoteAgentModelMemory, useRemoteAgentModelMemoryVersion } from './remoteAgentModelMemory';

export function useNewSessionModelMemory(): {
  draftMemoryVersion: number;
  remoteMemoryVersion: number;
} {
  const draftMemoryVersion = useDraftModelMemoryVersion();
  const remoteMemoryVersion = useRemoteAgentModelMemoryVersion();
  useEffect(() => {
    void hydrateDraftModelMemory();
    void hydrateRemoteAgentModelMemory();
  }, []);
  return { draftMemoryVersion, remoteMemoryVersion };
}
