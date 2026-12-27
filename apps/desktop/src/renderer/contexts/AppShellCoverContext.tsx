import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';

import { useAuth } from '@/contexts/AuthContext';
import { useEnvCheck } from '@/contexts/EnvCheckContext';
import { createLogger } from '@/lib/logger';
import { isSecondaryWindow } from '@/lib/secondaryWindow';
import { isSidebarWindow } from '@/lib/sidebarWindow';
import {
  AppShellCoverContext,
  useAppShellCover,
  type AppShellCoverContextValue,
  type LocalDbGateStatus,
  type LocalDbOwnerStamp,
  type StartupTarget,
} from './appShellCoverState';

export {
  useAppShellCover,
  type AppShellCoverContextValue,
  type LocalDbGateStatus,
  type LocalDbOwnerStamp,
  type StartupTarget,
};

const log = createLogger('app-shell-cover');

function isDerivedWindow(): boolean {
  return isSecondaryWindow() || isSidebarWindow();
}

export function AppShellCoverProvider({ children }: { children: ReactNode }) {
  const { isInitializing, canEnterApp, ownerBoundaryPending, dataOwnerId, dataOwnerGeneration } = useAuth();
  const { status: envStatus } = useEnvCheck();
  const [dbResult, setDbResult] = useState<{ status: LocalDbGateStatus; owner: LocalDbOwnerStamp } | null>(null);
  const [routeErrorCount, setRouteErrorCount] = useState(0);
  const localDbGateStatus = dbResult && dbResult.owner.dataOwnerId === dataOwnerId
    && dbResult.owner.ownerGeneration === dataOwnerGeneration ? dbResult.status : 'pending';

  const reportLocalDbGate = useCallback((status: LocalDbGateStatus) => {
    const owner = { dataOwnerId, ownerGeneration: dataOwnerGeneration };
    setDbResult((previous) => {
      if (previous && previous.owner.ownerGeneration > owner.ownerGeneration) return previous;
      return { status, owner };
    });
  }, [dataOwnerId, dataOwnerGeneration]);

  const enterRouteErrorFallback = useCallback(() => {
    setRouteErrorCount((count) => count + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      setRouteErrorCount((count) => Math.max(0, count - 1));
    };
  }, []);

  const startupTarget: StartupTarget = routeErrorCount > 0
    ? 'route-error'
    : envStatus !== 'passed' || isInitializing || ownerBoundaryPending
      ? 'splash'
      : !canEnterApp
        ? 'login'
        : localDbGateStatus === 'fatal'
          ? 'database-error'
          : localDbGateStatus === 'decision'
            ? 'database-decision'
            : localDbGateStatus === 'ready' ? 'app' : 'splash';

  useEffect(() => {
    log.info('startup target changed', { target: startupTarget, generation: dataOwnerGeneration });
  }, [startupTarget, dataOwnerGeneration]);

  const value = useMemo<AppShellCoverContextValue>(() => {
    const coverHeld =
      !isDerivedWindow() &&
      !isInitializing &&
      envStatus === 'passed' &&
      startupTarget === 'splash';
    return {
      coverHeld,
      startupTarget,
      localDbGateStatus,
      reportLocalDbGate,
      enterRouteErrorFallback,
    };
  }, [
    envStatus,
    startupTarget,
    isInitializing,
    localDbGateStatus,
    reportLocalDbGate,
    enterRouteErrorFallback,
  ]);

  return <AppShellCoverContext.Provider value={value}>{children}</AppShellCoverContext.Provider>;
}
