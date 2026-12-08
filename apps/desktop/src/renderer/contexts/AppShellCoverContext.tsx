import { createContext, useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';

import { getRouteErrorActive, subscribeRouteErrorActive } from '@/contexts/appShellRouteErrorStore';
import { useAuth } from '@/contexts/AuthContext';
import { useEnvCheck } from '@/contexts/EnvCheckContext';
import { createLogger } from '@/lib/logger';
import { isSecondaryWindow } from '@/lib/secondaryWindow';
import { isSidebarWindow } from '@/lib/sidebarWindow';

export type LocalDbGateStatus = 'pending' | 'ready' | 'fatal';
export type StartupTarget = 'splash' | 'login' | 'app' | 'database-error' | 'route-error';
export interface LocalDbOwnerStamp {
  dataOwnerId: string | null;
  ownerGeneration: number;
}
const log = createLogger('app-shell-cover');

export interface AppShellCoverContextValue {
  coverHeld: boolean;
  startupTarget: StartupTarget;
  localDbGateStatus: LocalDbGateStatus;
  reportLocalDbGate: (status: LocalDbGateStatus) => void;
}

const AppShellCoverContext = createContext<AppShellCoverContextValue | null>(null);

const FALLBACK_VALUE: AppShellCoverContextValue = Object.freeze({
  coverHeld: false,
  startupTarget: 'splash',
  localDbGateStatus: 'pending',
  reportLocalDbGate: () => {},
});

function isDerivedWindow(): boolean {
  return isSecondaryWindow() || isSidebarWindow();
}

export function AppShellCoverProvider({ children }: { children: ReactNode }) {
  const { isInitializing, canEnterApp, ownerBoundaryPending, dataOwnerId, dataOwnerGeneration } = useAuth();
  const { status: envStatus } = useEnvCheck();
  const [dbResult, setDbResult] = useState<{ status: LocalDbGateStatus; owner: LocalDbOwnerStamp } | null>(null);
  const routeErrorActive = useSyncExternalStore(
    subscribeRouteErrorActive,
    getRouteErrorActive,
    getRouteErrorActive,
  );
  const localDbGateStatus = dbResult && dbResult.owner.dataOwnerId === dataOwnerId
    && dbResult.owner.ownerGeneration === dataOwnerGeneration ? dbResult.status : 'pending';

  const reportLocalDbGate = useCallback((status: LocalDbGateStatus) => {
    const owner = { dataOwnerId, ownerGeneration: dataOwnerGeneration };
    setDbResult((previous) => {
      if (previous && previous.owner.ownerGeneration > owner.ownerGeneration) return previous;
      return { status, owner };
    });
  }, [dataOwnerId, dataOwnerGeneration]);

  const startupTarget: StartupTarget = routeErrorActive
    ? 'route-error'
    : envStatus !== 'passed' || isInitializing || ownerBoundaryPending
      ? 'splash'
      : !canEnterApp
        ? 'login'
        : localDbGateStatus === 'fatal'
          ? 'database-error'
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
    };
  }, [envStatus, startupTarget, isInitializing, localDbGateStatus, reportLocalDbGate]);

  return <AppShellCoverContext.Provider value={value}>{children}</AppShellCoverContext.Provider>;
}

export function useAppShellCover(): AppShellCoverContextValue {
  return useContext(AppShellCoverContext) ?? FALLBACK_VALUE;
}
