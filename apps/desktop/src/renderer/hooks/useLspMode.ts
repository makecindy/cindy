import { useCallback, useEffect, useState } from 'react';

import {
  getLspModeEnabled,
  setLspModeEnabled,
  subscribeLspModeEnabled,
} from '@/lib/lspModeStore';

export function useLspMode(): {
  enabled: boolean;
  setEnabled: (next: boolean) => void;
} {
  const [enabled, setEnabledState] = useState<boolean>(getLspModeEnabled);

  const setEnabled = useCallback((next: boolean) => {
    setLspModeEnabled(next);
  }, []);

  useEffect(() => subscribeLspModeEnabled(setEnabledState), []);

  return { enabled, setEnabled };
}
