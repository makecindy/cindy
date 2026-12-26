import { createContext, useContext } from 'react';

export type LocalDbGateStatus = 'pending' | 'ready' | 'fatal' | 'decision';
export type StartupTarget =
  | 'splash'
  | 'login'
  | 'app'
  | 'database-error'
  | 'database-decision'
  | 'route-error';
export interface LocalDbOwnerStamp {
  dataOwnerId: string | null;
  ownerGeneration: number;
}

export interface AppShellCoverContextValue {
  coverHeld: boolean;
  startupTarget: StartupTarget;
  localDbGateStatus: LocalDbGateStatus;
  reportLocalDbGate: (status: LocalDbGateStatus) => void;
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
