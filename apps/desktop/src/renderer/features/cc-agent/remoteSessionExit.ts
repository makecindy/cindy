export interface RemoteSessionExitParams {
  hasOrigin: boolean;
  wasRemote: boolean;
  reconnecting: boolean;
  sessionConfirmedMissing: boolean;
  deviceExplicitlyRemoved: boolean;
}

export interface RemoteSessionExitDecision {
  exit: boolean;
  toastOffline: boolean;
}

export function decideRemoteSessionExit(p: RemoteSessionExitParams): RemoteSessionExitDecision {
  if (p.hasOrigin || !p.wasRemote || p.reconnecting) return { exit: false, toastOffline: false };
  if (p.sessionConfirmedMissing) return { exit: true, toastOffline: false };
  if (p.deviceExplicitlyRemoved) return { exit: true, toastOffline: true };
  return { exit: false, toastOffline: false };
}
