import { useEffect } from 'react';

import { endLoginFirstLaunchLightGate } from '@/hooks/useTheme';

export function LoginFirstLaunchLightGateBridge({
  authResolved,
  canEnterApp,
}: {
  authResolved: boolean;
  canEnterApp: boolean;
}) {
  useEffect(() => {
    if (authResolved && canEnterApp) {
      endLoginFirstLaunchLightGate();
    }
  }, [authResolved, canEnterApp]);
  return null;
}
