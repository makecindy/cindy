import { useCallback, useEffect, useState } from 'react';

import {
  getMakerMemoryEnabled,
  setMakerMemoryEnabled,
  subscribeMakerMemoryEnabled,
} from '@/lib/memorySettingsStore';

export function useMemorySettings(): {
  makerEnabled: boolean;
  setMakerEnabled: (next: boolean) => void;
} {
  const [makerEnabled, setEnabledState] = useState<boolean>(getMakerMemoryEnabled);

  const setMakerEnabled = useCallback((next: boolean) => {
    setMakerMemoryEnabled(next);
  }, []);

  useEffect(() => subscribeMakerMemoryEnabled(setEnabledState), []);

  return { makerEnabled, setMakerEnabled };
}
