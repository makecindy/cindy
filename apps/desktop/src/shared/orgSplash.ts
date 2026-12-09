export type DesktopOrgSplashFitMode = 'cover' | 'contain';

export const AUTH_STARTUP_HINTS_SYNC_CHANNEL = 'auth:has-persisted-session-hint-sync';

export interface DesktopAuthStartupHints {
  hasPersistedSession: boolean;
  orgSplash: DesktopActiveOrgSplash | null;
}

export interface DesktopActiveOrgSplash {
  orgId: string;
  version: number;
  fitMode: DesktopOrgSplashFitMode;
  lightSrc: string | null;
  darkSrc: string | null;
  bgLight: string | null;
  bgDark: string | null;
}
