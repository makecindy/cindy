import { createContext, useContext } from 'react';

export type LocalDbGateStatus = 'pending' | 'ready' | 'fatal';
export type StartupTarget = 'splash' | 'login' | 'app' | 'database-error' | 'route-error';
export interface LocalDbOwnerStamp {
  dataOwnerId: string | null;
  ownerGeneration: number;
}

export interface AppShellCoverContextValue {
  coverHeld: boolean;
  startupTarget: StartupTarget;
  localDbGateStatus: LocalDbGateStatus;
  reportLocalDbGate: (status: LocalDbGateStatus) => void;
  /** Fullscreen RouteErrorFallback claims the viewport so unmounting LocalDbGate cannot re-cover it with splash. */
  enterRouteErrorFallback: () => () => void;
}

export const AppShellCoverContext = createContext<AppShellCoverContextValue | null>(null);

const FALLBACK_VALUE: AppShellCoverContextValue = Object.freeze({
  coverHeld: false,
  startupTarget: 'splash',
  localDbGateStatus: 'pending',
  reportLocalDbGate: () => {},
  enterRouteErrorFallback: () => () => {},
});

export function useAppShellCover(): AppShellCoverContextValue {
  return useContext(AppShellCoverContext) ?? FALLBACK_VALUE;
}
