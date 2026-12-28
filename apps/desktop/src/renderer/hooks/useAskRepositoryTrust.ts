import { useCallback, useEffect, useRef } from 'react';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { askRepositoryTrust } from '@/lib/repositoryTrust';

export function useAskRepositoryTrust(): (cwd: string, beforePrompt?: () => void) => Promise<boolean> | true {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  return useCallback((cwd, beforePrompt) => {
    const owner = getDataOwnerGeneration();
    return askRepositoryTrust(cwd, beforePrompt)
      ?.then(() => mounted.current && isDataOwnerGenerationCurrent(owner)) ?? true;
  }, []);
}
