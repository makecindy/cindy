import { useEffect, useRef } from 'react';

export interface DeviceSessionListVersionSyncOptions {
  loadSessions: () => Promise<void>;
  screenFocused: boolean;
  appStateActive: boolean;
  sessionListVersion: number;
}

export function useDeviceSessionListVersionSync({
  loadSessions,
  screenFocused,
  appStateActive,
  sessionListVersion,
}: DeviceSessionListVersionSyncOptions): void {
  const firstPass = useRef(true);
  useEffect(() => {
    if (firstPass.current) {
      firstPass.current = false;
      return;
    }
    if (screenFocused && appStateActive && sessionListVersion > 0) void loadSessions();
  }, [appStateActive, loadSessions, sessionListVersion, screenFocused]);
}
